import base64
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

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
