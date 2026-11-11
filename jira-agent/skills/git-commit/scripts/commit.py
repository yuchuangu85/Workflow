#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""git-commit 的 jira-agent.skill.v1 单 JSON 适配器。

只在宿主隔离 worktree 中提交本次补丁路径（源码、测试、必要构建配置），排除文档、修复记录、
日志、秘密和产物；保留仓库 hooks 与签名配置，不 amend、不 push。仅依赖 Python 标准库。
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path, PurePosixPath
from typing import Any, Dict, List

TRAILER = "Co-Authored-By: Claude <noreply@anthropic.com>"
FORBIDDEN_PARTS = {"..", ".git", ".claude", ".codex"}
# Documents, records, logs, secrets and build outputs never belong in a code-only commit.
EXCLUDED = re.compile(
    r"(^|/)(doc|docs|logs?|build|dist|node_modules)(/|$)"
    r"|(^|/)(local\.properties|\.env[^/]*|[^/]*\.(?:md|log|zip|jks|keystore|pem|mp4|png))$",
    re.IGNORECASE,
)


class CommitError(Exception):
    pass


def git(worktree: str, *args: str, timeout: float = 120) -> str:
    result = subprocess.run(["git", *args], cwd=worktree, capture_output=True, timeout=timeout)
    if result.returncode != 0:
        raise CommitError(f"git {args[0]} failed (exit {result.returncode})")
    return result.stdout.decode("utf-8", errors="replace")


def nul_list(output: str) -> List[str]:
    return [item for item in output.split("\0") if item]


def validate_paths(paths: Any) -> List[str]:
    if not isinstance(paths, list) or not paths:
        raise CommitError("commit 文件范围无效")
    for item in paths:
        if not isinstance(item, str) or not item or os.path.isabs(item) or PurePosixPath(item.replace("\\", "/")).is_absolute():
            raise CommitError("commit 文件范围无效")
        if any(part in FORBIDDEN_PARTS for part in re.split(r"[\\/]", item)):
            raise CommitError("commit 文件范围无效")
        if EXCLUDED.search(item.replace("\\", "/")):
            raise CommitError("commit 包含文档、秘密或产物")
    return paths


def commit_code(request: Dict[str, Any]) -> Dict[str, Any]:
    source = request.get("source") or {}
    worktree = source.get("worktree")
    if not isinstance(worktree, str) or not Path(worktree).is_dir() or Path(worktree).is_symlink():
        raise CommitError("commit 需要有效 Git worktree")
    files = validate_paths(request.get("paths"))
    allowed = set(files)
    if git(worktree, "rev-parse", "HEAD").strip() != source.get("baseCommit"):
        raise CommitError("提交 parent 已变化")
    changed = nul_list(git(worktree, "diff", "--name-only", "-z", "HEAD"))
    untracked = nul_list(git(worktree, "ls-files", "--others", "--exclude-standard", "-z"))
    if not changed or any(item not in allowed for item in changed + untracked):
        raise CommitError("worktree 含未授权文件变化")
    git(worktree, "add", "--", *files)
    staged = nul_list(git(worktree, "diff", "--cached", "--name-only", "-z"))
    if not staged or any(item not in allowed for item in staged):
        raise CommitError("暂存区含未授权文件")
    git(worktree, "diff", "--cached", "--check")
    message = str((request.get("bugfix") or {}).get("commitMessage") or "").strip()
    if not message or "\0" in message:
        raise CommitError("提交说明为空或无效")
    if not message.endswith(TRAILER):
        message = f"{message}\n\n{TRAILER}"
    message_file = Path(request["runDir"]) / f".commit-message-{os.getpid()}.txt"
    with open(message_file, "x", encoding="utf-8", newline="\n") as handle:
        handle.write(message + "\n")
    try:
        # Repository hooks and signing configuration stay in effect.
        git(worktree, "commit", "-F", str(message_file), timeout=(request.get("timeoutMs") or 300000) / 1000)
    finally:
        message_file.unlink(missing_ok=True)
    commit_sha = git(worktree, "rev-parse", "HEAD").strip()
    committed = nul_list(git(worktree, "diff-tree", "--no-commit-id", "--name-only", "-r", "-z", commit_sha))
    if not committed or any(item not in allowed for item in committed):
        raise CommitError("提交后文件范围核验失败")
    branch = git(worktree, "branch", "--show-current").strip()
    return {"status": "completed", "commitSha": commit_sha, "branch": branch, "files": committed,
            "summary": f"已创建本地提交 {commit_sha}，未 push"}


def main() -> int:
    try:
        result = commit_code(json.load(sys.stdin))
    except Exception:  # noqa: BLE001 - Git output may contain paths or credentials
        sys.stderr.write("Code commit failed; inspect local Git state.\n")
        return 1
    sys.stdout.write(json.dumps(result, ensure_ascii=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
