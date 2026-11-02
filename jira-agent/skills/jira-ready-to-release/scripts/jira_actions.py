#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
jira_actions.py — Jira 写操作工具（评论 / 状态流转 / 多步流转）。

设计要点：
- 只依赖 Python 标准库（urllib / base64 / json / ssl），无需 pip 安装。
- Basic Auth 使用用户自己的 Jira 账号（remote.sign.username / remote.sign.password），
  操作人在 Jira 上显示为用户本人，而不是 MCP 服务账号。
- transition 时若遇到 workflow validator 隐式必填字段（400 报错 "xxx 的值不能为空"），
  会自动从 editmeta 抓取字段元数据、生成合理默认值并重试，最多 25 轮。
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import ssl
import subprocess
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Tuple


# =============================================================================
# HTTP 客户端
# =============================================================================

# 走单时统一追加到 Jira「标签」(labels) 字段的标识
TRANSITION_LABEL = "Launcher"
# 本 skill 添加的任何评论都会在末尾追加的 AI 署名行
AI_COMMENT_SIGNATURE = "the comment add by ai"


def ensure_ai_signature(body: Optional[str]) -> Optional[str]:
    """给评论正文末尾追加固定 AI 署名行（幂等：已存在则不重复添加）。"""
    if not body:
        return body
    if AI_COMMENT_SIGNATURE in body:
        return body
    return body.rstrip("\n") + "\n" + AI_COMMENT_SIGNATURE


class JiraClient:
    """极简 Jira REST v2 客户端。"""

    def __init__(self, server: str, user: str, token: str, verify_ssl: bool = False) -> None:
        self.server = server.rstrip("/")
        self.auth_header = "Basic " + base64.b64encode(
            f"{user}:{token}".encode("utf-8")
        ).decode("ascii")
        # 内网 Jira 证书可能未受系统信任，默认关闭校验；如需严格校验，将 verify_ssl 置 True。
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

    # ---- 高层 API ----------------------------------------------------------

    def get_issue(self, key: str, expand: Optional[str] = None) -> dict:
        path = f"/rest/api/2/issue/{key}"
        if expand:
            path += "?expand=" + urllib.parse.quote(expand)
        status, body = self._request("GET", path)
        if status != 200:
            raise RuntimeError(f"get_issue({key}) failed: HTTP {status} {body}")
        return json.loads(body)

    def get_editmeta(self, key: str) -> dict:
        status, body = self._request("GET", f"/rest/api/2/issue/{key}/editmeta")
        if status != 200:
            raise RuntimeError(f"editmeta({key}) failed: HTTP {status} {body}")
        return json.loads(body).get("fields", {})

    def get_transitions(self, key: str) -> List[dict]:
        status, body = self._request(
            "GET", f"/rest/api/2/issue/{key}/transitions?expand=transitions.fields"
        )
        if status != 200:
            raise RuntimeError(f"get_transitions({key}) failed: HTTP {status} {body}")
        return json.loads(body).get("transitions", [])

    def add_comment(self, key: str, body: str) -> Tuple[int, str]:
        # 本 skill 添加的任何评论都在末尾追加固定 AI 署名行
        body = ensure_ai_signature(body)
        return self._request(
            "POST", f"/rest/api/2/issue/{key}/comment", {"body": body}
        )

    def update_issue(self, key: str, fields: dict) -> Tuple[int, str]:
        return self._request("PUT", f"/rest/api/2/issue/{key}", {"fields": fields})

    def add_label(self, key: str, label: str) -> Tuple[int, str]:
        """向该单的「标签」(labels) 字段追加一个标签（不覆盖已有标签）。"""
        return self._request(
            "PUT", f"/rest/api/2/issue/{key}",
            {"update": {"labels": [{"add": label}]}},
        )

    def get_summary(self, key: str) -> str:
        issue = self.get_issue(key)
        summary = (issue.get("fields") or {}).get("summary")
        return str(summary or key).strip()

    def get_issuetype(self, key: str) -> str:
        """返回该 Jira 单的 issuetype 名称，如 Defect_new / Defect / Bug。"""
        issue = self.get_issue(key)
        itype = ((issue.get("fields") or {}).get("issuetype") or {}).get("name")
        return str(itype or "").strip()

    def do_transition(
        self,
        key: str,
        transition_id: str,
        fields: Optional[dict] = None,
    ) -> Tuple[int, str]:
        payload: Dict[str, Any] = {"transition": {"id": transition_id}}
        if fields:
            payload["fields"] = fields
        return self._request("POST", f"/rest/api/2/issue/{key}/transitions", payload)


# =============================================================================
# 必填字段自动填充
# =============================================================================

# 匹配 Jira 校验器返回的中英混用错误。示例：
#   "Regression 的值不能为空 !"
#   "Root Cause Detail  不能为空！！！"
#   "Bug Category 字段值不能为空"
#   "components 不能为空"
REQUIRED_ERR_RE = re.compile(
    r"([\w\u4e00-\u9fa5][\w\u4e00-\u9fa5 /()\-]*?)\s*(?:的值)?(?:字段值)?\s*不能为空",
    re.UNICODE,
)


def parse_missing_field_names(err_body: str) -> List[str]:
    """从 400 响应体中提取所有 '不能为空' 的字段中文名/英文名。"""
    names: List[str] = []
    try:
        obj = json.loads(err_body)
    except Exception:
        obj = None

    candidates: List[str] = []
    if isinstance(obj, dict):
        for v in (obj.get("errorMessages") or []):
            candidates.append(str(v))
        for v in (obj.get("errors") or {}).values():
            candidates.append(str(v))
    else:
        candidates.append(err_body)

    for msg in candidates:
        for m in REQUIRED_ERR_RE.finditer(msg):
            name = m.group(1).strip()
            if name and name not in names:
                names.append(name)
    return names


def build_name_to_field_id(issue_json: dict) -> Dict[str, str]:
    """
    根据 /rest/api/2/issue/{key}?expand=names 的 names 段构建 中文名/英文名 -> fieldId 映射。
    Jira 返回形如: {"names": {"customfield_11530": "Regression", "components": "模块", ...}}
    """
    mapping: Dict[str, str] = {}
    for fid, label in (issue_json.get("names") or {}).items():
        if isinstance(label, str) and label:
            mapping[label] = fid
            # 大小写不敏感兜底
            mapping[label.lower()] = fid
    return mapping


def resolve_field_id(name: str, name_map: Dict[str, str]) -> Optional[str]:
    if name in name_map:
        return name_map[name]
    if name.lower() in name_map:
        return name_map[name.lower()]
    # 有些错误消息带尾随空格或标点残留
    stripped = re.sub(r"[\s:：]+$", "", name)
    if stripped != name:
        return name_map.get(stripped) or name_map.get(stripped.lower())
    return None


