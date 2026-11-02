#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
proguard — Launcher ProGuard/R8 mapping 堆栈反混淆脚本

输入 Launcher 版本号，自动完成：
  1. 用 JQL 在 Jira 找到对应「应用提测单(Jenkins)」；
  2. 读取该单「预发布路径」(customfield_11106)；
  3. 从预发布路径下载 mapping zip（默认 tclWithQuickstepPhoneRelease_mapping.zip）；
  4. 解压出 mapping.txt，用 R8 风格解析（支持行号区间 / inline 帧 / 合成 lambda 类名）；
  5. 反混淆传入的崩溃 log，输出反混淆结果。

凭据：从项目根目录 local.properties 读取 remote.sign.username / remote.sign.password，
      Jira 与 teleweb（域账号）共用这一套。

用法示例：
  python deobfuscate.py v10.2634.01.1701.G01.1 --log-file crash.log
  python deobfuscate.py v10.2634.01.1701.G01.1 --log "at oy0.run(...:170)"
  type crash.log | python deobfuscate.py v10.2634.01.1701.G01.1
  python deobfuscate.py v10.2634.01.1701.G01.1 --log-file crash.log --out result.log

只依赖 Python 标准库。
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import ssl
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from typing import Dict, List, Optional, Tuple


JIRA_SERVER = "https://jira.tcl.com"
DEFAULT_ISSUE_TYPE = "应用提测单(Jenkins)"
DEFAULT_PROJECT = "TclLauncher"
DEFAULT_MAPPING_NAME = "tclWithQuickstepPhoneRelease_mapping.zip"
RELEASE_PATH_FIELD = "customfield_11106"  # 预发布路径


# =============================================================================
# 凭据 / HTTP
# =============================================================================

def read_local_properties(cwd: str) -> Dict[str, str]:
    """读取 local.properties 中的 remote.sign.username / password。"""
    path = os.path.join(cwd, "local.properties")
    result: Dict[str, str] = {}
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                s = line.strip()
                if s.startswith("#") or "=" not in s:
                    continue
                k, _, v = s.partition("=")
                k = k.strip()
                # local.properties 的属性值可能包含转义字符，如 \#。
                v = v.strip().replace("\\#", "#").replace("\\:", ":").replace("\\=", "=")
                if k in ("remote.sign.username", "remote.sign.password"):
                    result[k] = v
    except OSError as e:
        raise RuntimeError(f"无法读取 local.properties: {e}")
    return result


def make_ssl_context() -> ssl.SSLContext:
    ctx = ssl._create_unverified_context()
    try:
        ctx.options |= 0x4  # OP_LEGACY_SERVER_CONNECT，兼容旧版 Apache
    except Exception:
        pass
    return ctx


def basic_auth_header(user: str, pwd: str) -> str:
    return "Basic " + base64.b64encode(f"{user}:{pwd}".encode()).decode()


def http_get_json(url: str, auth: str, ctx: ssl.SSLContext) -> dict:
    req = urllib.request.Request(url)
    req.add_header("Authorization", auth)
    req.add_header("Accept", "application/json")
    r = urllib.request.urlopen(req, context=ctx, timeout=60)
    return json.loads(r.read().decode("utf-8", errors="replace"))


# =============================================================================
# 1) 版本号 -> 提测单 -> 预发布路径
# =============================================================================

def find_test_issue(version: str, auth: str, ctx: ssl.SSLContext,
                    project: str = DEFAULT_PROJECT,
                    issue_type: str = DEFAULT_ISSUE_TYPE) -> Tuple[str, str, str]:
    """
    根据版本号查提测单，返回 (issue_key, summary, release_path)。
    JQL 用 text ~ 全文匹配（summary ~ 对带点版本串会分词失效），再本地精确子串过滤。
    """
    base = f'project = {project} AND type = "{issue_type}"'
    jql = f'{base} AND text ~ "{version}" ORDER BY created DESC'
    url = (JIRA_SERVER + "/rest/api/2/search?jql="
           + urllib.parse.quote(jql)
           + "&maxResults=50&fields=summary," + RELEASE_PATH_FIELD)
    data = http_get_json(url, auth, ctx)

    issues = data.get("issues", [])
    # 精确子串命中 summary 的优先
    hits = [i for i in issues if version in (i["fields"].get("summary") or "")]
    chosen = hits[0] if hits else (issues[0] if issues else None)

    if not chosen:
        raise RuntimeError(f"未找到包含 {version!r} 的提测单（project={project}, type={issue_type}）")

    if len(hits) > 1:
        print(f"[WARN] 命中多个提测单，使用第一个 {chosen['key']}：", file=sys.stderr)
        for i in hits:
            print(f"       {i['key']} | {i['fields'].get('summary')}", file=sys.stderr)

    key = chosen["key"]
    summary = chosen["fields"].get("summary") or ""
    release_path = chosen["fields"].get(RELEASE_PATH_FIELD)

    # 兜底：字段没取到就再单独拉一次
    if not release_path:
        issue = http_get_json(
            JIRA_SERVER + f"/rest/api/2/issue/{key}?fields={RELEASE_PATH_FIELD}", auth, ctx)
        release_path = (issue.get("fields") or {}).get(RELEASE_PATH_FIELD)

    if not release_path:
        raise RuntimeError(f"提测单 {key} 没有预发布路径（{RELEASE_PATH_FIELD}）")

    return key, summary, str(release_path).strip()


