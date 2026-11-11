import argparse
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


prepare = load("archive_prepare", ROOT / "src/prepare.py")
sys.path.insert(0, str(ROOT / "skills/proguard"))
mapping = load("mapping_adapter", ROOT / "skills/proguard/mapping_adapter.py")
decode = load("decode_adapter", ROOT / "skills/proguard/decode_adapter.py")
sys.path.insert(0, str(ROOT / "skills/bugfix-record/scripts"))
record = load("record_adapter", ROOT / "skills/bugfix-record/scripts/adapter.py")


class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.out = self.root / "out"
        self.out.mkdir()
        self.limits = {"maxFileBytes": 1024 * 1024, "maxTotalBytes": 2 * 1024 * 1024}

    def archive(self, entries):
        source = self.root / "logs.zip"
        with zipfile.ZipFile(source, "w") as archive:
            for name, body in entries:
                archive.writestr(name, body)
        return {"outputDir": str(self.out), "artifacts": [{"path": str(source), "kind": "log"}], "limits": self.limits}

    def test_archive_keeps_raw_and_extracts_text_with_provenance(self):
        request = self.archive([("logs/main.log", "FATAL EXCEPTION: main\n")])
        before = Path(request["artifacts"][0]["path"]).read_bytes()
        result = prepare.prepare(request)
        self.assertEqual(len(result["files"]), 1)
        self.assertEqual(Path(result["files"][0]["path"]).read_text(), "FATAL EXCEPTION: main\n")
        self.assertEqual(result["files"][0]["originalPath"], request["artifacts"][0]["path"])
        self.assertEqual(Path(request["artifacts"][0]["path"]).read_bytes(), before)

    def test_archive_rejects_traversal_nested_and_budget(self):
        for name, body in [("../escape.log", "bad"), ("nested.zip", "bad"), ("large.log", "x" * 20)]:
            with self.subTest(name=name):
                request = self.archive([(name, body)])
                request["limits"] = {"maxFileBytes": 10, "maxTotalBytes": 10}
                with self.assertRaises(ValueError):
                    prepare.prepare(request)
        self.assertFalse((self.root / "escape.log").exists())

    def test_proguard_exact_manifest_and_line_provenance(self):
        original = self.root / "mapping.txt"
        original.write_text("com.example.Crash -> a:\n    1:1:void fail():42:42 -> a\n", encoding="utf-8")
        identity = {"packageName": "com.example", "versionName": "1", "versionCode": "1", "buildId": "build-1"}
        manifest = self.root / "manifest.json"
        manifest.write_text(json.dumps({"builds": [{**identity, "path": "mapping.txt", "sha256": hashlib.sha256(original.read_bytes()).hexdigest(), "provenance": "CI build-1 verified artifact"}]}))
        build = {**identity, "logPaths": []}
        result = mapping.mapping({"build": build, "outputDir": str(self.out), "proguard": {"manifest": str(manifest)}, "limits": self.limits})
        raw = self.root / "crash.log"
        raw.write_text("FATAL EXCEPTION: main\n    at a.a(SourceFile:1)\n", encoding="utf-8")
        build["logPaths"] = [str(raw)]
        derived = self.root / "derived"
        derived.mkdir()
        output = decode.decode({"build": build, "mapping": result, "outputDir": str(derived)})["logs"][0]
        self.assertIn("com.example.Crash.fail", Path(output["path"]).read_text())
        self.assertEqual(output["lineMap"][1]["originalStart"], 2)
        self.assertEqual(raw.read_text(), "FATAL EXCEPTION: main\n    at a.a(SourceFile:1)\n")
        build["buildId"] = "other"
        with self.assertRaises(ValueError):
            mapping.mapping({"build": build, "outputDir": str(self.out), "proguard": {"manifest": str(manifest)}, "limits": self.limits})

    def test_record_exact_duplicate_and_conflict(self):
        request = {"source": {"root": str(self.root)}, "ticketKey": "TEST-1", "commitSha": "a" * 40, "ticket": {"title": "Crash"}, "repair": {"rootCause": "Race", "summary": "Guard", "tests": ["Reopen"]}}
        first = record.save_record(request)
        self.assertEqual(first["status"], "completed")
        before = Path(first["bugfixFile"]).read_bytes()
        self.assertEqual(record.save_record(request)["status"], "duplicate")
        request["commitSha"] = "b" * 40
        with self.assertRaises(ValueError):
            record.save_record(request)
        self.assertEqual(Path(first["bugfixFile"]).read_bytes(), before)


if __name__ == "__main__":
    unittest.main(verbosity=2)