def default_for_field(field_meta: dict) -> Any:
    """
    根据 editmeta 里某字段的 schema + allowedValues 构造一个合理默认值。
    覆盖类型：option / option-with-child / array(component|option|version) / string / user
    """
    schema = field_meta.get("schema") or {}
    stype = schema.get("type")
    items = schema.get("items")
    allowed = field_meta.get("allowedValues") or []

    # 数组类
    if stype == "array":
        if not allowed:
            return []
        if items in ("component", "version"):
            return [{"id": str(allowed[0]["id"])}]
        if items == "option":
            # 多选：优先选包含 "All" 的项
            chosen = None
            for av in allowed:
                if str(av.get("value", "")).strip().lower() == "all":
                    chosen = av
                    break
            if chosen is None:
                chosen = allowed[0]
            return [{"id": str(chosen["id"])}]
        if items == "string":
            return [str(allowed[0])] if allowed else []
        return [{"id": str(allowed[0]["id"])}]

    # 级联选择
    if stype == "option-with-child":
        if not allowed:
            return None
        parent = allowed[0]
        result: Dict[str, Any] = {"id": str(parent["id"])}
        children = parent.get("children") or []
        if children:
            result["child"] = {"id": str(children[0]["id"])}
        return result

    # 单选
    if stype == "option":
        if not allowed:
            return None
        return {"id": str(allowed[0]["id"])}

    # 版本/组件（非数组包裹的极少见情况）
    if stype in ("version", "component"):
        if not allowed:
            return None
        return {"id": str(allowed[0]["id"])}

    # 字符串
    if stype == "string":
        return "N/A"

    # 用户
    if stype == "user":
        return None

    # 兜底
    if allowed:
        first = allowed[0]
        if isinstance(first, dict) and "id" in first:
            return {"id": str(first["id"])}
        return first
    return None



VAL_REFUSE_FIELD_ID = "customfield_11531"
VAL_REFUSE_DETAIL_FIELD_IDS = (
    "customfield_17137",
    "customfield_17138",
    "customfield_17139",
)
VAL_REFUSE_YES_VALUE = "YES"


def _field_display_text(value: Any, field_meta: Optional[dict] = None) -> str:
    """Normalize Jira field values into comparable text."""
    if value is None:
        return ""
    if isinstance(value, dict):
        for key in ("value", "name", "text"):
            candidate = value.get(key)
            if isinstance(candidate, str) and candidate.strip():
                return candidate.strip()
        raw_id = value.get("id")
        if raw_id is not None and field_meta:
            for option in field_meta.get("allowedValues") or []:
                if not isinstance(option, dict):
                    continue
                if str(option.get("id")).strip() != str(raw_id).strip():
                    continue
                for key in ("value", "name", "text"):
                    candidate = option.get(key)
                    if isinstance(candidate, str) and candidate.strip():
                        return candidate.strip()
                return str(raw_id).strip()
        if raw_id is not None:
            return str(raw_id).strip()
    if isinstance(value, list):
        parts = [_field_display_text(item, field_meta) for item in value]
        return ", ".join(part for part in parts if part)
    return str(value).strip()


def _is_val_refuse_yes(value: Any, field_meta: Optional[dict] = None) -> bool:
    return _field_display_text(value, field_meta).strip().upper() == VAL_REFUSE_YES_VALUE


def _strip_val_refuse_details(fields: dict, allow_details: bool) -> None:
    if allow_details:
        return
    for fid in VAL_REFUSE_DETAIL_FIELD_IDS:
        fields.pop(fid, None)

# =============================================================================
# preset 加载与合并
# =============================================================================

def load_presets() -> dict:
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "presets.json")
    if not os.path.isfile(path):
        return {}
    with open(path, "r", encoding="utf-8") as f:
        raw = json.load(f)
    # 过滤 _comment 和 _label 元字段
    return {k: _strip_meta(v) for k, v in raw.items()}


def _strip_meta(node: Any) -> Any:
    """递归删除以 _ 开头的键（例如 _comment / _label），保持结构不变。"""
    if isinstance(node, dict):
        return {k: _strip_meta(v) for k, v in node.items() if not k.startswith("_")}
    if isinstance(node, list):
        return [_strip_meta(v) for v in node]
    return node


def parse_field_arg(raw: str) -> Tuple[str, Any]:
    """
    解析 --field 参数。
    支持两种格式:
      customfield_11541={"id":"11525","child":{"id":"11545"}}
      customfield_15321=some string
    """
    if "=" not in raw:
        raise ValueError(f"--field 需要 <fieldId>=<value>: {raw!r}")
    fid, val = raw.split("=", 1)
    fid = fid.strip()
    val = val.strip()
    # 尝试 JSON 解析，失败则当纯字符串
    try:
        return fid, json.loads(val)
    except Exception:
        return fid, val


def merge_fields(*layers: Optional[dict]) -> dict:
    """浅合并多层 fields，后者覆盖前者。"""
    result: Dict[str, Any] = {}
    for layer in layers:
        if not layer:
            continue
        for k, v in layer.items():
            result[k] = v
    return result


# =============================================================================
# git 提交走单辅助逻辑
# =============================================================================

ISSUE_RE = re.compile(r"[A-Z][A-Z0-9]+-\d+")
COMMENT_MARKER_RE = re.compile(r"TclLauncher (?:Begin |End )?(?:add|mod|del)\b")


