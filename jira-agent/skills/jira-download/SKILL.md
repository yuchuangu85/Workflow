---
name: jira-download
description: 独立 Jira 智能体的日志与视频附件下载能力，读取明确配置的 Jira REST 凭据，将原始证据保存到宿主提供的工单目录。
---

# 独立 Jira 附件下载技能

这是本目录提供的独立、可替换下载技能，不是复制 Workflow 专属
`download_jira_logs` 提示词；无需 Electron、Workflow 所有者宿主或桌面凭据库。
用户已有的下载技能可以通过主智能体配置替换本适配器。

## 执行契约

执行 `node <本目录>/download.mjs`，标准输入为单个 JSON 对象：

```json
{"ticketKey":"PROJECT-123","outputDir":"/absolute/jira-agent/download/PROJECT-123","limits":{"maxFileBytes":1073741824,"maxTotalBytes":2147483648}}
```

环境变量由用户显式配置：`JIRA_BASE_URL`（HTTPS）、`JIRA_TOKEN`；默认 Bearer，
提供可选 `JIRA_USERNAME` 时使用 HTTP Basic。不读取其他应用配置、登录态或凭据库。

标准输出为单个 JSON：

```json
{"ticket":{"key":"PROJECT-123","title":"问题标题","description":"描述"},"files":[{"path":"/absolute/jira-agent/download/PROJECT-123/123--main.log","kind":"log","attachmentId":"123"}],"unavailable":[]}
```

宿主负责 SHA-256 重算和证据清单，技能不以模型回复证明下载成功。

## 支持与限制

- Jira REST `/rest/api/2/issue/KEY?fields=summary,description,attachment`；下载日志
  `.log/.txt/.gz/.zip/.7z/.tar/.tgz` 和视频 `.mp4/.mov/.mkv/.webm/.avi/.m4v`。
- 归档按 `kind: log` 返回**原始归档**，本技能不解压、不解密、不执行混淆映射或堆栈还原。
  宿主或后续技能必须明确完成这些步骤，不得直接声称归档已分析。
- 只下载工单返回、与 Jira 基础地址同源的附件 URL；拒绝重定向，不把凭据转发至其他站点。
  描述中的链接不自动执行，列入 `unavailable`；外链、网盘、评论链接需要专门的下载技能。
- 文件名含稳定附件 ID，排他发布、不覆盖已有文件；输出目录必须绝对且无符号链接。
- 流式写入，限制单文件和累计字节；失败保留已完成附件及 `.partial-*`，不清理用户证据。
- 失败、超限、格式不支持、已有目标都会明确列入 `unavailable`，不能将部分下载称为全部完成。
- 进程总时限 15 分钟；父宿主可另行施加进程取消和时限。导出
  `downloadJira(request, { fetchImpl, env, signal })` 用于无真实账号的测试。
