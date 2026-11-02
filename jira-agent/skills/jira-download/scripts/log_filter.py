# -*- coding: utf-8 -*-
"""
log_filter.py

两种抽取模式：

模式 A（关键字 + 时间窗口，默认）：
    python log_filter.py <logfile> <keyword> <before_seconds> <after_seconds>

    按指定字符串定位 logcat 行，抽取该行时间戳前 N 秒、后 M 秒之间的所有 log。
    1. 逐行扫描 <logfile>，找到所有包含 <keyword> 的行（命中行）。
    2. 对每个命中行，解析其 logcat 时间戳 T（格式 "MM-DD HH:MM:SS.mmm"）。
    3. 计算起始秒 = floor(T - before)、结束秒 = floor(T + after)。
    4. 抽取时间戳落在 [起始秒, 结束秒] 区间内的所有行（按整秒比较）。

模式 B（行号 + 前后行数）：
    python log_filter.py --line <logfile> <line_number> <before_lines> <after_lines>

    以指定行号为目标行，抽取该行前 N 行、后 M 行（闭区间）的所有 log。
    行号从 1 开始计数。

输出：与输入文件同级、名为 <文件名>_<标记> 的过滤后 log 文件。

只依赖标准库。
"""

import os
import re
import sys
from datetime import datetime, timedelta

# Windows 控制台默认 GBK，中文提示会乱码；强制 UTF-8 输出。
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

# logcat 时间戳： "08-19 11:37:42.327"
TS_RE = re.compile(r"^(\d{2})-(\d{2})\s+(\d{2}):(\d{2}):(\d{2})\.(\d{3})")
# 用于比较的基准年份（logcat 无年份，仅用于构造可比较的 datetime）
_BASE_YEAR = 2000


def parse_ts(line):
    """解析行首 logcat 时间戳，返回 datetime，失败返回 None。"""
    m = TS_RE.match(line)
    if not m:
        return None
    mon, day, hh, mm, ss, ms = (int(x) for x in m.groups())
    try:
        return datetime(_BASE_YEAR, mon, day, hh, mm, ss, ms * 1000)
    except ValueError:
        return None


def floor_second(dt):
    """去掉毫秒，截断到整秒。"""
    return dt.replace(microsecond=0)


def sanitize(name):
    """清洗字符串，作为文件夹名的一部分。"""
    name = re.sub(r'[\\/:*?"<>|]', "_", name)
    name = name.strip().strip(".")
    return name or "keyword"


def read_lines(path):
    """读取文件所有行（尽量兼容编码，保留原始换行）。"""
    with open(path, "rb") as f:
        raw = f.read()
    for enc in ("utf-8", "utf-8-sig", "latin-1"):
        try:
            text = raw.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    else:
        text = raw.decode("utf-8", errors="replace")
    # splitlines(keepends=True) 保留行尾
    return text.splitlines(keepends=True)


def build_timestamp_index(lines):
    """为每一行预解析时间戳，缺失的行沿用上一行的时间戳（多行 log）。"""
    ts_list = [None] * len(lines)
    last = None
    for i, line in enumerate(lines):
        t = parse_ts(line)
        if t is not None:
            last = t
        ts_list[i] = last
    return ts_list


def extract_window(lines, ts_list, match_idx, before_sec, after_sec):
    """根据命中行索引，抽取时间窗口内的行区间 (start_idx, end_idx) 闭区间。"""
    match_ts = ts_list[match_idx]
    if match_ts is None:
        return None
    start_bound = floor_second(match_ts - timedelta(seconds=before_sec))
    end_bound = floor_second(match_ts + timedelta(seconds=after_sec))

    start_idx = None
    end_idx = None
    for i, t in enumerate(ts_list):
        if t is None:
            continue
        sec = floor_second(t)
        if sec >= start_bound and start_idx is None:
            start_idx = i
        if sec <= end_bound:
            end_idx = i
        elif sec > end_bound:
            # 已越过结束秒，后面无需再看
            if start_idx is not None:
                break
    if start_idx is None or end_idx is None or end_idx < start_idx:
        return None
    return (start_idx, end_idx, start_bound, end_bound)