def get_issue_release_path(defect_id: str, auth: str,
                           ctx: ssl.SSLContext) -> Tuple[str, str, str]:
    """
    直接按提测单号取 (issue_key, summary, release_path)，跳过版本查询。
    """
    key = defect_id.strip().upper()
    url = (JIRA_SERVER + f"/rest/api/2/issue/{key}"
           + f"?fields=summary,{RELEASE_PATH_FIELD}")
    try:
        issue = http_get_json(url, auth, ctx)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            raise RuntimeError(f"提测单 {key} 不存在")
        raise RuntimeError(f"读取提测单 {key} 失败：HTTP {e.code} {e.reason}")

    fields = issue.get("fields") or {}
    summary = fields.get("summary") or ""
    release_path = fields.get(RELEASE_PATH_FIELD)
    if not release_path:
        raise RuntimeError(f"提测单 {key} 没有预发布路径（{RELEASE_PATH_FIELD}）")
    return key, summary, str(release_path).strip()


# =============================================================================
# 2) 下载 mapping zip + 解压
# =============================================================================

def download_mapping(release_path: str, mapping_name: str, out_dir: str,
                     auth: str, ctx: ssl.SSLContext, force: bool = False) -> str:
    """下载 mapping zip 到 out_dir，返回 zip 路径。已存在且有效则跳过。"""
    os.makedirs(out_dir, exist_ok=True)
    url = release_path.rstrip("/") + "/" + mapping_name
    zip_path = os.path.join(out_dir, mapping_name)

    if not force and os.path.isfile(zip_path) and os.path.getsize(zip_path) > 0:
        try:
            with zipfile.ZipFile(zip_path) as z:
                z.namelist()
            print(f"[OK] 复用已下载的 mapping：{zip_path}")
            return zip_path
        except zipfile.BadZipFile:
            pass  # 无效则重下

    print(f"[..] 下载 mapping：{url}")
    req = urllib.request.Request(url)
    req.add_header("Authorization", auth)
    try:
        r = urllib.request.urlopen(req, context=ctx, timeout=300)
        data = r.read()
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"下载失败 HTTP {e.code} {e.reason}: {url}")

    with open(zip_path, "wb") as f:
        f.write(data)

    # 校验
    try:
        with zipfile.ZipFile(zip_path) as z:
            names = z.namelist()
    except zipfile.BadZipFile:
        raise RuntimeError("下载内容不是有效 zip（可能是登录页/权限不足）")

    print(f"[OK] 已下载 {zip_path}（{len(data)} bytes, {len(names)} entries）")
    return zip_path


def extract_mapping_txt(zip_path: str, out_dir: str) -> str:
    """解压并返回 mapping.txt 路径。"""
    extract_dir = os.path.join(out_dir, "extracted")
    os.makedirs(extract_dir, exist_ok=True)
    with zipfile.ZipFile(zip_path) as z:
        z.extractall(extract_dir)
    for root, _dirs, files in os.walk(extract_dir):
        if "mapping.txt" in files:
            return os.path.join(root, "mapping.txt")
    raise RuntimeError("zip 中未找到 mapping.txt")


# =============================================================================
# 3) R8 风格 mapping 解析 + retrace
# =============================================================================

