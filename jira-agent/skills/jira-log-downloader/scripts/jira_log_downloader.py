#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Jira 附件（log/mapping 等）下载工具。

从指定 Jira 单下载所有附件到本地目录，目录名按「月份+日期+defectID」生成，
例如 2026-08-17 下载 SOC17MT6878GL-7214 的附件时目录名为 0817_SOC17MT6878GL-7214。

凭证来源：
- 优先从命令行 -u/-t 传入；
- 否则自动从项目根目录 local.properties 读取 remote.sign.username / remote.sign.password
  （Java properties 转义会被还原，如 \\# -> #）。

用法示例：
    python jira_log_downloader.py SOC17MT6878GL-7214
    python jira_log_downloader.py SOC17MT6878GL-7214 --out D:\\download
    python jira_log_downloader.py SOC17MT6878GL-7214 --server https://jira.tcl.com --list-only
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.client
import json
import os
import re
import shutil
import ssl
import stat
import sys
import time
import tarfile
import tempfile
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import zipfile
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import quote, urljoin, urlsplit

try:
    import py7zr  # type: ignore
    _HAS_PY7ZR = True
except ImportError:  # pragma: no cover
    py7zr = None  # type: ignore
    _HAS_PY7ZR = False


# =============================================================================
# 配置加载
# =============================================================================

def find_local_properties(start_dir: str) -> Optional[str]:
    """从 start_dir 向上查找项目根目录的 local.properties。"""
    cur = os.path.abspath(start_dir)
    while True:
        candidate = os.path.join(cur, "local.properties")
        if os.path.isfile(candidate):
            return candidate
        parent = os.path.dirname(cur)
        if parent == cur:
            return None
        cur = parent


def unescape_java_properties(value: str) -> str:
    """还原 Java .properties 值中的常见转义序列（\\# \\: \\= \\\\ \\n 等）。"""
    out = []
    i = 0
    n = len(value)
    while i < n:
        ch = value[i]
        if ch == "\\" and i + 1 < n:
            nxt = value[i + 1]
            mapping = {
                "n": "\n",
                "t": "\t",
                "r": "\r",
                "f": "\f",
                "\\": "\\",
            }
            if nxt in mapping:
                out.append(mapping[nxt])
                i += 2
                continue
            # \# \: \= \! 等：去掉反斜杠，保留原字符
            if nxt in "#:=! ":
                out.append(nxt)
                i += 2
                continue
            out.append(ch)
            i += 1
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def load_properties(path: str) -> Dict[str, str]:
    """解析 .properties 文件，返回键值字典（值已还原转义）。"""
    props: Dict[str, str] = {}
    with open(path, "r", encoding="utf-8") as f:
        for raw in f:
            line = raw.rstrip("\n")
            # 去掉注释行与空行
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or stripped.startswith("!"):
                continue
            # 处理行尾续行符（反斜杠结尾）
            if "=" not in line and ":" not in line:
                continue
            # 找到第一个未转义的分隔符
            sep_idx = -1
            for idx, ch in enumerate(line):
                if ch in "=:":
                    # 反斜杠前的 '=' 或 ':' 是转义的，跳过
                    backslash_count = 0
                    j = idx - 1
                    while j >= 0 and line[j] == "\\":
                        backslash_count += 1
                        j -= 1
                    if backslash_count % 2 == 0:
                        sep_idx = idx
                        break
            if sep_idx < 0:
                continue
            key = line[:sep_idx].strip()
            value = line[sep_idx + 1:].lstrip()
            props[key] = unescape_java_properties(value)
    return props


def load_credentials(start_dir: str) -> Tuple[str, str]:
    """从 local.properties 读取 Jira 凭证，返回 (username, password)。"""
    lp = find_local_properties(start_dir)
    if not lp:
        raise RuntimeError("未找到 local.properties，请用 -u/-t 显式传入凭证")
    props = load_properties(lp)
    username = props.get("remote.sign.username", "").strip()
    password = props.get("remote.sign.password", "")
    if not username or not password:
        raise RuntimeError(
            "local.properties 缺少 remote.sign.username / remote.sign.password，"
            "请用 -u/-t 显式传入凭证"
        )
    return username, password


# =============================================================================
# HTTP 客户端
# =============================================================================

class JiraClient:
    """极简 Jira REST v2 客户端，支持下载附件。"""

    def __init__(self, server: str, user: str, token: str, verify_ssl: bool = False) -> None:
        self.server = server.rstrip("/")
        self.auth_header = "Basic " + base64.b64encode(
            f"{user}:{token}".encode("utf-8")
        ).decode("ascii")
        # 内网 Jira 证书可能未受系统信任，默认关闭校验。
        self.ssl_ctx = (
            ssl.create_default_context()
            if verify_ssl
            else ssl._create_unverified_context()
        )

    def _request(self, method: str, path: str) -> Tuple[int, bytes]:
        url = self.server + path
        req = urllib.request.Request(url, method=method)
        req.add_header("Authorization", self.auth_header)
        req.add_header("Accept", "application/json")
        try:
            resp = urllib.request.urlopen(req, context=self.ssl_ctx)
            return resp.status, resp.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()

    def get_issue_attachments(self, key: str) -> List[Dict[str, Any]]:
        """获取 issue 的附件列表。"""
        path = "/rest/api/2/issue/{key}?fields=attachment".format(
            key=urllib.parse.quote(key)
        )
        status, body = self._request("GET", path)
        if status != 200:
            raise RuntimeError(
                f"获取 issue {key} 失败: HTTP {status} {body.decode('utf-8', errors='replace')}"
            )
        obj = json.loads(body)
        fields = obj.get("fields") or {}
        attachments = fields.get("attachment") or []
        return attachments

    def get_issue_description(self, key: str) -> str:
        """获取 issue 的描述文本（可能包含 file-cloud log 链接）。"""
        path = "/rest/api/2/issue/{key}?fields=description".format(
            key=urllib.parse.quote(key)
        )
        status, body = self._request("GET", path)
        if status != 200:
            raise RuntimeError(
                f"获取 issue {key} 描述失败: HTTP {status} {body.decode('utf-8', errors='replace')}"
            )
        obj = json.loads(body)
        fields = obj.get("fields") or {}
        return fields.get("description") or ""

    def get_issue_comments(self, key: str) -> List[Dict[str, Any]]:
        """获取 issue 的评论列表（按创建时间升序）。"""
        path = "/rest/api/2/issue/{key}/comment".format(
            key=urllib.parse.quote(key)
        )
        status, body = self._request("GET", path)
        if status != 200:
            raise RuntimeError(
                f"获取 issue {key} 评论失败: HTTP {status} {body.decode('utf-8', errors='replace')}"
            )
        obj = json.loads(body)
        return obj.get("comments") or []

    def head_size(self, url: str) -> int:
        """通过 HEAD 请求获取远端文件大小（Content-Length），失败返回 0。"""
        if url.startswith("http://") or url.startswith("https://"):
            full_url = url
        else:
            full_url = self.server + (url if url.startswith("/") else "/" + url)
        req = urllib.request.Request(full_url, method="HEAD")
        req.add_header("User-Agent", "Mozilla/5.0")
        if full_url.startswith(self.server):
            req.add_header("Authorization", self.auth_header)
        try:
            resp = urllib.request.urlopen(req, context=self.ssl_ctx)
            return int(resp.headers.get("Content-Length") or 0)
        except Exception:
            return 0

    def download(self, url: str) -> Tuple[int, bytes, str]:
        """下载内容，返回 (status, data, filename)。

        filename 优先取自响应头 Content-Disposition；外部 file-cloud 链接不加
        Basic Auth header（其不依赖 Jira 认证），Jira 内链则保留认证。
        """
        if url.startswith("http://") or url.startswith("https://"):
            full_url = url
        else:
            full_url = self.server + (url if url.startswith("/") else "/" + url)
        req = urllib.request.Request(full_url, method="GET")
        req.add_header("User-Agent", "Mozilla/5.0")
        # 仅对 Jira 自身链接附带认证，外部 file-cloud 等链接不需要（且可能因
        # 携带 Authorization 而被 CDN 拒绝）。
        if full_url.startswith(self.server):
            req.add_header("Authorization", self.auth_header)
        try:
            resp = urllib.request.urlopen(req, context=self.ssl_ctx)
        except urllib.error.HTTPError as e:
            return e.code, e.read(), ""
        data = resp.read()
        filename = parse_content_disposition(
            resp.headers.get("Content-Disposition", "")
        )
        return resp.status, data, filename