def run_line_mode(argv):
    """模式 B：按行号 + 前后行数抽取。"""
    if len(argv) < 4:
        print("用法: python log_filter.py --line <logfile> <line_number> <before_lines> <after_lines>")
        sys.exit(1)

    logfile = argv[0].strip().strip('"')
    try:
        line_no = int(str(argv[1]).strip())
    except ValueError:
        print("[!] 行号必须为整数: %s" % argv[1])
        sys.exit(1)
    before_lines = int(str(argv[2]).strip() or 0) if len(argv) > 2 else 0
    after_lines = int(str(argv[3]).strip() or 0) if len(argv) > 3 else 0

    if not os.path.isfile(logfile):
        print("[!] 文件不存在: %s" % logfile)
        sys.exit(1)

    base_name = os.path.basename(logfile)
    parent_dir = os.path.dirname(os.path.abspath(logfile))

    print("[i] 输入文件: %s" % logfile)
    print("[i] 目标行: %d | 前 %d 行 | 后 %d 行" % (line_no, before_lines, after_lines))

    lines = read_lines(logfile)
    total = len(lines)
    if line_no < 1 or line_no > total:
        print("[!] 行号超出范围: %d（文件共 %d 行）" % (line_no, total))
        sys.exit(1)

    match_idx = line_no - 1  # 转为 0 基索引
    start_idx = max(0, match_idx - before_lines)
    end_idx = min(total - 1, match_idx + after_lines)

    out_name = "%s_L%d_bef%d_aft%d" % (base_name, line_no, before_lines, after_lines)
    out_file = os.path.join(parent_dir, out_name)
    with open(out_file, "w", encoding="utf-8", newline="") as f:
        f.writelines(lines[start_idx:end_idx + 1])

    print("[+] 目标行 %d: %s" % (line_no, lines[match_idx].rstrip()))
    print("    行范围: %d ~ %d (共 %d 行)" % (
        start_idx + 1, end_idx + 1, end_idx - start_idx + 1))
    print("    -> %s" % out_file)
    print("[i] 完成：生成 1 个过滤结果")


def run_keyword_mode(argv):
    """模式 A：按关键字 + 时间窗口抽取。"""
    if len(argv) < 4:
        print("用法: python log_filter.py <logfile> <keyword> <before_seconds> <after_seconds>")
        sys.exit(1)

    logfile = argv[0].strip().strip('"')
    keyword = argv[1]
    before_sec = float(str(argv[2]).lower().rstrip("s").strip() or 0)
    after_sec = float(str(argv[3]).lower().rstrip("s").strip() or 0)

    if not os.path.isfile(logfile):
        print("[!] 文件不存在: %s" % logfile)
        sys.exit(1)

    base_name = os.path.basename(logfile)
    parent_dir = os.path.dirname(os.path.abspath(logfile))
    kw_tag = sanitize(keyword)

    print("[i] 输入文件: %s" % logfile)
    print("[i] 关键字: %s | 前 %gs | 后 %gs" % (keyword, before_sec, after_sec))

    lines = read_lines(logfile)
    ts_list = build_timestamp_index(lines)

    # 找到所有命中行
    match_indices = [i for i, ln in enumerate(lines) if keyword in ln]
    if not match_indices:
        print("[!] 未找到包含关键字 '%s' 的行" % keyword)
        sys.exit(0)

    print("[i] 共命中 %d 处" % len(match_indices))
    multi = len(match_indices) > 1

    out_count = 0
    for n, mi in enumerate(match_indices, start=1):
        win = extract_window(lines, ts_list, mi, before_sec, after_sec)
        if win is None:
            print("[!] 第 %d 处命中行无有效时间戳，跳过 (行 %d)" % (n, mi + 1))
            continue
        start_idx, end_idx, start_bound, end_bound = win

        out_name = "%s_%s_bef%gs_aft%gs" % (base_name, kw_tag, before_sec, after_sec)
        if multi:
            out_name += "_%d" % n
        out_file = os.path.join(parent_dir, out_name)
        with open(out_file, "w", encoding="utf-8", newline="") as f:
            f.writelines(lines[start_idx:end_idx + 1])

        out_count += 1
        print("[+] 命中行 %s" % lines[mi].rstrip())
        print("    时间窗口: %s ~ %s" % (
            start_bound.strftime("%m-%d %H:%M:%S"),
            end_bound.strftime("%m-%d %H:%M:%S")))
        print("    行范围: %d ~ %d (共 %d 行)" % (
            start_idx + 1, end_idx + 1, end_idx - start_idx + 1))
        print("    -> %s" % out_file)

    print("[i] 完成：生成 %d 个过滤结果" % out_count)


def main():
    args = sys.argv[1:]
    if not args:
        print("用法:")
        print("  模式 A: python log_filter.py <logfile> <keyword> <before_seconds> <after_seconds>")
        print("  模式 B: python log_filter.py --line <logfile> <line_number> <before_lines> <after_lines>")
        sys.exit(1)

    if args[0] in ("--line", "-l"):
        run_line_mode(args[1:])
    else:
        run_keyword_mode(args)


if __name__ == "__main__":
    main()