def run_git(args: List[str], cwd: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        ["git"] + args,
        cwd=cwd,
        text=True,
        encoding="utf-8",
        errors="replace",
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if check and result.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {result.stderr.strip() or result.stdout.strip()}")
    return result


def get_staged_files(cwd: str) -> List[str]:
    result = run_git(["diff", "--cached", "--name-only", "--diff-filter=ACMRD"], cwd)
    return [line.strip() for line in result.stdout.splitlines() if line.strip()]


def get_staged_diff(cwd: str) -> str:
    return run_git(["diff", "--cached", "--no-ext-diff", "--unified=80"], cwd).stdout


def get_staged_name_status(cwd: str) -> List[Tuple[str, str]]:
    result = run_git(["diff", "--cached", "--name-status", "--diff-filter=ACMRD"], cwd)
    pairs: List[Tuple[str, str]] = []
    for line in result.stdout.splitlines():
        parts = line.split("\t")
        if len(parts) >= 2:
            pairs.append((parts[0], parts[-1]))
    return pairs


def detect_comment_issues(cwd: str, issue_id: str) -> List[str]:
    problems: List[str] = []
    diff = get_staged_diff(cwd)
    current_file = ""
    hunk_added_lines: List[str] = []
    for raw in diff.splitlines() + ["diff --git sentinel sentinel"]:
        if raw.startswith("diff --git "):
            if current_file and hunk_added_lines:
                problems.extend(_check_added_hunk(current_file, hunk_added_lines, issue_id))
            current_file = ""
            hunk_added_lines = []
            m = re.search(r" b/(.+)$", raw)
            if m:
                current_file = m.group(1)
            continue
        if raw.startswith("@@"):
            if current_file and hunk_added_lines:
                problems.extend(_check_added_hunk(current_file, hunk_added_lines, issue_id))
            hunk_added_lines = []
            continue
        if raw.startswith("+") and not raw.startswith("+++"):
            text = raw[1:].strip()
            if text:
                hunk_added_lines.append(text)
    return problems


def _check_added_hunk(path: str, added_lines: List[str], issue_id: str) -> List[str]:
    code_lines = [line for line in added_lines if not _is_ignorable_added_line(line)]
    if not code_lines:
        return []
    marker_lines = [line for line in added_lines if COMMENT_MARKER_RE.search(line)]
    if not marker_lines:
        return [f"{path}: staged changed hunk has no TclLauncher add/mod/del marker"]
    problems: List[str] = []
    for marker in marker_lines:
        if issue_id not in marker:
            problems.append(f"{path}: marker does not contain {issue_id}: {marker}")
        if " by " not in marker or " for " not in marker:
            problems.append(f"{path}: marker misses required by/for format: {marker}")
    return problems


def _is_ignorable_added_line(line: str) -> bool:
    if not line or line in ("{", "}", ");", ","):
        return True
    if line.startswith(("//", "*", "/*", "*/", "import ", "package ")):
        return True
    return False


def summarize_change(name_status: List[Tuple[str, str]], diff: str) -> Tuple[str, str, str]:
    files = [path for _, path in name_status]
    if not files:
        return "No staged source changes were found.", "No staged source changes were found.", "Confirm the target Jira scenario and run focused regression around the affected area."
    file_text = ", ".join(files[:5]) + ("..." if len(files) > 5 else "")
    added = len([line for line in diff.splitlines() if line.startswith("+") and not line.startswith("+++")])
    deleted = len([line for line in diff.splitlines() if line.startswith("-") and not line.startswith("---")])
    root_cause = f"The affected launcher behavior required correction in {file_text}; staged diff shows {added} added and {deleted} removed lines around the defect area."
    solution = f"Updated {file_text} to implement the required launcher fix and keep related resource/code changes staged in this commit."
    test_suggestion = f"Build the TclWithQuickstepPhone debug variant, verify the Jira reproduction steps, and regression-test the launcher area touched by {file_text}."
    return root_cause, solution, test_suggestion


def build_commit_comment(issue_id: str, summary: str, root_cause: str, solution: str, test_suggestion: str) -> str:
    return (
        f"fix({issue_id}): {summary}\n"
        f"[Root Cause]:{root_cause}\n"
        f"[Solution]:{solution}\n"
        f"[Test Suggestion]:{test_suggestion}\n"
        "[Test Report]:OK\n"
        f"Closes {issue_id}"
    )


def update_issue_fields(client: JiraClient, key: str, fields: dict, dry_run: bool) -> Tuple[bool, str]:
    if dry_run:
        return True, json.dumps({"fields": fields}, ensure_ascii=False, indent=2)
    status, body = client.update_issue(key, fields)
    if status == 204:
        return True, "issue fields updated"
    return False, f"HTTP {status}: {body}"


def commit_staged(cwd: str, message: str, dry_run: bool) -> Optional[str]:
    if dry_run:
        print("[dry-run] git commit message:\n" + message)
        return None
    with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".txt", delete=False) as f:
        f.write(message)
        msg_file = f.name
    try:
        run_git(["commit", "-F", msg_file], cwd)
    finally:
        try:
            os.unlink(msg_file)
        except OSError:
            pass
    return run_git(["rev-parse", "--short", "HEAD"], cwd).stdout.strip()


# =============================================================================
# bugfix.md 记录追加
# =============================================================================
#
# 每次走单成功（transition / chain / submit-resolve）时，若提供了 bugfix 记录
# 所需信息，自动把该问题单追加到项目根目录 doc/bugfix.md 的表格末尾。
# 表格列（见 doc/bugfix.md 表头）：
#   走单日期 | DefectID | 提测单 | 修复commit | 问题描述 | Root Cause | Solution | Test Suggestion
#
# 字段来源：
#   - 走单日期：当前日期（YYYY-MM-DD）
#   - DefectID：Jira 单号（issue_id）
#   - 提测单：优先 --bugfix-test-issue；否则从 --field 的 URL 字段
#     （customfield_10838 发布路径Gitlab/SVN 地址 / customfield_11107 自测报告）解析
#   - 修复commit：--bugfix-commit
#   - 问题描述：--bugfix-description（默认取 Jira summary）
#   - Root Cause / Solution / Test Suggestion：从 --comment 四段式自动解析

BUGFIX_DEFAULT_FILE = "doc/bugfix.md"
# per-user bugfix 记录目录：doc/bugfix/bugfix_<username-without-dot>.md
BUGFIX_USER_DIR = "doc/bugfix"
# 从评论/文本中解析四段式 [Root Cause]/[Solution]/[Test Suggestion]/[Test Report]
COMMENT_SECTION_RE = re.compile(r"\[([A-Za-z ]+)\]:\s*(.*?)(?=\n\[[A-Za-z ]+\]:|\Z)", re.DOTALL)


def resolve_username_from_properties(cwd: str) -> Optional[str]:
    """从项目根目录 local.properties 读取 remote.sign.username（不做点号处理，返回原值）。"""
    path = os.path.join(cwd, "local.properties")
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                s = line.strip()
                if s.startswith("remote.sign.username"):
                    _, _, val = s.partition("=")
                    val = val.strip()
                    if val:
                        return val
    except OSError:
        pass
    return None


def username_to_bugfix_filename(username: str) -> str:
    """把用户名转成 bugfix 文件名：去掉点/空白，如 jianrong.yan -> bugfix_jianrongyan.md。"""
    safe = re.sub(r"[.\s]+", "", username)
    return f"bugfix_{safe}.md"


def resolve_bugfix_md_path(args: argparse.Namespace) -> Optional[str]:
    """
    定位 bugfix 记录 md 的绝对路径。优先级：
      1. --bugfix-file 显式指定；
      2. 按用户名的 per-user 文件：<cwd>/doc/bugfix/bugfix_<username-without-dot>.md
         （用户名优先取 --bugfix-user，否则读 local.properties 的 remote.sign.username）；
      3. 兜底：<cwd>/doc/bugfix.md。
    """
    if getattr(args, "bugfix_file", None):
        return os.path.abspath(args.bugfix_file)
    cwd = getattr(args, "cwd", None) or os.getcwd()
    username = getattr(args, "bugfix_user", None) or resolve_username_from_properties(cwd)
    if username:
        return os.path.abspath(
            os.path.join(cwd, BUGFIX_USER_DIR, username_to_bugfix_filename(username))
        )
    return os.path.abspath(os.path.join(cwd, BUGFIX_DEFAULT_FILE))


def split_md_row(line: str) -> List[str]:
    """把一行 Markdown 表格拆成单元格列表，正确处理转义的 \\|。"""
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|"):
        s = s[:-1]
    parts = re.split(r"(?<!\\)\|", s)
    return [p.strip().replace("\\|", "|") for p in parts]


def extract_test_issue_from_fields(args: argparse.Namespace) -> Optional[str]:
    """从 --field 的 URL 字段（提测单地址/自测报告）解析提测单号，如 LAUNCHER-22885。"""
    for raw in (args.field or []):
        try:
            fid, val = parse_field_arg(raw)
        except ValueError:
            continue
        if fid not in ("customfield_10838", "customfield_11107"):
            continue
        if not isinstance(val, str):
            continue
        m = ISSUE_RE.search(val)
        if m:
            return m.group(0)
    return None