# =============================================================================
# 目录命名
# =============================================================================

def build_target_dir(defect_id: str, out_root: str, now: Optional[time.struct_time] = None) -> str:
    """生成目标目录路径：<out_root>/<MMDD>_<defectID>。"""
    now = now or time.localtime()
    mmdd = time.strftime("%m%d", now)
    return os.path.join(out_root, f"{mmdd}_{defect_id}")


def safe_filename(name: str) -> str:
    """清洗文件名，去除路径分隔符等危险字符。"""
    name = name.replace("\\", "/").split("/")[-1]
    name = re.sub(r'[<>:"|?*]', "_", name)
    return name.strip() or "attachment"


def parse_content_disposition(header: str) -> str:
    """从 Content-Disposition 解析 filename，失败返回空串。"""
    if not header:
        return ""
    m = re.search(r"filename\*?=(?:UTF-8''|\"?)([^\";]+)", header, re.IGNORECASE)
    if not m:
        return ""
    name = m.group(1).strip().strip('"')
    try:
        name = urllib.parse.unquote(name)
    except Exception:
        pass
    return name


# 描述里需要忽略的非 log 链接（导航/任务管理页等，无下载价值）
_IGNORE_URL_HOSTS = (
    "jira.tcl.com",
    "idsaas-o.tclking.com",
    "tclking.com",
)


def extract_log_urls(text: str) -> List[str]:
    """从描述文本中提取可下载的 log 文件链接（file-cloud 等）。

    过滤掉 Jira 自身页面、任务管理页等无下载价值的导航链接。
    """
    urls: List[str] = []
    seen = set()
    for m in re.finditer(r"https?://[^\s<>\"']+", text):
        url = m.group(0).rstrip(".,;:！，。；：)")
        if url in seen:
            continue
        seen.add(url)
        host = urllib.parse.urlparse(url).netloc.lower()
        # 忽略已知导航域
        if any(ign in host for ign in _IGNORE_URL_HOSTS):
            continue
        # 只要不是导航域，一律视为候选 log 链接（file-cloud / 其他云盘）
        urls.append(url)
    return urls


def url_to_filename(url: str) -> str:
    """从 URL 推断文件名（取路径最后一段，含查询参数去重）。"""
    path = urllib.parse.urlparse(url).path
    name = path.rstrip("/").split("/")[-1]
    if not name:
        name = "log.bin"
    return safe_filename(urllib.parse.unquote(name))


# =============================================================================
# pan.tcl.com（T盘 / gc_teamwork）网盘分享链接解析
# =============================================================================

_PAN_BASE = "https://pan.tcl.com"
_PAN_PAGE_SIZE = 100
_PAN_MAX_ITEMS = 100_000


def is_pan_share_url(url: str) -> bool:
    """Recognize the exact Pan host, including the browser share-page URL."""
    return urllib.parse.urlparse(url).hostname == "pan.tcl.com"


def _pan_validate_url(url: str) -> None:
    try:
        parsed = urllib.parse.urlsplit(url)
        port = parsed.port
    except ValueError:
        raise ValueError("Invalid Pan URL") from None
    if (parsed.scheme != "https" or parsed.hostname != "pan.tcl.com"
            or port not in (None, 443) or parsed.username or parsed.password
            or parsed.fragment):
        raise ValueError("Expected an HTTPS pan.tcl.com URL")


def _pan_share_id(url: str) -> str:
    _pan_validate_url(url)
    parsed = urllib.parse.urlsplit(url)
    match = re.fullmatch(r"/s/([A-Za-z0-9_-]+)/?", parsed.path)
    if match:
        return match.group(1)
    hashes = urllib.parse.parse_qs(parsed.query).get("hash", [])
    if (parsed.path == "/web/share.html" and len(hashes) == 1
            and re.fullmatch(r"[A-Za-z0-9_-]+", hashes[0])):
        return hashes[0]
    raise ValueError("Expected /s/<share-id> or /web/share.html?hash=<share-id>")


class _PanNoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _pan_open(url: str, method: str = "GET", payload=None, referer: str = ""):
    _pan_validate_url(url)
    headers = {"User-Agent": "Mozilla/5.0", "Accept": "application/json",
               "X-Requested-With": "XMLHttpRequest"}
    if referer:
        headers["Referer"] = referer
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    opener = urllib.request.build_opener(
        _PanNoRedirect(), urllib.request.HTTPSHandler(context=ssl.create_default_context())
    )
    return opener.open(request, timeout=120)


def _pan_request_json(
    url: str, method: str = "GET", payload: Optional[Dict[str, Any]] = None,
    referer: str = "",
) -> Tuple[int, Any]:
    """向 pan.tcl.com 后端发送 JSON 请求，返回 (status, parsed_json)。"""
    try:
        with _pan_open(url, method, payload, referer) as response:
            body = response.read(8 * 1024 * 1024 + 1)
            if len(body) > 8 * 1024 * 1024:
                raise ValueError("Pan API response exceeds 8 MiB")
            try:
                return response.status, json.loads(body)
            except (ValueError, UnicodeDecodeError):
                raise ValueError("Invalid Pan JSON response") from None
    except urllib.error.HTTPError as exc:
        exc.close()
        return exc.code, {"stat": f"HTTP_{exc.code}"}


def _pan_api(share_id: str, endpoint: str, **params) -> Dict[str, Any]:
    params = {"shareId": share_id, "password": "", **params}
    referer = f"{_PAN_BASE}/web/share.html?hash={share_id}"
    url = f"{_PAN_BASE}/s/api/{endpoint}"
    if endpoint == "shareDownloadRequest":
        status, result = _pan_request_json(url, "POST", params, referer)
    else:
        status, result = _pan_request_json(
            url + "?" + urllib.parse.urlencode(params), referer=referer
        )
    if status != 200 or not isinstance(result, dict) or result.get("stat") != "OK":
        stat = str(result.get("stat", "invalid")) if isinstance(result, dict) else "invalid"
        if not re.fullmatch(r"[A-Za-z0-9_]{1,100}", stat):
            stat = "invalid"
        raise ValueError(f"{endpoint} failed: HTTP {status}, {stat}")
    return result


def _pan_name(name: str) -> str:
    if (not isinstance(name, str) or not name or name in (".", "..")
            or re.search(r'[<>:"/\\|?*\x00-\x1f]', name) or name.endswith((" ", "."))
            or re.fullmatch(r"(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?", name, re.IGNORECASE)):
        raise ValueError("Unsafe Pan filename")
    return name


