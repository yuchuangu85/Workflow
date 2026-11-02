#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地修复记录保存与查询，不访问 Jira，也不执行 Git。"""

from __future__ import annotations

import argparse
import datetime
import json
import os
from pathlib import Path
import re
import sys
from typing import Any, Dict, List, Optional, Tuple


BUGFIX_DEFAULT_FILE = "doc/bugfix.md"
BUGFIX_USER_DIR = "doc/bugfix"
BUGFIX_COLUMNS = [
    "走单日期", "DefectID", "提测单", "修复commit",
    "问题描述", "Root Cause", "Solution", "Test Suggestion",
]
RECORD_FIELDS = (
    "defect_id", "test_issue", "commit", "description",
    "root_cause", "solution", "test_suggestion",
)
ISSUE_RE = re.compile(r"[A-Z][A-Z0-9_]*-[1-9][0-9]*")
HEADER = "| " + " | ".join(BUGFIX_COLUMNS) + " |"
SEPARATOR = "|----------|----------|--------|------------|----------|------------|----------|-----------------|"


def resolve_username_from_properties(cwd: str) -> Optional[str]:
    """只提取记录归属用户名，不解析或返回认证密码。"""
    try:
        with open(os.path.join(cwd, "local.properties"), "r", encoding="utf-8") as source:
            for line in source:
                key, separator, value = line.partition("=")
                if separator and key.strip() == "remote.sign.username":
                    return value.strip() or None
    except FileNotFoundError:
        return None
    return None


def username_to_bugfix_filename(username: str) -> str:
    safe = re.sub(r"[.\s]+", "", username)
    if not safe or any(character in safe for character in ("/", "\\", "\x00")):
        raise ValueError("记录归属用户名不能包含路径分隔符或仅由点和空白组成")
    return f"bugfix_{safe}.md"


def resolve_bugfix_md_path(args: argparse.Namespace) -> str:
    if getattr(args, "bugfix_file", None):
        return os.path.abspath(args.bugfix_file)
    cwd = getattr(args, "cwd", None) or os.getcwd()
    username = getattr(args, "bugfix_user", None) or resolve_username_from_properties(cwd)
    if username:
        return os.path.abspath(os.path.join(cwd, BUGFIX_USER_DIR, username_to_bugfix_filename(username)))
    return os.path.abspath(os.path.join(cwd, BUGFIX_DEFAULT_FILE))


def split_md_row(line: str) -> List[str]:
    text = line.strip()
    if text.startswith("|"):
        text = text[1:]
    if text.endswith("|"):
        text = text[:-1]
    return [part.strip().replace("\\|", "|") for part in re.split(r"(?<!\\)\|", text)]


def md_cell(text: str) -> str:
    return text.replace("\\", "\\\\").replace("|", "\\|").replace("\r", "").replace("\n", "<br>")


def normalize_record(record: Any) -> Dict[str, str]:
    if not isinstance(record, dict) or set(record) - set(RECORD_FIELDS):
        raise ValueError("记录须为仅包含修复记录字段的 JSON 对象")
    result = {}
    for key in RECORD_FIELDS:
        value = record.get(key, "")
        if not isinstance(value, str) or "\x00" in value or "\ufffd" in value:
            raise ValueError(f"记录字段 {key} 必须为有效文本")
        result[key] = value
    result["defect_id"] = result["defect_id"].strip().upper()
    if not ISSUE_RE.fullmatch(result["defect_id"]):
        raise ValueError("defect_id 必须为明确的缺陷工单号")
    if result["defect_id"].startswith("LAUNCHER-"):
        result["test_issue"] = ""
    return result


def find_bugfix_row(path: str, defect_id: str) -> Optional[Tuple[int, List[str]]]:
    try:
        with open(path, "r", encoding="utf-8", newline="") as source:
            lines = source.read().splitlines()
    except FileNotFoundError:
        return None
    for index, line in enumerate(lines):
        if not line.strip().startswith("|"):
            continue
        cells = split_md_row(line)
        if len(cells) >= 2 and defect_id in ISSUE_RE.findall(cells[1]):
            return index, cells
    return None


