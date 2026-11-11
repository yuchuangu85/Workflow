#!/usr/bin/env python3
"""Single-JSON adapter for the local bugfix-record skill."""
import argparse
import json
import os
from pathlib import Path
import sys

from bugfix_records import append_to_bugfix_md, find_bugfix_row, md_cell, normalize_record, resolve_bugfix_md_path


def save_record(request):
    root = Path(request["source"]["root"]).resolve(strict=True)
    options = request.get("recordOptions", {})
    args = argparse.Namespace(cwd=str(root), bugfix_file=options.get("file"), bugfix_user=options.get("user"))
    destination = Path(resolve_bugfix_md_path(args))
    if not destination.is_absolute():
        destination = root / destination
    cursor = destination
    while cursor != cursor.parent:
        if cursor.is_symlink():
            raise ValueError("record path contains a symlink")
        cursor = cursor.parent
    record = normalize_record({
        "defect_id": request["ticketKey"], "test_issue": request.get("testIssue", ""),
        "commit": request["commitSha"], "description": request["ticket"]["title"],
        "root_cause": request["repair"]["rootCause"], "solution": request["repair"]["summary"],
        "test_suggestion": "; ".join(request["repair"]["tests"]),
    })
    destination.parent.mkdir(parents=True, exist_ok=True)
    lock = Path(str(destination) + ".lock")
    fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    try:
        found = find_bugfix_row(str(destination), record["defect_id"])
        if found:
            expected = [md_cell(record[key]) for key in ("test_issue", "commit", "description", "root_cause", "solution", "test_suggestion")]
            # Parse both through the same Markdown decoder so escaping is compared semantically.
            from bugfix_records import split_md_row
            expected = split_md_row("| " + " | ".join(expected) + " |")
            if found[1][2:] != expected:
                raise ValueError("existing defect record conflicts with this repair; preserved")
            status = "duplicate"
        else:
            saved, _ = append_to_bugfix_md(str(destination), record)
            if not saved:
                raise ValueError("record was not saved")
            status = "completed"
        return {"status": status, "bugfixFile": str(destination), "commitSha": request["commitSha"], "summary": "Local repair record verified"}
    finally:
        os.close(fd)
        lock.unlink()


if __name__ == "__main__":
    try:
        print(json.dumps(save_record(json.load(sys.stdin)), ensure_ascii=True))
    except Exception:
        print("Record adapter failed; inspect the existing record before retrying.", file=sys.stderr)
        sys.exit(1)