def _list_pan_share(share_url: str) -> Tuple[str, List[Dict[str, Any]]]:
    share_id = _pan_share_id(share_url)
    share = _pan_api(share_id, "shareGetInfo").get("share") or {}
    if not isinstance(share, dict) or not isinstance(share.get("auth") or {}, dict):
        raise ValueError("Invalid Pan share metadata")
    if (share.get("auth") or {}).get("downloadable") in (False, 0):
        raise ValueError("Share does not allow downloading")
    roots = share.get("files") or [share.get("fileInfo") or share]
    if not isinstance(roots, list):
        raise ValueError("Invalid Pan share roots")
    discovered = len(roots)
    if discovered > _PAN_MAX_ITEMS:
        raise ValueError("Pan share exceeds entry limit")
    pending = [(item, ()) for item in roots]
    seen_ids, seen_paths = set(), set()
    files: List[Dict[str, Any]] = []
    while pending:
        item, parents = pending.pop()
        if not isinstance(item, dict):
            raise ValueError("Invalid Pan entry")
        fid = str(item.get("fid", ""))
        parts = (*parents, _pan_name(item.get("name")))
        relative = "/".join(parts)
        if (not re.fullmatch(r"[0-9]+", fid) or fid in seen_ids
                or relative.casefold() in seen_paths):
            raise ValueError("Invalid or repeated Pan file ID/path")
        seen_ids.add(fid)
        seen_paths.add(relative.casefold())
        if len(seen_ids) > _PAN_MAX_ITEMS or len(parts) > 100:
            raise ValueError("Pan share exceeds entry/depth limit")
        attr = item.get("attr", 0)
        if not isinstance(attr, int):
            raise ValueError("Invalid Pan entry attributes")
        if item.get("dir") is True or attr & 16:
            page, total = 1, None
            child_ids = set()
            while True:
                result = _pan_api(share_id, "shareDirList", fid=fid,
                                  pageIndex=page, pageSize=_PAN_PAGE_SIZE)
                rows = result.get("rows")
                if not isinstance(rows, list):
                    raise ValueError("Pan directory response has no rows")
                if "total" in result:
                    reported = result["total"]
                    if (not isinstance(reported, int) or isinstance(reported, bool)
                            or reported < 0 or (total is not None and total != reported)):
                        raise ValueError("Pan directory changed during pagination")
                    total = reported
                for child in rows:
                    if not isinstance(child, dict):
                        raise ValueError("Invalid Pan directory entry")
                    child_id = str(child.get("fid", ""))
                    if not child_id or child_id in child_ids:
                        raise ValueError("Pan directory pagination repeated a file ID")
                    discovered += 1
                    if discovered > _PAN_MAX_ITEMS:
                        raise ValueError("Pan share exceeds entry limit")
                    child_ids.add(child_id)
                    pending.append((child, parts))
                if total is not None and len(child_ids) == total:
                    break
                if total is not None and len(child_ids) > total:
                    raise ValueError("Pan directory returned more entries than its total")
                if not rows or (total is None and len(rows) < _PAN_PAGE_SIZE):
                    if total is not None and len(child_ids) != total:
                        raise ValueError("Incomplete Pan directory listing")
                    break
                page += 1
        else:
            size = item.get("size")
            if not isinstance(size, int) or isinstance(size, bool) or size < 0:
                raise ValueError("Invalid Pan file size")
            files.append({"fid": fid, "name": relative, "size": size})
    if not files:
        raise ValueError("Share contains no downloadable files")
    return share_id, sorted(files, key=lambda entry: entry["name"])


def _pan_download_url(share_id: str, fid: str) -> str:
    url = _pan_api(share_id, "shareDownloadRequest", fid=fid).get("downloadUrl")
    if not isinstance(url, str) or not url:
        raise ValueError("shareDownloadRequest returned no downloadUrl")
    _pan_validate_url(url)
    return url


def resolve_pan_share(share_url: str) -> Tuple[List[Tuple[str, str, int]], str]:
    """Resolve short/page URLs, recursively returning file-relative paths."""
    try:
        share_id, files = _list_pan_share(share_url)
        return [(_pan_download_url(share_id, item["fid"]), item["name"], item["size"])
                for item in files], ""
    except (ValueError, OSError, http.client.HTTPException) as exc:
        return [], str(exc) if isinstance(exc, ValueError) else type(exc).__name__


def _pan_destination(target_dir: str, relative: str) -> str:
    parts = relative.split("/")
    for part in parts:
        _pan_name(part)
    dest = os.path.join(os.path.abspath(target_dir), *parts)
    current = dest
    while True:
        path = _long_path(current)
        if os.path.lexists(path):
            attributes = getattr(os.lstat(path), "st_file_attributes", 0)
            if os.path.islink(path) or attributes & 0x400:
                raise ValueError("Pan download target contains a link/reparse point")
        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent
    return dest


def _download_pan_file(
    share_id: str, entry: Dict[str, Any], target_dir: str,
    downloaded_archives: List[str], size_limit_bytes: int, assume_yes: bool,
) -> Optional[bool]:
    """Stream a file to a temporary path, then publish without overwriting."""
    part = None
    try:
        dest = _pan_destination(target_dir, entry["name"])
        if os.path.lexists(_long_path(dest)):
            raise ValueError("Destination already exists; refusing to overwrite")
        if entry["size"] > size_limit_bytes and not _confirm_large_download(
                entry["name"], entry["size"], assume_yes):
            return None
        # Request the signed URL only when this file is ready to transfer.
        url = _pan_download_url(share_id, entry["fid"])
        parent = _long_path(os.path.dirname(dest))
        os.makedirs(parent, exist_ok=True)
        digest, size = hashlib.sha256(), 0
        with _pan_open(url, referer=f"{_PAN_BASE}/web/share.html?hash={share_id}") as response:
            if response.status != 200:
                raise ValueError(f"Pan download returned HTTP {response.status}")
            length = response.headers.get("Content-Length")
            if length is not None and (not length.isdecimal() or int(length) != entry["size"]):
                raise ValueError("Content-Length does not match Pan file size")
            with tempfile.NamedTemporaryFile(dir=parent, suffix=".part", delete=False) as stream:
                part = stream.name
                while True:
                    block = response.read(1024 * 1024)
                    if not block:
                        break
                    size += len(block)
                    if size > entry["size"]:
                        raise ValueError("Pan download exceeded expected file size")
                    stream.write(block)
                    digest.update(block)
        if size != entry["size"]:
            raise ValueError(f"Incomplete Pan download: {size} of {entry['size']} bytes")
        _pan_destination(target_dir, entry["name"])
        os.link(part, _long_path(dest))
        if is_archive(dest):
            downloaded_archives.append(dest)
        print(f"[+] 已下载 {entry['name']} ({size} bytes) [log] SHA256={digest.hexdigest()}")
        return True
    except (ValueError, OSError, http.client.HTTPException) as exc:
        error = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
        print(f"[-] 下载失败 {entry['name']}: {error}")
        return False
    finally:
        if part is not None:
            os.unlink(part)


# =============================================================================
# 主流程
# =============================================================================

# =============================================================================
# 解压
# =============================================================================