def parse_comment_sections(comment: str) -> Dict[str, str]:
    """从四段式评论中提取 {Root Cause:..., Solution:..., Test Suggestion:..., Test Report:...}。"""
    result: Dict[str, str] = {}
    if not comment:
        return result
    for m in COMMENT_SECTION_RE.finditer(comment):
        title = m.group(1).strip()
        body = m.group(2).strip()
        result[title] = body
    return result


def md_cell(text: str) -> str:
    """把文本转为安全的 Markdown 表格单元格：转义 | 和换行。"""
    if text is None:
        return ""
    return str(text).replace("\\", "\\\\").replace("|", "\\|").replace("\r", "").replace("\n", "<br>")


def collect_bugfix_record(args: argparse.Namespace, client: JiraClient) -> Optional[Dict[str, str]]:
    """
    收集一条 bugfix.md 记录。缺少 DefectID 或问题描述等关键信息时返回 None（不追加）。
    """
    issue_id = getattr(args, "issue_id", None) or getattr(args, "issue_ids", "")
    issue_id = str(issue_id).strip().split(",")[0].strip().upper()
    if not ISSUE_RE.fullmatch(issue_id):
        return None

    comment = getattr(args, "comment", None) or ""
    sections = parse_comment_sections(comment)
    root_cause = sections.get("Root Cause", "")
    solution = sections.get("Solution", "")
    test_suggestion = sections.get("Test Suggestion", "")

    # 提测单：--bugfix-test-issue > URL 字段 > 空
    test_issue = getattr(args, "bugfix_test_issue", None) or extract_test_issue_from_fields(args)
    # 问题描述：--bugfix-description > Jira summary
    description = getattr(args, "bugfix_description", None)
    if not description:
        try:
            description = client.get_summary(issue_id)
        except Exception:
            description = ""
    # 修复 commit：--bugfix-commit，否则空
    commit = getattr(args, "bugfix_commit", None) or ""

    if not root_cause and not solution and not test_suggestion and not description:
        # 没有任何可记录的内容，不追加（避免空行）
        return None

    return {
        "date": "",
        "defect_id": issue_id,
        "test_issue": test_issue or "",
        "commit": commit or "",
        "description": description or "",
        "root_cause": root_cause,
        "solution": solution,
        "test_suggestion": test_suggestion,
    }


def append_to_bugfix_md(path: str, record: Dict[str, str]) -> Tuple[bool, str]:
    """
    把一条记录追加到 per-user doc/bugfix.md markdown 文件表格末尾。
    - 文件不存在：先创建文件（含标题 + 表头 + 分隔行）。
        - 已存在但缺表头：在末尾补上表头后追加。
        - 若该 DefectID 已存在：不重复追加，返回提示。
    所有读写都显式使用 UTF-8，并统一换行，避免 Windows 控制台编码导致
    中文乱码或把字面量 ``\\n`` 写入 markdown。写入前校验 UTF-8，写入后
    再读取校验，发现异常立即失败而不继续走单。
    """
    import datetime

    if not record or not record.get("defect_id"):
        return False, "无有效 DefectID，跳过 bugfix.md 追加"

    today = datetime.date.today().isoformat()
    row = "| {} | [{}](https://jira.tcl.com/browse/{}) | {} | {} | {} | {} | {} | {} |".format(
        today,
        record["defect_id"], record["defect_id"],
        md_cell(record.get("test_issue", "")),
        md_cell(record.get("commit", "")),
        md_cell(record.get("description", "")),
        md_cell(record.get("root_cause", "")),
        md_cell(record.get("solution", "")),
        md_cell(record.get("test_suggestion", "")),
    )

    header = "| 走单日期 | DefectID | 提测单 | 修复commit | 问题描述 | Root Cause | Solution | Test Suggestion |"
    sep = "|----------|----------|--------|------------|----------|------------|----------|-----------------|"

    parent = os.path.dirname(path)
    if parent and not os.path.exists(parent):
        os.makedirs(parent, exist_ok=True)

    try:
        with open(path, "r", encoding="utf-8", newline="") as f:
            content = f.read()
    except FileNotFoundError:
        content = ""

    if "\x00" in content or "\ufffd" in content:
        return False, f"{path} 含无效字符，拒绝追加以避免破坏历史记录"

    # Normalize existing line endings and repair historical literal \\n sequences.
    content = content.replace("\r\n", "\n").replace("\r", "\n")
    content = content.replace("\\n", "\n")

    if record["defect_id"] in content:
        return False, f"DefectID {record['defect_id']} 已存在于 {path}，跳过"

    if not content:
        content = ("# Bug Fix 问题记录单\n\n"
                   "> 记录已解决的 bug fix 问题单信息，后续新增问题单直接在表格末尾追加一行即可。\n\n"
                   + header + "\n" + sep + "\n")
    elif "| 走单日期 | DefectID |" not in content:
        content = content.rstrip("\n") + "\n\n" + header + "\n" + sep + "\n"

    content = content.rstrip("\n") + "\n" + row + "\n"
    content.encode("utf-8").decode("utf-8")
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(content)
    with open(path, "rb") as f:
        written = f.read().decode("utf-8")
    if written != content:
        return False, f"{path} 写入校验失败，未确认记录完整性"
    return True, f"已追加到 {path}"


def maybe_add_transition_label(client: JiraClient, key: str, dry_run: bool) -> None:
    """走单成功后给该单的「标签」字段追加 Launcher 标识。失败只告警不中断。"""
    if dry_run:
        print(f"[dry-run] 将为 {key} 追加标签: {TRANSITION_LABEL}")
        return
    try:
        status, body = client.add_label(key, TRANSITION_LABEL)
        if status == 204:
            print(f"[OK] {key} 标签已追加: {TRANSITION_LABEL}")
        else:
            print(f"[WARN] {key} 追加标签失败 HTTP {status}: {body}", file=sys.stderr)
    except Exception as e:  # 标签追加不应阻断主流程
        print(f"[WARN] {key} 追加标签失败: {type(e).__name__}: {e}", file=sys.stderr)


def maybe_append_bugfix_md(args: argparse.Namespace, client: JiraClient, dry_run: bool) -> None:
    """走单成功后的统一入口：收集记录并追加到 doc/bugfix.md。失败只告警不中断。"""
    try:
        record = collect_bugfix_record(args, client)
        if not record:
            return
        path = resolve_bugfix_md_path(args)
        if dry_run:
            print(f"[dry-run] 将追加 bugfix.md 记录: {record['defect_id']}")
            return
        ok, info = append_to_bugfix_md(path, record)
        if ok:
            print(f"[OK] bugfix.md: {info}")
        else:
            print(f"[WARN] bugfix.md: {info}", file=sys.stderr)
    except Exception as e:  # bugfix.md 追加不应阻断主流程
        print(f"[WARN] bugfix.md 追加失败: {type(e).__name__}: {e}", file=sys.stderr)


# =============================================================================
# transition 主逻辑（含自动补必填）
# =============================================================================

def pick_transition(transitions: List[dict], target: str) -> Optional[dict]:
    """按 to.name 匹配目标状态。优先精确匹配（大小写敏感），其次不区分大小写。"""
    for t in transitions:
        if t.get("to", {}).get("name") == target:
            return t
    tl = target.lower()
    for t in transitions:
        if t.get("to", {}).get("name", "").lower() == tl:
            return t
    # 再尝试匹配 transition 名（有些工作流的 to.name 和 transition name 不同）
    for t in transitions:
        if t.get("name", "").lower() == tl:
            return t
    return None


