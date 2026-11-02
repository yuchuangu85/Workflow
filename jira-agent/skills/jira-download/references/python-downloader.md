# jira-download 可选 Python CLI：外链与派生处理

这是 [jira-download](../SKILL.md) 的补充资料，不是第二个技能入口。脚本按缺陷工单号（`defectID`）下载工单附件（可含日志和视频）与「首次异常链接」中的日志，下载后自动解压归档。附件沿用通用收集逻辑，可能包括其他类型；严格的日志/视频筛选与宿主证据下载使用默认 Node 入口。

下载脚本为 [../scripts/jira_log_downloader.py](../scripts/jira_log_downloader.py)，仅依赖标准库，`.7z` 解压需额外提供 `py7zr`。下文「技能目录」指 `jira-download/`，不是本文件所在的 `references/`。

## 执行前的边界

- Python CLI 是位置参数工具，控制台输出不是 Agent 的单 JSON 协议，不能直接替换 `download.mjs` 或自动接到 `skills.download`。
- 仅在资源来源可信、下载目标与凭据使用均获授权时显式运行。它不具备默认 Node 适配器相同的同源、重定向、流式总字节预算与原始证据保护保证；不能把两个入口的安全边界混为一谈。
- 本脚本会自动解压归档，默认关闭 SSL 校验，且沿用 Windows 输出默认值。使用前明确 `--server` 和绝对 `--out`，按环境提供可信证书并优先使用 `--verify-ssl`；没有这些条件时停止，不以不安全回退掩盖失败。
- 不把输出指向宿主 `raw/`。在单独派生目录运行，保留已下载的原始附件；处理已有原始日志前先复制到派生目录，不覆盖宿主清单中的证据。
- 退出码为 0、控制台显示「完成」或部分成功均不是完整下载回执。逐项核对清单、实际文件、失败与跳过项目，明确报告缺口。

## 用法

**在已授权的目标项目目录下运行**：凭据从当前工作目录向上查找，读取 `local.properties` 的 `remote.sign.username` / `remote.sign.password`（会还原 Java 属性文件的转义，如 `\#` → `#`）。找不到时回退到脚本所在目录，仍找不到则报错；也可成对显式传入 `-u/-t`。这些凭据不是默认 Node 入口的环境变量配置，不自动互相转换，也不输出凭据。

```bash
JLD=<jira-download技能目录>/scripts/jira_log_downloader.py

# 先列清单；仍会读取工单与评论元数据，但不下载文件
python3 "$JLD" <defectID> --server <已授权Jira地址> --list-only --verify-ssl
# 确认来源和输出目录后，显式下载并自动解压到派生目录
python3 "$JLD" <defectID> --server <已授权Jira地址> --out <绝对派生目录> --verify-ssl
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

> **大文件可能被跳过**：超过 `--size-limit-gb`（默认 1GB）时，交互终端会询问；非交互调用没有 `--yes` 时会跳过该文件，不会等待输入。只有确认大小、来源和磁盘预算后才使用 `--yes`；它仅跳过确认，不提供默认 Node 适配器的硬性累计字节预算。跳过项必须单独报告，不能视为全部完成。

## 行为说明

**日志链接选取（最新优先）**：评论和描述里都有「首次异常链接」时，只下载**最新一条评论**的链接；评论里没有才回退到描述。会忽略 Jira 自身页面、任务管理页等导航链接。

**pan.tcl.com 网盘短链**（`https://pan.tcl.com/s/<hash>`，T盘/gc_teamwork）：自动调 `shareGetInfo` → `shareDownloadRequest` 解析真实直链与文件名，无需登录态。

**文件名**：日志链接优先用响应头 `Content-Disposition` 的真实名（如 `ANR_2026-07-10_03_18_36.zip`），否则取 URL 最后一段。附件名里的路径分隔符与非法字符会被清洗，防止路径穿越。

**自动解压**：每个压缩包（zip/tar/7z）解压到同名文件夹（压缩包名去扩展名），并**递归解压嵌套压缩包**。`.7z` 依赖 `py7zr`（`pip install py7zr`），缺失时提示安装。

## 原有环境兼容处理

**磁盘加密（DLP）**：原脚本会先建同名目录，并对成员名异常（如 `'.'`）的内容尝试无后缀输出，见 `_dlp_safe_output_path`。这是继承的特定环境兼容策略，不代表所有 DLP 部署都有效，也不构成通用解密或实际明文验收证据。

**Windows 长路径（MAX_PATH=260）**：`_long_path()` 保留原有路径兼容处理，供 `open` / `os.makedirs` / `zipfile.ZipFile` / `tarfile.open` 等操作使用。Android bugreport 的深层成员名可能触发 Windows 长路径问题；本次合并仅移动资源，未完成 Windows 真机或打包验收。

## 配套工具：log_filter

[../scripts/log_filter.py](../scripts/log_filter.py) 从 logcat 日志中抽取目标片段（纯标准库）。在派生副本中裁剪后再交给模型，避免将整个大文件读入上下文；它本身不代表流式、低内存的过滤实现。

```bash
# 模式 A：按关键字定位，取命中行时间戳前 N 秒、后 M 秒
python3 <技能目录>/scripts/log_filter.py <派生日志文件> <keyword> <before_seconds> <after_seconds>

# 模式 B：按行号，取前 N 行、后 M 行
python3 <技能目录>/scripts/log_filter.py --line <派生日志文件> <line_number> <before_lines> <after_lines>
```

识别的时间戳格式为 logcat 行首 `MM-DD HH:MM:SS.mmm`。输出为同级目录下的 `<文件名>_<标记>` 文件。

[../scripts/log_filter.bat](../scripts/log_filter.bat) 是给用户手动使用的拖拽入口，需要人工输入，不能在自动化流程里调用，直接使用 `log_filter.py`。

## 与其他技能的关系

只查看工单内容时，使用已明确提供的只读工单接口。`jira-read` 未随本目录提供，不能假设它已经存在；本脚本的 `--list-only` 用于预览下载清单，不代替通用工单查询。

下载完成后的分析修复交给 [jira-bugfix](../../jira-bugfix/SKILL.md)，视频理解由实际视频工具或后续阶段完成。下载或解压成功不能证明根因、修复效果、代码提交或 Jira 走单已完成。