# 可递归解压的归档扩展名（注意：不含 .gz/.bz2/.xz 这类单文件压缩格式，
# 它们不是归档，无法用 tarfile/zipfile 递归展开）
_ARCHIVE_EXTS = (".zip", ".tar", ".tgz", ".tar.gz", ".tar.bz2", ".tar.xz", ".7z")


def is_archive(path: str) -> bool:
    """判断文件是否为可递归解压的归档（zip/tar/7z 及其复合变体）。"""
    return path.lower().endswith(_ARCHIVE_EXTS)


# 会被企业 DLP 按扩展名加密的文本/日志类文件；解压时将其扩展名点改为下划线避开加密
_DLP_SENSITIVE_EXTS = (
    ".txt", ".log", ".xml", ".json", ".html", ".htm", ".csv",
    ".trace", ".dump", ".ini", ".conf", ".properties", ".yaml", ".yml",
)


def _long_path(path: str) -> str:
    """在 Windows 下为绝对路径加 \\\\?\\ 长路径前缀，突破 MAX_PATH(260) 限制。

    非 Windows 平台原样返回。仅当路径尚未带前缀且为绝对路径时添加。
    """
    if os.name != "nt":
        return path
    p = path
    if p.startswith("\\\\?\\"):
        return p
    if os.path.isabs(p):
        return "\\\\?\\" + os.path.abspath(p)
    return p


def _safe_extract(archive: object, member_name: str, dest_dir: str) -> Optional[str]:
    """安全解压单个成员到 dest_dir，防止 zip-slip 路径穿越。返回落盘路径或 None。"""
    # 规整成员名，去除绝对路径与 ../ 穿越
    norm = member_name.replace("\\", "/").lstrip("/")
    parts = [p for p in norm.split("/") if p not in ("", ".", "..")]
    if not parts:
        return None
    out_path = os.path.join(dest_dir, *parts)
    # 二次兜底：确保解压结果仍在 dest_dir 内（基于绝对路径做前缀判断，
    # 不解析符号链接，避免长路径下 realpath 行为不一致）
    abs_dest = os.path.normpath(os.path.abspath(dest_dir))
    abs_out = os.path.normpath(os.path.abspath(out_path))
    if not abs_out.startswith(abs_dest + os.sep):
        return None
    return out_path


def _archive_stem(archive_path: str) -> str:
    """取压缩包文件名去掉扩展名（含 .tar.gz 等复合扩展）。"""
    base_name = os.path.basename(archive_path)
    stem = base_name
    for ext in (".tar.gz", ".tar.bz2", ".tar.xz", ".tgz", ".zip", ".tar", ".7z"):
        if stem.lower().endswith(ext):
            stem = stem[: -len(ext)]
            break
    return stem


def _dlp_safe_output_path(path: str) -> str:
    """将会被 DLP 加密的文本/日志类文件的扩展名分隔点改为下划线（如 .txt -> _txt）。

    仅处理文本/日志类扩展名，图片、媒体、归档等保持不变，避免影响正常查看。
    """
    if is_archive(path):
        return path
    root, ext = os.path.splitext(path)
    if ext and ext.lower() in _DLP_SENSITIVE_EXTS:
        return f"{root}_{ext[1:]}"
    return path


def _extract_zip_member(zf: zipfile.ZipFile, member: str, dest_dir: str) -> Optional[str]:
    """解压 zip 单个成员到 dest_dir，返回落盘路径。

    处理企业 DLP 加密导致的成员名异常：
    - 成员名为 '.' / 空 / 仅由非法字符组成时，视为被 DLP 改写的占位符成员，
      将其内容写入一个【无后缀名】的文件（无后缀名不会被磁盘加密）。
    - 其余成员用安全路径解压，防止 zip-slip。
    """
    norm = member.replace("\\", "/").lstrip("/")
    parts = [p for p in norm.split("/") if p not in ("", ".", "..")]

    # 成员名被 DLP 改写（如 '.'），用无后缀文件名落盘，避开加密
    if not parts or member in (".", "..") or member.strip() in ("", "."):
        # 用 zip 文件名去掉 .zip 作为无后缀文件名
        no_ext_name = _archive_stem(os.path.basename(zf.filename))
        out_path = os.path.join(dest_dir, no_ext_name)
        # 若已有同名文件，追加序号避免覆盖
        if os.path.exists(out_path):
            i = 1
            while os.path.exists(f"{out_path}.{i}"):
                i += 1
            out_path = f"{out_path}.{i}"
        data = zf.read(member)
        os.makedirs(_long_path(dest_dir), exist_ok=True)
        with open(_long_path(out_path), "wb") as f:
            f.write(data)
        return out_path

    out_path = _safe_extract(None, member, dest_dir)
    if out_path is None:
        return None
    if member.endswith("/"):
        os.makedirs(_long_path(out_path), exist_ok=True)
        return out_path
    # 将 .txt/.log 等常见后缀改为下划线形式（如 .txt -> _txt），避免 DLP 按扩展名加密
    out_path = _dlp_safe_output_path(out_path)
    os.makedirs(_long_path(os.path.dirname(out_path)), exist_ok=True)
    with zf.open(member) as src, open(_long_path(out_path), "wb") as dst:
        shutil.copyfileobj(src, dst)
    return out_path


def extract_archive(archive_path: str) -> str:
    """解压压缩包到「同名文件夹」，并递归解压内部的嵌套压缩包。

    - 每个压缩包都解压到【自己的同名文件夹】（文件夹名 = 压缩包名去掉扩展名），
      先创建文件夹再解压内容进去。
    - 嵌套压缩包（zip 内的 zip）也会在各自文件夹内继续递归解压。
    - 被 DLP 加密改写的成员（成员名 '.'）会用【无后缀名】文件落盘，避开加密。

    返回最外层解压根目录路径。
    """
    extract_root = os.path.join(
        os.path.dirname(archive_path), _archive_stem(archive_path)
    )
    os.makedirs(_long_path(extract_root), exist_ok=True)

    # 队列元素: (压缩包路径, 解压目标目录)
    pending = [(archive_path, extract_root)]
    while pending:
        current, dest_dir = pending.pop(0)
        if not os.path.isfile(_long_path(current)):
            continue
        os.makedirs(_long_path(dest_dir), exist_ok=True)
        try:
            if current.lower().endswith(".zip"):
                with zipfile.ZipFile(_long_path(current)) as zf:
                    members = zf.namelist()
                    # 逐个成员解压，处理 DLP 改写成员与 zip-slip
                    for m in members:
                        out = _extract_zip_member(zf, m, dest_dir)
                        if out and os.path.isfile(_long_path(out)) and is_archive(out):
                            # 嵌套压缩包：解压到它自己的同名文件夹
                            nested_dest = os.path.join(
                                os.path.dirname(out), _archive_stem(out)
                            )
                            pending.append((out, nested_dest))
            elif current.lower().endswith(".7z"):
                # 7z 归档：用 py7zr 一次性解压到 dest_dir，再递归处理嵌套归档
                if not _HAS_PY7ZR:
                    raise RuntimeError(
                        "解压 .7z 需要 py7zr 库，请先执行: pip install py7zr"
                    )
                with py7zr.SevenZipFile(_long_path(current)) as sz:
                    entries = sz.list()
                    sz.extractall(path=_long_path(dest_dir))
                # 遍历成员，找出嵌套归档（按安全路径规整后判断）
                for entry in entries:
                    name = entry.filename
                    if entry.is_directory:
                        continue
                    out = _safe_extract(None, name, dest_dir)
                    if out is None:
                        continue
                    if os.path.isfile(_long_path(out)) and is_archive(out):
                        nested_dest = os.path.join(
                            os.path.dirname(out), _archive_stem(out)
                        )
                        pending.append((out, nested_dest))
            else:
                with tarfile.open(_long_path(current), "r:*") as tf:
                    tf.extractall(_long_path(dest_dir))
                    for m in tf.getnames():
                        m_path = os.path.join(dest_dir, m.replace("\\", "/"))
                        if os.path.isfile(_long_path(m_path)) and is_archive(m_path):
                            nested_dest = os.path.join(
                                os.path.dirname(m_path), _archive_stem(m_path)
                            )
                            pending.append((m_path, nested_dest))
        except Exception as e:
            print(f"[-] 解压失败 {os.path.basename(current)}: {e}")
            continue

    return extract_root


