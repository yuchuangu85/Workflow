# Jira Fix M3：受控写操作

**默认关闭。** `fix start` 仍然只分析；`show` / `attach` 的 `analyzed` 只说明分析完成。M3 不把模型推断当作确认的根因，也不让完成分析的 Agent 自己提交或走单。以下是同一业务任务上的**额外**命令，不启动 legacy TaskRunner 或独立 CLI。M3 写阶段只有 Git / Jira 等宿主动作，没有第二个 AgentRun；因此使用任务写账本的 revision 和逐步回执，不把写入进度冒充分析事件。

## 使用入口

在任务详情打开**受控写入与回执**，选择阶段，查看完整 diff、范围、验证项目和动作。也可在同一 `MX_AGENT_HOME` 用 CLI：

```sh
jira-agent fix write-plan TASK_ID --stage repair --text
jira-agent fix write-execute TASK_ID --stage repair --revision N --intent HASH --command-id my-repair-01
jira-agent fix write-status TASK_ID --follow --json
```

- `fix.writePlan({taskId,stage})` / `fix.writeStatus({taskId})` 需要 `read`；预览可能进行 Git / Jira 的只读前置检查。已配置的源码 diff 对有该任务读取权限的入口可见：不要把私密源码授权给不应读取它的入口。
- `fix.writeExecute({taskId,stage,expectedRevision,intentHash,commandId})` 需要 `approve` **以及桌面 owner 的原生确认**。CLI 控制权和普通输入不代替原生确认；headless owner 即使附着 GUI 也不能执行写阶段。桌面宿主如需让 CLI 发起写请求，启动前显式设置 `MX_AGENT_CLI_GRANTS=control,approve`。这同时授予该 CLI 其他相应权限，请核对外部操作目录。
- `N`、`HASH` 取自这次可执行预览，**不是** M2 分析的 revision 或补丁 SHA。预览最多有效数分钟，不能跨重启使用；原生确认后宿主重新校验。用同一命令 ID 和相同参数重投不会再执行，新 ID / 刷新 GUI 都不能跳过门禁。`fix cancel` 只针对分析，关闭客户端不回滚已接纳的写操作。
- **repair / G1**：只在该任务独立 Git 副本应用所审 diff，逐项运行策略里的受限验证；原仓库 HEAD、工作区和 index 不改动。只在真实验证成功后返回 `verified_local`。
- **deliver / G2**：按**本地提交 → 新建修复记录 → Jira 评论并读回**顺序分别记账；先核验 Jira 评论权限和已验证 tree。记录和评论的模板只允许使用同一任务的实际提交 SHA 和发送 ID，发送前再落库具体内容 SHA-256。记录为 `MX_AGENT_HOME/jira-fix-records/TASK_ID.md`；Git 提交保存在 `MX_AGENT_HOME/jira-fix-workspaces` 的隔离库里，不更新源分支，**不 push、不走单**。`completed_local` 不是交付证明。
- **transition / G4**：必须另行确认。第一版仅支持 Jira Cloud 一个无附加必填字段的、明确批准的状态转换。校验实际提交、记录、评论、签名发布凭据、当前和目标状态，以及策略要求的提测单，再读回目标状态。要求多跳、补字段、打标签、恢复处理人或 Server/Data Center 的组织流程**不在这个配置档内**；不得把它配置成某个长流程的最后一步来代替其余动作。
- 各步 `planned/executing/completed/failed/outcome_unknown` 分开显示。收到明确失败或无法证明结果时不执行后续动作。崩溃不自动继续；已有 unknown 时，即使换 taskId，同工单或同仓库仍阻止新写。查询只按原操作证据对账，评论须匹配原始 Jira 富文本文档（ADF）、操作 ID 和服务账号，不能只比显示文本；没有评论 ID 时还要求完整的有界单页清单（最多 100 条）内只有一个匹配，并独立回读该评论；仅看到目标状态不能证明是本任务走单。找不到精确证明时保留 unknown；**不要删除账本、重命名应用目录或更改策略来“重试”**。

## 宿主配置（授权测试环境）

