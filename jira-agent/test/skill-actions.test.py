import argparse
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock


AGENT_ROOT = Path(__file__).resolve().parents[1]
RELEASE_SCRIPT = Path(os.environ.get(
    "JIRA_RELEASE_TEST_SCRIPT",
    AGENT_ROOT / "skills/jira-ready-to-release/scripts/jira_actions.py",
))
BUGFIX_SCRIPT = Path(os.environ.get(
    "JIRA_BUGFIX_TEST_SCRIPT",
    AGENT_ROOT / "skills/jira-bugfix/scripts/bugfix_actions.py",
))
RECORD_SCRIPT = Path(os.environ.get(
    "JIRA_RECORD_TEST_SCRIPT",
    AGENT_ROOT / "skills/bugfix-record/scripts/bugfix_records.py",
))


def load_script(name, filename):
    spec = importlib.util.spec_from_file_location(name, filename)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


release = load_script("release_actions", RELEASE_SCRIPT)
bugfix = load_script("bugfix_actions", BUGFIX_SCRIPT)
records = load_script("record_actions", RECORD_SCRIPT)


class FixtureTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.contexts = contextlib.ExitStack()
        self.addCleanup(self.contexts.close)
        self.contexts.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.contexts.enter_context(contextlib.redirect_stderr(io.StringIO()))
        self.contexts.enter_context(mock.patch("urllib.request.urlopen", side_effect=AssertionError("Network is forbidden in offline tests")))

    def record(self, key="TEST-12"):
        return {
            "defect_id": key,
            "test_issue": "LAUNCHER-12",
            "commit": "abc1234",
            "description": "中文描述 | 保留证据",
            "root_cause": "根因\n第二行",
            "solution": "修复方案",
            "test_suggestion": "实际回归步骤",
        }


class CommentTests(FixtureTest):
    def test_signature_and_basic_auth_are_preserved_in_both_packages(self):
        for module in (bugfix, release):
            with self.subTest(module=module.__name__):
                signature = module.AI_COMMENT_SIGNATURE
                self.assertEqual(module.ensure_ai_signature("正文"), "正文\n" + signature)
                self.assertEqual(module.ensure_ai_signature("正文\n" + signature), "正文\n" + signature)
                client = module.JiraClient("https://jira.example/", "fixture-user", "fixture-token")
                self.assertTrue(client.auth_header.startswith("Basic "))
                with mock.patch.object(client, "_request", return_value=(201, '{"id":"1"}')) as request:
                    client.add_comment("TEST-12", "正文")
                    request.assert_called_once_with("POST", "/rest/api/2/issue/TEST-12/comment", {"body": "正文\n" + signature})

    def test_comment_file_and_multiple_targets(self):
        comment = self.root / "comment.txt"
        comment.write_text("中文评论", encoding="utf-8")
        for module in (bugfix, release):
            with self.subTest(module=module.__name__):
                client = mock.Mock()
                client.add_comment.return_value = (201, '{"id":"123"}')
                args = module.build_parser().parse_args(["-u", "fixture-user", "-t", "fixture-token", "add-comment", "TEST-12,TEST-13", "--from-file", str(comment)])
                with mock.patch.object(module, "JiraClient", return_value=client):
                    self.assertEqual(args.func(args), 0)
                self.assertEqual(client.add_comment.call_args_list, [mock.call("TEST-12", "中文评论"), mock.call("TEST-13", "中文评论")])

    def test_comment_dry_run_never_sends_and_missing_credentials_fail(self):
        for module in (bugfix, release):
            with self.subTest(module=module.__name__):
                client = mock.Mock()
                parser = module.build_parser()
                args = parser.parse_args(["-u", "fixture-user", "-t", "fixture-token", "add-comment", "TEST-12", "-m", "正文", "--dry-run"])
                with mock.patch.object(module, "JiraClient", return_value=client):
                    self.assertEqual(args.func(args), 0)
                client.add_comment.assert_not_called()
                args = parser.parse_args(["add-comment", "TEST-12", "-m", "正文"])
                with mock.patch.object(module, "JiraClient") as constructor, self.assertRaises(RuntimeError):
                    args.func(args)
                constructor.assert_not_called()

    def test_comment_failure_is_not_reported_as_success(self):
        for module in (bugfix, release):
            with self.subTest(module=module.__name__):
                client = mock.Mock()
                client.add_comment.return_value = (403, "forbidden")
                args = module.build_parser().parse_args(["-u", "fixture-user", "-t", "fixture-token", "add-comment", "TEST-12", "-m", "正文"])
                with mock.patch.object(module, "JiraClient", return_value=client):
                    self.assertEqual(args.func(args), 1)


