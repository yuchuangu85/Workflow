#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""缺陷修复的独立评论工具，不保存修复记录，也不流转状态或提交代码。"""

from __future__ import annotations

import argparse
import base64
import json
import ssl
import sys
import urllib.error
import urllib.request
from typing import Optional, Tuple


AI_COMMENT_SIGNATURE = "the comment add by ai"


def ensure_ai_signature(body: Optional[str]) -> Optional[str]:
    """给评论正文末尾追加固定 AI 署名行（幂等）。"""
    if not body:
        return body
    if AI_COMMENT_SIGNATURE in body:
        return body
    return body.rstrip("\n") + "\n" + AI_COMMENT_SIGNATURE


class JiraClient:
    """只提供独立评论接口，不提供状态流转或字段修改方法。"""

    def __init__(self, server: str, user: str, token: str, verify_ssl: bool = False) -> None:
        self.server = server.rstrip("/")
        self.auth_header = "Basic " + base64.b64encode(
            f"{user}:{token}".encode("utf-8")
        ).decode("ascii")
        # 保留原评论工具的 TLS 行为，拆分不代表完成证书配置或服务验收。
        if verify_ssl:
            self.ssl_ctx = ssl.create_default_context()
        else:
            self.ssl_ctx = ssl._create_unverified_context()

    def _request(
        self,
        method: str,
        path: str,
        body: Optional[dict] = None,
    ) -> Tuple[int, str]:
        url = self.server + path
        data = json.dumps(body).encode("utf-8") if body is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("Authorization", self.auth_header)
        req.add_header("Accept", "application/json")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            resp = urllib.request.urlopen(req, context=self.ssl_ctx)
            return resp.status, resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode("utf-8", errors="replace")

    def add_comment(self, key: str, body: str) -> Tuple[int, str]:
        body = ensure_ai_signature(body)
        return self._request(
            "POST", f"/rest/api/2/issue/{key}/comment", {"body": body}
        )


def require_jira_credentials(args: argparse.Namespace) -> None:
    """独立评论要求显式凭据，不从本地配置加载密码。"""
    if not getattr(args, "user", None) or not getattr(args, "token", None):
        raise RuntimeError(
            "该操作需要 Jira 凭证：请通过 -u <remote.sign.username> -t <remote.sign.password> 提供"
            "（放在子命令之前）。"
        )


def cmd_add_comment(args: argparse.Namespace) -> int:
    require_jira_credentials(args)
    client = JiraClient(args.server, args.user, args.token)
    if args.from_file:
        with open(args.from_file, "r", encoding="utf-8") as f:
            body = f.read()
    else:
        body = args.message
    if not body:
        print("评论正文为空。", file=sys.stderr)
        return 2

    keys = [k.strip() for k in args.issue_ids.split(",") if k.strip()]
    rc = 0
    for k in keys:
        if args.dry_run:
            print(f"[dry-run] POST /rest/api/2/issue/{k}/comment  body={body!r}")
            continue
        status, resp = client.add_comment(k, body)
        if status in (200, 201):
            try:
                cid = json.loads(resp).get("id")
            except Exception:
                cid = "?"
            print(f"[OK] {k} 评论已添加, id={cid}")
        else:
            print(f"[FAIL] {k} HTTP {status}: {resp}", file=sys.stderr)
            rc = 1
    return rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="bugfix_actions", description="缺陷修复：独立评论")
    p.add_argument("-u", "--user", help="Jira 账号 (remote.sign.username)")
    p.add_argument("-t", "--token", help="Jira 密码/Token (remote.sign.password)")
    p.add_argument("--server", default="https://jira.tcl.com", help="Jira 服务器地址")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_ac = sub.add_parser("add-comment", help="向一个或多个 Jira 单添加独立评论")
    p_ac.add_argument("issue_ids", help="Jira 单号，逗号分隔")
    g = p_ac.add_mutually_exclusive_group(required=True)
    g.add_argument("-m", "--message", help="评论正文")
    g.add_argument("--from-file", help="从文件读取评论正文 (UTF-8)")
    p_ac.add_argument("--dry-run", action="store_true", help="只打印动作，不真正添加评论")
    p_ac.set_defaults(func=cmd_add_comment)

    return p


def main() -> int:
    args = build_parser().parse_args()
    try:
        return args.func(args)
    except KeyboardInterrupt:
        print("用户中断。", file=sys.stderr)
        return 130
    except Exception as e:
        print(f"[ERROR] {type(e).__name__}: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