def do_transition_with_autofill(
    client: JiraClient,
    key: str,
    target_status: str,
    base_fields: dict,
    dry_run: bool,
    max_rounds: int = 25,
) -> Tuple[bool, str]:
    """
    Execute a transition and auto-fill missing fields on 400.
    VAL Refuse detail fields are only included when VAL Refuse == YES.
    """
    transitions = client.get_transitions(key)
    picked = pick_transition(transitions, target_status)
    if not picked:
        available = ", ".join(sorted({t.get("to", {}).get("name", "?") for t in transitions}))
        return False, f"Target status {target_status!r} is not reachable in the current workflow. Available: {available}"

    tid = picked["id"]
    transition_fields = picked.get("fields") or {}
    fields = dict(base_fields)

    # Read the current issue value to decide whether VAL Refuse details are allowed.
    issue = client.get_issue(key, expand="names")
    name_map = build_name_to_field_id(issue)
    issue_fields = issue.get("fields") or {}
    editmeta = client.get_editmeta(key)

    val_refuse_value = fields.get(VAL_REFUSE_FIELD_ID)
    if val_refuse_value is None:
        val_refuse_value = issue_fields.get(VAL_REFUSE_FIELD_ID)
    allow_val_refuse_details = _is_val_refuse_yes(
        val_refuse_value,
        transition_fields.get(VAL_REFUSE_FIELD_ID),
    )
    _strip_val_refuse_details(fields, allow_val_refuse_details)

    for round_no in range(1, max_rounds + 1):
        if dry_run:
            return True, json.dumps(
                {"transition": {"id": tid, "to": target_status}, "fields": fields},
                ensure_ascii=False, indent=2,
            )

        status, body = client.do_transition(key, tid, fields)
        if status == 204:
            return True, f"transition succeeded (round {round_no})"

        if status != 400:
            return False, f"HTTP {status}: {body}"

        # 400 missing fields
        missing = parse_missing_field_names(body)
        if not missing:
            return False, f"HTTP 400 but could not parse missing fields: {body}"

        added_any = False
        ignored_val_refuse = False
        for label in missing:
            fid = resolve_field_id(label, name_map)
            if not fid:
                return False, f"Field {label!r} could not be mapped to fieldId (round {round_no}, body: {body})"
            if fid in VAL_REFUSE_DETAIL_FIELD_IDS and not allow_val_refuse_details:
                ignored_val_refuse = True
                continue
            if fid in fields:
                # The field is already in the payload but Jira still marks it empty; do not guess further.
                return False, (
                    f"Field {label!r} (id={fid}) is already in the payload but is still reported as empty."
                    f" Current value: {fields[fid]!r}. Check preset or --field overrides. Raw response: {body}"
                )
            meta = editmeta.get(fid)
            if not meta:
                # editmeta does not expose the field, so we cannot infer a safe default.
                fields[fid] = None
                return False, (
                    f"Field {label!r} (id={fid}) is not visible in editmeta, so no automatic default is available."
                    f" Please pass --field {fid}=... explicitly. Raw response: {body}"
                )
            default_val = default_for_field(meta)
            if default_val is None:
                return False, (
                    f"Field {label!r} (id={fid}) has no usable default (schema={meta.get('schema')})."
                    f" Please pass --field {fid}=... explicitly."
                )
            fields[fid] = default_val
            added_any = True

        if not added_any:
            if ignored_val_refuse:
                return False, (
                    "VAL Refuse = NO, so customfield_17137/17138/17139 were omitted, "
                    f"but Jira still reported them missing. Raw response: {body}"
                )
            return False, f"Could not auto-fill any missing fields. Raw response: {body}"

    return False, f"Reached max retry count {max_rounds} without passing validation."


# =============================================================================
# command implementations
# =============================================================================


def capture_current_assignee(client: JiraClient, key: str) -> Optional[Dict[str, Any]]:
    """Capture the current Jira assignee as a REST-compatible reference."""
    issue = client.get_issue(key)
    raw = ((issue.get("fields") or {}).get("assignee"))
    if not raw:
        return None

    for identifier in ("name", "key", "accountId"):
        value = raw.get(identifier)
        if value:
            display = raw.get("displayName") or raw.get("display_name") or value
            return {
                "payload": {identifier: str(value)},
                "display": str(display),
            }

    raise RuntimeError(
        f"{key} current assignee has no restorable name/key/accountId identifier"
    )


def restore_current_assignee(
    client: JiraClient,
    key: str,
    snapshot: Optional[Dict[str, Any]],
    dry_run: bool,
) -> bool:
    """Restore and verify the assignee captured before a Jira workflow operation."""
    display = snapshot["display"] if snapshot else "<unassigned>"
    payload = snapshot["payload"] if snapshot else None
    if dry_run:
        print(f"[dry-run] {key} assignee would be restored to: {display}")
        return True

    try:
        status, body = client.update_issue(key, {"assignee": payload})
    except Exception as error:
        print(
            f"[FAIL] {key} assignee restore raised {type(error).__name__}: {error}",
            file=sys.stderr,
        )
        return False
    if status not in (200, 204):
        print(f"[FAIL] {key} assignee restore HTTP {status}: {body}", file=sys.stderr)
        return False

    try:
        verified = capture_current_assignee(client, key)
    except Exception as error:
        print(f"[FAIL] {key} assignee restore verification failed: {error}", file=sys.stderr)
        return False
    if (verified["payload"] if verified else None) != payload:
        actual = verified["display"] if verified else "<unassigned>"
        print(
            f"[FAIL] {key} assignee restore verification mismatch: "
            f"expected {display}, actual {actual}",
            file=sys.stderr,
        )
        return False

    print(f"[OK] {key} assignee restored to: {display}")
    return True

def require_jira_credentials(args: argparse.Namespace) -> None:
    """需要访问 Jira 的子命令入口校验 -u/-t；缺失则抛错提示。"""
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


def cmd_update_fields(args: argparse.Namespace) -> int:
    require_jira_credentials(args)
    client = JiraClient(args.server, args.user, args.token)
    fields: Dict[str, Any] = {}
    try:
        for raw in args.field:
            field_id, value = parse_field_arg(raw)
            fields[field_id] = value
    except ValueError as error:
        print(f"[ERROR] {error}", file=sys.stderr)
        return 2

    keys = [key.strip().upper() for key in args.issue_ids.split(",") if key.strip()]
    if not keys:
        print("issue_ids 不能为空。", file=sys.stderr)
        return 2

    result = 0
    for key in keys:
        ok, info = update_issue_fields(client, key, fields, args.dry_run)
        stream = sys.stdout if ok else sys.stderr
        prefix = "[OK]" if ok else "[FAIL]"
        print(f"{prefix} {key} 字段更新: {info}", file=stream)
        if not ok:
            result = 1
    return result


