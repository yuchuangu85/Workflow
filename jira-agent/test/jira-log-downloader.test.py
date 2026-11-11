import importlib.util
from contextlib import redirect_stderr, redirect_stdout
import io
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse
import zipfile


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "skills/jira-log-downloader/scripts/jira_log_downloader.py"
spec = importlib.util.spec_from_file_location("jira_log_downloader_regression", SCRIPT)
downloader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(downloader)
SHARE_ID = "fixture-share"
SHARE_URL = f"https://pan.tcl.com/s/{SHARE_ID}"
REFERER = f"https://pan.tcl.com/web/share.html?hash={SHARE_ID}"
PAGE_SIZE = getattr(downloader, "_PAN_PAGE_SIZE", 100)
FIXTURE_IDS = {label: str(7501366540897018 + index) for index, label in enumerate(
    ("root", "nested", "a", "b", "bad", "same", "child-a", "child-b"))}


def fixture_fid(label):
    value = str(label)
    return value if value.isdecimal() else FIXTURE_IDS[value]


def file(fid, name="log.zip", size=7):
    return {"fid": fixture_fid(fid), "name": name, "size": size, "attr": 0}


def folder(fid, name="root", **flags):
    return {"fid": fixture_fid(fid), "name": name, **(flags or {"attr": 16})}


