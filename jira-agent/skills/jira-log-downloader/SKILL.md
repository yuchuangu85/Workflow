---
name: jira-log-downloader
description: >
  下载 Jira 单附件（log / mapping 等）到本地目录。当用户给出一个 defectID（如
  SOC17MT6878GL-7214）并要求「下载该 defect 里的 log 文件 / 附件」时使用。
  触发场景：下载 log、下载附件、拉取 crash 日志、下载 mapping 文件、下载 Jira 附件。
---

# Jira Log Downloader

根据 defectID 下载 Jira 单中的**附件**和**描述里的 log 链接**到本地目录。

## 宿主 JSON 入口

Agent 使用同一脚本 `scripts/jira_log_downloader.py`，不传位置参数，通过 stdin 发送
`jira-agent.skill.v1` 单 JSON 请求；stdout 仅返回 `{ticket,files,unavailable}`。
此模式不使用其他下载实现，也不回退到下方独立 CLI。

- 必须指定 `protocol: "jira-agent.skill.v1"`、`role: "download"`、`ticketKey`、
  规范化绝对路径 `outputDir` 和 `limits.maxFileBytes/maxTotalBytes`；可配置 `limits.timeoutMs`。
- 凭据只来自宿主注入的 `JIRA_BASE_URL`、`JIRA_TOKEN`、可选 `JIRA_USERNAME` 环境变量；
  不在此模式读取 `local.properties`，不经 argv 传密码，不输出认证头或网络异常详情。
- 获取真实工单标题、描述、附件清单，只下载与 Jira 同源的 HTTPS 日志/视频附件；
  启用 TLS 证书校验，拒绝重定向，按流式单文件、累计字节和时间预算执行。
- 原始附件不覆盖、不解压、不跟随链接；哈希及解包由宿主登记，未完成文件不列入 `files`。
- 未提供 `attachments` 时，正文外链、图片或不支持的附件进入 `unavailable`；显式批准
  模式仅对批准清单报告未完成项。原 CLI 支持 T盘不代表 JSON 模式已获取这些外链；
  空附件仍返回真实工单信息，但不能据此宣称已完成日志分析。
- 不再配置无效的 `legacyCli` 开关；无位置参数时的 JSON 模式才是宿主真实适配器。

### GUI 宿主批准清单（可选）

GUI 宿主只调用上述 canonical Python JSON 入口；不得调用位置参数 CLI、其他下载器或
T盘 fallback。宿主可在请求中增加精确批准清单：

```json
"attachments": [
  {"attachmentId": "12345", "filename": "main.log", "sizeBytes": 4096}
]
```

- 提供时必须是 **1..100** 项的数组；每项仅包含上述三个字段。
  `attachmentId` 必须是唯一字符串，匹配 `[A-Za-z0-9_-]{1,128}`。
  `filename` 必须是非空、安全的单文件名（NFC、不含路径分隔符、控制字符、Windows
  非法字符或尾部点/空格，UTF-8 最多 160 字节）；不静默清洗批准名称。
  `sizeBytes` 必须是 0..`2^53-1` 的整数（不接受布尔值）；批准总字节数也不得超过该上限。
- 在任何附件数据请求或输出写入前，一次核对**所有**请求 ID 的远端清单：每个 ID 必须
  恰好匹配一项，且原始 filename、整数 size 与批准值完全一致。缺失、重复或变化时
  fail closed，保持 stdout 为空并返回既有通用失败信息；不会先下载匹配的其他项。
- 只处理批准 ID，按批准顺序下载；远端新增的未批准附件不会被下载。批准不绕过原有
  格式、HTTPS 同源、字节/时间预算和文件安全检查；不支持的格式仍进入 `unavailable`。
- 显式 `attachments` 的完成状态仅针对批准清单；无关正文 URL 不加入 `unavailable`，
  不影响 `completed`，也不被请求。未选择的链接仍由 GUI 既有来源清单展示；返回的
  ticket.description 保留原文，不据此声称已下载链接内容。
- 不提供 `attachments` 时保留原有附件处理行为；空数组或 null 不是“下载全部”。
  不支持外链、T盘、解包或自动重放；失败保留已完成文件及有界 partial 证据，不重试。

### 可选进度（stderr，不改变 stdout）

`download_jira(..., on_progress=callback)` 可接收只含计数的事件字典。
仅当宿主环境变量 **`JIRA_AGENT_PROGRESS=1`** 时，`skill_main` 才向 stderr 逐行输出并
flush，格式为 `jira-agent.progress ` 前缀加单 JSON：

```text
jira-agent.progress {"stage":"downloading","filesCompleted":1,"totalFiles":2,"bytesDownloaded":4096,"totalBytes":8192}
```

- `stage` 仅为 `inventory`、`downloading`、`completed` 或 `incomplete`。
  inventory 初始计数为零，核对清单后公布总数；filesCompleted 只计已核验并发布的文件，
  bytesDownloaded 为本次已接收且计入预算的累计字节，包含未完成 partial，不是磁盘扫描值。
  totalFiles/totalBytes 只针对本次处理清单；旧请求总字节数上限为安全整数。
- 每个文件开始/结束时报告，流内计数最多每 250 ms 报告一次；stderr 最多 4096 条进度行，
  其中保留一条终态。存在 unavailable 或致命错误时为 incomplete，不宣称完整成功。
- 事件不包含 URL、凭据、文件名、路径或原始正文；错误仍为既有通用 stderr 信息。
  未启用时无进度输出；stdout 成功时始终只有一个 `{ticket,files,unavailable}` JSON，
  致命失败时 stdout 为空。进度不改变保留 partial、不覆盖、不重放的下载语义。

## 独立 CLI 功能

以下位置参数、T盘、自动解压和兼容 TLS 开关仅适用于独立 CLI，不属于上述宿主 JSON 模式。