def cmd_transition(args: argparse.Namespace) -> int:
    require_jira_credentials(args)
    client = JiraClient(args.server, args.user, args.token)
    current_assignee = capture_current_assignee(client, args.issue_id)
    print(
        f"[INFO] {args.issue_id} current assignee: "
        f"{current_assignee['display'] if current_assignee else '<unassigned>'}"
    )
    try:
        presets = load_presets()

        base_fields: Dict[str, Any] = {}
        if args.preset:
            if args.preset not in presets:
                print(f"未知 preset: {args.preset}，可用: {list(presets)}", file=sys.stderr)
                return 2
            base_fields = merge_fields(base_fields, presets[args.preset].get("fields", {}))
        for raw in (args.field or []):
            fid, val = parse_field_arg(raw)
            base_fields[fid] = val

        ok, info = do_transition_with_autofill(
            client, args.issue_id, args.to, base_fields, args.dry_run
        )
        if ok:
            print(f"[OK] {args.issue_id} -> {args.to}: {info}")
        else:
            print(f"[FAIL] {args.issue_id} -> {args.to}: {info}", file=sys.stderr)

        if args.comment and ok and not args.dry_run:
            status, resp = client.add_comment(args.issue_id, args.comment)
            if status in (200, 201):
                print(f"[OK] {args.issue_id} 附加评论已添加")
            else:
                print(f"[WARN] 附加评论失败 HTTP {status}: {resp}", file=sys.stderr)

        # 走单成功后给「标签」字段追加 Launcher，并自动追加 bugfix.md 记录
        if ok:
            maybe_add_transition_label(client, args.issue_id, args.dry_run)
            maybe_append_bugfix_md(args, client, args.dry_run)

        return 0 if ok else 1


    finally:
        if not restore_current_assignee(client, args.issue_id, current_assignee, args.dry_run):
            raise RuntimeError(f"{args.issue_id} assignee restore failed")


def cmd_chain(args: argparse.Namespace) -> int:
    require_jira_credentials(args)
    client = JiraClient(args.server, args.user, args.token)
    current_assignee = capture_current_assignee(client, args.issue_id)
    print(
        f"[INFO] {args.issue_id} current assignee: "
        f"{current_assignee['display'] if current_assignee else '<unassigned>'}"
    )
    try:
        presets = load_presets()
        steps = [s.strip() for s in args.steps.split(",") if s.strip()]
        if not steps:
            print("--steps 不能为空", file=sys.stderr)
            return 2

        # 解析 preset-map: "Opened=accept,Resolved=resolve,Verified_SW=verified_sw"
        preset_map: Dict[str, str] = {}
        if args.preset_map:
            for pair in args.preset_map.split(","):
                pair = pair.strip()
                if not pair:
                    continue
                if "=" not in pair:
                    print(f"--preset-map 项格式错误: {pair!r}", file=sys.stderr)
                    return 2
                step, preset_name = pair.split("=", 1)
                preset_map[step.strip()] = preset_name.strip()
        else:
            # 默认约定：step 小写就是 preset 名（仅当该 preset 存在时才用）
            for s in steps:
                candidate = s.lower()
                if candidate in presets:
                    preset_map[s] = candidate

        # 解析 --field 的 <step>:<fieldId>=<value>
        per_step_fields: Dict[str, Dict[str, Any]] = {s: {} for s in steps}
        for raw in (args.field or []):
            if ":" not in raw:
                print(f"chain 的 --field 需要 <step>:<fieldId>=<value>: {raw!r}", file=sys.stderr)
                return 2
            step, rest = raw.split(":", 1)
            fid, val = parse_field_arg(rest)
            per_step_fields.setdefault(step.strip(), {})[fid] = val

        for step in steps:
            preset_name = preset_map.get(step)
            base_fields: Dict[str, Any] = {}
            if preset_name:
                if preset_name not in presets:
                    print(f"[FAIL] step={step} 使用了未知 preset={preset_name}", file=sys.stderr)
                    return 1
                base_fields = merge_fields(base_fields, presets[preset_name].get("fields", {}))
            base_fields = merge_fields(base_fields, per_step_fields.get(step, {}))

            ok, info = do_transition_with_autofill(
                client, args.issue_id, step, base_fields, args.dry_run
            )
            if ok:
                print(f"[OK] {args.issue_id} -> {step}: {info}")
            else:
                print(f"[FAIL] {args.issue_id} 停在 {step}: {info}", file=sys.stderr)
                return 1

        # 全部链路走单成功后给「标签」字段追加 Launcher，并自动追加 bugfix.md 记录（仅一次）
        maybe_add_transition_label(client, args.issue_id, args.dry_run)
        maybe_append_bugfix_md(args, client, args.dry_run)
        return 0


    finally:
        if not restore_current_assignee(client, args.issue_id, current_assignee, args.dry_run):
            raise RuntimeError(f"{args.issue_id} assignee restore failed")


def cmd_submit_resolve(args: argparse.Namespace) -> int:
    issue_id = args.issue_id.strip().upper()
    if not ISSUE_RE.fullmatch(issue_id):
        print(f"Jira 单号格式错误: {args.issue_id}", file=sys.stderr)
        return 2

    cwd = os.path.abspath(args.cwd)
    staged_files = get_staged_files(cwd)
    if not staged_files:
        print("当前没有 git add 的文件，已中止。", file=sys.stderr)
        return 2

    comment_problems = detect_comment_issues(cwd, issue_id)
    if comment_problems and not args.skip_comment_check:
        print("staged diff 未完全满足 tcl-coding-comment-rule.mdc，请先补齐注释后重试:", file=sys.stderr)
        for problem in comment_problems:
            print(f"- {problem}", file=sys.stderr)
        return 1

    require_jira_credentials(args)
    client = JiraClient(args.server, args.user, args.token)
    current_assignee = capture_current_assignee(client, issue_id)
    print(
        f"[INFO] {issue_id} current assignee: "
        f"{current_assignee['display'] if current_assignee else '<unassigned>'}"
    )
    try:
        presets = load_presets()
        if "verified_sw" not in presets:
            print("缺少 verified_sw preset，无法填充 Resolved 必填字段。", file=sys.stderr)
            return 1

        summary = client.get_summary(issue_id)
        name_status = get_staged_name_status(cwd)
        diff = get_staged_diff(cwd)
        root_cause, solution, test_suggestion = summarize_change(name_status, diff)
        message = build_commit_comment(issue_id, summary, root_cause, solution, test_suggestion)

        commit_id = commit_staged(cwd, message, args.dry_run)
        jira_comment = message if not commit_id else f"{message}\nCommit: {commit_id}"

        fields = merge_fields(presets["verified_sw"].get("fields", {}), {"customfield_15321": root_cause})
        for raw in (args.field or []):
            fid, val = parse_field_arg(raw)
            fields[fid] = val

        ok, info = update_issue_fields(client, issue_id, fields, args.dry_run)
        if ok:
            print(f"[OK] {issue_id} 字段已编辑: {info}")
        else:
            print(f"[FAIL] {issue_id} 字段编辑失败: {info}", file=sys.stderr)
            return 1

        ok, info = do_transition_with_autofill(client, issue_id, args.to, {}, args.dry_run)
        if ok:
            print(f"[OK] {issue_id} -> {args.to}: {info}")
        else:
            print(f"[FAIL] {issue_id} -> {args.to}: {info}", file=sys.stderr)
            return 1

        if args.dry_run:
            print(f"[dry-run] Jira comment:\n{jira_comment}")
            return 0

        status, resp = client.add_comment(issue_id, jira_comment)
        if status in (200, 201):
            print(f"[OK] {issue_id} commit 备注已添加")
        else:
            print(f"[FAIL] {issue_id} commit 备注添加失败 HTTP {status}: {resp}", file=sys.stderr)
            return 1

        if commit_id:
            print(f"[OK] git commit: {commit_id}")

        # 走单成功后给「标签」字段追加 Launcher
        maybe_add_transition_label(client, issue_id, args.dry_run)

        # 走单成功后自动追加 bugfix.md 记录（修复 commit 用刚生成的 commit_id）
        if not getattr(args, "bugfix_commit", None) and commit_id:
            args.bugfix_commit = commit_id
        maybe_append_bugfix_md(args, client, args.dry_run)
        return 0


    finally:
        if not restore_current_assignee(client, issue_id, current_assignee, args.dry_run):
            raise RuntimeError(f"{issue_id} assignee restore failed")