class RecordTests(FixtureTest):
    def test_path_precedence_username_and_legacy_fallback(self):
        properties = self.root / "local.properties"
        properties.write_text("remote.sign.username=first.last\n", encoding="utf-8")
        for module in (records, release):
            with self.subTest(module=module.__name__):
                args = argparse.Namespace(cwd=str(self.root), bugfix_file=None, bugfix_user=None)
                self.assertEqual(module.resolve_bugfix_md_path(args), str(self.root / "doc/bugfix/bugfix_firstlast.md"))
                args.bugfix_user = "other.user"
                self.assertEqual(module.resolve_bugfix_md_path(args), str(self.root / "doc/bugfix/bugfix_otheruser.md"))
                args.bugfix_file = str(self.root / "explicit.md")
                self.assertEqual(module.resolve_bugfix_md_path(args), args.bugfix_file)
        properties.unlink()
        for module in (records, release):
            args = argparse.Namespace(cwd=str(self.root), bugfix_file=None, bugfix_user=None)
            self.assertEqual(module.resolve_bugfix_md_path(args), str(self.root / "doc/bugfix.md"))

    def test_record_and_release_packages_write_compatible_records_and_deduplicate(self):
        paths = []
        for module in (records, release):
            record_file = self.root / module.__name__ / "record.md"
            paths.append(record_file)
            self.assertTrue(module.append_to_bugfix_md(str(record_file), self.record())[0])
            before = record_file.read_bytes()
            self.assertFalse(module.append_to_bugfix_md(str(record_file), self.record())[0])
            self.assertEqual(record_file.read_bytes(), before)
            self.assertIn("中文描述 \\| 保留证据", record_file.read_text(encoding="utf-8"))
            self.assertIn("根因<br>第二行", record_file.read_text(encoding="utf-8"))
        self.assertEqual(records.find_bugfix_row(str(paths[0]), "TEST-12")[1], release.find_bugfix_row(str(paths[1]), "TEST-12")[1])

    def test_append_preserves_existing_utf8_history_and_rejects_corrupt_text(self):
        for module in (records, release):
            with self.subTest(module=module.__name__):
                record_file = self.root / (module.__name__ + ".md")
                self.assertTrue(module.append_to_bugfix_md(str(record_file), self.record("TEST-10"))[0])
                before = record_file.read_bytes()
                self.assertTrue(module.append_to_bugfix_md(str(record_file), self.record("TEST-12"))[0])
                self.assertTrue(record_file.read_bytes().startswith(before))
                record_file.write_text("既有\ufffd损坏记录", encoding="utf-8")
                before = record_file.read_bytes()
                self.assertFalse(module.append_to_bugfix_md(str(record_file), self.record())[0])
                self.assertEqual(record_file.read_bytes(), before)

    def test_local_read_has_same_json_and_exit_status_without_jira(self):
        record_file = self.root / "record.md"
        records.append_to_bugfix_md(str(record_file), self.record())
        outputs = []
        for module in (records, release):
            with self.subTest(module=module.__name__):
                args = module.build_parser().parse_args(["bugfix-get", "test-12", "--bugfix-file", str(record_file)])
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    self.assertEqual(args.func(args), 0)
                result = json.loads(output.getvalue())
                self.assertTrue(result["found"])
                self.assertEqual(result["record"]["修复commit"], "abc1234")
                outputs.append(result)
                args.defect_id = "TEST-99"
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(args.func(args), 3)
        self.assertEqual(outputs[0], outputs[1])