# 堆栈帧：可能带 logcat 前缀，如
#   "08-19 ... E AndroidRuntime: \tat oy0.run(...:170)"
#   "\tat android.os.Handler.handleCallback(Handler.java:1095)"
# prefix 捕获 "at" 之前的全部内容（含 logcat 头 + 缩进），retrace 时原样保留。
FRAME_RE = re.compile(
    r'^(?P<prefix>.*?\b)at\s+(?P<cls>[\w$.]+)\.(?P<method>[\w$<>]+)'
    r'\((?P<file>[^):]*)(?::(?P<line>\d+))?\)\s*$'
)
# 类头：  original.Class -> obf:
CLASS_HEADER_RE = re.compile(r'^(?P<orig>\S.*?) -> (?P<obf>\S+):\s*$')
# 成员行（缩进）：  [a:b:]returnType [holder.]method(args)[:s1[:s2]] -> obfName
MEMBER_RE = re.compile(
    r'^\s+(?:(?P<os>\d+):(?P<oe>\d+):)?'
    r'(?P<sig>.+?)'
    r'(?::(?P<ss>\d+)(?::(?P<se>\d+))?)?'
    r'\s+->\s+(?P<obf>\S+)\s*$'
)
# 源文件注释：  # {"id":"sourceFile","fileName":"X.java"}
SOURCEFILE_RE = re.compile(r'"id"\s*:\s*"sourceFile"\s*,\s*"fileName"\s*:\s*"([^"]+)"')
# 从方法签名里拆出 returnType / holder / name
SIG_RE = re.compile(r'^(?P<ret>[\w$.\[\]]+)\s+(?P<qual>[\w$.]+)\((?P<args>.*)\)\s*$')


class Member:
    __slots__ = ("obf_start", "obf_end", "orig_name", "holder", "src_start",
                 "src_end", "raw_sig")

    def __init__(self, obf_start, obf_end, orig_name, holder, src_start, src_end, raw_sig):
        self.obf_start = obf_start
        self.obf_end = obf_end
        self.orig_name = orig_name
        self.holder = holder
        self.src_start = src_start
        self.src_end = src_end
        self.raw_sig = raw_sig