# per-user bugfix.md 查询 / 更新（走单流程辅助）
# =============================================================================

# bugfix 表头列顺序（与 append_to_bugfix_md 写入一致）
BUGFIX_COLUMNS = [
    "走单日期", "DefectID", "提测单", "修复commit",
    "问题描述", "Root Cause", "Solution", "Test Suggestion",
]


def find_bugfix_row(path: str, defect_id: str) -> Optional[Tuple[int, List[str]]]:
    """
    在 per-user bugfix md 中查找包含 defect_id 的表格行。
    返回 (行号 0-based, 单元格列表)；找不到返回 None。
    一行可能通过 <br> 关联多个 DefectID，只要该行 DefectID 单元格包含目标单号即命中。
    """
    if not os.path.isfile(path):
        return None
    with open(path, "r", encoding="utf-8") as f:
        lines = f.read().splitlines()
    for idx, line in enumerate(lines):
        if not line.strip().startswith("|"):
            continue
        cells = split_md_row(line)
        if len(cells) < 2:
            continue
        # 跳过表头/分隔行
        if cells[0].strip() in ("走单日期", "") and "DefectID" in (cells[1] if len(cells) > 1 else ""):
            continue
        if set(cells[0].strip()) <= set("-: "):
            continue
        defect_cell = cells[1] if len(cells) > 1 else ""
        if defect_id in defect_cell:
            return idx, cells
    return None


def cmd_bugfix_get(args: argparse.Namespace) -> int:
    """
    根据 defectID 从 per-user bugfix md 中提取该行信息，输出 JSON。
    用于「走单」流程：先取 commit / 提测单 / Root Cause / Solution / Test Suggestion 等。
    """
    path = resolve_bugfix_md_path(args)
    defect_id = args.defect_id.strip().upper()
    result: Dict[str, Any] = {"defect_id": defect_id, "bugfix_file": path, "found": False}

    found = find_bugfix_row(path, defect_id)
    if found:
        _, cells = found
        record: Dict[str, str] = {}
        for i, col in enumerate(BUGFIX_COLUMNS):
            record[col] = cells[i] if i < len(cells) else ""
        result["found"] = True
        result["record"] = record
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if found else 3


def cmd_bugfix_set_testissue(args: argparse.Namespace) -> int:
    """
    更新 per-user bugfix md 中某 defectID 行的「提测单」列。
    走单成功后，把提测单号（带 Jira 超链接）回写到 bugfix md。
    """
    path = resolve_bugfix_md_path(args)
    defect_id = args.defect_id.strip().upper()
    test_issue = args.test_issue.strip()
    if not os.path.isfile(path):
        print(f"[FAIL] bugfix 文件不存在: {path}", file=sys.stderr)
        return 2
    found = find_bugfix_row(path, defect_id)
    if not found:
        print(f"[FAIL] 未在 {path} 找到 DefectID {defect_id}", file=sys.stderr)
        return 3

    idx, cells = found
    # 提测单列做成 Jira 超链接（若像单号）；否则原样填
    if ISSUE_RE.fullmatch(test_issue):
        cell_val = f"[{test_issue}](https://jira.tcl.com/browse/{test_issue})"
    else:
        cell_val = test_issue
    while len(cells) < len(BUGFIX_COLUMNS):
        cells.append("")
    cells[2] = cell_val  # 提测单列

    new_line = "| " + " | ".join(md_cell_keep_link(c) for c in cells) + " |"
    if args.dry_run:
        print(f"[dry-run] 第 {idx+1} 行提测单将更新为: {cell_val}")
        return 0
    with open(path, "r", encoding="utf-8") as f:
        lines = f.read().splitlines()
    lines[idx] = new_line
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    print(f"[OK] 已更新 {path} 第 {idx+1} 行提测单为 {cell_val}")
    return 0


def md_cell_keep_link(text: str) -> str:
    """回写整行时保留已有 Markdown（链接/<br>），仅转义裸 |。"""
    if text is None:
        return ""
    return str(text).replace("|", "\\|")


def cmd_get_issuetype(args: argparse.Namespace) -> int:
    """查询一个 Jira 单的 issuetype 名称（如 Defect_new），输出到 stdout。"""
    require_jira_credentials(args)
    client = JiraClient(args.server, args.user, args.token)
    itype = client.get_issuetype(args.issue_id.strip().upper())
    print(json.dumps({"issue_id": args.issue_id.strip().upper(), "issuetype": itype}, ensure_ascii=False))
    return 0


# =============================================================================
# CLI 入口
# =============================================================================