def extract_downloaded_logs(target_dir: str, log_files: List[str]) -> None:
    """对已下载的 log 压缩包执行递归解压。

    log_files 为已下载的压缩包绝对路径列表。
    """
    archives = [p for p in log_files if os.path.isfile(p) and is_archive(p)]
    if not archives:
        return
    destinations = set()
    for archive in archives:
        root = os.path.join(os.path.dirname(archive), _archive_stem(archive))
        key = os.path.abspath(root).casefold()
        if key in destinations or os.path.lexists(_long_path(root)):
            raise RuntimeError(f"Refusing to overwrite an existing/duplicate extraction directory: {root}")
        destinations.add(key)
    print(f"[i] 开始解压 {len(archives)} 个压缩包...")
    for p in archives:
        name = os.path.basename(p)
        print(f"[+] 解压 {name}")
        root = extract_archive(p)
        print(f"    -> 解压目录: {root}")


def _find_latest_log_urls(client: JiraClient, defect_id: str) -> Tuple[List[str], str]:
    """定位「首次异常链接」所在的 log 链接及其来源。

    优先从 comment 中找：按创建时间升序遍历，取最后一条包含「首次异常链接」
    的 comment（即最新一条），提取其中所有可下载链接。
    若 comment 中没有，则回退到 description。

    返回 (urls, source)，source 为 "comment" 或 "description"。
    """
    comments = client.get_issue_comments(defect_id)
    comment_urls: List[str] = []
    for cm in comments:
        body = cm.get("body") or ""
        if "首次异常链接" in body:
            urls = extract_log_urls(body)
            if urls:
                # 记录最新一条含链接的 comment（覆盖旧值）
                comment_urls = urls
    if comment_urls:
        return comment_urls, "comment"

    description = client.get_issue_description(defect_id)
    desc_urls = extract_log_urls(description)
    if desc_urls:
        return desc_urls, "description"
    return [], ""


def _collect_download_tasks(
    client: JiraClient, defect_id: str
) -> Tuple[List[Tuple[str, str, str]], List[str], str]:
    """收集待下载项。

    返回 (tasks, log_urls, log_source)：
    - tasks: [(filename, content_url, kind)]，kind 为 "attachment" 或 "log"
    - log_urls: 最终采用的 log 链接（最新 comment 优先，否则 description）
    - log_source: log 链接来源，为 "comment" / "description" / ""
    """
    attachments = client.get_issue_attachments(defect_id)
    log_urls, log_source = _find_latest_log_urls(client, defect_id)

    tasks: List[Tuple[str, str, str]] = []
    for att in attachments:
        filename = safe_filename(att.get("filename") or "")
        content_url = att.get("content") or ""
        if content_url:
            tasks.append((filename, content_url, "attachment"))
    for url in log_urls:
        filename = url_to_filename(url)
        tasks.append((filename, url, "log"))
    return tasks, log_urls, log_source


def _format_size(size: int) -> str:
    """将字节数格式化为易读大小。"""
    return f"{size / (1024 * 1024 * 1024):.2f} GB"


def _confirm_large_download(filename: str, size: int, assume_yes: bool) -> bool:
    """在下载超过阈值的文件前请求用户确认。"""
    if assume_yes:
        return True
    if not sys.stdin.isatty():
        print(f"[!] 跳过超过 1GB 的文件 {filename} ({_format_size(size)})；请在交互终端确认，或使用 --yes")
        return False
    answer = input(
        f"[?] {filename} 大小为 {_format_size(size)}，超过 1GB，是否下载？[y/N]: "
    ).strip().lower()
    return answer in ("y", "yes")


def _download_one(
    client: JiraClient,
    content_url: str,
    filename: str,
    kind: str,
    target_dir: str,
    downloaded_archives: List[str],
    size_limit_bytes: int,
    assume_yes: bool,
    known_size: int = 0,
) -> Optional[bool]:
    """下载一个文件；返回成功、失败或因大文件未确认而跳过。"""
    final_name = safe_filename(filename)
    size = known_size
    # log 直链未知大小时，用 HEAD 预取大小以便大文件确认
    if size <= 0 and kind == "log":
        size = client.head_size(content_url)
    if size > size_limit_bytes and not _confirm_large_download(final_name, size, assume_yes):
        return None
    status, data, disp_name = client.download(content_url)
    final_name = safe_filename(disp_name or final_name)
    dest = os.path.join(target_dir, final_name)
    if status != 200:
        print(f"[-] 下载失败 {final_name}: HTTP {status}")
        return False
    with open(dest, "wb") as f:
        f.write(data)
    tag = "log" if kind == "log" else "附件"
    print(f"[+] 已下载 {final_name} ({len(data)} bytes) [{tag}]")
    if is_archive(dest):
        downloaded_archives.append(dest)
    return True


def download_attachments(
    client: JiraClient,
    defect_id: str,
    out_root: str,
    list_only: bool = False,
    size_limit_bytes: int = 1024 * 1024 * 1024,
    assume_yes: bool = False,
) -> str:
    target_dir = build_target_dir(defect_id, out_root)
    tasks, log_urls, log_source = _collect_download_tasks(client, defect_id)

    # 打印概览
    attachments = [t for t in tasks if t[2] == "attachment"]
    if attachments:
        print(f"[i] issue {defect_id} 共 {len(attachments)} 个附件：")
        for i, (fn, _, _) in enumerate(attachments, 1):
            print(f"    {i}. {fn}")
    if log_urls:
        label = "最新 comment" if log_source == "comment" else "描述"
        print(f"[i] {label}中 {len(log_urls)} 个 log 链接：")
        for i, url in enumerate(log_urls, 1):
            print(f"    {i}. {url}")
    if not tasks:
        print(f"[!] issue {defect_id} 没有附件也没有 log 链接", file=sys.stderr)

    if list_only:
        for _, url, _ in tasks:
            if is_pan_share_url(url):
                try:
                    _, files = _list_pan_share(url)
                except (ValueError, OSError, http.client.HTTPException) as exc:
                    reason = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
                    raise RuntimeError(f"Pan share listing failed: {reason}") from None
                print(f"[i] T盘分享: {len(files)} 个文件, {sum(f['size'] for f in files)} bytes")
                for entry in files:
                    print(f"    {entry['name']} ({entry['size']} bytes)")
        return target_dir

    if not tasks:
        return target_dir

    os.makedirs(target_dir, exist_ok=True)
    print(f"[i] 下载目录: {target_dir}")

    success = 0
    failed = 0
    skipped = 0
    downloaded_archives: List[str] = []
    for filename, content_url, kind in tasks:
        # Enumerate folders first; signed URLs are obtained just before each transfer.
        if is_pan_share_url(content_url):
            try:
                share_id, pan_files = _list_pan_share(content_url)
            except (ValueError, OSError, http.client.HTTPException) as exc:
                reason = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
                print(f"[-] 解析网盘分享失败: {reason}")
                failed += 1
                continue
            print(f"[i] 网盘分享含 {len(pan_files)} 个文件")
            for entry in pan_files:
                ok = _download_pan_file(
                    share_id, entry, target_dir, downloaded_archives,
                    size_limit_bytes, assume_yes,
                )
                if ok is True:
                    success += 1
                elif ok is False:
                    failed += 1
                else:
                    skipped += 1
            continue

        ok = _download_one(
            client, content_url, filename, kind, target_dir,
            downloaded_archives, size_limit_bytes, assume_yes,
        )
        if ok is True:
            success += 1
        elif ok is False:
            failed += 1
        else:
            skipped += 1

    print(f"[i] 完成：成功 {success} 个，失败 {failed} 个，跳过 {skipped} 个")

    # 下载完成后解压 log 压缩包（含嵌套压缩包）
    if downloaded_archives:
        extract_downloaded_logs(target_dir, downloaded_archives)

    if failed or skipped:
        raise RuntimeError(f"下载未完整完成：失败 {failed} 个，跳过 {skipped} 个")
    return target_dir