1. 仅在能保证此工单/仓库由本宿主管理的环境启用，M3 未知结果屏障覆盖本宿主的全部 M3 任务，不是整个 Jira 的写锁。不要让 legacy 任务、独立 CLI、其他宿主或其他自动化同时管理该资源。当前只启用可校验 UID/模式的 POSIX 私有部署。策略目录必须为真实、当前用户所有的私有目录（例如 0700），与源码仓库**分离**。文件使用普通、非链接的 0600 文件，可信发布者更新时原子替换。不要提交这些文件、密钥或个人配置。
2. 用 `MX_AGENT_FIX_WRITE_POLICY` 指向策略文件绝对路径，在启动 owner 前设置。尚未开放的阶段从 `stages` 省略。策略**在新任务接纳时固定**（目录、仓库、工单、站点、阶段和验证配置）；旧 M1/M2 任务或此前未获 opt-in 的分析不能原地升级。改变策略需要新任务；撤销时可移除策略以禁止进一步发送，保留原账本。快速回滚不等于撤销已经写入的事实。
3. 应用 Jira 配置需显式 `deployment: "cloud"`，`instanceUrl` 与策略 `site` 的规范 origin 完全一致，使用 HTTPS（仅本机 literal loopback 测试可 HTTP）。读取用 owner Vault 的 `jira-pat`，写单独使用 `jira-fix-write-token`，按配置使用 bearer 或 basic 身份。交付/走单须固定写账号的 Jira Cloud `accountId`，并校验实际账号、工单权限。验证子进程不继承这两个凭证。不借用 MCP 写路由。
4. 示例策略（占位符需替换为已授权的测试资源；此例只启用修复与组合交付）：

```json
{
  "version": 1,
  "ticketKey": "TEST-42",
  "site": "https://example.invalid",
  "exclusiveOwner": true,
  "stages": ["repair", "deliver"],
  "repository": "/srv/source/test-repo",
  "allowedFiles": ["src/answer.mjs"],
  "verification": [{"command": "/opt/node/bin/node", "args": ["--check", "src/answer.mjs"]}],
  "author": {"name": "Test Maintainer", "email": "test@example.invalid"},
  "writeAccountId": "test-service-account"
}
```

5. 等待 `fix show TASK_ID --json` 返回 `analyzed`，人工核验根因和基线。由可信提案生产者在**策略目录**新建 `TASK_ID.repair.json`。示例：

```json
{
  "version": 1,
  "taskId": "fix-<task hash>",
  "ticketKey": "TEST-42",
  "analysisRevision": 9,
  "reportSha256": "<SHA-256 of the exact UTF-8 snapshot.report bytes, no added LF>",
  "baseHead": "<40 hex Git commit>",
  "rootCause": "已核实：源码仍使用旧的常量",
  "replacements": [{"path": "src/answer.mjs", "before": "limit = 1", "after": "limit = 2"}]
}
```

可用 `patch`（完整文本 Git diff）**代替** `replacements`；两个都传或替换不唯一均拒绝。固定基线上的小范围精确替换由共享 jira-agent 内核生成 diff，不运行独立 CLI、不调用模型猜补丁。只处理明确允许的已有普通 UTF-8/LF 源文件，不接受 symlink、二进制、模式变更、建删改名或构建/钩子脚本。受限验证支持真实本机 Node 的 `--check`（不执行 JS）和 `javac` 的自包含 Java 源文件（禁注解处理、插件及外部 classpath）。策略中的所有验证均须通过；验证需要但未被修改的允许列表源码从固定 Git 基线提取，不使用用户工作区里的未提交内容。验证结果只证明实际检查的范围，**不是行为测试、Android 全量构建或真机验收**。不接受客户端/模型提供任意验证命令。

## 独立交付证明

如要对组织认可的**单步**流程开放走单，在**创建任务前**启用 `transition` 阶段，并配置：

```json
{"id":"6","fromStatusId":"10","toStatusId":"20","testIssue":"QA-17","testStatusId":"70","releasePublicKey":"<PEM Ed25519 public key>"}
```

上面对象位于策略的 `transition` 字段；非 `LAUNCHER-` 工单必须给出不同的实际提测单及应有状态。可信发布系统在**真实交付之后**产生 `TASK_ID.release.json`，字段 `payload` 为以下 UTF-8 JSON 原始字节的标准 base64，`signature` 为发布系统对**同一字节串**的 Ed25519 签名的 base64：

```text
{version:1, taskId, ticketKey, site, repositoryId, commitSha, releaseId,
 testIssue, fromStatusId, toStatusId, transitionId, expiresAt}
```

`repositoryId` 为审阅 scope 的 `repository:` 后的指纹；`commitSha` 来自同任务实际提交；不要求提测单时 `testIssue` 为 `""`。`expiresAt` 是有效期截止时间。宿主只持有预置信任的公钥；CLI/GUI 没有签发、上传、替换签名或自报“已发布”的通道。签名测试 fixture 不构成真实交付凭据。