class RecordCommandTests(FixtureTest):
    def arguments(self, value, *extra):
        source = self.root / "record.json"
        source.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
        return records.build_parser().parse_args(["append", "--from-file", str(source), "--cwd", str(self.root), *extra])

    def test_append_cli_saves_and_duplicate_is_idempotent(self):
        args = self.arguments(self.record(), "--bugfix-user", "fixture.user")
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(args.func(args), 0)
        saved = json.loads(output.getvalue())
        self.assertTrue(saved["saved"])
        destination = Path(saved["bugfix_file"])
        self.assertEqual(destination, self.root / "doc/bugfix/bugfix_fixtureuser.md")
        before = destination.read_bytes()
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(args.func(args), 0)
        self.assertTrue(json.loads(output.getvalue())["duplicate"])
        self.assertEqual(destination.read_bytes(), before)

    def test_dry_run_does_not_create_record_directory(self):
        args = self.arguments(self.record(), "--dry-run")
        self.assertEqual(args.func(args), 0)
        self.assertFalse((self.root / "doc").exists())

    def test_history_bytes_and_literal_escapes_are_not_rewritten(self):
        destination = self.root / "history.md"
        original = b"# history\\n stays literal\r\n\r\n"
        destination.write_bytes(original)
        self.assertTrue(records.append_to_bugfix_md(str(destination), self.record())[0])
        self.assertTrue(destination.read_bytes().startswith(original))

    def test_deduplication_does_not_confuse_issue_prefixes(self):
        destination = self.root / "record.md"
        self.assertTrue(records.append_to_bugfix_md(str(destination), self.record("TEST-120"))[0])
        self.assertTrue(records.append_to_bugfix_md(str(destination), self.record("TEST-12"))[0])
        self.assertEqual(records.find_bugfix_row(str(destination), "TEST-12")[1][1], "[TEST-12](https://jira.tcl.com/browse/TEST-12)")

    def test_launcher_test_issue_is_empty_and_incomplete_fields_stay_empty(self):
        normalized = records.normalize_record({"defect_id": "launcher-12", "test_issue": "LAUNCHER-99"})
        self.assertEqual(normalized["test_issue"], "")
        self.assertEqual(normalized["commit"], "")
        self.assertEqual(normalized["root_cause"], "")

    def test_unrecognized_data_and_invalid_usernames_are_rejected(self):
        for value in [[], {"defect_id": "TEST-12", "token": "not-allowed"}, {"defect_id": "TEST-12", "solution": 7}, {"defect_id": "../invalid"}]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                records.normalize_record(value)
        for username in ["../other", "..", "other\\user"]:
            with self.subTest(username=username), self.assertRaises(ValueError):
                records.username_to_bugfix_filename(username)


