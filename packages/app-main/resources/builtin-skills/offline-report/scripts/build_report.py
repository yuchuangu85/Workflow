import json
from pathlib import Path
import sys


def main():
    envelope = json.load(sys.stdin)
    title = envelope["input"]["title"]
    package = Path(__file__).resolve().parents[1]
    guidance = (package / "references" / "report-guide.txt").read_text(encoding="utf-8").strip()
    template = (package / "assets" / "report-template.md").read_text(encoding="utf-8")
    report = template.replace("{{title}}", title).replace("{{guidance}}", guidance)
    artifacts = Path(envelope["context"]["artifactDirectory"])
    artifacts.mkdir(exist_ok=True)
    (artifacts / "report.md").write_text(report, encoding="utf-8")
    print(json.dumps({
        "ok": True,
        "result": {"title": title, "guidance": guidance},
        "artifacts": ["report.md"],
    }))


if __name__ == "__main__":
    main()