CHUNK_BYTES = 64 * 1024
MAX_ISSUE_BYTES = 4 * 1024 * 1024
MAX_REQUEST_BYTES = 1024 * 1024
TOTAL_SECONDS = 15 * 60
REQUEST_SECONDS = 300
LOG = re.compile(r"\.(?:log|txt|gz|zip|7z|tar|tgz)$", re.IGNORECASE)
VIDEO = re.compile(r"\.(?:mp4|mov|mkv|webm|avi|m4v)$", re.IGNORECASE)
TICKET_KEY = re.compile(r"[A-Z][A-Z0-9_]*-[1-9][0-9]*")
ATTACHMENT_ID = re.compile(r"[A-Za-z0-9_-]{1,128}")
DESCRIPTION_LINK = re.compile(r"https?://[^\s<>\"\\]+")
# Network exceptions can embed URLs or tokens, so only host-generated reasons are surfaced.
SAFE_REASON = re.compile(r"^(Attachment (request|response|stream|byte)|Destination |outputDir |Partial attachment)")
MAX_SAFE_INTEGER = 2 ** 53 - 1


class DownloadError(Exception):
    """Host-generated failure whose message is safe to report."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        # Returning None makes urllib surface the 3xx instead of following it with credentials.
        return None


class _Response:
    def __init__(self, raw: Any) -> None:
        self._raw = raw
        self.status = getattr(raw, "status", None) or raw.code
        self.headers = raw.headers

    def read(self, size: int) -> bytes:
        return self._raw.read(size)

    def close(self) -> None:
        self._raw.close()


def _skill_fetch(url: str, headers: Dict[str, str], timeout: float) -> _Response:
    opener = urllib.request.build_opener(_NoRedirect(), urllib.request.HTTPSHandler(context=ssl.create_default_context()))
    try:
        return _Response(opener.open(urllib.request.Request(url, headers=headers, method="GET"), timeout=timeout))
    except urllib.error.HTTPError as error:
        return _Response(error)


def _check_deadline(deadline: Optional[float]) -> float:
    if deadline is None:
        return REQUEST_SECONDS
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("Download aborted")
    return min(remaining, REQUEST_SECONDS)


def validate_request(request: Any) -> None:
    if not isinstance(request, dict) or not isinstance(request.get("ticketKey"), str) or not TICKET_KEY.fullmatch(request["ticketKey"]):
        raise ValueError("ticketKey must be a canonical Jira key")
    output = request.get("outputDir")
    if not isinstance(output, str) or not os.path.isabs(output) or os.path.normpath(output) != output:
        raise ValueError("outputDir must be a normalized absolute directory")
    limits = request.get("limits")
    for key in ("maxFileBytes", "maxTotalBytes"):
        value = limits.get(key) if isinstance(limits, dict) else None
        if isinstance(value, bool) or not isinstance(value, int) or not 1 <= value <= MAX_SAFE_INTEGER:
            raise ValueError(f"limits.{key} must be a positive safe integer")
    if "attachments" in request:
        approved = request["attachments"]
        if not isinstance(approved, list) or not 1 <= len(approved) <= 100:
            raise ValueError("attachments must contain 1..100 approved items")
        ids = set()
        total = 0
        for item in approved:
            if not isinstance(item, dict) or set(item) != {"attachmentId", "filename", "sizeBytes"}:
                raise ValueError("Invalid approved attachment fields")
            identity, filename, size = item["attachmentId"], item["filename"], item["sizeBytes"]
            if not isinstance(identity, str) or not ATTACHMENT_ID.fullmatch(identity) or identity in ids:
                raise ValueError("Invalid or duplicate approved attachment identity")
            if not isinstance(filename, str) or not filename or safe_name(filename) != filename:
                raise ValueError("Invalid approved attachment filename")
            if isinstance(size, bool) or not isinstance(size, int) or not 0 <= size <= MAX_SAFE_INTEGER:
                raise ValueError("Invalid approved attachment size")
            ids.add(identity)
            total += size
        if total > MAX_SAFE_INTEGER:
            raise ValueError("Approved attachment total exceeds safe integer range")


def _directory_identity(directory: str):
    info = os.lstat(directory)
    canonical = os.path.normcase(os.path.realpath(directory)) == os.path.normcase(directory)
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode) or not canonical:
        raise DownloadError("outputDir must not contain symlinks")
    return info.st_dev, info.st_ino


def prepare_directory(directory: str) -> Callable[[], None]:
    target = Path(directory)
    current = Path(target.anchor)
    _directory_identity(str(current))
    for part in target.parts[1:]:
        current = current / part
        try:
            current.mkdir(mode=0o700)
        except FileExistsError:
            pass
        _directory_identity(str(current))
    expected = _directory_identity(directory)

    def check() -> None:
        if _directory_identity(directory) != expected:
            raise DownloadError("outputDir identity changed")

    return check


def safe_name(name: Any) -> str:
    value = str(name).replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]
    value = unicodedata.normalize("NFC", value)
    value = re.sub(r'[<>:"|?*]', "_", value)
    value = re.sub(r"[. ]+$", "", value)
    value = "".join("_" if ord(character) < 32 or ord(character) == 127 else character for character in value)
    while len(value.encode("utf-8")) > 160:
        value = value[:-1]
    return value if value and value not in (".", "..") else "attachment"


def description_text(value: Any) -> str:
    if isinstance(value, str):
        return value
    if not isinstance(value, dict):
        return ""
    if value.get("type") == "hardBreak":
        return "\n"
    text = value["text"] if isinstance(value.get("text"), str) else ""
    content = value.get("content")
    children = "".join(description_text(item) for item in content) if isinstance(content, list) else ""
    return text + children + ("\n" if value.get("type") in ("paragraph", "heading", "listItem") else "")


def _bounded_json(response: Any, deadline: Optional[float] = None) -> Any:
    if not 200 <= response.status < 300:
        raise DownloadError(f"Jira issue request failed (HTTP {response.status})")
    chunks: List[bytes] = []
    size = 0
    while True:
        _check_deadline(deadline)
        chunk = response.read(CHUNK_BYTES)
        if not chunk:
            break
        size += len(chunk)
        if size > MAX_ISSUE_BYTES:
            raise DownloadError("Jira issue response exceeds metadata limit")
        chunks.append(chunk)
    try:
        return json.loads(b"".join(chunks).decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        raise DownloadError("Jira issue response is not valid JSON") from None


def _origin(parts) -> tuple:
    port = parts.port or (443 if parts.scheme == "https" else 80)
    return parts.scheme, (parts.hostname or "").lower(), port


def _write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        written = os.write(fd, view[:CHUNK_BYTES])
        if written == 0:
            raise DownloadError("Attachment write made no progress")
        view = view[written:]


def _auth_header(env: Dict[str, str]) -> str:
    token = env.get("JIRA_TOKEN")
    if not isinstance(token, str) or not token or re.search(r"[\r\n]", token):
        raise ValueError("JIRA_TOKEN must be explicitly configured")
    username = env.get("JIRA_USERNAME")
    if username is not None and (not isinstance(username, str) or not username or re.search(r"[:\r\n]", username)):
        raise ValueError("JIRA_USERNAME is invalid")
    if username:
        return "Basic " + base64.b64encode(f"{username}:{token}".encode("utf-8")).decode("ascii")
    return "Bearer " + token


def _base_url(raw: Any) -> tuple:
    parts = urlsplit(raw if isinstance(raw, str) else "")
    try:
        parts.port
    except ValueError:
        parts = urlsplit("")
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("JIRA_BASE_URL must be an HTTPS URL without credentials, query, or fragment")
    return f"https://{parts.netloc}{parts.path.rstrip('/')}/", _origin(parts)


def _link_label(link: str) -> str:
    try:
        parts = urlsplit(link)
        port = f":{parts.port}" if parts.port else ""
        return f"{parts.scheme}://{parts.hostname or ''}{port}{parts.path or '/'}"
    except ValueError:
        # No raw link or credential is logged.
        return "description link"


def download_jira(request: Any, fetch: Optional[Callable] = None, env: Optional[Dict[str, str]] = None,
                  deadline: Optional[float] = None, on_progress: Optional[Callable] = None) -> Dict[str, Any]:
    """Download once; progress contains counters only, never attachment metadata."""
    latest = {"stage": "inventory", "filesCompleted": 0, "totalFiles": 0,
              "bytesDownloaded": 0, "totalBytes": 0}

    def progress(stage, files_completed=0, total_files=0, byte_count=0, total_bytes=0):
        latest.update(stage=stage, filesCompleted=files_completed, totalFiles=total_files,
                      bytesDownloaded=byte_count, totalBytes=total_bytes)
        if on_progress is not None:
            on_progress(dict(latest))

    try:
        progress("inventory")
        return _download_jira(request, fetch, env, deadline, progress)
    except Exception:
        latest["stage"] = "incomplete"
        if on_progress is not None:
            on_progress(dict(latest))
        raise


def _download_jira(request: Any, fetch: Optional[Callable], env: Optional[Dict[str, str]],
                   deadline: Optional[float], progress: Callable) -> Dict[str, Any]:
    """Download one issue's log/video attachments into request["outputDir"]."""
    fetch = fetch or _skill_fetch
    env = os.environ if env is None else env
    validate_request(request)
    base, base_origin = _base_url(env.get("JIRA_BASE_URL"))
    authorization = _auth_header(env)
    _check_deadline(deadline)
    output_dir = request["outputDir"]
    limits = request["limits"]
    approved = request.get("attachments")
    # Legacy requests retain the pre-network directory safety check. Selected requests
    # must reconcile the complete approval before creating any output directories.
    check_directory = prepare_directory(output_dir) if approved is None else None
    key = request["ticketKey"]
    issue_url = f"{base}rest/api/2/issue/{quote(key, safe='')}?fields=summary,description,attachment"
    response = fetch(issue_url, {"authorization": authorization, "accept": "application/json"}, _check_deadline(deadline))
    try:
        issue = _bounded_json(response, deadline)
    finally:
        response.close()
    fields = issue.get("fields") if isinstance(issue, dict) else None
    if not isinstance(fields, dict) or issue.get("key") != key or not isinstance(fields.get("summary"), str):
        raise DownloadError("Jira issue response identity or fields do not match request")
    ticket = {"key": issue["key"], "title": fields["summary"], "description": description_text(fields.get("description"))}
    files: List[Dict[str, str]] = []
    unavailable: List[Dict[str, str]] = []
    ids = set()
    total = 0
    attachments = fields.get("attachment")
    if attachments is None:
        attachments = []
    if not isinstance(attachments, list):
        raise DownloadError("Jira attachment inventory is invalid")
    if approved is not None:
        selected = []
        for item in approved:
            matches = [entry for entry in attachments if isinstance(entry, dict)
                       and str(entry.get("id", "")) == item["attachmentId"]]
            if len(matches) != 1:
                raise DownloadError("Approved attachment inventory is missing or ambiguous")
            entry = matches[0]
            size = entry.get("size")
            if (entry.get("filename") != item["filename"] or isinstance(size, bool)
                    or not isinstance(size, int) or size != item["sizeBytes"]):
                raise DownloadError("Approved attachment inventory changed")
            selected.append(entry)
        attachments = selected
        check_directory = prepare_directory(output_dir)
    total_files = len(attachments)
    total_bytes = min(MAX_SAFE_INTEGER, sum(entry["size"] for entry in attachments
                      if isinstance(entry, dict) and isinstance(entry.get("size"), int)
                      and not isinstance(entry["size"], bool) and 0 <= entry["size"] <= MAX_SAFE_INTEGER))
    progress("downloading", 0, total_files, 0, total_bytes)
    last_progress = time.monotonic()
    # Explicit selection completeness covers only the approved attachment inventory.
    # Description links remain in the host's source inventory and are never fetched.
    if approved is None:
        description = fields.get("description")
        links = dict.fromkeys(DESCRIPTION_LINK.findall(json.dumps(description if description is not None else "", ensure_ascii=False)))
        for link in links:
            unavailable.append({"name": _link_label(link), "reason": "Description links require an explicit external download Skill; not downloaded"})
    for attachment in attachments:
        _check_deadline(deadline)
        filename = attachment.get("filename") if isinstance(attachment, dict) else None
        name = safe_name(filename if filename is not None else "attachment")
        kind = "video" if VIDEO.search(name) else "log" if LOG.search(name) else None
        if kind is None:
            unavailable.append({"name": name, "reason": "Unsupported attachment format"})
            continue
        raw_id = attachment.get("id")
        attachment_id = "" if raw_id is None else str(raw_id)
        if not ATTACHMENT_ID.fullmatch(attachment_id) or attachment_id in ids:
            unavailable.append({"name": name, "reason": "Invalid or duplicate attachment identity"})
            continue
        ids.add(attachment_id)
        content = attachment.get("content")
        if not isinstance(content, str):
            unavailable.append({"name": name, "reason": "Attachment URL must remain on the configured Jira origin"})
            continue
        try:
            content_url = urljoin(base, content)
            content_parts = urlsplit(content_url)
            content_origin = _origin(content_parts)
        except ValueError:
            unavailable.append({"name": name, "reason": "Attachment content URL is invalid"})
            continue
        if content_origin != base_origin or content_parts.username or content_parts.password or content_parts.fragment:
            unavailable.append({"name": name, "reason": "Attachment URL must remain on the configured Jira origin"})
            continue
        size = attachment.get("size")
        if isinstance(size, bool) or not isinstance(size, int) or not 0 <= size <= MAX_SAFE_INTEGER:
            unavailable.append({"name": name, "reason": "Attachment size is invalid"})
            continue
        if size > limits["maxFileBytes"] or size > limits["maxTotalBytes"] - total:
            unavailable.append({"name": name, "reason": "Attachment exceeds configured byte limits"})
            continue
        destination = os.path.join(output_dir, f"{attachment_id}--{name}")
        partial: Optional[str] = None
        fd: Optional[int] = None
        data = None
        try:
            progress("downloading", len(files), total_files, total, total_bytes)
            check_directory()
            if os.path.lexists(destination):
                raise DownloadError("Destination already exists; evidence will not be overwritten")
            data = fetch(content_url, {"authorization": authorization}, _check_deadline(deadline))
            if not 200 <= data.status < 300:
                raise DownloadError(f"Attachment request failed (HTTP {data.status})")
            length = data.headers.get("content-length")
            if length is not None and (not re.fullmatch(r"\d+", str(length)) or int(length) > limits["maxFileBytes"] or int(length) > limits["maxTotalBytes"] - total):
                raise DownloadError("Attachment response exceeds configured byte limits")
            check_directory()
            partial = os.path.join(output_dir, f".partial-{attachment_id}-{uuid.uuid4()}")
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
            fd = os.open(partial, flags, 0o600)
            received = 0
            while True:
                _check_deadline(deadline)
                chunk = data.read(CHUNK_BYTES)
                if not chunk:
                    break
                check_directory()
                if len(chunk) > limits["maxFileBytes"] - received or len(chunk) > limits["maxTotalBytes"] - total:
                    raise DownloadError("Attachment stream exceeds configured byte limits; partial evidence retained")
                received += len(chunk)
                total += len(chunk)
                _write_all(fd, chunk)
                if time.monotonic() - last_progress >= 0.25:
                    progress("downloading", len(files), total_files, total, total_bytes)
                    last_progress = time.monotonic()
            if received == 0 or received != size:
                raise DownloadError("Attachment byte count does not match Jira metadata; partial evidence retained")
            os.fsync(fd)
            pinned = os.fstat(fd)
            os.close(fd)
            fd = None
            check_directory()
            current = os.lstat(partial)
            if not stat.S_ISREG(current.st_mode) or (current.st_dev, current.st_ino) != (pinned.st_dev, pinned.st_ino):
                raise DownloadError("Partial attachment identity changed")
            # Hard-link publication is exclusive: unlike rename, it never replaces another run's evidence.
            os.link(partial, destination)
            os.unlink(partial)
            partial = None
            check_directory()
            files.append({"path": destination, "kind": kind, "attachmentId": attachment_id})
        except (DownloadError, OSError, urllib.error.URLError, TimeoutError) as error:
            message = str(error) if isinstance(error, DownloadError) else ""
            reason = message if SAFE_REASON.match(message) else "Attachment download failed; inspect Jira connectivity and permissions"
            unavailable.append({"name": name, "reason": reason + (f" (partial: {os.path.basename(partial)})" if partial else "")})
            if deadline is not None and time.monotonic() >= deadline:
                raise TimeoutError("Download aborted") from None
        finally:
            if fd is not None:
                os.close(fd)
            if data is not None:
                data.close()
            progress("downloading", len(files), total_files, total, total_bytes)
    if not files and not attachments:
        unavailable.append({"name": key, "reason": "No Jira attachments were returned"})
    progress("incomplete" if unavailable else "completed", len(files), total_files, total, total_bytes)
    return {"ticket": ticket, "files": files, "unavailable": unavailable}