def append_to_bugfix_md(path: str, record: Dict[str, str]) -> Tuple[bool, str]:
    record = normalize_record(record)
    destination = Path(path)
    try:
        original = destination.read_bytes()
    except FileNotFoundError:
        original = b""
    content = original.decode("utf-8")
    if "\x00" in content or "\ufffd" in content:
        return False, "已有记录含无效字符，拒绝追加"
    if find_bugfix_row(path, record["defect_id"]):
        return False, f"DefectID {record['defect_id']} 已存在，保留原记录"

    prefix = ""
    if not content:
        prefix = "# Bug Fix 问题记录单\n\n> 记录已解决的问题，新增记录追加在表格末尾。\n\n"
    elif not content.endswith(("\n", "\r")):
        prefix = "\n"
    if "| 走单日期 | DefectID |" not in content:
        prefix += ("\n" if content else "") + HEADER + "\n" + SEPARATOR + "\n"
    cells = [
        datetime.date.today().isoformat(),
        f"[{record['defect_id']}](https://jira.tcl.com/browse/{record['defect_id']})",
        *[md_cell(record[key]) for key in RECORD_FIELDS[1:]],
    ]
    addition = (prefix + "| " + " | ".join(cells) + " |\n").encode("utf-8")
    destination.parent.mkdir(parents=True, exist_ok=True)
    # 只追加新字节，不重写历史换行、转义或已有表格行。
    with destination.open("ab") as output:
        output.write(addition)
    if destination.read_bytes() != original + addition:
        raise RuntimeError("记录文件发生变化，未确认保存完整性；请核对文件，不自动重试")
    return True, f"已追加到 {path}"


def cmd_get(args: argparse.Namespace) -> int:
    key = args.defect_id.strip().upper()
    if not ISSUE_RE.fullmatch(key):
        raise ValueError("缺陷工单号格式无效")
    path = resolve_bugfix_md_path(args)
    found = find_bugfix_row(path, key)
    result: Dict[str, Any] = {"defect_id": key, "bugfix_file": path, "found": bool(found)}
    if found:
        _, cells = found
        result["record"] = {column: cells[index] if index < len(cells) else "" for index, column in enumerate(BUGFIX_COLUMNS)}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if found else 3


def cmd_append(args: argparse.Namespace) -> int:
    with open(args.from_file, "r", encoding="utf-8") as source:
        record = normalize_record(json.load(source))
    path = resolve_bugfix_md_path(args)
    if args.dry_run:
        print(json.dumps({"bugfix_file": path, "dry_run": True, "record": record}, ensure_ascii=False, indent=2))
        return 0
    duplicate = find_bugfix_row(path, record["defect_id"]) is not None
    saved, message = append_to_bugfix_md(path, record)
    print(json.dumps({"bugfix_file": path, "defect_id": record["defect_id"], "saved": saved, "duplicate": duplicate, "message": message}, ensure_ascii=False, indent=2))
    return 0 if saved or duplicate else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="bugfix_records", description="本地修复记录保存与查询")
    commands = parser.add_subparsers(dest="cmd", required=True)
    append = commands.add_parser("append", help="从 JSON 文件保存修复记录，不覆盖已有工单记录")
    append.add_argument("--from-file", required=True, help="仅含修复信息的 UTF-8 JSON 文件")
    append.add_argument("--dry-run", action="store_true", help="仅预览路径和内容，不写文件")
    append.set_defaults(func=cmd_append)
    get = commands.add_parser("get", aliases=["bugfix-get"], help="查询本地修复记录，输出 JSON")
    get.add_argument("defect_id", help="缺陷工单号")
    get.set_defaults(func=cmd_get)
    for command in (append, get):
        command.add_argument("--cwd", default=os.getcwd(), help="目标项目根目录")
        command.add_argument("--bugfix-file", help="显式记录文件，优先级最高")
        command.add_argument("--bugfix-user", help="记录归属用户名，默认仅读取 remote.sign.username")
    return parser


def main() -> int:
    args = build_parser().parse_args()
    try:
        return args.func(args)
    except (ValueError, TypeError) as error:
        print(f"[ERROR] {error}", file=sys.stderr)
        return 2
    except Exception as error:
        print(f"[ERROR] {type(error).__name__}: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
