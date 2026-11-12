import copy
import io
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


comment = load("comment_adapter", ROOT / "skills/jira-bugfix/scripts/comment_adapter.py")
release = load("transition_adapter", ROOT / "skills/jira-ready-to-release/scripts/transition_adapter.py")
commit = load("commit_adapter", ROOT / "skills/git-commit/scripts/commit.py")
STEPS = ["Opened", "Resolve", "Verified_SW", "READY TO RELEASE"]


class CommentAdapterTests(unittest.TestCase):
    request = {"ticketKey": "TEST-1", "repair": {"rootCause": "race", "summary": "guard", "tests": ["regression"]},
               "testReport": "Local checks passed; device untested", "commitSha": "a" * 40, "commentServer": "https://jira.example"}

    def test_requires_readback_and_keeps_credentials_out_of_receipt(self):
        calls, posted = [], {}

        def fetch(url, method, headers, body, timeout):
            calls.append((url, method))
            if method == "POST":
                posted["body"] = json.loads(body)["body"]
                return 201, b'{"id":"42"}'
            return 200, json.dumps({"id": "42", "body": posted["body"]}).encode()

        result = comment.add_comment(self.request, fetch=fetch, env={"JIRA_TOKEN": "secret"})
        self.assertEqual(result["commentId"], "42")
        self.assertEqual(len(calls), 2)
        self.assertNotIn("secret", json.dumps(result))
        self.assertIn("the comment add by ai", posted["body"])
        self.assertIn("a" * 40, posted["body"])

    def test_rejects_missing_id_mismatched_readback_and_insecure_server(self):
        with self.assertRaisesRegex(comment.CommentError, "真实 ID"):
            comment.add_comment(self.request, fetch=lambda *a: (201, b'{"id":"?"}'), env={"JIRA_TOKEN": "secret"})

        def wrong_body(url, method, headers, body, timeout):
            return (201, b'{"id":"7"}') if method == "POST" else (200, b'{"id":"7","body":"edited"}')

        with self.assertRaisesRegex(comment.CommentError, "readback"):
            comment.add_comment(self.request, fetch=wrong_body, env={"JIRA_TOKEN": "secret"})
        with self.assertRaisesRegex(comment.CommentError, "HTTPS"):
            comment.add_comment({**self.request, "commentServer": "http://jira.example"}, fetch=wrong_body, env={"JIRA_TOKEN": "secret"})
        with self.assertRaisesRegex(comment.CommentError, "JIRA_TOKEN"):
            comment.add_comment(self.request, fetch=wrong_body, env={})

    def test_json_stdin_entrypoint_preserves_utf8_comment_text(self):
        request = {**self.request,
                   "repair": {"rootCause": "平板 Hotseat 预测槽位刷新异常",
                              "summary": "同步当前可见容量并刷新推荐图标",
                              "tests": ["拖拽 Files 后检查推荐补位"]},
                   "testReport": "真实设备复测通过"}
        parsed = comment.read_request(io.BytesIO(
            json.dumps(request, ensure_ascii=False).encode("utf-8")
        ))
        body = comment.comment_body(parsed)
        self.assertIn("平板 Hotseat 预测槽位刷新异常", body)
        self.assertIn("真实设备复测通过", body)

    def test_update_preserves_comment_id_and_uses_put(self):
        calls = []
        request = {**self.request, "commentId": "42", "operation": "update",
                   "repair": {"rootCause": "中文根因", "summary": "中文方案", "tests": ["中文测试"]}}

        def fetch(url, method, headers, body, timeout):
            calls.append((url, method, headers, body))
            if method == "PUT":
                return 200, b""
            return 200, json.dumps({"id": "42", "body": json.loads(calls[0][3])["body"]}, ensure_ascii=False).encode("utf-8")

        result = comment.update_comment(request, fetch=fetch, env={"JIRA_TOKEN": "secret"})
        self.assertEqual(result["commentId"], "42")
        self.assertEqual([call[1] for call in calls], ["PUT", "GET"])
        self.assertIn("中文根因", json.loads(calls[0][3])["body"])
        self.assertEqual(calls[0][2]["content-type"], "application/json; charset=utf-8")


class ReleaseAdapterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.commit_sha = "a" * 40
        self.record = self.root / "record.md"
        self.record.write_text(f"| date | [LAUNCHER-1](https://jira.example/browse/LAUNCHER-1) | | {self.commit_sha} | crash | race | guard | test |\n", encoding="utf-8")

    def request(self, **changes):
        base = {"ticketKey": "LAUNCHER-1", "runDir": str(self.root), "commandId": "fixture", "commitSha": self.commit_sha,
                "source": {"root": str(self.root)}, "repair": {"rootCause": "race", "summary": "guard", "tests": ["reopen"]},
                "comment": {"commentId": "42"}, "record": {"bugfixFile": str(self.record)}, "server": "https://jira.example",
                "release": {"deliveryVerified": True, "fields": {"customfield_21510": "No unrelated impact"}}}
        base.update(changes)
        return base

    def fake_jira(self, issue_type, fail_label=False):
        issue = {"id": "100", "key": "LAUNCHER-1", "fields": {"issuetype": {"name": issue_type}, "assignee": {"name": "original"},
                                                             "status": {"name": "Assigned"}, "labels": [], "customfield_11531": {"value": "NO"}}}
        transitions = []

        def fetch(url, method, headers, body, timeout):
            suffix = url.split("/issue/LAUNCHER-1", 1)[1]
            if suffix.startswith("/comment/"):
                return 200, json.dumps({"body": f"{self.commit_sha}\nthe comment add by ai"}).encode()
            if suffix.startswith("/transitions?"):
                return 200, json.dumps({"transitions": [{"id": str(i), "to": {"name": name}, "fields": {}} for i, name in enumerate(STEPS)]}).encode()
            if method == "POST":
                target = STEPS[int(json.loads(body)["transition"]["id"])]
                transitions.append(target)
                issue["fields"]["status"]["name"] = target
                issue["fields"]["assignee"] = {"name": "changed-by-workflow"}
                return 204, b""
            if method == "PUT":
                payload = json.loads(body)
                if payload.get("update"):
                    if fail_label:
                        return 500, b""
                    issue["fields"]["labels"].append("Launcher")
                issue["fields"].update(payload.get("fields") or {})
                return 204, b""
            return 200, json.dumps(copy.deepcopy(issue)).encode()

        return issue, transitions, fetch

    def test_ordinary_and_new_defect_workflows_restore_assignee(self):
        for issue_type, expected in (("Defect", ["Opened", "Resolve", "Verified_SW"]), ("Defect_new", ["READY TO RELEASE"])):
            with self.subTest(issue_type=issue_type):
                issue, transitions, fetch = self.fake_jira(issue_type)
                result = release.release_issue(self.request(commandId=issue_type), fetch=fetch, env={"JIRA_TOKEN": "fixture"})
                self.assertEqual(result["status"], "completed")
                self.assertEqual(result["receiptId"], "100")
                self.assertEqual(transitions, expected)
                self.assertEqual(issue["fields"]["assignee"]["name"], "original")
                self.assertIn("Launcher", issue["fields"]["labels"])
                journal = json.loads((self.root / f"release-{issue_type}.json").read_text(encoding="utf-8"))
                self.assertTrue(all(step["status"] == "completed" for step in journal["steps"]))

    def test_partial_failure_reports_unknown_restores_assignee_and_blocks_replay(self):
        issue, _, fetch = self.fake_jira("Defect_new", fail_label=True)
        result = release.release_issue(self.request(), fetch=fetch, env={"JIRA_TOKEN": "fixture"})
        self.assertEqual(result["status"], "unknown")
        self.assertEqual(issue["fields"]["assignee"]["name"], "original")
        journal = json.loads((self.root / "release-fixture.json").read_text(encoding="utf-8"))
        self.assertIn("unknown", [step["status"] for step in journal["steps"]])
        with self.assertRaisesRegex(release.ReleaseError, "禁止重放"):
            release.release_issue(self.request(), fetch=fetch, env={"JIRA_TOKEN": "fixture"})

    def test_prerequisites_are_checked_before_any_write(self):
        calls = []

        def fetch(*args):
            calls.append(args)
            return 500, b""

        with self.assertRaisesRegex(release.ReleaseError, "deliveryVerified"):
            release.release_issue({"ticketKey": "TEST-1"}, fetch=fetch, env={"JIRA_TOKEN": "x"})
        with self.assertRaisesRegex(release.ReleaseError, "Jira 单号"):
            release.release_issue(self.request(ticketKey="SOC-1", testIssue=None), fetch=fetch, env={"JIRA_TOKEN": "x"})
        self.assertEqual(calls, [])

    def test_placeholder_fields_block_before_transition(self):
        issue, transitions, fetch = self.fake_jira("Defect_new")
        with self.assertRaisesRegex(release.ReleaseError, "占位"):
            release.release_issue(self.request(release={"deliveryVerified": True, "fields": {}}), fetch=fetch, env={"JIRA_TOKEN": "x"})
        self.assertEqual(transitions, [])
        self.assertFalse((self.root / "release-fixture.json").exists())

    def test_allowed_values_and_cascade_children_are_validated(self):
        meta = {"components": {"required": True, "allowedValues": [{"id": "1", "children": [{"id": "2"}]}]}}
        release.validate_fields({"components": [{"id": "1", "child": {"id": "2"}}]}, meta)
        for fields in ({}, {"components": [{"id": "9"}]}, {"components": [{"id": "1", "child": {"id": "9"}}]}):
            with self.subTest(fields=fields), self.assertRaises(release.ReleaseError):
                release.validate_fields(fields, meta)


class CommitAdapterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.repo = Path(self.temp.name, "repo")
        self.repo.mkdir()
        for args in (["init", "-q"], ["config", "user.name", "Fixture"], ["config", "user.email", "fixture@example.invalid"]):
            subprocess.run(["git", *args], cwd=self.repo, check=True)
        (self.repo / "value.py").write_text("value = 1\n")
        subprocess.run(["git", "add", "value.py"], cwd=self.repo, check=True)
        subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture"], cwd=self.repo, check=True)
        self.base = subprocess.run(["git", "rev-parse", "HEAD"], cwd=self.repo, capture_output=True, text=True, check=True).stdout.strip()

    def request(self, paths):
        return {"source": {"worktree": str(self.repo), "baseCommit": self.base}, "paths": paths,
                "bugfix": {"commitMessage": "fix: guard value"}, "runDir": self.temp.name}

    def test_commits_only_authorized_code_with_trailer(self):
        (self.repo / "value.py").write_text("value = 2\n")
        result = commit.commit_code(self.request(["value.py"]))
        self.assertEqual(result["files"], ["value.py"])
        message = subprocess.run(["git", "log", "-1", "--format=%B"], cwd=self.repo, capture_output=True, text=True, check=True).stdout
        self.assertIn("Co-Authored-By: Claude <noreply@anthropic.com>", message)
        self.assertEqual(subprocess.run(["git", "rev-parse", "HEAD^"], cwd=self.repo, capture_output=True, text=True, check=True).stdout.strip(), self.base)

    def test_rejects_unauthorized_changes_documents_and_traversal(self):
        (self.repo / "value.py").write_text("value = 2\n")
        (self.repo / "notes.txt").write_text("user work\n")
        with self.assertRaisesRegex(commit.CommitError, "未授权"):
            commit.commit_code(self.request(["value.py"]))
        for paths in (["doc/bugfix/record.md"], ["local.properties"], ["../escape.py"], [".git/config"], []):
            with self.subTest(paths=paths), self.assertRaises(commit.CommitError):
                commit.commit_code(self.request(paths))
        self.assertEqual(subprocess.run(["git", "rev-parse", "HEAD"], cwd=self.repo, capture_output=True, text=True, check=True).stdout.strip(), self.base)


if __name__ == "__main__":
    unittest.main(verbosity=2)
