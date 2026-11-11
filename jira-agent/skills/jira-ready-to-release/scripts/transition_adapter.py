#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""jira-ready-to-release 的 jira-agent.skill.v1 单 JSON 走单适配器。

仅由宿主 `transition <run> --confirm` 调用。复用同目录 presets.json 与 jira_actions.py 的
本地提测单回写；不调用 submit-resolve。凭据只来自环境变量，默认 TLS 校验、拒绝重定向。
每步先持久化 pending，失败或未知结果禁止整链重放。仅依赖 Python 标准库。
"""
from __future__ import annotations

import base64
import copy
import datetime
import json
import os
import re
import ssl
import subprocess
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
TICKET_KEY = re.compile(r"[A-Z][A-Z0-9_]*-[1-9][0-9]*")
VAL_REFUSE_FIELDS = ("customfield_17137", "customfield_17138", "customfield_17139")
SIGNATURE = "the comment add by ai"


class ReleaseError(Exception):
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


def _default_run_local(args: List[str], cwd: str) -> None:
    result = subprocess.run(args, cwd=cwd, capture_output=True, timeout=120)
    if result.returncode != 0:
        raise ReleaseError("本地提测单回写失败")


def _require(condition: Any, message: str) -> None:
    if not condition:
        raise ReleaseError(message)


def _normalize(name: Any) -> str:
    return re.sub(r"[ _-]", "", str(name).lower())


def _incomplete(value: Any) -> bool:
    if isinstance(value, str):
        return value.startswith("_NEED_OVERRIDE")
    if isinstance(value, list):
        return any(_incomplete(item) for item in value)
    if isinstance(value, dict):
        return any(_incomplete(item) for item in value.values())
    return False


def _strip_meta(node: Any) -> Any:
    if isinstance(node, dict):
        return {key: _strip_meta(value) for key, value in node.items() if not key.startswith("_")}
    if isinstance(node, list):
        return [_strip_meta(value) for value in node]
    return node


def _canonical_key(value: Any) -> str:
    key = str(value or "").strip().upper()
    _require(TICKET_KEY.fullmatch(key), "需要合法 Jira 单号")
    return key


def validate_fields(fields: Dict[str, Any], metadata: Dict[str, Any]) -> None:
    for name, meta in metadata.items():
        if meta.get("required"):
            value = fields.get(name)
            _require(value not in (None, "", []), f"缺少走单必填字段 {name}")
    for name, value in fields.items():
        allowed = (metadata.get(name) or {}).get("allowedValues")
        if not isinstance(allowed, list) or not allowed:
            continue
        for selection in value if isinstance(value, list) else [value]:
            if not isinstance(selection, dict):
                continue
            if selection.get("id") is not None:
                match = next((option for option in allowed if str(option.get("id")) == str(selection["id"])), None)
            else:
                match = next((option for option in allowed if option.get("value") == selection.get("value")), None)
            _require(match, f"走单字段 {name} 不在 allowedValues 中")
            child = selection.get("child")
            if child:
                _require(any(str(item.get("id")) == str(child.get("id")) for item in match.get("children") or []), f"走单字段 {name} 级联子项无效")


def _authorization(env: Dict[str, str]) -> str:
    token = env.get("JIRA_TOKEN")
    _require(token and not re.search(r"[\r\n]", token), "缺少 JIRA_TOKEN")
    username = env.get("JIRA_USERNAME")
    _require(not username or not re.search(r"[:\r\n]", username), "JIRA_USERNAME 无效")
    if username:
        return "Basic " + base64.b64encode(f"{username}:{token}".encode("utf-8")).decode("ascii")
    return "Bearer " + token


def _write_json(path: Path, value: Any) -> None:
    temporary = path.with_name(f"{path.name}.{uuid.uuid4()}.tmp")
    with open(temporary, "x", encoding="utf-8") as handle:
        handle.write(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
    os.replace(temporary, path)


def _record_has(record_file: str, *needles: str) -> bool:
    with open(record_file, "r", encoding="utf-8") as handle:
        return any(all(needle in line for needle in needles) for line in handle.read().splitlines())


def release_issue(request: Dict[str, Any], fetch: Optional[Callable] = None, env: Optional[Dict[str, str]] = None,
                  run_local: Optional[Callable] = None) -> Dict[str, Any]:
    fetch = fetch or _default_fetch
    env = os.environ if env is None else env
    run_local = run_local or _default_run_local
    key = _canonical_key(request.get("ticketKey"))
    options = request.get("release") or {}
    _require(options.get("deliveryVerified") is True, "release.deliveryVerified 必须明确确认实际交付/组织发布前提；本地 commit 不代表已交付")
    commit_sha = request.get("commitSha")
    record_file = (request.get("record") or {}).get("bugfixFile")
    comment_id = str((request.get("comment") or {}).get("commentId") or "")
    _require(commit_sha and record_file and comment_id.isdigit(), "走单需要真实 commit、修复记录和已核验评论")
    test_issue = "" if key.startswith("LAUNCHER-") else _canonical_key(request.get("testIssue"))
    server = request.get("server") or env.get("JIRA_BASE_URL") or "https://jira.tcl.com"
    parts = urlsplit(server)
    _require(parts.scheme == "https" and parts.hostname and not (parts.username or parts.password or parts.query or parts.fragment), "走单需要可信 HTTPS Jira 地址")
    headers = {"authorization": _authorization(env), "accept": "application/json", "content-type": "application/json"}
    endpoint = f"{server.rstrip('/')}/rest/api/2/issue/{key}"
    timeout = (request.get("timeoutMs") or 60000) / 1000

    def http(suffix: str = "", method: str = "GET", body: Any = None) -> Any:
        payload = None if body is None else json.dumps(body).encode("utf-8")
        status, raw = fetch(endpoint + suffix, method, headers, payload, timeout)
        _require(200 <= status < 300, f"Jira {method} HTTP {status}")
        return {} if status == 204 or not raw else json.loads(raw.decode("utf-8"))

    issue = http()
    _require(issue.get("key") == key and issue.get("id"), "走单读取工单身份不匹配")
    fields_now = issue.get("fields") or {}
    assignee = fields_now.get("assignee")
    _require(assignee is None or assignee.get("name") or assignee.get("key"), "无法确定原处理人")
    assignee_payload = None if assignee is None else {"name": assignee.get("name") or assignee.get("key")}
    comment = http(f"/comment/{comment_id}")
    comment_text = comment.get("body") or ""
    _require(commit_sha in comment_text and SIGNATURE in comment_text, "已有评论与本次提交不匹配")
    record_path = Path(record_file)
    _require(record_path.is_file() and not record_path.is_symlink(), "修复记录不是普通文件")
    _require(_record_has(record_file, f"/browse/{key})", commit_sha), "修复记录与提交不匹配")
    new_defect = (fields_now.get("issuetype") or {}).get("name") == "Defect_new"
    steps = ["READY TO RELEASE"] if new_defect else ["Opened", "Resolve", "Verified_SW"]
    with open(HERE / "presets.json", "r", encoding="utf-8") as handle:
        presets = json.load(handle)
    url = f"{server.rstrip('/')}/browse/{test_issue or key}"
    repair = request["repair"]

    def fields_for(target: str) -> Dict[str, Any]:
        preset = "ready_to_release" if new_defect else {"Verified_SW": "verified_sw", "Resolve": "resolve"}.get(target)
        fields = _strip_meta(copy.deepcopy(presets[preset]["fields"])) if preset else {}
        fields.update(options.get("fields") or {})
        fields.update((options.get("stepFields") or {}).get(target) or {})
        derived = {
            "customfield_21511": "; ".join(repair["tests"]), "customfield_12626": repair["rootCause"],
            "customfield_15321": repair["rootCause"], "customfield_23402": repair["summary"],
            "customfield_10838": url, "customfield_11107": url, "customfield_17105": test_issue or key,
            "customfield_19408": datetime.date.today().isoformat(),
        }
        for name, value in derived.items():
            if _incomplete(fields.get(name)):
                fields[name] = value
        if (fields_now.get("customfield_11531") or {}).get("value") != "YES":
            for name in VAL_REFUSE_FIELDS:
                fields.pop(name, None)
        _require(not any(_incomplete(value) for value in fields.values()), "走单字段仍有占位，须明确 release.fields/stepFields（例如 Impacts）")
        _require(len(str(fields.get("customfield_23402", ""))) <= 255, "Solution 超过 255 字符，请明确提供精简真实方案")
        return fields

    # Resolve every placeholder before the first external write.
    for target in steps:
        fields_for(target)
    journal_file = Path(request["runDir"]) / f"release-{request['commandId']}.json"
    _require(not journal_file.exists(), "已有走单步骤日志，禁止重放")
    journal: Dict[str, Any] = {"issueId": str(issue["id"]), "key": key, "originalAssignee": assignee_payload, "steps": []}

    def step(name: str, action: Callable[[], None]) -> None:
        entry = {"name": name, "status": "pending"}
        journal["steps"].append(entry)
        _write_json(journal_file, journal)
        try:
            action()
        except Exception:
            entry["status"] = "unknown"
            _write_json(journal_file, journal)
            raise
        entry["status"] = "completed"
        _write_json(journal_file, journal)

    changed = False
    failure: Optional[Exception] = None
    try:
        for target in steps:
            current = http()
            if _normalize((current.get("fields") or {}).get("status", {}).get("name")) == _normalize(target):
                continue
            available = http("/transitions?expand=transitions.fields").get("transitions") or []
            selected = next((item for item in available if _normalize((item.get("to") or {}).get("name")) == _normalize(target)), None)
            _require(selected, f"当前工作流无可用 {target} 流转")
            fields = fields_for(target)
            validate_fields(fields, selected.get("fields") or {})
            changed = True

            def transition(selected=selected, fields=fields, target=target) -> None:
                http("/transitions", "POST", {"transition": {"id": selected["id"]}, "fields": fields})
                _require(_normalize(http()["fields"]["status"]["name"]) == _normalize(target), "流转状态读回不匹配")

            step(f"transition:{selected['id']}", transition)

        def label() -> None:
            http("", "PUT", {"update": {"labels": [{"add": "Launcher"}]}})
            _require("Launcher" in (http()["fields"].get("labels") or []), "标签读回失败")

        def sync_to_main() -> None:
            http("", "PUT", {"fields": {"customfield_17854": {"id": "30867"}}})
            _require(str((http()["fields"].get("customfield_17854") or {}).get("id")) == "30867", "Sync to Main 读回失败")

        step("label", label)
        step("sync-to-main", sync_to_main)
    except Exception as error:  # noqa: BLE001 - assignee restore must still run
        failure = error
    finally:
        if changed:
            def restore() -> None:
                http("", "PUT", {"fields": {"assignee": assignee_payload}})
                actual = http()["fields"].get("assignee")
                if assignee_payload is None:
                    _require(actual is None, "处理人恢复读回不匹配")
                else:
                    _require(actual and (actual.get("name") or actual.get("key")) == assignee_payload["name"], "处理人恢复读回不匹配")
            try:
                step("assignee-restore", restore)
            except Exception as error:  # noqa: BLE001
                failure = failure or error
    if failure is not None:
        return {"status": "unknown", "receiptId": str(issue["id"]),
                "summary": "走单部分完成或效果未知；查阅 release 步骤日志并只读对账，禁止自动重放"}
    if test_issue:
        def local_record() -> None:
            python = request.get("pythonCommand") or sys.executable
            run_local([python, "-B", str(HERE / "jira_actions.py"), "bugfix-set-testissue", key, test_issue, "--bugfix-file", record_file],
                      (request.get("source") or {}).get("root") or str(HERE))
            _require(_record_has(record_file, f"/browse/{key})", f"/browse/{test_issue})", commit_sha), "提测单记录读回失败")
        step("local-record", local_record)
    return {"status": "completed", "receiptId": str(issue["id"]),
            "summary": "真实工单 ID、目标状态、已有评论、标签、Sync to Main、处理人和本地记录已核验；未 push"}


def main() -> int:
    try:
        result = release_issue(json.load(sys.stdin))
    except Exception:  # noqa: BLE001 - never echo URLs or credentials
        sys.stderr.write("Release adapter blocked or outcome unknown; inspect persisted steps.\n")
        return 1
    sys.stdout.write(json.dumps(result, ensure_ascii=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