- 输入一个 Jira 单号（defectID），自动读取该项目 `local.properties` 中的
  `remote.sign.username` / `remote.sign.password` 作为 Basic Auth 凭证。
- 调用 Jira REST v2 API 获取 issue 的附件列表并逐一下载。
- 从 issue 的「首次异常链接」字段提取 log 链接（如 `file-cloud-*.leiniao.com`
  的 zip 链接）一并下载，会忽略 Jira 自身页面、任务管理页等导航链接。
- **支持 pan.tcl.com（T盘 / gc_teamwork）单文件和目录分享**：同时识别
  `https://pan.tcl.com/s/<hash>` 和 `https://pan.tcl.com/web/share.html?hash=<hash>`。
  使用 `shareGetInfo` 获取分享根项，按 `attr & 16` / `dir` 识别目录，递归分页调用
  `shareDirList`；仅对文件调用 `shareDownloadRequest`，不把目录作为文件下载。
  保留原始目录层级，避免不同目录下同名日志互相覆盖；已有文件拒绝覆盖。
  每个文件开始下载前才申请直链，按 1 MiB 分块写入临时文件，核对远端字节数后发布，
  输出 SHA-256；下载中断或大小不符时清理临时文件，不留下冒充完整日志的目标文件。
- T盘请求仅允许 `https://pan.tcl.com`，启用 TLS 证书校验、拒绝重定向，不携带 Jira
  凭据，不输出下载签名 URL；路径越界、链接目录和重复 ID/路径会明确失败。
- **log 链接选取规则（最新优先）**：若 comment 和描述中都存在「首次异常链接」，
  只下载**最新一条 comment** 里的链接；comment 中没有时才回退到描述里的链接。
- 默认输出根目录为 `D:\download`，可用 `--out` 覆盖。
- log 链接下载时优先使用响应头 `Content-Disposition` 提供的真实文件名（例如
  `ANR_2026-07-10_03_18_36.zip`），否则回退为 URL 最后一段。
- **下载完成后自动解压**：每个压缩包（zip/tar/7z）解压到**同名文件夹**
  （文件夹名 = 压缩包名去掉扩展名），并**递归解压**压缩包里的嵌套压缩包。
  - `.7z` 归档依赖 `py7zr` 库（`pip install py7zr`），缺失时会提示安装。
  - 解压前检查所有目标目录；目标已存在或多个归档对应同一目录时明确失败，不覆盖
    分享中原有的同名目录及日志。
- **避开磁盘加密（DLP）**：解压时先创建同名文件夹再解压内容；对于被 DLP 加密
  改写过的 zip 成员（成员名异常，如 `'.'`），会把其内容写成**无后缀名**文件
  （无后缀名文件不会被磁盘加密），保证 logcat 等大文件落地为明文。
- **突破 Windows 长路径（MAX_PATH=260）限制**：解压/写入时对所有绝对路径自动加
  `\\?\` 长路径前缀。Android bugreport 的 `visible_windows.zip` 成员名形如
  `<hash> <component>/<activity 全限定名>`（如
  `c9f266e ...red/com.google.apps.tiktok...ExpressSignInActivity`），解压后完整
  落盘路径可能超过 260 字符，若不处理会报 `[Errno 2] No such file or directory`。
  通过 `_long_path()` 为 `open` / `os.makedirs` / `zipfile.ZipFile` / `tarfile.open`
  等操作统一加前缀解决。

## 使用步骤

1. 确认用户提供的 defectID（未提供时先询问）。
2. 运行脚本下载附件：

   ```bash
   python skills/jira-log-downloader/scripts/jira_log_downloader.py <defectID>
   ```

3. 如需先预览附件列表（不下载），加 `--list-only`：

   ```bash
   python skills/jira-log-downloader/scripts/jira_log_downloader.py <defectID> --list-only
   ```

4. 如需指定服务器或输出目录：

   ```bash
   python skills/jira-log-downloader/scripts/jira_log_downloader.py <defectID> --server https://jira.tcl.com --out D:\download
   ```

## 参数说明

| 参数 | 默认值 | 说明 |
|------|--------|------|
| `defect_id` | （必填） | Jira 单号 |
| `--out` | `D:\download` | 输出根目录 |
| `--server` | `https://jira.tcl.com` | Jira 服务器地址 |
| `-u/--user` | 读 local.properties | Jira 账号 |
| `-t/--token` | 读 local.properties | Jira 密码/Token |
| `--list-only` | 关 | 列出附件及 T盘分享中的递归文件清单，不下载、不创建目录 |
| `--verify-ssl` | 关 | 既有 Jira 客户端的 SSL 校验开关；T盘请求始终校验证书 |
| `-y/--yes` | 关 | 自动确认超过阈值的大文件 |
| `--size-limit-gb` | `1.0` | 大文件确认阈值（GB） |

## 说明

- 凭证优先取命令行 `-u/-t`，否则从项目根目录 `local.properties` 读取
  `remote.sign.username` / `remote.sign.password`（含 Java properties 转义还原，如 `\#` -> `#`）。
- 内网 Jira 证书通常不受系统信任，脚本默认关闭 SSL 校验，与 `jira-issue-actions`
  的 `JiraClient` 行为一致。
- 附件文件名中的路径分隔符与非法字符会被自动清洗，避免路径穿越。
- T盘文件名不做扁平化或静默改名；危险文件名、重复项、目录枚举不完整、下载失败或
  大文件未确认跳过均报告未完成。存在失败/跳过项时 CLI 返回非零退出码，不以目录存在
  或脚本打印“完成”作为下载成功证明。
- 传入位置参数时保留独立 CLI；不传位置参数时执行上述受控 JSON 入口，二者权限和产物边界不同。