class ReleaseTests(FixtureTest):
    def test_presets_load_next_to_release_script_and_strip_metadata(self):
        presets = release.load_presets()
        self.assertEqual(set(presets), {"accept", "resolve", "verified_sw", "ready_to_release"})
        self.assertNotIn("_label", presets["ready_to_release"]["fields"]["components"][0])
        self.assertNotIn("_comment", presets["ready_to_release"])

    def test_val_refuse_fields_are_omitted_unless_explicitly_yes(self):
        for value, include in [("NO", False), ("YES", True)]:
            with self.subTest(value=value):
                client = mock.Mock()
                client.get_transitions.return_value = [{"id": "101", "to": {"name": "READY TO RELEASE"}, "fields": {}}]
                client.get_issue.return_value = {"fields": {"customfield_11531": {"value": value}}}
                client.get_editmeta.return_value = {}
                fields = {key: "fixture" for key in release.VAL_REFUSE_DETAIL_FIELD_IDS}
                ok, payload = release.do_transition_with_autofill(client, "TEST-12", "Ready to Release", fields, True)
                self.assertTrue(ok)
                decoded = json.loads(payload)
                for key in fields:
                    self.assertEqual(key in decoded["fields"], include)
                client.do_transition.assert_not_called()

    def test_transition_restores_assignee_on_success_failure_and_exception(self):
        for outcome in [(True, "accepted"), (False, "rejected"), RuntimeError("lost response")]:
            with self.subTest(outcome=outcome):
                client = mock.Mock()
                args = release.build_parser().parse_args(["-u", "fixture-user", "-t", "fixture-token", "transition", "TEST-12", "--to", "Ready to Release", "--preset", "ready_to_release"])
                snapshot = {"payload": {"name": "original-user"}, "display": "Original user"}
                with mock.patch.object(release, "JiraClient", return_value=client), mock.patch.object(release, "capture_current_assignee", return_value=snapshot), mock.patch.object(release, "restore_current_assignee", return_value=True) as restore, mock.patch.object(release, "do_transition_with_autofill") as operation, mock.patch.object(release, "maybe_add_transition_label") as label, mock.patch.object(release, "maybe_append_bugfix_md") as append:
                    if isinstance(outcome, Exception):
                        operation.side_effect = outcome
                        with self.assertRaisesRegex(RuntimeError, "lost response"):
                            args.func(args)
                    else:
                        operation.return_value = outcome
                        self.assertEqual(args.func(args), 0 if outcome[0] else 1)
                    restore.assert_called_once_with(client, "TEST-12", snapshot, False)
                    if isinstance(outcome, tuple) and outcome[0]:
                        label.assert_called_once()
                        append.assert_called_once()
                    else:
                        label.assert_not_called()
                        append.assert_not_called()

    def test_assignee_restore_failure_blocks_success(self):
        args = release.build_parser().parse_args(["-u", "fixture-user", "-t", "fixture-token", "transition", "TEST-12", "--to", "Ready to Release"])
        with mock.patch.object(release, "JiraClient"), mock.patch.object(release, "capture_current_assignee", return_value=None), mock.patch.object(release, "restore_current_assignee", return_value=False), mock.patch.object(release, "do_transition_with_autofill", return_value=(True, "accepted")), mock.patch.object(release, "maybe_add_transition_label"), mock.patch.object(release, "maybe_append_bugfix_md"):
            with self.assertRaisesRegex(RuntimeError, "assignee restore failed"):
                args.func(args)

    def test_chain_stops_on_failed_step_and_restores_assignee(self):
        args = release.build_parser().parse_args(["-u", "fixture-user", "-t", "fixture-token", "chain", "TEST-12", "--steps", "Opened,Resolve,Verified_SW"])
        client = mock.Mock()
        with mock.patch.object(release, "JiraClient", return_value=client), mock.patch.object(release, "capture_current_assignee", return_value=None), mock.patch.object(release, "restore_current_assignee", return_value=True) as restore, mock.patch.object(release, "do_transition_with_autofill", side_effect=[(True, "accepted"), (False, "rejected")]) as operation, mock.patch.object(release, "maybe_add_transition_label") as label, mock.patch.object(release, "maybe_append_bugfix_md") as append:
            self.assertEqual(args.func(args), 1)
            self.assertEqual([call.args[2] for call in operation.call_args_list], ["Opened", "Resolve"])
            restore.assert_called_once_with(client, "TEST-12", None, False)
            label.assert_not_called()
            append.assert_not_called()

    def test_field_write_and_test_issue_backfill_remain_release_owned(self):
        client = mock.Mock()
        client.update_issue.return_value = (204, "")
        args = release.build_parser().parse_args(["-u", "fixture-user", "-t", "fixture-token", "update-fields", "TEST-12", "--field", 'customfield_17854={"id":"30867"}'])
        with mock.patch.object(release, "JiraClient", return_value=client):
            self.assertEqual(args.func(args), 0)
        client.update_issue.assert_called_once_with("TEST-12", {"customfield_17854": {"id": "30867"}})
        record_file = self.root / "record.md"
        records.append_to_bugfix_md(str(record_file), self.record())
        args = release.build_parser().parse_args(["bugfix-set-testissue", "TEST-12", "LAUNCHER-99", "--bugfix-file", str(record_file)])
        self.assertEqual(args.func(args), 0)
        self.assertIn("[LAUNCHER-99](https://jira.tcl.com/browse/LAUNCHER-99)", record_file.read_text(encoding="utf-8"))
        self.assertEqual(records.find_bugfix_row(str(record_file), "TEST-12")[1][3], "abc1234")


