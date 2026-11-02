---
name: jira-download
description: >-
  下载 Jira 工单中的日志、日志归档和视频文件，保留原始证据与实际下载结果。
  用户给出工单号并要求下载日志、崩溃附件、录屏或视频时使用；默认通过受控 JSON 适配器下载同源附件。
  已授权的描述或评论外链、网盘、解压及日志过滤需求使用本包中的可选 Python CLI，不能自动替代默认下载入口。
---

# Jira 日志与视频下载

本技能统一承接 Jira 工单的日志与视频下载。合并后保留 `jira-download` 名称：范围同时包括日志和视频，不再保留仅按日志命名的第二个技能入口，也不改变现有 `skills.download` 配置路径。

输入是明确的 Jira 工单号、已授权的凭据与输出目录。未提供工单号时先询问，不编造；下载成功必须以实际文件和回执为依据，不以模型文字替代。下载不代表已分析、解密、完成反混淆或理解视频内容，也不执行代码提交、评论或走单。

## 默认入口：Agent 单 JSON 适配器

独立 Agent 默认执行本目录的 [download.mjs](download.mjs)，无需 Electron、Workflow 所有者宿主或桌面凭据库。`download` 角色及输入输出协议保持不变。

执行 `node <本目录>/download.mjs`，标准输入为单个 JSON 对象：

```json
{"ticketKey":"PROJECT-123","outputDir":"/absolute/jira-agent/download/PROJECT-123","limits":{"maxFileBytes":1073741824,"maxTotalBytes":2147483648}}
```

环境变量由用户显式配置：`JIRA_BASE_URL`（HTTPS）、`JIRA_TOKEN`；默认 Bearer，
提供可选 `JIRA_USERNAME` 时使用 HTTP Basic。不自动读取 `local.properties`、其他应用配置、登录态或凭据库，不在输出中泄露凭据。

标准输出为单个 JSON：

```json
{"ticket":{"key":"PROJECT-123","title":"问题标题","description":"描述"},"files":[{"path":"/absolute/jira-agent/download/PROJECT-123/123--main.log","kind":"log","attachmentId":"123"},{"path":"/absolute/jira-agent/download/PROJECT-123/124--recording.mp4","kind":"video","attachmentId":"124"}],"unavailable":[]}
```

宿主负责 SHA-256 重算和证据清单，技能不以模型回复证明下载成功。

## 日志、视频与原始证据

- Jira REST `/rest/api/2/issue/KEY?fields=summary,description,attachment`；下载日志
  `.log/.txt/.gz/.zip/.7z/.tar/.tgz` 和视频 `.mp4/.mov/.mkv/.webm/.avi/.m4v`。
- 归档按 `kind: log` 返回**原始归档**，默认 Node 适配器不解压、不解密、不执行混淆映射或堆栈还原。
  默认适配器不在 `raw/` 内解压；后续已授权处理必须保留原件并使用独立派生目录，不得直接声称归档已分析。
- 视频按 `kind: video` 返回原始视频文件，帧采样和视频分析由后续阶段负责，下载本身不证明已读取画面。
- 只下载工单返回、与 Jira 基础地址同源的附件 URL；拒绝重定向，不把凭据转发至其他站点。
  描述中的外链不自动执行，列入 `unavailable`；评论和网盘链接也不在默认 JSON 入口中自动下载。
- 文件名含稳定附件 ID，排他发布、不覆盖已有文件；输出目录必须绝对且无符号链接。
- 流式写入，限制单文件和累计字节；失败保留已完成附件及 `.partial-*`，不清理用户证据。
- 失败、超限、格式不支持、已有目标都会明确列入 `unavailable`，不能将部分下载称为全部完成。
- 进程总时限 15 分钟；父宿主可另行施加进程取消和时限。导出
  `downloadJira(request, { fetchImpl, env, signal })` 用于无真实账号的测试。

## 可选入口：外链与派生处理

[Python CLI 使用说明](references/python-downloader.md)统一收纳原来的项目内脚本能力：工单附件、描述或最新评论中的日志链接、T 盘分享解析、归档解压和大日志片段过滤。Python 附件下载也可包含视频，但它沿用原脚本的通用附件收集，不等同于默认入口的日志/视频格式过滤。

- 下载脚本：[scripts/jira_log_downloader.py](scripts/jira_log_downloader.py)。
- 日志过滤：[scripts/log_filter.py](scripts/log_filter.py)；[log_filter.bat](scripts/log_filter.bat)是手动拖拽入口，不能用于无人值守调用。
- Python CLI 使用不同的凭据、输出和交互约定，控制台输出不是单 JSON。其 TLS、外链、解压和预算行为不具备默认适配器的同等保证，必须先阅读说明并取得明确的可信代码执行与目标授权。
- Agent 遇到外链或默认下载失败时**不会自动回退**到 Python CLI，也不会忽略 `unavailable`。保留已有证据并按宿主规则停止，不能把部分下载称为全部完成。
- 单纯查看工单内容属于只读工单接口；缺少对应接口时说明缺口，不借下载技能获得额外权限。

## 与主应用内置技能的区别

本目录是独立 Agent 的 `jira-download`。Workflow 主应用另有宿主原生绑定的 `jira-log-downloader`，其内置身份、激活和下载门禁不属于本次合并范围；本目录的脚本与名称不能冒充该绑定或绕过宿主授权。
