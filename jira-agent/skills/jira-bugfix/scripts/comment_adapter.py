#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Jira 独立评论的 jira-agent.skill.v1 单 JSON 适配器。

凭据只来自环境变量 JIRA_TOKEN 与可选 JIRA_USERNAME，不经 argv 或日志传递；默认 TLS 校验、
拒绝重定向、不自动重试。成功必须有真实 comment ID，并按 ID 读回核对正文。仅依赖标准库。
"""
from __future__ import annotations

import base64
import json
import os
import re
import ssl
import sys
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, Optional, Tuple
from urllib.parse import urlsplit

SIGNATURE = "the comment add by ai"
TICKET_KEY = re.compile(r"[A-Z][A-Z0-9_]*-[1-9][0-9]*")


class CommentError(Exception):
    pass


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _default_fetch(url: str, method: str, headers: Dict[str, str], body: Optional[bytes], timeout: float) -> Tuple[int, bytes]:
    opener = urllib.request.build_opener(_NoRedirect(), urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    request = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as error:
        return error.code, error.read()


def comment_body(request: Dict[str, Any]) -> str:
    repair = request["repair"]
    return "\n".join([
        f"[Root Cause]:{repair['rootCause']}",
        f"[Solution]:{repair['summary']}",
        f"[Test Suggestion]:{'; '.join(repair['tests'])}",
        f"[Test Report]:{request['testReport']}",
        f"Local code commit: {request['commitSha']} (not pushed; APK release not verified)",
        SIGNATURE,
    ])


def _authorization(env: Dict[str, str]) -> str:
    token = env.get("JIRA_TOKEN")
    if not token or re.search(r"[\r\n]", token):
        raise CommentError("缺少显式 JIRA_TOKEN")
    username = env.get("JIRA_USERNAME")
    if username and re.search(r"[:\r\n]", username):
        raise CommentError("JIRA_USERNAME 无效")
    if username:
        return "Basic " + base64.b64encode(f"{username}:{token}".encode("utf-8")).decode("ascii")
    return "Bearer " + token


def add_comment(request: Dict[str, Any], fetch: Optional[Callable] = None, env: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    fetch = fetch or _default_fetch
    env = os.environ if env is None else env
    key = str(request.get("ticketKey", "")).strip().upper()
    if not TICKET_KEY.fullmatch(key):
        raise CommentError("需要合法 Jira 单号")
    server = request.get("commentServer") or env.get("JIRA_BASE_URL") or "https://jira.tcl.com"
    parts = urlsplit(server)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
        raise CommentError("评论需要可信 HTTPS Jira 地址")
    headers = {"authorization": _authorization(env), "accept": "application/json", "content-type": "application/json"}
    body = comment_body(request)
    endpoint = f"{server.rstrip('/')}/rest/api/2/issue/{key}/comment"
    timeout = (request.get("timeoutMs") or 60000) / 1000
    # No retry: a lost POST response must be reconciled by reading Jira.
    status, raw = fetch(endpoint, "POST", headers, json.dumps({"body": body}).encode("utf-8"), timeout)
    if status not in (200, 201):
        raise CommentError(f"Jira comment HTTP {status}")
    comment_id = str(json.loads(raw.decode("utf-8")).get("id", ""))
    if not comment_id.isdigit():
        raise CommentError("评论响应缺少真实 ID")
    status, raw = fetch(f"{endpoint}/{comment_id}", "GET", headers, None, 60)
    if not 200 <= status < 300:
        raise CommentError("评论 readback 失败")
    actual = json.loads(raw.decode("utf-8"))
    if str(actual.get("id")) != comment_id or actual.get("body") != body:
        raise CommentError("评论 ID/正文 readback 不匹配")
    return {"status": "completed", "commentId": comment_id, "summary": "Jira 独立评论已添加并读回核验"}


def update_comment(request: Dict[str, Any], fetch: Optional[Callable] = None, env: Optional[Dict[str, str]] = None) -> Dict[str, Any]:
    fetch = fetch or _default_fetch
    env = os.environ if env is None else env
    key = str(request.get("ticketKey", "")).strip().upper()
    if not TICKET_KEY.fullmatch(key):
        raise CommentError("需要合法 Jira 单号")
    comment_id = str(request.get("commentId", "")).strip()
    if not comment_id.isdigit():
        raise CommentError("更新评论需要合法 comment ID")
    server = request.get("commentServer") or env.get("JIRA_BASE_URL") or "https://jira.tcl.com"
    parts = urlsplit(server)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
        raise CommentError("评论需要可信 HTTPS Jira 地址")
    headers = {"authorization": _authorization(env), "accept": "application/json",
               "content-type": "application/json; charset=utf-8"}
    body = comment_body(request)
    endpoint = f"{server.rstrip('/')}/rest/api/2/issue/{key}/comment/{comment_id}"
    timeout = (request.get("timeoutMs") or 60000) / 1000
    status, _ = fetch(endpoint, "PUT", headers, json.dumps({"body": body}).encode("utf-8"), timeout)
    if status not in (200, 201):
        raise CommentError(f"Jira comment update HTTP {status}")
    status, raw = fetch(endpoint, "GET", headers, None, 60)
    if not 200 <= status < 300:
        raise CommentError("评论 readback 失败")
    actual = json.loads(raw.decode("utf-8"))
    if str(actual.get("id")) != comment_id or actual.get("body") != body:
        raise CommentError("评论 ID/正文 readback 不匹配")
    return {"status": "completed", "commentId": comment_id, "summary": "Jira 评论已更新并读回核验"}


def read_request(stream=None) -> Dict[str, Any]:
    source = stream or sys.stdin.buffer
    return json.loads(source.read().decode("utf-8"))


def main() -> int:
    try:
        # The host protocol is UTF-8 JSON. Do not let the Windows console code page
        # decode Chinese request text before it reaches the Jira JSON encoder.
        request = read_request()
        result = update_comment(request) if request.get("operation") == "update" else add_comment(request)
    except Exception:  # noqa: BLE001 - never echo URLs or credentials
        sys.stderr.write("Jira comment failed; reconcile remote state before retry.\n")
        return 1
    sys.stdout.write(json.dumps(result, ensure_ascii=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