class PanShareTests(unittest.TestCase):
    def setUp(self):
        self.calls, self.listings, self.downloads = [], [], []
        self.first_page = {}
        # Unexpected paths must not contact servers or discover local credentials.
        guards = [patch("urllib.request.urlopen", side_effect=AssertionError("network forbidden"))]
        guards.extend(patch.object(downloader, name, side_effect=AssertionError("credentials forbidden"))
                      for name in ("load_credentials", "load_properties"))
        for guard in guards:
            guard.start()
            self.addCleanup(guard.stop)

    def resolve(self, roots, pages=None, url=SHARE_URL, file_info=False, errors=None, action=None):
        self.calls.clear()
        self.listings.clear()
        self.downloads.clear()
        self.first_page.clear()
        pages = {fixture_fid(fid): responses for fid, responses in (pages or {}).items()}
        errors = errors or {}
        entries = list(roots)
        for responses in pages.values():
            for response in responses:
                entries.extend(response.get("rows", []))
        folders = {str(item["fid"]) for item in entries
                   if item.get("dir") is True or item.get("attr", 0) & 16}

        def request(url, method="GET", payload=None, referer=""):
            self.calls.append((url, method, payload, referer))
            self.assertLessEqual(len(self.calls), 4 * PAGE_SIZE + 30, "unbounded pagination")
            parsed = urlparse(url)
            self.assertEqual((parsed.scheme, parsed.netloc), ("https", "pan.tcl.com"))
            self.assertEqual(referer, REFERER)
            query = parse_qs(parsed.query)
            endpoint = parsed.path.rsplit("/", 1)[-1]
            if endpoint == "shareGetInfo":
                self.assertEqual(method, "GET")
                self.assertEqual(query.get("shareId"), [SHARE_ID])
                if endpoint in errors:
                    return errors[endpoint]
                share = {"fileInfo": roots[0]} if file_info else {"files": roots}
                return 200, {"stat": "OK", "share": share}
            if endpoint == "shareDirList":
                self.assertEqual(method, "GET")
                self.assertIsNone(payload)
                self.assertEqual(query.get("shareId"), [SHARE_ID])
                fid, index = query["fid"][0], int(query["pageIndex"][0])
                self.assertEqual(int(query["pageSize"][0]), PAGE_SIZE)
                if fid not in self.first_page:
                    self.assertIn(index, (0, 1))
                    self.first_page[fid] = index
                ordinal = index - self.first_page[fid]
                self.assertEqual(ordinal, sum(item[0] == fid for item in self.listings),
                                 "pages must advance without skipping")
                self.listings.append((fid, index))
                if endpoint in errors:
                    return errors[endpoint]
                self.assertIn(fid, pages, "unexpected directory")
                self.assertLess(ordinal, len(pages[fid]), "unexpected extra page")
                return 200, {"stat": "OK", **pages[fid][ordinal]}
            self.assertEqual(endpoint, "shareDownloadRequest")
            self.assertEqual(method, "POST")
            self.assertEqual(payload["shareId"], SHARE_ID)
            fid = str(payload["fid"])
            self.assertNotIn(fid, folders, "folder fid sent to shareDownloadRequest")
            self.downloads.append(fid)
            if endpoint in errors:
                return errors[endpoint]
            return 200, {"stat": "OK", "downloadUrl": f"https://pan.tcl.com/download/{fid}"}

        with patch.object(downloader, "_pan_request_json", side_effect=request):
            return action() if action is not None else downloader.resolve_pan_share(url)

    def assert_rejected(self, result):
        files, error = result
        self.assertEqual(files, [], "failure must not expose partial downloads")
        self.assertIsInstance(error, str)
        self.assertTrue(error.strip(), "failure must explain why resolution failed")

    def test_single_file_short_share_still_works(self):
        self.assertEqual(self.resolve([file(1)], file_info=True),
                         ([("https://pan.tcl.com/download/1", "log.zip", 7)], ""))

    def test_single_file_web_share_normalizes_hash(self):
        self.assertEqual(self.resolve([file(1)], url=REFERER, file_info=True),
                         ([("https://pan.tcl.com/download/1", "log.zip", 7)], ""))

    def test_folder_flags_and_nested_same_basename_preserve_hierarchy(self):
        for flags in ({"attr": 16}, {"attr": 17}, {"dir": True, "attr": 0}):
            with self.subTest(flags=flags):
                files, error = self.resolve([folder("root", **flags)], {
                    "root": [{"rows": [folder("nested", "sub"), file("a")], "total": 2}],
                    "nested": [{"rows": [file("b")], "total": 1}],
                })
                self.assertEqual(error, "")
                self.assertEqual({(u, n.replace("\\", "/"), s) for u, n, s in files}, {
                    (f"https://pan.tcl.com/download/{fixture_fid('a')}", "root/log.zip", 7),
                    (f"https://pan.tcl.com/download/{fixture_fid('b')}", "root/sub/log.zip", 7),
                })

    def test_pages_exhaust_reported_total(self):
        children = [file(str(i), f"log-{i}.zip", i) for i in range(PAGE_SIZE + 1)]
        files, error = self.resolve([folder("root")], {"root": [
            {"rows": children[:PAGE_SIZE], "total": len(children)},
            {"rows": children[PAGE_SIZE:], "total": len(children)},
        ]})
        self.assertEqual(error, "")
        self.assertEqual(len(files), len(children))
        self.assertEqual(len(self.listings), 2)
        self.assertEqual({size for _, _, size in files}, set(range(PAGE_SIZE + 1)))

    def test_full_page_without_total_continues_until_empty_page(self):
        children = [file(str(i), f"log-{i}.zip") for i in range(PAGE_SIZE)]
        files, error = self.resolve([folder("root")], {"root": [
            {"rows": children}, {"rows": []},
        ]})
        self.assertEqual(error, "")
        self.assertEqual(len(files), PAGE_SIZE)
        self.assertEqual(len(self.listings), 2)

    def test_unsafe_file_and_directory_names_fail_closed(self):
        names = ("../escape.zip", "..\\escape.zip", "/absolute.zip", "C:\\escape.zip",
                 "sub/log.zip", "sub\\log.zip", ".", "..", "", "log\x00.zip",
                 "log:stream", "log?.zip", "log. ")
        for name in names:
            for entry in (file("bad", name), folder("bad", name)):
                with self.subTest(name=name, attr=entry["attr"]):
                    self.assert_rejected(self.resolve([entry], {"bad": [{"rows": []}]}))

    def test_no_total_final_short_page_is_complete(self):
        children = [file(str(i), f"log-{i}.zip") for i in range(PAGE_SIZE + 1)]
        files, error = self.resolve([folder("root")], {"root": [
            {"rows": children[:PAGE_SIZE]}, {"rows": children[PAGE_SIZE:]},
        ]})
        self.assertEqual(error, "")
        self.assertEqual(len(files), PAGE_SIZE + 1)
        self.assertEqual(len(self.listings), 2)

    def test_repeated_root_file_id_fails_closed(self):
        self.assert_rejected(self.resolve([file("same", "one.zip"), file("same", "two.zip")]))

    def test_directory_cycle_fails_closed(self):
        self.assert_rejected(self.resolve([folder("root")], {
            "root": [{"rows": [folder("root", "again")], "total": 1}],
        }))

    def test_repeated_pagination_fails_closed(self):
        children = [file(str(i), f"log-{i}.zip") for i in range(PAGE_SIZE)]
        self.assert_rejected(self.resolve([folder("root")], {"root": [
            {"rows": children, "total": PAGE_SIZE * 2},
            {"rows": children, "total": PAGE_SIZE * 2},
        ]}))

    def test_global_discovery_budget_counts_queued_sibling_folders(self):
        branches = [folder(100 + index, f"branch-{index}") for index in range(6)]
        pages = {"root": [{"rows": branches, "total": len(branches)}]}
        for index, branch in enumerate(branches):
            children = [file(1000 + index * 10 + child, f"log-{child}.zip") for child in range(6)]
            pages[branch["fid"]] = [{"rows": children, "total": len(children)}]
        with patch.object(downloader, "_PAN_MAX_ITEMS", 10), \
                patch.object(downloader, "_pan_download_url") as signed_url:
            self.assert_rejected(self.resolve([folder("root")], pages))
            # Root plus its queued branches already consume seven entries.
            # The first branch must exhaust the budget before another is listed.
            self.assertEqual(len(self.listings), 2)
            self.assertEqual(self.listings[0][0], fixture_fid("root"))
            signed_url.assert_not_called()
            self.assertEqual(self.downloads, [])

    def test_malformed_share_auth_roots_and_attributes_return_errors(self):
        bad_shares = ["invalid", {"auth": "invalid"}, {"files": {"fid": "123"}},
                      {"files": [None]}, {"files": ["invalid"]}]
        for attr in (None, "16", {}, [], 1.5):
            bad_shares.append({"files": [{**file("a"), "attr": attr}, file("b")]})
        for share in bad_shares:
            with self.subTest(share=share), \
                    patch.object(downloader, "_pan_request_json", return_value=(200, {
                        "stat": "OK", "share": share,
                    })) as request, patch.object(downloader, "_pan_download_url") as signed_url:
                self.assert_rejected(downloader.resolve_pan_share(SHARE_URL))
                self.assertEqual(request.call_count, 1)
                signed_url.assert_not_called()

    def test_malformed_directory_rows_and_totals_return_errors(self):
        responses = [{}, {"rows": None}, {"rows": {}}, {"rows": "invalid"},
                     {"rows": [None]}, {"rows": ["invalid"]}]
        responses.extend({"rows": [file("a")], "total": value}
                         for value in (-1, "1", True, 1.5, None))
        for response in responses:
            with self.subTest(response=response), \
                    patch.object(downloader, "_pan_request_json", side_effect=[
                        (200, {"stat": "OK", "share": {"files": [folder("root"), file("b")]}}),
                        (200, {"stat": "OK", **response}),
                    ]) as request, patch.object(downloader, "_pan_download_url") as signed_url:
                self.assert_rejected(downloader.resolve_pan_share(SHARE_URL))
                self.assertEqual(request.call_count, 2)
                signed_url.assert_not_called()

    def test_case_insensitive_file_and_directory_collisions_fail_closed(self):
        for entries in ([file("a", "Log.zip"), file("b", "log.ZIP")],
                        [folder("a", "Logs"), folder("b", "logs")],
                        [file("a", "Logs"), folder("b", "logs")]):
            with self.subTest(entries=entries):
                self.assert_rejected(self.resolve(entries, {
                    "a": [{"rows": [file("child-a")], "total": 1}],
                    "b": [{"rows": [file("child-b")], "total": 1}],
                }))

    def test_incomplete_pagination_fails_closed(self):
        children = [file(str(i), f"log-{i}.zip") for i in range(PAGE_SIZE)]
        self.assert_rejected(self.resolve([folder("root")], {"root": [
            {"rows": children, "total": PAGE_SIZE + 1},
            {"rows": [], "total": PAGE_SIZE + 1},
        ]}))

    def test_api_http_and_application_errors_fail_closed(self):
        for endpoint in ("shareGetInfo", "shareDirList", "shareDownloadRequest"):
            for response in ((503, {"stat": "OK"}),
                             (200, {"stat": "ERROR", "errText": "fixture failure"})):
                with self.subTest(endpoint=endpoint, response=response):
                    roots = [folder("root")] if endpoint == "shareDirList" else [file("a")]
                    self.assert_rejected(self.resolve(roots, errors={endpoint: response}))

    def test_missing_download_url_fails_closed(self):
        self.assert_rejected(self.resolve([file("a")], errors={
            "shareDownloadRequest": (200, {"stat": "OK"}),
        }))

    def test_directory_error_does_not_return_successful_sibling(self):
        self.assert_rejected(self.resolve([file("a"), folder("root")], errors={
            "shareDirList": (200, {"stat": "ERROR", "errText": "fixture failure"}),
        }))

    def test_untrusted_urls_rejected_before_any_request(self):
        for url in ("http://pan.tcl.com/s/hash", "ftp://pan.tcl.com/s/hash",
                    "https://example.com/s/hash", "https://pan.tcl.com.evil.example/s/hash",
                    "https://evil-pan.tcl.com/s/hash", "https://pan.tcl.com@evil.example/s/hash"):
            with self.subTest(url=url), patch.object(downloader, "_pan_request_json") as request:
                request.side_effect = AssertionError("untrusted URL reached request boundary")
                self.assert_rejected(downloader.resolve_pan_share(url))
                request.assert_not_called()

    def run_main(self, out, *args):
        stdout, stderr = io.StringIO(), io.StringIO()
        argv = [str(SCRIPT), "TEST-12", "--out", str(out), *args]
        with patch.object(downloader.sys, "argv", argv), \
                patch.object(downloader, "load_credentials", return_value=("fixture-user", "fixture-token")), \
                patch.object(downloader, "JiraClient", autospec=True) as client_type, \
                redirect_stdout(stdout), redirect_stderr(stderr):
            client = client_type.return_value
            client.get_issue_attachments.return_value = []
            client.get_issue_comments.return_value = []
            client.get_issue_description.return_value = SHARE_URL
            status = downloader.main()
            client.download.assert_not_called()
            client.head_size.assert_not_called()
        return status, stdout.getvalue(), stderr.getvalue()

    def test_main_pan_api_failure_exits_one(self):
        with tempfile.TemporaryDirectory() as temp:
            status, _, stderr = self.resolve([file("a")], errors={
                "shareGetInfo": (503, {"stat": "ERROR"}),
            }, action=lambda: self.run_main(temp))
            self.assertEqual(status, 1)
            self.assertTrue(stderr.strip())
            self.assertEqual(len(self.calls), 1)
            self.assertFalse(any(Path(temp).rglob("*.part")))

    def test_main_skipped_pan_file_exits_one_without_transfer(self):
        with tempfile.TemporaryDirectory() as temp, \
                patch.object(downloader.sys.stdin, "isatty", return_value=False), \
                patch.object(downloader, "_pan_download_url") as signed_url, \
                patch.object(downloader, "_pan_open") as transfer:
            status, _, stderr = self.resolve([file("a")], action=lambda: self.run_main(
                temp, "--size-limit-gb", "0"))
            self.assertEqual(status, 1)
            self.assertTrue(stderr.strip())
            signed_url.assert_not_called()
            transfer.assert_not_called()
            self.assertFalse(any(Path(temp).rglob("*.part")))

    def test_main_list_only_enumerates_all_metadata_without_download_or_mkdir(self):
        children = [file(str(i), f"log-{i}.zip", i) for i in range(PAGE_SIZE + 1)]
        roots = [folder("root")]
        pages = {"root": [
            {"rows": children[:PAGE_SIZE], "total": len(children) + 1},
            {"rows": children[PAGE_SIZE:] + [folder("nested", "sub")], "total": len(children) + 1},
        ], "nested": [{"rows": [file("a", "main.log", 3)], "total": 1}]}
        with tempfile.TemporaryDirectory() as temp, \
                patch.object(downloader.os, "makedirs", side_effect=AssertionError("list-only mkdir")), \
                patch.object(downloader, "_pan_download_url") as signed_url, \
                patch.object(downloader, "_pan_open") as transfer:
            out = Path(temp) / "not-created"
            status, stdout, stderr = self.resolve(roots, pages, action=lambda: self.run_main(out, "--list-only"))
            self.assertEqual(status, 0, stderr)
            for child in children:
                self.assertIn(f"root/{child['name']} ({child['size']} bytes)", stdout)
            self.assertIn("root/sub/main.log (3 bytes)", stdout)
            self.assertEqual(len(self.listings), 3)
            self.assertEqual(self.downloads, [])
            signed_url.assert_not_called()
            transfer.assert_not_called()
            self.assertFalse(out.exists())