class PackageIsolationTests(FixtureTest):
    def test_bugfix_has_no_transition_commands_or_implementations(self):
        self.assertFalse((BUGFIX_SCRIPT.parent / "jira_actions.py").exists())
        self.assertFalse((BUGFIX_SCRIPT.parent / "presets.json").exists())
        for name in ["cmd_transition", "cmd_chain", "cmd_update_fields", "cmd_submit_resolve", "cmd_bugfix_set_testissue", "load_presets", "restore_current_assignee"]:
            self.assertFalse(hasattr(bugfix, name), name)
        for name in ["append_to_bugfix_md", "find_bugfix_row", "resolve_bugfix_md_path", "resolve_username_from_properties", "cmd_bugfix_get", "BUGFIX_DEFAULT_FILE", "BUGFIX_COLUMNS"]:
            self.assertFalse(hasattr(bugfix, name), name)
        for name in ["do_transition", "get_transitions", "get_editmeta", "get_issue", "get_issuetype", "update_issue", "add_label"]:
            self.assertFalse(hasattr(bugfix.JiraClient, name), name)
        for command in ["transition", "chain", "update-fields", "submit-resolve", "bugfix-set-testissue", "get-issuetype", "bugfix-get", "append", "get"]:
            with self.subTest(command=command), self.assertRaises(SystemExit) as error:
                bugfix.build_parser().parse_args([command, "TEST-12"])
            self.assertEqual(error.exception.code, 2)

    def test_each_package_can_be_copied_and_run_without_the_other(self):
        for package, filename in [("jira-bugfix", "bugfix_actions.py"), ("jira-ready-to-release", "jira_actions.py"), ("bugfix-record", "bugfix_records.py")]:
            with self.subTest(package=package):
                sandbox = self.root / package
                destination = sandbox / "standalone"
                shutil.copytree(AGENT_ROOT / "skills" / package, destination, ignore=shutil.ignore_patterns(".DS_Store", "__pycache__"))
                script = destination / "scripts" / filename
                result = subprocess.run([sys.executable, "-I", "-B", str(script), "--help"], cwd=sandbox, capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("append" if package == "bugfix-record" else "add-comment", result.stdout)
                if package == "jira-ready-to-release":
                    probe = f"import runpy; m=runpy.run_path({str(script)!r}); assert 'ready_to_release' in m['load_presets']()"
                    result = subprocess.run([sys.executable, "-I", "-B", "-c", probe], cwd=sandbox, capture_output=True, text=True, timeout=10)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn("transition", subprocess.run([sys.executable, "-I", "-B", str(script), "--help"], capture_output=True, text=True, timeout=10).stdout)
                else:
                    self.assertNotIn("transition", result.stdout)

    def test_record_package_has_no_network_git_or_comment_interfaces(self):
        for name in ["JiraClient", "urllib", "subprocess", "cmd_add_comment", "cmd_transition"]:
            self.assertFalse(hasattr(records, name), name)


if __name__ == "__main__":
    unittest.main(verbosity=2)