class R8Retracer:
    """R8 mapping 解析器：支持行号区间、inline 帧展开、合成 lambda 类名。"""

    def __init__(self):
        self.class_lookup: Dict[str, str] = {}        # obf -> original class
        self.source_file: Dict[str, str] = {}         # obf class -> source file
        self.members: Dict[str, Dict[str, List[Member]]] = {}  # obf class -> obf method -> [Member]

    def load(self, path: str, interest: Optional[set] = None) -> None:
        """
        解析 mapping.txt。
        interest: 只对这些混淆类名建立成员索引（None 表示全部；建议传 log 中的候选类以省内存）。
        类名映射（obf->orig）始终全量记录，供异常类型反混淆使用。
        """
        print(f"[..] 解析 mapping：{path}")
        cur_obf = None
        record_members = False
        with open(path, "r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                if not line.strip():
                    continue
                # 注释：可能是 sourceFile
                if line.lstrip().startswith("#"):
                    if record_members and cur_obf:
                        m = SOURCEFILE_RE.search(line)
                        if m and cur_obf not in self.source_file:
                            self.source_file[cur_obf] = m.group(1)
                    continue

                # 非缩进 -> 类头
                if not (line[0] == " " or line[0] == "\t"):
                    ch = CLASS_HEADER_RE.match(line)
                    if ch:
                        orig = ch.group("orig")
                        obf = ch.group("obf")
                        self.class_lookup[obf] = orig
                        cur_obf = obf
                        record_members = (interest is None) or (obf in interest)
                        if record_members:
                            self.members.setdefault(obf, {})
                    else:
                        cur_obf = None
                        record_members = False
                    continue

                # 缩进 -> 成员行（仅对感兴趣的类解析）
                if not record_members or cur_obf is None:
                    continue
                mm = MEMBER_RE.match(line)
                if not mm:
                    continue
                sig = mm.group("sig").strip()
                sm = SIG_RE.match(sig)
                if not sm:
                    continue  # 字段行等，忽略
                qual = sm.group("qual")
                if "." in qual:
                    holder, name = qual.rsplit(".", 1)
                else:
                    holder, name = self.class_lookup.get(cur_obf, cur_obf), qual
                obf_start = int(mm.group("os")) if mm.group("os") else None
                obf_end = int(mm.group("oe")) if mm.group("oe") else None
                src_start = int(mm.group("ss")) if mm.group("ss") else None
                src_end = int(mm.group("se")) if mm.group("se") else None
                obf_method = mm.group("obf")
                self.members[cur_obf].setdefault(obf_method, []).append(
                    Member(obf_start, obf_end, name, holder, src_start, src_end, sig)
                )
        print(f"[OK] 类映射 {len(self.class_lookup)}，已索引成员的类 {len(self.members)}")

    # ---- retrace ----------------------------------------------------------

    def _orig_line(self, mem: Member, line: Optional[int]) -> Optional[int]:
        if line is None:
            return None
        if mem.src_start is None:
            # 无源行映射：若有 obf 区间则用行号本身，否则原样
            return line
        if (mem.src_end is not None and mem.obf_start is not None
                and mem.obf_end is not None
                and mem.src_end != mem.src_start
                and (mem.obf_end - mem.obf_start) == (mem.src_end - mem.src_start)):
            return mem.src_start + (line - mem.obf_start)
        return mem.src_start

    def _match_members(self, obf_cls: str, obf_method: str,
                       line: Optional[int]) -> List[Member]:
        by_method = self.members.get(obf_cls, {}).get(obf_method)
        if not by_method:
            return []
        if line is None:
            return by_method[:1]
        matched = [m for m in by_method
                   if m.obf_start is not None and m.obf_start <= line <= m.obf_end]
        if matched:
            return matched
        # 行号未落入任何区间，退化为第一个
        return by_method[:1]

    def retrace_frame(self, prefix: str, obf_cls: str, obf_method: str,
                      file: str, line: Optional[int]) -> List[str]:
        orig_cls = self.class_lookup.get(obf_cls, obf_cls)
        src_file = self.source_file.get(obf_cls)
        if not src_file:
            simple = orig_cls.split(".")[-1].split("$")[0]
            src_file = f"{simple}.java" if simple else (file or "Unknown Source")

        members = self._match_members(obf_cls, obf_method, line)
        out: List[str] = []
        if not members:
            # 无成员映射（如合成 lambda 类）：至少反混淆类名，保留方法名
            note = ""
            if "$$ExternalSyntheticLambda" in orig_cls or "$$Lambda" in orig_cls:
                note = "  # synthetic lambda"
            loc = f"{src_file}:{line}" if line is not None else (file or "Unknown Source")
            out.append(f"{prefix}at {orig_cls}.{obf_method}({loc}){note}")
            return out

        # inline 展开：文件里同一 (method,line) 的多条即内联链，逐帧输出
        for mem in members:
            oline = self._orig_line(mem, line)
            holder = mem.holder
            # holder 若是原始类全名就用它，否则用 orig_cls
            disp_cls = holder if ("." in holder) else orig_cls
            disp_file = src_file
            if disp_cls != orig_cls:
                simple = disp_cls.split(".")[-1].split("$")[0]
                disp_file = f"{simple}.java"
            loc = f"{disp_file}:{oline}" if oline is not None else (file or "Unknown Source")
            out.append(f"{prefix}at {disp_cls}.{mem.orig_name}({loc})")
        return out

    def retrace_text(self, text: str) -> str:
        lines_out: List[str] = []
        for raw in text.splitlines():
            fm = FRAME_RE.match(raw)
            if fm:
                line = int(fm.group("line")) if fm.group("line") else None
                frames = self.retrace_frame(
                    fm.group("prefix"), fm.group("cls"), fm.group("method"),
                    fm.group("file"), line)
                lines_out.extend(frames)
                continue
            # 非帧行：反混淆异常类型（仅点分且能整词命中 class_lookup 的 token，
            # 避免把消息里的 null/on/invoke 等普通词误当短混淆类名替换）
            lines_out.append(self._retrace_nonframe(raw))
        return "\n".join(lines_out)

    def _retrace_nonframe(self, raw: str) -> str:
        def repl(m: re.Match) -> str:
            tok = m.group(0)
            # 仅替换含包名（带点）的完整混淆类名，短裸词一律不动
            if "." not in tok:
                return tok
            return self.class_lookup.get(tok, tok)
        return re.sub(r'[\w$]+(?:\.[\w$]+)+', repl, raw)


def extract_candidate_classes(log_text: str) -> set:
    """从 log 里提取所有 'at <class>.<method>(' 的混淆类名，作为成员索引的白名单。"""
    cands = set()
    for m in FRAME_RE.finditer(log_text):
        cands.add(m.group("cls"))
    # 有些 log 缩进/格式不同，补一个宽松匹配
    for m in re.finditer(r'at\s+([\w$.]+)\.[\w$<>]+\(', log_text):
        cands.add(m.group(1))
    return cands


# =============================================================================
# 主流程
# =============================================================================

def read_log_input(args: argparse.Namespace) -> str:
    if args.log_file:
        with open(args.log_file, "r", encoding="utf-8", errors="replace") as f:
            return f.read()
    if args.log:
        return args.log
    if not sys.stdin.isatty():
        return sys.stdin.read()
    return ""


def main() -> int:
    p = argparse.ArgumentParser(
        prog="deobfuscate",
        description="按 Launcher 版本号自动下载 mapping 并反混淆崩溃 log")
    p.add_argument("version", nargs="?",
                   help="Launcher 版本号，如 v10.2634.01.1701.G01.1（与 --from-defect 二选一）")
    p.add_argument("--from-defect", "--issue",
                   help="直接指定提测单号（如 LAUNCHER-22999），跳过版本查询")
    p.add_argument("--log-file", help="崩溃 log 文件路径")
    p.add_argument("--log", help="直接传入 log 文本")
    p.add_argument("--out", help="反混淆结果输出文件（默认 stdout）")
    p.add_argument("--mapping-name", default=DEFAULT_MAPPING_NAME,
                   help=f"mapping zip 名，默认 {DEFAULT_MAPPING_NAME}")
    p.add_argument("--cwd", default=os.getcwd(),
                   help="项目根目录（读 local.properties），默认当前目录")
    p.add_argument("--out-dir", help="mapping 下载/解压目录，默认 <cwd>/mapping/<version>")
    p.add_argument("--project", default=DEFAULT_PROJECT, help="Jira project，默认 TclLauncher")
    p.add_argument("--issue-type", default=DEFAULT_ISSUE_TYPE)
    p.add_argument("--force", action="store_true", help="强制重新下载 mapping")
    p.add_argument("--user", help="覆盖 Jira/teleweb 用户名（默认取 local.properties）")
    p.add_argument("--password", help="覆盖密码（默认取 local.properties）")
    args = p.parse_args()

    if not args.version and not args.from_defect:
        print("[ERROR] 需提供版本号（位置参数）或 --from-defect <提测单号> 之一", file=sys.stderr)
        return 2

    log_text = read_log_input(args)
    if not log_text.strip():
        print("[ERROR] 未提供 log（用 --log-file / --log 或管道 stdin）", file=sys.stderr)
        return 2

    # 凭据
    user = args.user
    pwd = args.password
    if not user or not pwd:
        props = read_local_properties(args.cwd)
        user = user or props.get("remote.sign.username")
        pwd = pwd or props.get("remote.sign.password")
    if not user or not pwd:
        print("[ERROR] 缺少凭据：local.properties 无 remote.sign.username/password，"
              "或用 --user/--password 指定", file=sys.stderr)
        return 2

    auth = basic_auth_header(user, pwd)
    ctx = make_ssl_context()

    # 1) 定位提测单 -> 预发布路径（按单号直取 或 按版本号查）
    try:
        if args.from_defect:
            key, summary, release_path = get_issue_release_path(
                args.from_defect, auth, ctx)
        else:
            key, summary, release_path = find_test_issue(
                args.version, auth, ctx, args.project, args.issue_type)
    except Exception as e:
        print(f"[ERROR] 定位提测单失败：{e}", file=sys.stderr)
        return 1
    print(f"[OK] 提测单：{key}")
    print(f"     summary: {summary}")
    print(f"     预发布路径: {release_path}")

    # 2) 下载 + 解压 mapping
    out_tag = _safe_name(args.version or key)
    out_dir = args.out_dir or os.path.join(args.cwd, "mapping", out_tag)
    try:
        zip_path = download_mapping(release_path, args.mapping_name, out_dir, auth, ctx, args.force)
        mapping_txt = extract_mapping_txt(zip_path, out_dir)
    except Exception as e:
        print(f"[ERROR] 下载/解压 mapping 失败：{e}", file=sys.stderr)
        return 1

    # 3) 解析 + retrace
    retracer = R8Retracer()
    interest = extract_candidate_classes(log_text)
    retracer.load(mapping_txt, interest=interest if interest else None)
    result = retracer.retrace_text(log_text)

    # 输出
    ver_label = args.version or "-"
    header = (f"# 反混淆结果 | version={ver_label} | issue={key} | "
              f"mapping={args.mapping_name}\n"
              f"{'=' * 60}\n")
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(header + result + "\n")
        print(f"[OK] 已写入 {args.out}")
    else:
        print("\n" + header + result)
    return 0


def _safe_name(s: str) -> str:
    return re.sub(r'[^\w.\-]+', "_", s)


if __name__ == "__main__":
    sys.exit(main())
