"""CLI tests against the pinned engine. Pass its checkout as the sole argument."""

import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


ADAPTER = Path(__file__).resolve().with_name("anr_adapter.py")
PROTOCOL = "workflow.llm-anr.v1"
EVENT = "2025-11-02 10:00:00.000  100  100 I am_anr: [0,123,com.demo,1,Broadcast of Intent]"
WAIT = "2025-11-02 09:59:58.000  100  100 I InputDispatcher: Waiting because no window has focus"
FOCUS = "2025-11-02 09:59:59.000  100  100 I wm_focus: [com.demo]"
REPORT = "11-02 12:00:00.000  100  100 E ActivityManager: ANR in com.other"
TRACE = ('\n----- pid 123 at 2025-11-02 10:00:01.000 -----\nCmd line: com.demo\n\n'
         '"main" prio=5 tid=1 Native\n  at com.demo.Main.run(Main.java:42)\n----- end 123 -----\n')


def request(files):
    return {"protocol": PROTOCOL, "ticketKey": "LAUNCHER-123", "evidence": [
        {"id": name, "text": text, "sha256": hashlib.sha256(text.encode()).hexdigest()}
        for name, text in files.items()
    ]}


class AdapterTest(unittest.TestCase):
    def run_adapter(self, payload, *, installed=False):
        with tempfile.TemporaryDirectory(prefix="workflow-anr-test-") as directory:
            command = [sys.executable, "-I", "-B", "-X", "utf8"]
            if installed:
                home = Path(directory)
                shutil.copy2(ADAPTER, home / ADAPTER.name)
                shutil.copytree(ENGINE / "anr_evidence", home / "anr_evidence", ignore=shutil.ignore_patterns("__pycache__"))
                command += [str(home / ADAPTER.name)]
            else:
                command += [str(ADAPTER), "--engine-root", str(ENGINE)]
            return subprocess.run(command, input=payload if isinstance(payload, bytes) else json.dumps(payload).encode(),
                                  capture_output=True, cwd=directory, timeout=20)

    def incidents(self, files, *, installed=False):
        result = self.run_adapter(request(files), installed=installed)
        self.assertEqual((result.returncode, result.stderr), (0, b""))
        self.assertEqual(len(result.stdout.splitlines()), 1)
        payload = json.loads(result.stdout)
        self.assertEqual(set(payload), {"protocol", "incidents"})
        self.assertEqual(payload["protocol"], PROTOCOL)
        for incident in payload["incidents"]:
            self.assertEqual(set(incident), {"type", "events"})
            for event in incident["events"]:
                self.assertEqual(set(event), {"kind", "timestamp", "ref"})
                self.assertEqual(set(event["ref"]), {"id", "line"})
                lines = files[event["ref"]["id"]].split("\n")
                self.assertTrue(1 <= event["ref"]["line"] <= len(lines))
                if event["timestamp"] is not None:
                    self.assertIn(event["timestamp"], lines[event["ref"]["line"] - 1])
        self.assertNotIn(b"com.demo", result.stdout)
        return payload["incidents"]

    def test_installed_layout_multiple_incidents_and_original_coordinates(self):
        incidents = self.incidents({"ev-1": "\r\n" + EVENT + "\r\n", "ev-2": "skip\n\n" + WAIT + "\n" + FOCUS,
                                   "ev-3": TRACE, "ev-4": REPORT}, installed=True)
        self.assertEqual(len(incidents), 2)
        first = next(i for i in incidents if i["events"][0]["ref"]["id"] == "ev-1")
        self.assertEqual(first["type"], "broadcast_timeout")
        self.assertEqual([(e["kind"], e["ref"]["id"], e["ref"]["line"]) for e in first["events"]], [
            ("anr_reported", "ev-1", 2), ("focus_wait_started", "ev-2", 3),
            ("trace_snapshot", "ev-3", 2), ("trace_snapshot", "ev-3", 6),
        ])
        self.assertIsNone(first["events"][-1]["timestamp"])
        self.assertEqual(next(i for i in incidents if i is not first)["events"], [
            {"kind": "anr_reported", "timestamp": "11-02 12:00:00.000", "ref": {"id": "ev-4", "line": 1}},
        ])

    def test_eventlog_shards_and_multiple_anchors_in_one_file(self):
        second = EVENT.replace("10:00:00", "10:15:00")
        duplicate_logcat = "2025-11-02 10:00:01.000 ActivityManager: ANR in com.demo"
        incidents = self.incidents({"ev-1": EVENT + "\n" + second, "ev-2": FOCUS, "ev-3": duplicate_logcat})
        self.assertEqual([i["events"][0]["ref"] for i in incidents], [{"id": "ev-1", "line": n} for n in (1, 2)])
        self.assertIn({"kind": "focus_change", "timestamp": "2025-11-02 09:59:59.000",
                       "ref": {"id": "ev-2", "line": 1}}, incidents[0]["events"])
        self.assertEqual(len(incidents[1]["events"]), 1)

    def test_missing_undated_false_or_ambiguous_anchors_are_not_projected(self):
        for text in (WAIT, "ANR in com.demo", "2025-02-30 10:00:00 ActivityManager: ANR in com.demo",
                     "2025-11-02 10:00:00 OtherTag: copied am_anr: [0,123,com.demo,1,ANR]",
                     "History: " + EVENT, TRACE, EVENT + "\n" + EVENT):
            with self.subTest(text=text):
                self.assertEqual(self.incidents({"ev-1": text}), [])
        self.assertEqual(self.incidents({"ev-1": EVENT, "ev-2": EVENT}), [])

    def test_duplicate_timeline_and_unlinked_trace_are_omitted(self):
        incidents = self.incidents({"ev-1": EVENT, "ev-2": WAIT, "ev-3": WAIT,
                                    "ev-4": TRACE.replace("pid 123", "pid 999")})
        self.assertEqual([e["kind"] for e in incidents[0]["events"]], ["anr_reported"])

    def test_host_caps_and_original_iso_timestamp(self):
        anchor = EVENT.replace("2025-11-02 ", "2025-11-02T")
        context = "\n".join(WAIT + f" eventId={i}" for i in range(30))
        incidents = self.incidents({"ev-1": anchor, "ev-2": context})
        self.assertEqual(len(incidents), 1)
        self.assertEqual(len(incidents[0]["events"]), 24)
        self.assertEqual(incidents[0]["events"][0]["timestamp"], "2025-11-02T10:00:00.000")
        anchors = "\n".join(EVENT.replace("10:00:00", f"10:{i:02d}:00") for i in range(9))
        self.assertEqual(self.incidents({"ev-1": anchors}), [])

    def test_bounds_types_hashes_and_unknown_fields_fail_without_echo(self):
        valid = request({"ev-1": EVENT})
        cases = [b"\xff", b'{"protocol":1,"protocol":2}', {**valid, "engineRoot": "hidden"},
                 {**valid, "ticketKey": "LAUNCHER-0"}, {**valid, "evidence": []},
                 request({f"ev-{i}": "x" for i in range(33)}), request({"../hidden": "x"}),
                 request({"ev-1": "\u20ac" * (512 * 1024 // 3 + 1)}), request({"ev-1": "x\x00y"}),
                 {**valid, "evidence": [valid["evidence"][0]] * 2},
                 {**valid, "evidence": [{**valid["evidence"][0], "sha256": "0" * 64}]},
                 {**valid, "evidence": [{**valid["evidence"][0], "text": 42}]}]
        for payload in cases:
            result = self.run_adapter(payload)
            self.assertEqual((result.returncode, result.stdout, result.stderr.strip()),
                             (1, b"", b"Invalid ANR adapter request."))


if __name__ == "__main__":
    ENGINE = Path(sys.argv.pop(1)).resolve()
    unittest.main()
