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


## 任务中心第四期（独立于旧组合交付）

分析流程中的第三期验证通过后，桌面 owner 可按顺序单独预览并批准「本地提交 → 保存修复记录 → 添加 Jira 评论」。默认关闭。由 owner 在**启动应用前**设置 `MX_AGENT_TASK_DELIVERY_POLICY` 为私有策略文件的绝对路径；它复用上方策略文件结构，但**只使用 `deliver` 授权**，不借用 `MX_AGENT_FIX_WRITE_POLICY`，不会执行 `transition`。策略固定一个工单、源仓库、允许文件、验证命令、提交作者、Jira Cloud origin 和写账号；允许范围须覆盖第三期审阅及验证的全部文件，验证命令与第三期一致。策略或预览变化需重新核验，首次发送后策略不允许在同一写入链中切换。Windows owner 目录需限制 ACL；不从 GUI 上传此文件或接收新的凭据。评论使用绑定站点的 `jira-fix-write-token`，不走 MCP；提交和记录无需联系 Jira。

- **本地提交**：读回第三期签名验证凭证，核对源基线、补丁摘要、文件范围和隔离 tree。只在宿主隔离 Git 工作区创建提交；不改变源仓库 HEAD、暂存区或工作文件，不生成远端分支、不推送。回执含 SHA、父提交和 tree。
- **修复记录**：读回该真实提交，将兼容 `bugfix-record` 的记录单独写到宿主管理的 `task-delivery-records`，不修改项目内 `doc/bugfix`；按记录标识和内容 SHA 核对，不覆盖已有文件。历史列名不表示走单。
- **Jira 评论**：只接收显式选择的 `当前项目` 模板。预览即待发送正文，验证结果限于已执行的本地检查；不声称全量构建、设备验证或交付。发送后按原正文、账号与评论 ID 独立读回。非项目归属应使用独立评论流程，不借此提交链发送。
- **重启和对账**：原生批准后、任何发送前先记持久化账本。崩溃、超时或缺少精确读回时保留 `unknown`；只能只读核对，不重发。和旧 `fix.write*` 同用账本数据库，在发送事务内检查工单/仓库屏障。第四期评论的发送许可由这条 SQLite 记录提供；不依赖 Windows 不支持的目录 `fsync`，也不改变旧入口的回执。已写但找不到精确回执时保持阻断，不删库或改任务绕过。第四期不走单。


## 任务中心第五期（独立走单）

「任务中心 → 分析流程 → 第五期 · 走单」是单独的桌面 owner 操作。第四期的本地提交、修复记录和 Jira 评论均有真实回执后，宿主还要核对隔离 Git 提交、原记录精确字节，以及同一账号已发评论的 ID 和原正文。默认不开放发送；不能从本地测试、隔离提交、签署人以外的界面输入或 Jira 状态推断组织已交付。不调用旧 `submit-resolve` 或独立 CLI，不推送，也不执行实际发布。

**独立启用。** 启动前将 `MX_AGENT_TASK_RELEASE_POLICY` 指向 owner 私有物理目录内的绝对文件；POSIX 检查 UID/权限，Windows 检查 ACL。与源码仓库分开，不能从 GUI 上传。保留原 `MX_AGENT_TASK_DELIVERY_POLICY`，不要为了第五期改掉原已绑定的第四期配置。两者必须固定同一 Jira Cloud origin、写账号、工单及物理源码仓库。示例使用占位值，须替换为已授权、已从站点核实的实际 ID：

```json
{
  "version": 1,
  "exclusiveOwner": true,
  "ticketKey": "LAUNCHER-12345",
  "site": "https://example.invalid",
  "writeAccountId": "owner-service-account",
  "repository": "/srv/source/launcher",
  "releasePublicKey": "<PEM Ed25519 public key>",
  "issueTypeId": "71",
  "issueType": "Defect_new",
  "transitionId": "45",
  "fromStatusId": "20",
  "toStatusId": "30",
  "toStatusName": "READY TO RELEASE",
  "syncFieldId": "customfield_17854",
  "syncYesOptionId": "30867"
}
```

可信发布系统在真实交付后，在该策略旁写入 `<taskId>.task-release.json`。文件包含 `payload`（以下 **UTF-8 JSON 原始字节** 的标准 Base64）和 `signature`（该字节串 Ed25519 签名的标准 Base64）：

```text
{version:1, deliveryVerified:true, taskId, planId, ticketKey, site, repositoryId,
 commitSha, recordId, recordSha256, commentId, bodySha256, releaseId,
 testIssue, fromStatusId, toStatusId, transitionId, expiresAt}
```

`repositoryId` 是宿主绑定的源仓库指纹，不是仓库路径。可信发布系统可从宿主只读 `task.get.output.deliveryWorkflow` 取得 `planId`、`repositoryId` 及提交、记录、评论回执；签名内容必须与这些真实回执一致。`testIssue` 无关联时必须为 `""`；非 `LAUNCHER-` 目标必须在第五期策略里提供不同的 `testIssue` 和 `testStatusId`，宿主会读回其状态并将关联写入独立走单回执，不改写第四期原始记录或项目的 per-user 文件。`expiresAt` 为有效期内的 UTC ISO 时间；宿主只有公钥，不签发或自报交付成功。

**受支持的工作流。** 从现场元数据核对单个准确可达的 transition，当前状态、目标、类型、权限及必填字段都要一致。`Defect_new` 目标为 `READY TO RELEASE`；`Defect`、`Bug` 目标为 `Verified_SW`，仅在它是当前可执行的单步转换时支持。输入中已有 `Launcher` 标签及已配置的 `Sync to Main=Yes` 选项才允许发送。发送不带附加字段；读回核对目标状态、工单身份、已有标签、同步选项、原处理人、评论和提测状态。需要多步、补字段、加标签、恢复被流程更改的处理人，或要求把提测单写回项目文件的组织流程不在此配置档内；不得用此操作代替这些动作。任一字段未读回均不显示“完成”。

**部分完成和未知。** 必须在预览有效期内原生批准；批准后宿主最多用 3 分钟按原内容复核并尝试发送，实际发送仍要求独立签名凭证未过期。任何发送前都先持久化唯一发送许可及冻结的核对条件。POST 得到成功响应后，在开始状态轮询前落账；之后即使读回暂时失败，也可重启后只读核对。POST 响应丢失时，仅观察到 Jira 到达目标状态不证明是此操作完成，界面显示部分核验或未知；不会二次 POST。看不到原始回执或所需字段时保留阻断，不删账本、不换任务绕过。不接入共享 headless/CLI/MCP 的写入口。
