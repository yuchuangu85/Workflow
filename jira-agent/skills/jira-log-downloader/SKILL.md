---
name: jira-log-downloader
description: 下载 Jira 工单的附件与描述或评论中的日志链接到本地，自动解压（含嵌套压缩包）。当用户给出 defectID（如 SOC17MT6878GL-7214）并要求下载该缺陷的日志或附件时使用。触发场景包括下载日志、下载附件、拉取崩溃日志、下载混淆映射文件和下载 Jira 附件。只看附件清单而不下载时使用 --list-only；只读工单内容（标题、描述、评论、字段）时使用 jira-read 技能。
---

# Jira 日志下载

按缺陷工单号（`defectID`）下载 Jira 工单的**附件**与**「首次异常链接」里的日志**，下载后自动解压。

脚本 `scripts/jira_log_downloader.py` 与本文件同目录（纯标准库，`.7z` 需额外装 `py7zr`）。下文 `$JLD` 指它。

## 用法

**必须在项目目录下运行**：凭据从当前工作目录向上查找，读取 `local.properties` 的 `remote.sign.username` / `remote.sign.password`（会还原 Java 属性文件的转义，如 `\#` → `#`）。找不到时回退到脚本所在目录，仍找不到则报错，此时用 `-u/-t` 显式传入。

```bash
JLD=<本 SKILL.md 所在目录>/scripts/jira_log_downloader.py

python $JLD <defectID>                    # 下载 + 自动解压
python $JLD <defectID> --list-only        # 只列附件清单，不下载
python $JLD <defectID> --out D:\download  # 指定输出根目录
```

未提供缺陷工单号时先询问，不要编造。

输出目录为 `<out>/<MMDD>_<defectID>`，如 `D:\download\1021_LAUNCHER-24448`。

## 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `defect_id` | 必填 | Jira 单号 |
| `--out` | `D:\download` | 输出根目录 |
| `--server` | `https://jira.tcl.com` | Jira 地址 |
| `-u/--user`、`-t/--token` | 读 local.properties | 凭证 |
| `--list-only` | 关 | 只列附件，不下载 |
| `-y/--yes` | 关 | 自动确认大文件，跳过交互提示 |
| `--size-limit-gb` | `1` | 超过该大小需确认 |
| `--verify-ssl` | 关 | 校验 SSL（内网证书默认不校验） |

> **大文件会卡住非交互调用**：单个附件超过 `--size-limit-gb`（默认 1GB）时脚本等待人工确认。在自动化流程里调用务必加 `-y`，否则会挂住。Jira 上的错误报告（bugreport）和 logcat 日志包经常超过 1GB。

## 行为说明

**日志链接选取（最新优先）**：评论和描述里都有「首次异常链接」时，只下载**最新一条评论**的链接；评论里没有才回退到描述。会忽略 Jira 自身页面、任务管理页等导航链接。

**pan.tcl.com 网盘短链**（`https://pan.tcl.com/s/<hash>`，T盘/gc_teamwork）：自动调 `shareGetInfo` → `shareDownloadRequest` 解析真实直链与文件名，无需登录态。

**文件名**：日志链接优先用响应头 `Content-Disposition` 的真实名（如 `ANR_2026-07-10_03_18_36.zip`），否则取 URL 最后一段。附件名里的路径分隔符与非法字符会被清洗，防止路径穿越。

**自动解压**：每个压缩包（zip/tar/7z）解压到同名文件夹（压缩包名去扩展名），并**递归解压嵌套压缩包**。`.7z` 依赖 `py7zr`（`pip install py7zr`），缺失时提示安装。

## 两类环境问题（已在脚本内处理，勿回退）

**磁盘加密（DLP）**：解压时先建同名文件夹再写内容。对被 DLP 改写过的 zip 成员（成员名异常，如 `'.'`），内容写成**无后缀名**文件；无后缀名文件不会被磁盘加密，保证 logcat 等大文件落地为明文。见 `_dlp_safe_output_path`。

**Windows 长路径(MAX_PATH=260)**：所有绝对路径自动加 `\\?\` 前缀。Android bugreport 的 `visible_windows.zip` 成员名形如 `<hash> <component>/<activity 全限定名>`，解压后超 260 字符，不处理会报 `[Errno 2] No such file or directory`。`_long_path()` 为 `open` / `os.makedirs` / `zipfile.ZipFile` / `tarfile.open` 统一加前缀。

## 配套工具：log_filter

同目录下 `scripts/log_filter.py` 从大体积 logcat 日志中抽取目标片段（纯标准库）。下载到的 logcat 日志动辄几百 MB，**直接读取会超出上下文容量，先用它裁剪**。

```bash
# 模式 A：按关键字定位，取命中行时间戳前 N 秒、后 M 秒
python <本目录>/scripts/log_filter.py <logfile> <keyword> <before_seconds> <after_seconds>

# 模式 B：按行号，取前 N 行、后 M 行
python <本目录>/scripts/log_filter.py --line <logfile> <line_number> <before_lines> <after_lines>
```

识别的时间戳格式为 logcat 行首 `MM-DD HH:MM:SS.mmm`。输出为同级目录下的 `<文件名>_<标记>` 文件。

`scripts/log_filter.bat` 是给用户手动使用的拖拽入口（把日志拖到批处理文件上，交互选择模式）。它需要人工输入，**不要在自动化流程里调用**，直接用 `log_filter.py`。

## 与其他技能的关系

只需要看工单内容（标题、描述、评论、自定义字段）而不下载文件时，使用 `jira-read` 技能：`python <jira-read>/scripts/jira_read.py get <KEY> --comments`。它也会列出附件清单与直链，等同于本脚本的 `--list-only`。

下载后的日志如需进入分析修复流程，使用 `bugfix` 技能。
