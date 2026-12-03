import base64
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "skills/jira-log-downloader/scripts/jira_log_downloader.py"
spec = importlib.util.spec_from_file_location("jira_download", SCRIPT)
download = importlib.util.module_from_spec(spec)
spec.loader.exec_module(download)

ENV = {"JIRA_BASE_URL": "https://jira.example/team", "JIRA_TOKEN": "fixture-only-token"}


class FakeResponse:
    def __init__(self, status=200, chunks=(b"abc",), headers=None):
        self.status = status
        self.headers = {key.lower(): value for key, value in (headers or {}).items()}
        self._chunks = list(chunks)

    def read(self, size):
        return self._chunks.pop(0) if self._chunks else b""

    def close(self):
        pass


def attachment(attachment_id, filename, size=3, content=None):
    return {"id": attachment_id, "filename": filename, "size": size,
            "content": content or f"https://jira.example/secure/attachment/{attachment_id}/{filename}"}


class DownloadTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = os.path.realpath(self.temp.name)
        self.calls = []

    def fixture(self, attachments=(), description="Evidence fixture"):
        request = {"ticketKey": "TEST-12", "outputDir": os.path.join(self.root, "TEST-12"),
                   "limits": {"maxFileBytes": 128, "maxTotalBytes": 256}}

        def fetch(url, headers, timeout):
            self.calls.append((url, headers))
            if "/rest/api/2/issue/" in url:
                body = {"key": "TEST-12", "fields": {"summary": "Fixture issue", "description": description, "attachment": list(attachments)}}
                return FakeResponse(chunks=[json.dumps(body).encode("utf-8")])
            return FakeResponse()

        return request, fetch

    def symlink(self, target, link, directory=False):
        try:
            os.symlink(target, link, target_is_directory=directory)
        except (OSError, NotImplementedError):
            self.skipTest("account lacks symlink privilege")

    def test_downloads_log_and_video_with_explicit_https_auth_and_stable_names(self):
        request, fetch = self.fixture([attachment("1", "main.log"), attachment("2", "recording.mp4")])
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual(result["ticket"], {"key": "TEST-12", "title": "Fixture issue", "description": "Evidence fixture"})
        self.assertEqual([(os.path.basename(f["path"]), f["kind"], f["attachmentId"]) for f in result["files"]],
                         [("1--main.log", "log", "1"), ("2--recording.mp4", "video", "2")])
        self.assertEqual(result["unavailable"], [])
        self.assertEqual(self.calls[0][0], "https://jira.example/team/rest/api/2/issue/TEST-12?fields=summary,description,attachment")
        for _, headers in self.calls:
            self.assertEqual(headers["authorization"], "Bearer fixture-only-token")
        for item in result["files"]:
            self.assertEqual(Path(item["path"]).read_bytes(), b"abc")

    def test_covers_every_supported_log_and_video_extension(self):
        formats = [(ext, "log") for ext in ("log", "txt", "gz", "zip", "7z", "tar", "tgz")]
        formats += [(ext, "video") for ext in ("mp4", "mov", "mkv", "webm", "avi", "m4v")]
        request, fetch = self.fixture([attachment(str(i + 1), f"evidence.{ext}") for i, (ext, _) in enumerate(formats)])
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual([f["kind"] for f in result["files"]], [kind for _, kind in formats])
        self.assertEqual(result["unavailable"], [])
        self.assertEqual(len(os.listdir(request["outputDir"])), len(formats))

    def test_basic_only_with_explicit_username_and_no_credentials_returned(self):
        request, fetch = self.fixture([attachment("1", "main.log")])
        result = download.download_jira(request, fetch=fetch, env={**ENV, "JIRA_USERNAME": "fixture@example.test"})
        expected = "Basic " + base64.b64encode(b"fixture@example.test:fixture-only-token").decode("ascii")
        self.assertEqual(self.calls[0][1]["authorization"], expected)
        self.assertNotRegex(json.dumps(result), "fixture-only-token|Basic|Bearer")

    def test_refuses_insecure_or_credential_bearing_base_before_network(self):
        request, fetch = self.fixture()
        for base in ("http://jira.example", "https://secret@jira.example", "https://jira.example?token=x", "https://jira.example/#fragment"):
            with self.subTest(base=base), self.assertRaisesRegex(ValueError, "HTTPS URL"):
                download.download_jira(request, fetch=fetch, env={**ENV, "JIRA_BASE_URL": base})
        self.assertEqual(self.calls, [])

    def test_requires_token_and_rejects_invalid_requests(self):
        request, fetch = self.fixture()
        with self.assertRaisesRegex(ValueError, "JIRA_TOKEN"):
            download.download_jira(request, fetch=fetch, env={"JIRA_BASE_URL": ENV["JIRA_BASE_URL"]})
        for update in ({"ticketKey": "../TEST-12"}, {"outputDir": "relative"},
                       {"outputDir": self.root + "/a/../TEST-12"}, {"limits": {"maxFileBytes": 0, "maxTotalBytes": 100}}):
            with self.subTest(update=update), self.assertRaises(ValueError):
                download.download_jira({**request, **update}, fetch=fetch, env=ENV)
        self.assertEqual(self.calls, [])

    def test_refuses_symlink_output_directory_without_network(self):
        request, fetch = self.fixture()
        outside = os.path.join(self.root, "outside")
        os.mkdir(outside)
        self.symlink(outside, request["outputDir"], directory=True)
        with self.assertRaisesRegex(Exception, "symlinks"):
            download.download_jira(request, fetch=fetch, env=ENV)
        with self.assertRaisesRegex(Exception, "symlinks"):
            download.download_jira({**request, "outputDir": os.path.join(request["outputDir"], "nested")}, fetch=fetch, env=ENV)
        self.assertEqual(self.calls, [])
        self.assertEqual(os.listdir(outside), [])

    def test_never_sends_credentials_to_foreign_origin(self):
        request, fetch = self.fixture([attachment("1", "main.log", content="https://evil.example/file.log"),
                                       attachment("2", "second.log", content="http://jira.example/file.log")])
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(result["files"], [])
        self.assertEqual(len(result["unavailable"]), 2)
        self.assertIn("configured Jira origin", result["unavailable"][0]["reason"])

    def test_description_links_and_unsupported_formats_stay_unavailable(self):
        request, fetch = self.fixture([attachment("1", "image.png")], "Logs at https://external.example/file.zip?token=secret")
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(len(result["unavailable"]), 2)
        self.assertEqual(result["files"], [])
        self.assertNotIn("token=secret", json.dumps(result["unavailable"]))

    def test_external_file_cloud_link_is_unavailable_in_same_origin_json_mode(self):
        request, fetch = self.fixture([], "Logs at https://file-cloud-abc.leiniao.com/logs/main.log")
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual(result["files"], [])
        self.assertEqual(len(self.calls), 1)
        self.assertTrue(any("not downloaded" in item["reason"] for item in result["unavailable"]))

    def test_rejects_non_allowlisted_external_link_without_request(self):
        request, fetch = self.fixture([], "Logs at https://evil.example/logs/main.log")
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual(result["files"], [])
        self.assertEqual(len(self.calls), 1)
        self.assertIn("not downloaded", result["unavailable"][0]["reason"])

    def test_pan_share_is_not_implicitly_resolved_by_json_mode(self):
        request, fetch = self.fixture([], "Logs at https://pan.tcl.com/s/share-123")
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual(result["files"], [])
        self.assertEqual(len(self.calls), 1)
        self.assertTrue(any("not downloaded" in item["reason"] for item in result["unavailable"]))

    def test_json_entry_validates_protocol_and_role_before_network(self):
        for update in ({"protocol": "wrong", "role": "download"},
                       {"protocol": "jira-agent.skill.v1", "role": "comment"}):
            result = subprocess.run([sys.executable, "-B", str(SCRIPT)], input=json.dumps(update).encode(),
                                    capture_output=True, timeout=30, env={**os.environ, "JIRA_TOKEN": "fixture-only-token"})
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stdout, b"")
            self.assertNotIn(b"fixture-only-token", result.stderr)

    def test_returns_raw_archives_without_extraction(self):
        request, fetch = self.fixture([attachment("1", "logs.zip"), attachment("2", "logs.tar.gz"), attachment("3", "logs.7z")])
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual(len(result["files"]), 3)
        self.assertTrue(all(f["kind"] == "log" for f in result["files"]))
        self.assertEqual(len(os.listdir(request["outputDir"])), 3)

    def test_sanitizes_names_and_keeps_files_in_output_directory(self):
        request, fetch = self.fixture([attachment("1", "../../main.log"), attachment("2", "..\\..\\recording.mp4")])
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual([os.path.basename(f["path"]) for f in result["files"]], ["1--main.log", "2--recording.mp4"])
        self.assertTrue(all(os.path.dirname(f["path"]) == request["outputDir"] for f in result["files"]))

    def test_does_not_overwrite_existing_evidence(self):
        request, fetch = self.fixture([attachment("1", "main.log")])
        os.mkdir(request["outputDir"])
        existing = Path(request["outputDir"], "1--main.log")
        existing.write_text("original")
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual(result["files"], [])
        self.assertEqual(len(result["unavailable"]), 1)
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(existing.read_text(), "original")

    def test_does_not_follow_destination_symlink(self):
        request, fetch = self.fixture([attachment("2", "second.log")])
        os.mkdir(request["outputDir"])
        outside = Path(self.root, "outside.txt")
        outside.write_text("outside")
        self.symlink(str(outside), os.path.join(request["outputDir"], "2--second.log"))
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual(result["files"], [])
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(outside.read_text(), "outside")

    def test_enforces_single_file_and_aggregate_budgets(self):
        request, fetch = self.fixture([attachment("1", "first.log", 129), attachment("2", "second.log"), attachment("3", "third.log")])
        request["limits"]["maxTotalBytes"] = 5
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual([f["attachmentId"] for f in result["files"]], ["2"])
        self.assertEqual(len(result["unavailable"]), 2)
        self.assertEqual(len(self.calls), 2)

    def test_checks_streamed_bytes_and_retains_bounded_partial(self):
        request, fetch = self.fixture([attachment("1", "main.log", 3)])
        request["limits"]["maxFileBytes"] = 4

        def streaming(url, headers, timeout):
            return fetch(url, headers, timeout) if "/rest/api/2/issue/" in url else FakeResponse(chunks=[b"abc", b"def"])

        result = download.download_jira(request, fetch=streaming, env=ENV)
        self.assertEqual(result["files"], [])
        self.assertIn("stream exceeds", result["unavailable"][0]["reason"])
        names = os.listdir(request["outputDir"])
        self.assertEqual(len(names), 1)
        self.assertTrue(names[0].startswith(".partial-1-"))
        self.assertEqual(Path(request["outputDir"], names[0]).read_bytes(), b"abc")

    def test_rejects_inconsistent_content_length_or_actual_length(self):
        for response in (FakeResponse(chunks=[b"abcdef"], headers={"Content-Length": "999"}), FakeResponse(chunks=[b"ab"])):
            with self.subTest(response=response):
                self.calls = []
                request, fetch = self.fixture([attachment("1", "main.log")])
                request["outputDir"] = os.path.join(self.root, f"out-{id(response)}")

                def fixed(url, headers, timeout, response=response):
                    return fetch(url, headers, timeout) if "/rest/api/2/issue/" in url else response

                result = download.download_jira(request, fetch=fixed, env=ENV)
                self.assertEqual(result["files"], [])
                self.assertEqual(len(result["unavailable"]), 1)

    def test_preserves_earlier_attachments_and_redacts_network_errors(self):
        request, fetch = self.fixture([attachment("1", "main.log"), attachment("2", "second.log")])

        def failing(url, headers, timeout):
            if "/attachment/2/" in url:
                raise OSError("https://secret:fixture-only-token@jira.example failed")
            return fetch(url, headers, timeout)

        result = download.download_jira(request, fetch=failing, env=ENV)
        self.assertEqual(len(result["files"]), 1)
        self.assertEqual(Path(result["files"][0]["path"]).read_bytes(), b"abc")
        self.assertEqual(len(result["unavailable"]), 1)
        self.assertNotRegex(json.dumps(result), "fixture-only-token|secret:")

    def test_unexpected_attachment_errors_fail_closed(self):
        request, fetch = self.fixture([attachment("1", "main.log")])

        def broken(url, headers, timeout):
            if "/rest/api/2/issue/" in url:
                return fetch(url, headers, timeout)
            class BrokenResponse:
                status = 200
                headers = None

                def read(self, size):
                    return b"abc"

                def close(self):
                    pass
            return BrokenResponse()

        with self.assertRaises(AttributeError):
            download.download_jira(request, fetch=broken, env=ENV)

    def test_fails_closed_for_identity_metadata_and_expired_deadline(self):
        request, fetch = self.fixture()
        for value in ({"key": "OTHER-1", "fields": {"summary": "wrong"}}, {"key": "TEST-12", "fields": {"summary": "title", "attachment": {}}}):
            with self.subTest(value=value), self.assertRaises(Exception):
                download.download_jira(request, fetch=lambda *_, value=value: FakeResponse(chunks=[json.dumps(value).encode()]), env=ENV)
        with self.assertRaises(TimeoutError):
            download.download_jira(request, fetch=fetch, env=ENV, deadline=time.monotonic() - 1)
        self.assertEqual(self.calls, [])

    def test_converts_jira_adf_description_and_reports_empty_inventory(self):
        adf = {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Problem"}, {"type": "hardBreak"}, {"type": "text", "text": "details"}]}]}
        request, fetch = self.fixture([], adf)
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual(result["ticket"]["description"], "Problem\ndetails\n")
        self.assertEqual(len(result["unavailable"]), 1)
        self.assertIn("No Jira attachments", result["unavailable"][0]["reason"])

    def approve(self, request, *entries):
        request["attachments"] = [{"attachmentId": entry["id"], "filename": entry["filename"],
                                   "sizeBytes": entry["size"]} for entry in entries]

    def test_downloads_only_exact_approved_ids_in_approval_order(self):
        entries = [attachment("1", "main.log"), attachment("2", "second.log"), attachment("3", "movie.mp4")]
        request, fetch = self.fixture(entries)
        self.approve(request, entries[2], entries[0])
        result = download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual([item["attachmentId"] for item in result["files"]], ["3", "1"])
        self.assertEqual([url for url, _ in self.calls[1:]], [entries[2]["content"], entries[0]["content"]])
        self.assertEqual(result["unavailable"], [])

    def test_invalid_approval_is_rejected_before_network_or_writes(self):
        request, fetch = self.fixture()
        good = {"attachmentId": "1", "filename": "main.log", "sizeBytes": 3}
        invalid = [None, {}, [], [good] * 101, [good, good], [None]]
        invalid += [[{**good, "attachmentId": value}] for value in (True, 1, "", "../1", "a" * 129)]
        invalid += [[{**good, "filename": value}] for value in (None, "", "../main.log", "a\\b.log", "a\n.log", "a" * 161)]
        invalid += [[{**good, "sizeBytes": value}] for value in (True, -1, 1.5, "3", 2 ** 53)]
        invalid += [[{**good, "url": "https://evil.example"}], [{"attachmentId": "1"}]]
        for approved in invalid:
            with self.subTest(approved=approved), self.assertRaises(ValueError):
                download.download_jira({**request, "attachments": approved}, fetch=fetch, env=ENV)
        self.assertEqual(self.calls, [])
        self.assertFalse(Path(request["outputDir"]).exists())

    def test_approval_bounds_accept_100_and_reject_unsafe_aggregate(self):
        request, fetch = self.fixture([attachment(str(i), "main.log", 0) for i in range(100)])
        self.approve(request, *[attachment(str(i), "main.log", 0) for i in range(100)])
        download.validate_request(request)
        request["attachments"][0]["sizeBytes"] = download.MAX_SAFE_INTEGER
        request["attachments"][1]["sizeBytes"] = 1
        with self.assertRaises(ValueError):
            download.download_jira(request, fetch=fetch, env=ENV)
        self.assertEqual(self.calls, [])

    def test_reconciles_all_selected_metadata_before_any_data_request_or_write(self):
        approved = [attachment("1", "first.log"), attachment("2", "second.log")]
        inventories = [[approved[0]], [approved[0], attachment("2", "changed.log")],
                       [approved[0], attachment("2", "second.log", 4)],
                       [approved[0], attachment("2", "second.log", True)],
                       [approved[0], attachment("2", "second.log", 3.0)],
                       [*approved, approved[1]], []]
        for inventory in inventories:
            self.calls = []
            request, fetch = self.fixture(inventory)
            self.approve(request, *approved)
            events = []
            with self.subTest(inventory=inventory), self.assertRaises(download.DownloadError):
                download.download_jira(request, fetch=fetch, env=ENV, on_progress=events.append)
            self.assertEqual(len(self.calls), 1)
            self.assertFalse(Path(request["outputDir"]).exists())
            self.assertEqual(events[-1]["stage"], "incomplete")

    def test_approved_inventory_completes_despite_unrelated_description_url(self):
        entry = attachment("1", "main.log")
        description = "Documentation: https://docs.example/unrelated"
        request, fetch = self.fixture([entry], description)
        self.approve(request, entry)
        events = []
        result = download.download_jira(request, fetch=fetch, env=ENV, on_progress=events.append)
        self.assertEqual(result["unavailable"], [])
        self.assertEqual([item["attachmentId"] for item in result["files"]], ["1"])
        self.assertEqual(result["ticket"]["description"], description)
        self.assertEqual(events[-1], {"stage": "completed", "filesCompleted": 1, "totalFiles": 1,
                                      "bytesDownloaded": 3, "totalBytes": 3})
        self.assertEqual(len(self.calls), 2)
        self.assertEqual(self.calls[1][0], entry["content"])
        self.assertFalse(any("docs.example" in url for url, _ in self.calls))

    def test_multifile_progress_streams_counters_without_sensitive_metadata(self):
        entries = [attachment("1", "secret.log", 6), attachment("2", "private.mp4", 6)]
        request, fetch = self.fixture(entries, "raw secret evidence https://jira.example/?token=private")
        self.approve(request, *entries)
        events = []

        def streaming(url, headers, timeout):
            return fetch(url, headers, timeout) if "/rest/api/2/issue/" in url else FakeResponse(chunks=[b"abc", b"def"])

        with mock.patch.object(download.time, "monotonic", side_effect=range(1000)):
            result = download.download_jira(request, fetch=streaming, env=ENV, on_progress=events.append)
        self.assertEqual(len(result["files"]), 2)
        self.assertEqual(result["unavailable"], [])
        self.assertEqual(events[-1], {"stage": "completed", "filesCompleted": 2, "totalFiles": 2,
                                      "bytesDownloaded": 12, "totalBytes": 12})
        self.assertEqual(events[0]["stage"], "inventory")
        self.assertTrue(any(event["bytesDownloaded"] == 3 and event["filesCompleted"] == 0 for event in events))
        self.assertTrue(any(event["bytesDownloaded"] == 9 and event["filesCompleted"] == 1 for event in events))
        self.assertEqual([event["bytesDownloaded"] for event in events], sorted(event["bytesDownloaded"] for event in events))
        self.assertTrue(all(set(event) == set(events[-1]) for event in events))
        self.assertNotRegex(json.dumps(events), "secret|private|https|fixture-only-token|authorization|path")

    def test_progress_preserves_partial_failure_and_does_not_replay(self):
        entries = [attachment("1", "first.log"), attachment("2", "second.log", 6)]
        request, fetch = self.fixture(entries)
        self.approve(request, *entries)
        events = []
        data_requests = []

        def failing(url, headers, timeout):
            if "/rest/api/2/issue/" in url:
                return fetch(url, headers, timeout)
            data_requests.append(url)
            return FakeResponse(chunks=[b"abc"])

        result = download.download_jira(request, fetch=failing, env=ENV, on_progress=events.append)
        self.assertEqual([item["attachmentId"] for item in result["files"]], ["1"])
        self.assertEqual(data_requests, [entry["content"] for entry in entries])
        self.assertEqual(events[-1], {"stage": "incomplete", "filesCompleted": 1, "totalFiles": 2,
                                      "bytesDownloaded": 6, "totalBytes": 9})
        partials = list(Path(request["outputDir"]).glob(".partial-*"))
        self.assertEqual(len(partials), 1)
        self.assertEqual(partials[0].read_bytes(), b"abc")

    def run_skill(self, request, fetch, progress=None):
        stdin = io.TextIOWrapper(io.BytesIO(json.dumps(request).encode("utf-8")), encoding="utf-8")
        stdout, stderr = io.StringIO(), io.StringIO()
        env = dict(ENV)
        if progress is not None:
            env["JIRA_AGENT_PROGRESS"] = progress
        with mock.patch.dict(os.environ, env, clear=True), mock.patch.object(download, "_skill_fetch", side_effect=fetch), \
                mock.patch.object(sys, "stdin", stdin), mock.patch.object(sys, "stdout", stdout), \
                mock.patch.object(sys, "stderr", stderr):
            code = download.skill_main()
        return code, stdout.getvalue(), stderr.getvalue()

    def test_skill_stdout_stays_single_json_and_progress_is_explicit_stderr_only(self):
        for setting in (None, "0", "true", "1"):
            with self.subTest(setting=setting):
                self.calls = []
                request, fetch = self.fixture([attachment("1", "main.log"), attachment("2", "second.log")])
                request.update(protocol="jira-agent.skill.v1", role="download")
                request["outputDir"] += str(setting)
                code, stdout, stderr = self.run_skill(request, fetch, setting)
                self.assertEqual(code, 0)
                self.assertEqual(len(stdout.splitlines()), 1)
                self.assertEqual(set(json.loads(stdout)), {"ticket", "files", "unavailable"})
                if setting != "1":
                    self.assertEqual(stderr, "")
                    continue
                prefix = "jira-agent.progress "
                self.assertTrue(all(line.startswith(prefix) for line in stderr.splitlines()))
                events = [json.loads(line[len(prefix):]) for line in stderr.splitlines()]
                self.assertEqual(events[-1], {"stage": "completed", "filesCompleted": 2, "totalFiles": 2,
                                              "bytesDownloaded": 6, "totalBytes": 6})
                self.assertNotRegex(stderr, "https|fixture-only-token|main.log|second.log|TEST-12|path")

    def test_skill_progress_output_is_bounded_and_reserves_terminal_event(self):
        request, fetch = self.fixture()
        request.update(protocol="jira-agent.skill.v1", role="download")

        def noisy_download(request, deadline, on_progress):
            event = {"stage": "downloading", "filesCompleted": 0, "totalFiles": 1,
                     "bytesDownloaded": 0, "totalBytes": 3}
            for _ in range(4200):
                on_progress(event)
            on_progress({**event, "stage": "incomplete"})
            return {"ticket": {}, "files": [], "unavailable": []}

        with mock.patch.object(download, "download_jira", side_effect=noisy_download):
            code, stdout, stderr = self.run_skill(request, fetch, "1")
        self.assertEqual(code, 0)
        self.assertEqual(len(stderr.splitlines()), 4096)
        self.assertEqual(json.loads(stderr.splitlines()[-1][len("jira-agent.progress "):])["stage"], "incomplete")
        self.assertEqual(len(stdout.splitlines()), 1)
        self.assertEqual(self.calls, [])

    def test_approved_unsupported_format_stays_unavailable_without_fallback(self):
        entry = attachment("1", "picture.png")
        request, fetch = self.fixture([entry])
        self.approve(request, entry)
        events = []
        result = download.download_jira(request, fetch=fetch, env=ENV, on_progress=events.append)
        self.assertEqual(result["files"], [])
        self.assertEqual(result["unavailable"][0]["reason"], "Unsupported attachment format")
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(events[-1]["stage"], "incomplete")

    def test_skill_fatal_failure_keeps_generic_stderr_and_empty_stdout(self):
        request, fetch = self.fixture([attachment("1", "changed.log")])
        request.update(protocol="jira-agent.skill.v1", role="download")
        self.approve(request, attachment("1", "secret.log"))
        code, stdout, stderr = self.run_skill(request, fetch, "1")
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("Jira download Skill failed;", stderr)
        self.assertNotRegex(stderr, "secret|changed|https|fixture-only-token|TEST-12|path")
        self.assertEqual(len(self.calls), 1)

    def test_redirects_are_never_followed(self):
        self.assertIsNone(download._NoRedirect().redirect_request(None, None, 302, "Found", {}, "https://evil.example/"))

    def test_cli_failure_prints_no_details_on_stdout(self):
        result = subprocess.run([sys.executable, "-B", str(SCRIPT)], input=b'{"ticketKey":"../x"}', capture_output=True,
                                timeout=30, env={**os.environ, "JIRA_TOKEN": "fixture-only-token"})
        self.assertEqual(result.returncode, 1)
        self.assertEqual(result.stdout, b"")
        self.assertNotIn(b"fixture-only-token", result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