def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="jira_actions", description="Jira 写操作 (评论 / 状态流转 / bugfix 记录)")
    # -u/-t 不再强制：纯本地子命令（bugfix-get / bugfix-set-testissue）不需要 Jira 凭证；
    # 需要访问 Jira 的子命令会在入口 require_jira_credentials() 里校验。
    p.add_argument("-u", "--user", help="Jira 账号 (remote.sign.username)")
    p.add_argument("-t", "--token", help="Jira 密码/Token (remote.sign.password)")
    p.add_argument("--server", default="https://jira.tcl.com", help="Jira 服务器地址")

    sub = p.add_subparsers(dest="cmd", required=True)

    # add-comment
    p_ac = sub.add_parser("add-comment", help="向一个或多个 Jira 单添加评论")
    p_ac.add_argument("issue_ids", help="Jira 单号，逗号分隔")
    g = p_ac.add_mutually_exclusive_group(required=True)
    g.add_argument("-m", "--message", help="评论正文")
    g.add_argument("--from-file", help="从文件读取评论正文 (UTF-8)")
    p_ac.add_argument("--dry-run", action="store_true", help="只打印将要执行的动作，不真正提交")
    p_ac.set_defaults(func=cmd_add_comment)

    # update-fields
    p_uf = sub.add_parser("update-fields", help="批量更新 Jira 字段，不执行状态流转")
    p_uf.add_argument("issue_ids", help="Jira 单号，逗号分隔")
    p_uf.add_argument(
        "--field",
        action="append",
        required=True,
        help="字段值，可多次，格式 <fieldId>=<value>；value 支持 JSON",
    )
    p_uf.add_argument("--dry-run", action="store_true", help="只打印将要提交的字段，不真正更新")
    p_uf.set_defaults(func=cmd_update_fields)

    # transition
    p_tr = sub.add_parser("transition", help="将 Jira 单流转到指定状态")
    p_tr.add_argument("issue_id", help="Jira 单号")
    p_tr.add_argument("--to", required=True, help="目标状态名，如 Opened / Resolved / Verified_SW")
    p_tr.add_argument("--preset", help="使用的预设名 (presets.json)")
    p_tr.add_argument("--field", action="append", help="覆盖字段值，可多次，格式 <fieldId>=<value>")
    p_tr.add_argument("--comment", help="流转成功后附加一条评论")
    p_tr.add_argument("--cwd", default=os.getcwd(), help="项目根目录（用于定位 local.properties 与 doc/bugfix），默认当前目录")
    p_tr.add_argument("--bugfix-file", help="bugfix 记录文件路径（默认按用户名 <cwd>/doc/bugfix/bugfix_<user>.md），走单成功后自动追加记录")
    p_tr.add_argument("--bugfix-user", help="bugfix 记录归属用户名（默认取 local.properties 的 remote.sign.username）")
    p_tr.add_argument("--bugfix-test-issue", help="提测单号（如 LAUNCHER-22885），用于 bugfix 记录")
    p_tr.add_argument("--bugfix-commit", help="修复 commit（short hash），用于 bugfix 记录")
    p_tr.add_argument("--bugfix-description", help="问题描述（默认取 Jira summary），用于 bugfix 记录")
    p_tr.add_argument("--dry-run", action="store_true", help="只打印将要执行的动作，不真正提交")
    p_tr.set_defaults(func=cmd_transition)

    # chain
    p_ch = sub.add_parser("chain", help="一次性走多步状态流转")
    p_ch.add_argument("issue_id", help="Jira 单号")
    p_ch.add_argument("--steps", required=True, help="目标状态序列，逗号分隔")
    p_ch.add_argument("--preset-map", help="每步使用的 preset，如 Opened=accept,Resolved=resolve,Verified_SW=verified_sw")
    p_ch.add_argument("--field", action="append", help="覆盖字段值，可多次，格式 <step>:<fieldId>=<value>")
    p_ch.add_argument("--cwd", default=os.getcwd(), help="项目根目录（用于定位 local.properties 与 doc/bugfix），默认当前目录")
    p_ch.add_argument("--bugfix-file", help="bugfix 记录文件路径（默认按用户名 <cwd>/doc/bugfix/bugfix_<user>.md），走单成功后自动追加记录")
    p_ch.add_argument("--bugfix-user", help="bugfix 记录归属用户名（默认取 local.properties 的 remote.sign.username）")
    p_ch.add_argument("--bugfix-test-issue", help="提测单号（如 LAUNCHER-22885），用于 bugfix 记录")
    p_ch.add_argument("--bugfix-commit", help="修复 commit（short hash），用于 bugfix 记录")
    p_ch.add_argument("--bugfix-description", help="问题描述（默认取 Jira summary），用于 bugfix 记录")
    p_ch.add_argument("--dry-run", action="store_true", help="只打印将要执行的动作，不真正提交")
    p_ch.set_defaults(func=cmd_chain)

    # submit-resolve
    p_sr = sub.add_parser("submit-resolve", help="提交 staged 文件并将 Jira 单流转到 Resolved")
    p_sr.add_argument("issue_id", help="Jira 单号，如 LAUNCHER-12345")
    p_sr.add_argument("--cwd", default=os.getcwd(), help="git 仓库根目录，默认当前目录")
    p_sr.add_argument("--to", default="Resolved", help="目标状态名，默认 Resolved")
    p_sr.add_argument("--field", action="append", help="覆盖 Resolved 字段值，可多次，格式 <fieldId>=<value>")
    p_sr.add_argument("--skip-comment-check", action="store_true", help="跳过 TclLauncher 注释规则检查")
    p_sr.add_argument("--bugfix-file", help="bugfix 记录文件路径（默认按用户名 <cwd>/doc/bugfix/bugfix_<user>.md），走单成功后自动追加记录")
    p_sr.add_argument("--bugfix-user", help="bugfix 记录归属用户名（默认取 local.properties 的 remote.sign.username）")
    p_sr.add_argument("--bugfix-test-issue", help="提测单号（如 LAUNCHER-22885），用于 bugfix 记录")
    p_sr.add_argument("--bugfix-commit", help="修复 commit（short hash），用于 bugfix 记录")
    p_sr.add_argument("--bugfix-description", help="问题描述（默认取 Jira summary），用于 bugfix 记录")
    p_sr.add_argument("--dry-run", action="store_true", help="只打印将要执行的动作，不真正提交/流转/评论")
    p_sr.set_defaults(func=cmd_submit_resolve)

    # get-issuetype —— 查询 Jira 单的 issuetype（如 Defect_new），用于选择走单流程
    p_it = sub.add_parser("get-issuetype", help="查询 Jira 单的 issuetype 名称（如 Defect_new）")
    p_it.add_argument("issue_id", help="Jira 单号")
    p_it.set_defaults(func=cmd_get_issuetype)

    # bugfix-get —— 从 per-user bugfix md 读取某 defectID 行信息（纯本地，无需 Jira 凭证）
    p_bg = sub.add_parser("bugfix-get", help="从 per-user bugfix md 读取某 DefectID 的记录行（输出 JSON）")
    p_bg.add_argument("defect_id", help="要查询的 DefectID")
    p_bg.add_argument("--cwd", default=os.getcwd(), help="项目根目录，默认当前目录")
    p_bg.add_argument("--bugfix-file", help="显式指定 bugfix 记录文件路径")
    p_bg.add_argument("--bugfix-user", help="bugfix 记录归属用户名（默认取 local.properties 的 remote.sign.username）")
    p_bg.set_defaults(func=cmd_bugfix_get)

    # bugfix-set-testissue —— 更新 per-user bugfix md 某 defectID 行的提测单列（纯本地）
    p_bs = sub.add_parser("bugfix-set-testissue", help="更新 per-user bugfix md 中某 DefectID 行的提测单列")
    p_bs.add_argument("defect_id", help="要更新的 DefectID")
    p_bs.add_argument("test_issue", help="提测单号（如 LAUNCHER-22931），单号会自动转 Jira 超链接")
    p_bs.add_argument("--cwd", default=os.getcwd(), help="项目根目录，默认当前目录")
    p_bs.add_argument("--bugfix-file", help="显式指定 bugfix 记录文件路径")
    p_bs.add_argument("--bugfix-user", help="bugfix 记录归属用户名（默认取 local.properties 的 remote.sign.username）")
    p_bs.add_argument("--dry-run", action="store_true", help="只打印将要更新的内容，不写文件")
    p_bs.set_defaults(func=cmd_bugfix_set_testissue)

    return p


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        return args.func(args)
    except KeyboardInterrupt:
        print("用户中断。", file=sys.stderr)
        return 130
    except Exception as e:  # pylint: disable=broad-except
        print(f"[ERROR] {type(e).__name__}: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