class StreamingResponse:
    def __init__(self, body=b"abc", headers=None, status=200):
        self.status = status
        self.headers = headers if headers is not None else {"Content-Length": "3"}
        self.body = io.BytesIO(body)
        self.read_sizes = []
        self.closed = False

    def read(self, size):
        if not isinstance(size, int) or size <= 0:
            raise AssertionError("stream reads must have a positive size bound")
        self.read_sizes.append(size)
        return self.body.read(min(size, 2))

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.closed = True
        self.body.close()


class PanTransferTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.target = self.root / "downloads"
        self.archives = []
        self.entry = {"fid": fixture_fid("a"), "name": "root/sub/main.log", "size": 3}
        guard = patch("urllib.request.urlopen", side_effect=AssertionError("network forbidden"))
        guard.start()
        self.addCleanup(guard.stop)

    def transfer(self, response, entry=None, **kwargs):
        entry = self.entry if entry is None else entry
        url = f"https://pan.tcl.com/download/{entry['fid']}"
        with patch.object(downloader, "_pan_download_url", return_value=url) as signed_url, \
                patch.object(downloader, "_pan_open", return_value=response) as stream, \
                redirect_stdout(io.StringIO()):
            result = downloader._download_pan_file(
                SHARE_ID, entry, str(self.target), self.archives,
                kwargs.get("size_limit_bytes", 128), kwargs.get("assume_yes", True))
        return result, signed_url, stream

    def assert_no_partial(self):
        self.assertFalse(any(self.root.rglob("*.part")), "temporary download was not cleaned up")

    def test_streamed_files_preserve_hierarchy_and_same_basename(self):
        for name, body in (("root/main.log", b"abc"), ("root/sub/main.log", b"xyz")):
            response = StreamingResponse(body)
            entry = {**self.entry, "name": name}
            result, signed_url, stream = self.transfer(response, entry)
            self.assertIs(result, True)
            signed_url.assert_called_once_with(SHARE_ID, entry["fid"])
            stream.assert_called_once_with(
                f"https://pan.tcl.com/download/{entry['fid']}", referer=REFERER)
            self.assertTrue(response.closed)
            self.assertGreaterEqual(len(response.read_sizes), 3)
            self.assertTrue(all(0 < size <= 1024 * 1024 for size in response.read_sizes))
            self.assertEqual((self.target / name).read_bytes(), body)
        self.assertEqual((self.target / "root/main.log").read_bytes(), b"abc")
        self.assertEqual((self.target / "root/sub/main.log").read_bytes(), b"xyz")
        self.assertEqual(self.archives, [])
        self.assert_no_partial()

    def test_successful_archive_is_registered_after_publication(self):
        entry = {**self.entry, "name": "root/sub/log.zip"}
        result, _, _ = self.transfer(StreamingResponse(), entry)
        self.assertIs(result, True)
        dest = self.target / entry["name"]
        self.assertEqual(dest.read_bytes(), b"abc")
        self.assertEqual([Path(path) for path in self.archives], [dest])
        self.assert_no_partial()

    def test_truncated_oversized_and_length_mismatches_leave_no_file_or_part(self):
        cases = ((b"ab", {"Content-Length": "3"}, 200),
                 (b"abcd", {"Content-Length": "3"}, 200),
                 (b"abc", {"Content-Length": "2"}, 200),
                 (b"abc", {"Content-Length": "4"}, 200),
                 (b"ab", {}, 200), (b"abcd", {}, 200),
                 (b"abc", {"Content-Length": "3"}, 503))
        for body, headers, status in cases:
            with self.subTest(body=body, headers=headers, status=status):
                response = StreamingResponse(body, headers, status)
                result, signed_url, stream = self.transfer(response)
                self.assertIs(result, False)
                signed_url.assert_called_once()
                stream.assert_called_once()
                self.assertTrue(response.closed)
                self.assertFalse((self.target / self.entry["name"]).exists())
                self.assertEqual(self.archives, [])
                self.assert_no_partial()

    def test_midstream_error_cleans_temporary_download(self):
        response = StreamingResponse()
        with patch.object(response, "read", side_effect=[b"ab", OSError("fixture stream error")]):
            result, _, _ = self.transfer(response)
        self.assertIs(result, False)
        self.assertTrue(response.closed)
        self.assertFalse((self.target / self.entry["name"]).exists())
        self.assert_no_partial()

    def test_existing_file_is_never_overwritten_or_requested(self):
        dest = self.target / self.entry["name"]
        dest.parent.mkdir(parents=True)
        dest.write_bytes(b"existing evidence")
        result, signed_url, stream = self.transfer(StreamingResponse())
        self.assertIs(result, False)
        self.assertEqual(dest.read_bytes(), b"existing evidence")
        signed_url.assert_not_called()
        stream.assert_not_called()
        self.assert_no_partial()

    def test_declined_size_limit_skips_without_requests_or_directories(self):
        with patch.object(downloader, "_confirm_large_download", return_value=False) as confirm:
            result, signed_url, stream = self.transfer(
                StreamingResponse(), size_limit_bytes=2, assume_yes=False)
        self.assertIsNone(result)
        confirm.assert_called_once_with(self.entry["name"], 3, False)
        signed_url.assert_not_called()
        stream.assert_not_called()
        self.assertFalse(self.target.exists())
        self.assert_no_partial()

    def prepare_link_destination(self):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "sentinel").write_bytes(b"unchanged")
        self.target.mkdir()
        return self.target / "root", outside

    def assert_link_destination_rejected(self, outside):
        result, signed_url, stream = self.transfer(StreamingResponse())
        self.assertIs(result, False)
        signed_url.assert_not_called()
        stream.assert_not_called()
        self.assertEqual(list(outside.iterdir()), [outside / "sentinel"])
        self.assertEqual((outside / "sentinel").read_bytes(), b"unchanged")
        self.assert_no_partial()

    def test_destination_symlink_is_rejected_when_supported(self):
        link, outside = self.prepare_link_destination()
        try:
            link.symlink_to(outside, target_is_directory=True)
        except (OSError, NotImplementedError) as exc:
            self.skipTest(f"directory symlink unavailable: {type(exc).__name__}")
        self.addCleanup(link.unlink)
        self.assert_link_destination_rejected(outside)

    @unittest.skipUnless(os.name == "nt", "directory junctions require Windows")
    def test_destination_junction_is_rejected_when_supported(self):
        link, outside = self.prepare_link_destination()
        result = subprocess.run(
            ["cmd.exe", "/d", "/c", "mklink", "/J", str(link), str(outside)],
            capture_output=True, timeout=10, check=False)
        if result.returncode != 0:
            self.skipTest("directory junction creation unavailable")
        self.addCleanup(link.rmdir)
        self.assert_link_destination_rejected(outside)

    def test_pan_open_does_not_attach_jira_credentials(self):
        url = f"https://pan.tcl.com/download/{self.entry['fid']}"
        response = StreamingResponse()
        with patch.object(downloader.urllib.request, "build_opener") as build_opener, \
                patch.dict(os.environ, {"JIRA_TOKEN": "fixture-token", "JIRA_USER": "fixture-user",
                                       "JIRA_PASSWORD": "fixture-password"}), \
                patch.object(downloader.ssl, "create_default_context",
                             wraps=downloader.ssl.create_default_context) as tls_context, \
                patch.object(downloader, "load_credentials", side_effect=AssertionError("credentials forbidden")):
            opener = build_opener.return_value
            opener.open.return_value = response
            with downloader._pan_open(url, referer=REFERER) as opened:
                self.assertIs(opened, response)
            opener.open.assert_called_once()
            request = opener.open.call_args.args[0]
            self.assertEqual(request.full_url, url)
            self.assertEqual(request.get_method(), "GET")
            headers = {key.lower(): value for key, value in request.header_items()}
            self.assertEqual(headers["referer"], REFERER)
            for forbidden in ("authorization", "proxy-authorization", "cookie"):
                self.assertNotIn(forbidden, headers)
            self.assertEqual(opener.open.call_args.kwargs["timeout"], 120)
            tls_context.assert_called_once_with()
            handlers = build_opener.call_args.args
            https = next(handler for handler in handlers
                         if isinstance(handler, downloader.urllib.request.HTTPSHandler))
            self.assertEqual(https._context.verify_mode, downloader.ssl.CERT_REQUIRED)
            self.assertTrue(https._context.check_hostname)
            redirects = next(handler for handler in handlers
                             if isinstance(handler, downloader.urllib.request.HTTPRedirectHandler))
            for status in (301, 302, 303, 307, 308):
                self.assertIsNone(redirects.redirect_request(
                    request, None, status, "Redirect", {}, "https://foreign.example/download"))


class PanExtractionTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def archive(self, name, evidence=b"archived evidence"):
        path = self.root / name
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("evidence.bin", evidence)
        return str(path)

    def test_existing_raw_evidence_blocks_all_archive_extraction(self):
        fresh = self.archive("fresh.zip")
        bundle = self.archive("bundle.zip")
        raw = self.root / "bundle" / "evidence.bin"
        raw.parent.mkdir()
        raw.write_bytes(b"original raw evidence")
        before = {path.relative_to(self.root): path.read_bytes()
                  for path in self.root.rglob("*") if path.is_file()}
        with patch.object(downloader, "extract_archive") as extract, redirect_stdout(io.StringIO()):
            with self.assertRaises(RuntimeError):
                downloader.extract_downloaded_logs(str(self.root), [fresh, bundle])
            extract.assert_not_called()
        self.assertEqual(raw.read_bytes(), b"original raw evidence")
        self.assertFalse((self.root / "fresh").exists())
        after = {path.relative_to(self.root): path.read_bytes()
                 for path in self.root.rglob("*") if path.is_file()}
        self.assertEqual(after, before)

    def test_existing_empty_archive_stem_is_also_rejected(self):
        bundle = self.archive("bundle.zip")
        (self.root / "bundle").mkdir()
        with patch.object(downloader, "extract_archive") as extract, redirect_stdout(io.StringIO()):
            with self.assertRaises(RuntimeError):
                downloader.extract_downloaded_logs(str(self.root), [bundle])
            extract.assert_not_called()
        self.assertEqual(list((self.root / "bundle").iterdir()), [])

    def test_duplicate_archive_stems_block_all_extraction(self):
        fresh = self.archive("fresh.zip")
        bundle_zip = self.archive("bundle.zip")
        bundle_tar = self.root / "bundle.tar"
        # Contents are immaterial: the full destination preflight precedes parsing.
        bundle_tar.write_bytes(b"fixture archive must not be opened")
        with patch.object(downloader, "extract_archive") as extract, redirect_stdout(io.StringIO()):
            with self.assertRaises(RuntimeError):
                downloader.extract_downloaded_logs(str(self.root), [fresh, bundle_zip, str(bundle_tar)])
            extract.assert_not_called()
        self.assertFalse((self.root / "fresh").exists())
        self.assertFalse((self.root / "bundle").exists())
        self.assertEqual(bundle_tar.read_bytes(), b"fixture archive must not be opened")

    def test_fresh_archive_destinations_keep_default_extraction(self):
        archives = [self.archive("bundle.zip", b"first"), self.archive("other.zip", b"second")]
        with patch.object(downloader, "extract_archive", wraps=downloader.extract_archive) as extract, \
                redirect_stdout(io.StringIO()):
            downloader.extract_downloaded_logs(str(self.root), archives)
            self.assertEqual([call.args[0] for call in extract.call_args_list], archives)
        self.assertEqual((self.root / "bundle" / "evidence.bin").read_bytes(), b"first")
        self.assertEqual((self.root / "other" / "evidence.bin").read_bytes(), b"second")


if __name__ == "__main__":
    unittest.main()