def skill_main() -> int:
    progress_lines = 0

    def emit_progress(event):
        nonlocal progress_lines
        # Bound telemetry even for huge legacy inventories; reserve a terminal line.
        terminal = event["stage"] in ("completed", "incomplete")
        if progress_lines < 4095 or (terminal and progress_lines < 4096):
            sys.stderr.write("jira-agent.progress " + json.dumps(event, ensure_ascii=True) + "\n")
            sys.stderr.flush()
            progress_lines += 1

    try:
        raw = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(raw) > MAX_REQUEST_BYTES:
            raise ValueError("Download request exceeds 1 MiB")
        request = json.loads(raw.decode("utf-8"))
        if not isinstance(request, dict) or request.get("protocol") != "jira-agent.skill.v1" or request.get("role") != "download":
            raise ValueError("Invalid download protocol or role")
        timeout_ms = (request.get("limits") or {}).get("timeoutMs", TOTAL_SECONDS * 1000)
        if isinstance(timeout_ms, bool) or not isinstance(timeout_ms, int) or timeout_ms <= 0:
            raise ValueError("Invalid download deadline")
        result = download_jira(request, deadline=time.monotonic() + min(timeout_ms / 1000, TOTAL_SECONDS),
                               on_progress=emit_progress if os.environ.get("JIRA_AGENT_PROGRESS") == "1" else None)
    except Exception:  # noqa: BLE001 - never echo URLs or credentials from the failure
        sys.stderr.write("Jira download Skill failed; check explicit configuration, request, and connectivity. Existing evidence is retained.\n")
        return 1
    sys.stdout.write(json.dumps(result, ensure_ascii=True) + "\n")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(
        prog="jira_log_downloader",
        description="下载 Jira 单附件到 D:\\download\\<MMDD>_<defectID>",
    )
    parser.add_argument("defect_id", help="Jira 单号，如 SOC17MT6878GL-7214")
    parser.add_argument("--out", default=r"D:\download", help="输出根目录（默认 D:\\download）")
    parser.add_argument("--server", default="https://jira.tcl.com", help="Jira 服务器地址")
    parser.add_argument("-u", "--user", help="Jira 账号（默认读 local.properties）")
    parser.add_argument("-t", "--token", help="Jira 密码/Token（默认读 local.properties）")
    parser.add_argument("--list-only", action="store_true", help="只列出附件，不下载")
    parser.add_argument("--verify-ssl", action="store_true", help="校验 SSL 证书（默认关闭）")
    parser.add_argument(
        "-y", "--yes", action="store_true",
        help="自动确认下载超过 1GB 的大文件（默认需交互确认）",
    )
    parser.add_argument(
        "--size-limit-gb", type=float, default=1.0,
        help="大文件确认阈值（GB，默认 1）",
    )
    args = parser.parse_args()

    defect_id = args.defect_id.strip().upper()

    # 解析凭证
    if args.user and args.token:
        user, token = args.user, args.token
    else:
        # 以脚本所在目录向上查找 local.properties（仓库根目录）
        script_dir = os.path.dirname(os.path.abspath(__file__))
        user, token = load_credentials(script_dir)

    client = JiraClient(args.server, user, token, verify_ssl=args.verify_ssl)
    try:
        target_dir = download_attachments(
            client, defect_id, args.out, list_only=args.list_only,
            size_limit_bytes=int(args.size_limit_gb * 1024 * 1024 * 1024),
            assume_yes=args.yes,
        )
    except RuntimeError as e:
        print(f"[x] {e}", file=sys.stderr)
        return 1

    if not args.list_only:
        print(f"[i] 输出目录: {target_dir}")
    return 0


if __name__ == "__main__":
    sys.exit(skill_main() if len(sys.argv) == 1 else main())
