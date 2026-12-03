# IPC 通道与消息协议规范（P0-1 契约）

> 定义客户端主进程（编排层/能力层）与 Electron 渲染进程（UI）之间的通信契约：统一信封、channel 清单、事件主题、错误码、长任务与审批链路。未来 Web transport 可以复用协议词汇，但不是 v1 发布范围。
>
> 文档类型：实现契约（v1）
> 实现状态：统一 req/res/err/evt 信封、错误码、Channel/Topic 常量、Electron preload 白名单、sender/frame origin 校验、CSP、负载/订阅/事件速率限制已落地；任务详情已用持久化 `audit_event.id` 实现 timeline 高水位与定向补发。独立 Web UI、WebSocket/HTTP transport 和通用事件补发均明确不属于 v1 发布范围。
> 验证依据：`packages/shared-ipc/src/protocol.ts`、`packages/shared-ipc/src/channels.ts`、`packages/app-main/src/handlers.ts`。
> 关联：UI 分册 §12、日志分册 §6.3 跨进程关联、主设计 §14 门禁

> **阅读边界**：§1~§12 保留现有 v1 IPC 说明、清单、验收项和源码覆盖差异，不因本次文档更新改变实现状态；表内列名或常量存在不等于已注册可调用。§13~§14 是已批准的目标应用契约与三入口对等要求，**不是当前 IPC/API**；§15 单列开发工作区观察到的待修复差距，相关实现独立于本次文档提交。目标架构以 [Workflow 平台架构](../architecture/workflow-platform-architecture.md) 为准。

---

## 1. 目标与范围

- Electron 渲染进程**只能通过 preload 白名单 channel** 与主进程通信，不直接触达文件系统/git/网络。
- 写操作（走单/提交/推送/审批）必须携带**门禁凭证 approvalId**，主进程 Gate 校验。
- 所有消息 meta 携带 taskId/traceId，与日志分册 trace 体系贯通。
- `app-ui` 的 Vite server 只服务 Electron 开发期热更新；浏览器独立访问没有可信 bridge，必须明确拒绝 IPC，不能被视为 Web 产品入口。

---

## 2. v1 传输边界

| 形态                | 传输                                                      | v1 状态                                                            |
| ------------------- | --------------------------------------------------------- | ------------------------------------------------------------------ |
| Electron 桌面 UI    | contextBridge（preload 白名单暴露）                       | 发布：`ipcRenderer.invoke` / `ipcMain.handle` + `webContents.send` |
| Vite 渲染层开发服务 | 由带 preload 的 Electron 窗口通过 `MX_WEB_URL` 加载       | 仅开发辅助，不单独发布                                             |
| 独立浏览器 Web UI   | 无 HTTP/WebSocket 后端、无 token 发放、无 event transport | 明确排除；`createBridge()` 返回拒绝结果                            |

当前 renderer 侧桥接接口只提供白名单请求与事件订阅：

```ts
interface IpcBridge {
  invoke(channel: string, payload: unknown): Promise<BridgeInvokeResult>;
  on(topic: string, handler: (payload: unknown) => void): Unsubscribe;
}
```

未来若恢复 Web 目标，必须另行实现带认证的本地 transport、版本握手、通用事件游标补发和断线恢复；不得把 Electron preload 接口暴露给浏览器。

---

## 3. 统一信封（JSON 序列化）

```ts
type IpcEnvelope =
  | { kind: "req"; requestId: string; channel: string; payload: unknown; meta: IpcMeta }
  | { kind: "res"; requestId: string; ok: true; data: unknown; meta: IpcMeta }
  | { kind: "err"; requestId: string; ok: false; error: IpcError; meta: IpcMeta }
  | { kind: "evt"; eventId: string; topic: string; payload: unknown; meta: IpcMeta };

interface IpcMeta {
  taskId?: string; // 关联任务；与审计/日志 traceId 同源
  traceId?: string; // 日志分册 traceId（缺省由主进程按 taskId 推导）
  correlationId?: string; // 一次用户操作串联的多次调用
  ts: number;
}

interface IpcError {
  code: IpcErrorCode; // §7 错误码
  message: string; // 用户可读
  detail?: string; // 技术细节（脱敏后）
}
```

- 事件（evt）由主进程单向推送；当前仅任务 timeline 以持久化 `audit_event.id` 支持高水位和游标补发，通用事件游标补发属于未来 Web transport 范围。
- requestId / eventId 均为 UUID v4；同 requestId 的 res 只回一次。

---

## 4. 命名与版本协商

- channel 命名：<域>.<动作>（如 ticket.pull、task.approve）；事件主题：<域>.<状态>（如 task.state_changed）。
- 握手：renderer 启动先调 **protocol.version**，返回 { transport, version }；版本不匹配 → 提示升级并禁用写操作通道。
- 兼容规则：新增 channel / 新增可选字段向后兼容；删除或改语义必须升版本并维护迁移表。

---

## 5. Channel 清单（v1 全集）

### 5.1 应用与协议

| channel          | 请求               | 响应                                  | 说明                                           |
| ---------------- | ------------------ | ------------------------------------- | ---------------------------------------------- |
| protocol.version | {}                 | { transport, version }                | 握手                                           |
| app.getState     | {}                 | { mcpAggStatus, queueCount, version } | 全局状态                                       |
| app.openPath     | { path, reveal? }  | { ok }                                | 打开本地文件，`reveal=true` 时打开文件所在位置 |
| app.notify       | { level, message } | { ok }                                | 系统通知                                       |

### 5.2 配置与凭证

| channel      | 请求                           | 响应               | 说明                |
| ------------ | ------------------------------ | ------------------ | ------------------- |
| config.get   | { scope: "user" \| "project" } | ConfigView（脱敏） | 只读视图            |
| config.set   | { scope, patch }               | { applied }        | 校验后写入 + 热加载 |
| config.test  | { section }                    | { ok, issues[] }   | 校验/拨测           |
| config.approveProject | { fingerprint? }       | { approved, view } | 首次确认项目配置指纹 |
| vault.set    | { entry, value }               | { ok }             | value 只进钥匙串    |
| vault.delete | { entry }                      | { ok }             | —                   |
| vault.list   | {}                             | string[]           | 仅条目名            |

### 5.2.1 AI 连接设置（桌面宿主）

| Channel | Request | Response |
| ------- | ------- | -------- |
| `aiSettings.get` | `{}` | `{ selectedId, profiles[] }` |
| `aiSettings.detect` | `{ agent }` | `{ agent, protocol, baseUrl, model?, hasApiKey, importToken?, warnings[] }` |
| `aiSettings.save` | `{ id?, name, agent, protocol, baseUrl, model, apiKey?, importToken?, allowExternal? }` | 保存后的设置视图 |
| `aiSettings.select` | `{ id: string \| null }` | 启用默认连接或退回原配置后的设置视图 |
| `aiSettings.test` | `{ id }` | `{ ok: true }`；只发固定测试提示 |
| `aiSettings.remove` | `{ id }` | 删除连接后的设置视图 |

`detect` 只读取用户级配置。 对同一用户配置中显式绑定的本机回环网关，支持 Codex Responses 的 `experimental_bearer_token` 和 Claude 的 `ANTHROPIC_AUTH_TOKEN`；不执行凭据 helper、不导入 CLI 登录会话，也不借用其他地址的 Key。Claude 的认证方式由宿主随一次性句柄绑定，使用 `Authorization: Bearer`，不能由渲染器任意指定。自动读取的 Key 不跨 IPC，`importToken` 一次性使用、五分钟过期，并绑定原 Agent、协议及 API 地址。手动 Key 只允许作为保存请求写入，配置文件存 Vault 引用；响应不返回 Key 或 Vault 引用。非回环连接需要 HTTPS 与明确外发授权，并遵守已有 origin 允许列表。这组通道仅开放给持有宿主的可信桌面渲染进程，不是 CLI/MCP 公开操作。

### 5.2.2 工单聊天

| Channel | Request | Response |
| ------- | ------- | -------- |
| `ticketChat.models` | `{}` | `{ selectedId, models[] }`（已保存连接及各自模型，不含凭证） |
| `ticketChat.list` | `{ ticketKey }` | 本机的该工单会话摘要 |
| `ticketChat.create` | `{ ticketKey }` | 新会话与空消息列表 |
| `ticketChat.get` | `{ ticketKey, sessionId }` | 会话与消息快照，含正在生成的公开文本 |
| `ticketChat.start` | `{ ticketKey, sessionId, requestId, profileId, content, model? }` | 已持久化用户消息与正在生成的占位回复 |
| `ticketChat.stop` | `{ ticketKey, sessionId, requestId }` | 停止指定回复后的会话快照 |
| `ticketChat.rename` | `{ ticketKey, sessionId, title }` | 已重命名的会话快照 |
| `ticketChat.remove` | `{ ticketKey, sessionId }` | `{ ok: true }` |

`start` 按会话和请求 ID 去重，不自动重试或跨连接回退。仅将选中会话的有限历史与新消息发送给所选连接，不读取 Jira 或调用任何工具。正在生成时以 `get` 轮询增量累计的快照；主进程重启不会重放被中断的请求。附着桌面通过同一套 `read` / `control` 授权可调用；CLI、MCP 不公开这些聊天操作。

### 5.3 工单（ticket）

| channel                    | 请求                                                           | 响应                                   | 说明                                                                                                                                                       |
| -------------------------- | -------------------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ticket.pull                | { projectName, filterId?, conditions?, cursor? }               | { items, nextCursor, finished, stats } | 模块名称必填（`projectName` 为兼容字段名，内部作为 Jira 项目标识）；每页写入工单和游标后返回。UI 可停止后续分页，再次调用时从持久化游标增量续拉（UI §5.2） |
| ticket.searchLocal         | { query, filter? }                                             | items                                  | 本地 FTS                                                                                                                                                   |
| ticket.searchJira          | { mode: "simple" \| "jql", projectName?, conditions? \| jql? } | items                                  | 工单列表的 jql 模式要求 projectName；顶部 simple 搜索保持全局搜索                                                                                          |
| ticket.import              | { keys[] }                                                     | { imported, failed[] }                 | 通过 Jira MCP 读取并导入本地                                                                                                                               |
| ticket.get                 | { key }                                                        | TicketDetail                           | 详情（含附件元数据/评论）                                                                                                                                  |
| ticket.receipt             | { idempotencyKey }                                              | ExecutionReceipt 或 null               | 按 namespace/key 只读原 Jira mutation journal；脱敏、无网络、无审批/重放；不存在不授予重发权                                                                |
| ticket.refreshStatus       | { key }                                                        | { jiraStatus }                         | 通过 Jira MCP 刷新 Jira 状态                                                                                                                               |
| ticket.attachment.download | { key, attachmentId }                                          | { jobId }                              | 长任务（进度事件）。主进程只接受 canonical Jira key 与该 key 当前 attachment inventory 中的 ID；aria2 或内置流式路径均写入 0600 job staging，重验受信任根与符号链接边界后原子发布。内置流式路径要求 `downloadAttachmentStream()`、独立执行 2 GiB 上限并不回退 Buffer API。 |
| ticket.transition          | { key, transitionId, fields, approvalId, idempotencyKey }      | { newStatus }                          | **G4 门禁**                                                                                                                                                |
| ticket.comment             | { key, body, approvalId? }                                     | { commentId }                          | 评论回写                                                                                                                                                   |
| ticket.duplicate.find      | { mode: "byKey" \| "batch", key?, conditions? }                | { jobId }                              | 重复查找（AI 判定异步）                                                                                                                                    |
| ticket.duplicate.result    | { jobId }                                                      | FindResult（组/判定/候选）             | 异步结果查询（S20 增补）                                                                                                                                   |
| ticket.duplicate.confirm   | { groupId, action: "link" \| "unrelated" \| "clone", params? } | result                                 | 人工确认                                                                                                                                                   |
| ticket.clone               | { key, overrides }                                             | { newKey }                             | Jira 克隆                                                                                                                                                  |

### 5.4 任务（task）与门禁

| channel            | 请求                                                                     | 响应             | 说明                                         |
| ------------------ | ------------------------------------------------------------------------ | ---------------- | -------------------------------------------- |
| task.create        | { key, execution?: { mode: "manual" \| "automatic", ...authorization } }                         | { taskId }       | 开始分析；automatic 为单任务临时授权并绑定源码、范围、期限和写操作能力 |
| task.queue         | { keys[] }                                                               | { queued[] }     | 批量入队                                     |
| task.list          | { filter?: { group?, ticketKey? } }                                      | TaskView[]       | 任务中心                                     |
| task.get           | { taskId }                                                               | TaskView         | 当前任务状态/节点                            |
| task.receipts      | { taskId, cursor?: 非负安全整数, limit?: 1..100 }                         | WorkflowReceiptPage | 跨全部轮次、历史及无 Agent 任务的只读业务回执；默认 50，返回 receipts/nextCursor/hasMore；不审批、对账或重发 |
| task.records       | { taskId }                                                               | TaskRecordView[] | 兼容读取：从持久化审计恢复记录流             |
| task.timeline.get  | { taskId, afterId?, limit?: 1..500 }                                     | TaskTimelinePage | 首次高水位读取或按 `audit_event.id` 定向补发 |
| task.pause         | { taskId }                                                               | { ok }           | 暂停（可暂停节点）                           |
| task.abort         | { taskId, reason? }                                                      | { ok }           | 中止并清理                                   |
| task.resume        | { taskId }                                                               | { ok }           | 恢复                                         |
| task.retry         | { taskId, nodeId? }                                                      | { ok }           | 失败重试/指定节点                            |
| task.approve       | { taskId, approvalId, decision: "approve" \| "reject", payload?, note? } | { ok }           | **G1~G4 统一审批**                           |
| task.overrideRoute | { taskId, agentIds[] }                                                   | { ok }           | 人工改派                                     |
| task.takeOver      | { taskId }                                                               | { ok }           | 撤销当前任务自动授权并转人工接管             |
| task.queueCounts   | {}                                                                       | QueueCounts      | 顶栏角标首帧快照                             |

`task.create.execution` 的类型以 `packages/shared-ipc/src/task-execution.ts` 为准。省略或 `{ mode: "manual" }` 保持逐项人工审批。自动模式要求明确的 `repositoryId`、新建 `fix/` 分支、`allowedPaths`、日志处理方式、最低置信度、1~240 分钟有效期，以及独立的 commit/push/Jira 授权。文件范围只接受精确相对文件或以 `/` 结尾的目录，不接受通配符、根路径、`.git` 或路径穿越。push 必须先授权 commit，并匹配唯一的 origin fetch/push 地址；含凭据的 URL 被拒绝。Jira 只允许指定的 transition 和字段，不推测缺失的必填信息。

授权由主进程绑定任务、源码目录身份、有效期和验证命令快照。模型输出不能扩大授权。自动决定仍创建并消费 Gate 审批凭证；所有自动写入在最后的异步预检后再次检查授权。自动任务在 commit 前验证并核对 diff，失败不 push 或走单。普通节点暂停保留未过期授权；若暂停引起 N2 日志 Agent 中断，保守转人工确认产物或显式重试。`task.takeOver` 撤销自动授权并请求在安全边界暂停；已经发出的写操作不能撤回。中止、重试、应用重启不恢复原授权；未知写入结果继续按现有副作用协议阻止重发。

`TaskView.output.automation` 提供执行模式、授权范围/期限、运行状态和转人工原因；私有授权身份不通过任务 IPC 暴露。遇到低置信度、超范围、缺少日志处理能力、额外下载确认或未授权写操作时，原人工门禁保留并显示原因。

桌面 `task.get` 额外提供顶层 `logLocation: { directory, temporary } | null`，供流程页在下载完成后显示真实绝对目录，包含已有下载记录的归档任务。N2 开始保存前重新读取 `workspace.downloads.root`，将完整日志副本发布到 `<当前下载根目录>/<工单号>/logs-<唯一标识>/`，未配置时使用系统 Downloads；保存成功的 `temporary` 为 `false`，`output.logDownloadStorage` 为 `configured`。修改设置对尚未开始保存的下载和后续下载立即生效，一次保存固定使用同一根目录，不迁移已完成下载，也不将已保存位置重新映射到新根目录。分析、跳过或中止只清理独立的私有分析副本，不删除已保存的用户文件；设置页原有保留策略及显式删除仍适用。存量私有日志位置保持 `temporary: true`。目录或文件缺失、identity 不匹配时返回 `null`，不显示失效路径。真实位置描述符仅存在宿主私有检查点，不进入公共 `output`、Agent 输入或审计记录；CLI/MCP 的任务投影和 `task.list` 不包含位置，调用载荷不能开启路径披露。

可信桌面查询 `LOG_DOWNLOAD` 手动处理门禁时，响应中的 `pending.payload.downloadDir` 从当前下载设置即时投影工单目录，不修改门禁原始载荷或审批绑定；外部调用不获得该路径。模型调用失败、无效响应与缺少有效下载回执分别显示可区分的失败原因，不再全部显示 `E_LOG_ACQUISITION_INCOMPLETE`。

`task.receipts`/`ticket.receipt` 为 GUI/CLI/MCP 共享的 `read` 操作，拒绝额外 actor、approvalRef 或执行字段。回执归业务账本所有，不要求或合成 AgentRun；原审批关联只作诊断而非 bearer grant。新增行记录 Gate 消费证明与账本时间，历史缺失明确标为 unavailable/projection。pending 保持 outcome_unknown，确定的 completed 不等于业务成功（例如 Jira applied:false）；详见 [AgentPort 能力与未知副作用](agent-port-spec.md#4-能力与未知副作用)。

接管发生在验证/审批等写入前检查点时，任务可暂停后由人工审批续跑。若 Git/Jira 写入节点已经领取持久化副作用许可，再在异步预检期间撤销授权，写入会被阻止，但该许可不删除、不重新发放：保留工作区/检查点，标记为 `FAILED` + `recovery.state: manual_required`，禁用通用 resume/retry，要求人工核对后新建任务。这是已有“未知副作用不重发”协议的保守边界，不承诺写入阶段透明接管续跑。若原修复分支已经创建，新任务需要另选新分支，不能复用对话框中的默认分支名。

### 5.4.1 历史归档（archive）

| channel      | 请求                                           | 响应          | 说明                                     |
| ------------ | ---------------------------------------------- | ------------- | ---------------------------------------- |
| archive.list | { query?, kind?: "all" \| "task" \| "report" } | ArchiveItem[] | 从持久化任务与已导出报告读取只读历史条目 |
| archive.get  | { id }                                         | ArchiveDetail | 任务返回审计时间线，报告返回原始文件内容 |

`ArchiveItem.kind` 区分 `task` 与 `report`；全部归档条目均为 `live=false`，不提供任务控制动作。
任务条目仅包含 `DONE`、`FAILED` 或 `ABORTED` 的 `task_session`，报告条目来自
`reports/<ticketKey>/` 下的 Markdown 或 HTML 文件。
`archive.get` 仅接受由 `archive.list` 返回的条目 id，报告读取会限制在 reports 根目录内，防止路径穿越。

`task.list` 把内存 runner 与 `task_session` 归档行按 taskId 合并，runner 优先。主进程启动时会从
`task_session` 恢复未完成且带人工 `pending` 的安全检查点（不自动续跑），因此例如
`task.create({ key, execution: { mode: "analysis-only", commandId? } })` 启动可选的 Jira Agent 只读任务，控制权限即可创建，不能携带写入授权。重投同一工单和 `commandId` 返回原任务。它复用 N1–N3，用任务快照 `output.analysisWorkflow` 区分待分析、进度、完成、受阻和中断；`DONE` 仅代表只读任务已结束，不代表修复或走单。报告通过 `report.preview` / `report.export` 读取。同一任务不调用 `fix.start`，无可验证的宿主恢复检查点时不重放下载或模型调用。

`task.repairPlan({taskId, repositoryId, paths, commandId})` 与 `task.repairApply({taskId, planId, commandId})` 仅适用于已完成的 Jira Agent 只读分析，分别需 `control`、`approve` 和独立的桌面 owner 原生确认。响应 `{accepted:true}` 仅表示接纳；从 `task.get.output.repairWorkflow` 读取状态、精确方案和验证结果。第二个操作只应用宿主已有、已审阅的补丁；不接受客户端提交新的 diff、验证命令或批准布尔值。重投不重放；宿主中断只显示 `interrupted`。仅隔离应用与验证，不调用提交、推送或 Jira 写入；新方案不继承旧验证结果。

**第四期（仅可信桌面 owner）**：`task.deliveryPreview({taskId, planId, effect, template?})` 生成精确审阅文本及限时 `intentHash`；`effect` 仅支持 `commit`、`record`、`comment`，最后一项必须明确传 `template: "current-project"`。`task.deliveryExecute({taskId, planId, effect, intentHash, commandId})` 为单步申请原生确认，不接受 renderer 传入批准结果、提交 SHA 或评论正文。`{approved:true}` 只表示批准被持久化，不代表写入完成；`task.get.output.deliveryWorkflow` 提供每步的真实回执，`unknown` 只有 `task.deliveryReconcile({taskId, planId, effect})` 可以只读核对。三个入口不在外部操作目录中；附着到共享宿主的 UI 不能代批。

**第五期（独立原生审批）**：同一路径另支持 `effect: "transition"`（不传 `template`）。只有同任务的前三份交付回执已核验，并且宿主验证了独立的组织交付签名后，才生成精确的单步走单预览。`deliveryExecute` 消费一次批准；`task.get.output.deliveryWorkflow.steps.transition` 会区分未知、部分核验和完成，并提供读回状态及字段。`deliveryReconcile` 只读 Jira，不发送流转请求；当前状态与目标相同不能单独证明原发送成功。外部 CLI/MCP、headless 和附着 UI 均不能代批。

`LOG_DOWNLOAD_DECISION` 在当前 Jira 的下载目录非空时返回 `payload.existingLogs: { entryCount }`，此时只接受人工 `payload.mode: "reuse" | "redownload"`。`reuse` 保留目录并继续流程；`redownload` 在原有附件授权通过、目录快照仍匹配后才清空当前 Jira 的目录。缺失或空目录仍用原有的 `"download" | "skip"`。

`LOG_DOWNLOAD_DECISION`、`SOURCE_LOCATE_CONFIRM` 等人工检查点仍返回 `TaskView.live=true`，流程页可以继续处理；FAILED 检查点也会恢复为可重试 runner；DONE、ABORTED
或无可恢复人工检查点的历史行保持 `live=false`。`task.get` 使用同一套回退（runner 优先，退到归档行）；
两边都没有该 taskId 时才抛 `E_NOT_FOUND`。控制类通道（`task.pause`/`resume`/`abort`/`retry`/`approve`）
仍要求内存 runner 存在，重启恢复的 pending runner 可直接复用这些通道。

`task.timeline.get` 的响应为 `{ items: TaskRecordView[], nextCursor, highWatermark }`。首次调用返回最近的
持久化记录（时间正序）及当前 task-local 高水位；携带 `afterId` 时仅返回更大的 audit id。主进程在审计插入
成功后发布 `task.timeline { taskId, record, cursor }`，流程页必须先订阅、读取初始高水位、再按该 cursor 回放；
页面按 `record.id` 去重，不能把 `task.node`/`task.state_changed` 合成文本当作记录流权威来源。

`filter.group` 取 `active | human | done | failed`（映射见 `ui-design.md` §8.1，与本地状态筛选
共用 `core-storage` 的 `localStatusPhases`），`all` 或缺省返回全部。

`task.queueCounts` 只是 `queue.changed` 的同步快照，供顶栏角标首次渲染，之后走事件增量更新。

### 5.6 筛选（filter）

| channel       | 请求                        | 响应                      | 说明             |
| ------------- | --------------------------- | ------------------------- | ---------------- |
| filter.save   | { name, conditions, logic } | { filterId }              | 收藏筛选器       |
| filter.list   | {}                          | filters                   | —                |
| filter.delete | { filterId }                | { ok }                    | —                |
| filter.export | { filterIds? }              | json                      | 导出备份         |
| filter.import | { content }                 | { imported, conflicts[] } | 导入（冲突清单） |

### 5.7 MCP / Skill / 报告 / 源码

| channel                                                                     | 请求                                                    | 响应                                                                 | 说明                                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| mcp.list / add / update / remove                                            | { config? }                                             | servers / { ok }                                                     | MCP 管理（MCP 分册 §10）                                                           |
| mcp.tools                                                                   | `{}`                                                    | `{ tool, qualifiedName, serverId, description?, enabled, source }[]` | 当前已发现工具，供管理页浏览和运行时自动能力识别                                   |
| mcp.importConfig                                                            | `{ version: 1, defaults?, servers: McpServerConfig[] }` | `{ imported, updated, total, ids }`                                  | 校验后合并 JSON 配置；同 id 更新，其余保留                                         |
| mcp.reconnect                                                               | `{ id }`                                                | `McpListItem`                                                        | 仅允许对 `FAILED` 且已启用的服务器执行手动重连                                     |
| mcp.exportConfig                                                            | `{}`                                                    | `{ content, path, fileName, count, canceled }`                       | 通过主进程原生保存对话框导出当前规范 v1 JSON，并返回内容供 UI 展示                 |
| mcp.test                                                                    | { draftConfig }                                         | { protocolVersion, tools, latencyMs }                                | 测试连接                                                                           |
| mcp.enableTool / disableTool                                                | { serverId, tool }                                      | { ok }                                                               | 工具级开关                                                                         |
| jiraMcp.getConfig                                                           | `{}`                                                    | `{ configured, config }`                                             | 读取独立必填配置 `jira-mcp.json`                                                   |
| jiraMcp.saveConfig                                                          | `{ version: 1, serverId }`                              | `{ ok, config }`                                                     | 校验 MCP 服务器存在后原子保存；不保存具体工具名                                    |
| jiraMcp.test                                                                | `{}`                                                    | `{ ok, count, total }`                                               | 自动发现查询工具并读取一条工单验证配置                                             |
| skill.list / save / delete / restore                                        | { manifest? }                                           | skills / { ok }                                                      | Skill 管理（UI §10）                                                               |
| skill.purge                                                                 | { id }                                                  | { ok }                                                               | 回收站永久删除（仅自定义 skill）                                                   |
| skill.setEnabled                                                            | { id, enabled }                                         | { ok }                                                               | 启用/禁用（新创建默认禁用，人工启用生效）                                          |
| skill.import / export                                                       | { content? / ids? }                                     | 结果 / json                                                          | 导入导出                                                                           |
| skill.setDefault                                                            | { node, id }                                            | { ok }                                                               | 每节点默认 skill                                                                   |
| skill.testRender                                                            | { id, sampleContext? }                                  | { output, ruleResults[] }                                            | 测试渲染                                                                           |
| skillRoot.list / save / delete / rescan / catalog                           | { root?/id? }                                           | roots / { ok } / catalog                                             | 显式 Application Skill Root 管理                                                   |
| applicationSkill.list / load / readResource                                 | { skillId?/activationId?/path? }                        | skills / activation / resource                                       | Snapshot 只读访问；不返回本地路径，也不允许读取 `scripts/*`                        |
| applicationSkill.reviewTrust / grantTrust / revokeTrust                     | { skillId }                                             | trust grant                                                          | Root、Bundle Hash、能力和 Runtime 绑定的信任门禁                                   |
| applicationSkill.checkPython / prepareEnvironment / testActivate / testTool | { skillId?/tool? }                                      | readiness / Tool result                                              | 受控 Runtime 与 Tool 验证；Tool Artifact 只返回 opaque handle、相对名和字节数      |
| agent.setSkillBinding                                                       | { agentId, binding }                                    | { ok }                                                               | Agent 与 Application Skill 逻辑 ID 绑定                                            |
| report.getConfig                                                            | {}                                                      | { root, configured, format }                                         | 读取报告目录和默认格式                                                                   |
| report.saveConfig                                                           | { root?, format? }（至少一项）                           | { root, configured, format }                                         | 保存报告目录或默认格式                                                                   |
| report.selectDirectory                                                      | {}                                                      | string \| null                                                       | 调用系统目录选择器                                                                 |
| report.preview                                                              | { taskId }                                              | { markdown }                                                         | 读取当前或已持久化任务报告；不写文件，不记导出审计                                     |
| report.export                                                               | { taskId, format?: "md" \| "html", fileName?, destDir? } | { path, fileName }                                                   | 省略格式则使用已保存设置，未配置时为 HTML；destDir 限允许的根目录，外部 schema 不接受该字段            |
| repo.list / add / remove                                                    | { config? }                                             | repos / { ok }                                                       | 源码仓库配置                                                                       |
| repo.sync                                                                   | { id, mode? }                                           | { jobId? }                                                           | 手动同步                                                                           |
| index.build / index.clear / index.status                                    | { repoId, allowLargeVectors? } / { repoId } / { repoId? } | build totals / aggregate clear totals / { repoId: {...} }                         | 构建、按已启用仓库清理其可重建索引、读取索引状态；清理不接收路径或文件列表         |
| scheduler.status                                                            | `{}`                                                    | `SchedulerJobStatus[]`                                               | 当前会话的统一 Scheduler 任务状态（含 lastRunAt/duration/failures/skip/nextRunAt） |
| scheduler.setEnabled                                                        | `{ jobId, enabled }`                                    | `SchedulerJobStatus`                                                 | 临时启用/停用单个 job；只影响当前进程会话，不写入 config                           |

### 5.8 日志与诊断

| channel                 | 请求                                                                                   | 响应                                                               | 说明                         |
| ----------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------- |
| logs.stream.subscribe   | `{ filters? }`                                                                         | `{ streamId }`                                                     | 订阅实时日志流               |
| logs.stream.unsubscribe | `{ streamId }`                                                                         | `{ ok }`                                                           | 取消订阅                     |
| logs.query              | `{ filters?: { levels?, logger?, traceId?, taskId?, text?, kinds? }, range?, limit? }` | `{ entries, truncated, scannedFiles, scannedBytes, invalidLines }` | 有界、再次脱敏的历史日志查询 |
| logs.ingestRenderer     | `{ module, level, message, meta?, traceId?, spanId?, parentSpanId?, taskId? }`         | `{ ok, entry }`                                                    | 受限 Renderer 结构化日志写入 |
| diag.export             | `{}`                                                                                   | `{ path, format, manifestEntry, missing }`                         | 本地脱敏 ZIP 诊断包          |

### 5.9 数据备份与生命周期清理

| channel                                | 请求                                           | 响应                                                                 | 说明                                                                          |
| -------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| dataBackup.export                      | `{}`                                           | `{ canceled, path, fileCount, excluded }`                            | 主进程选择非 symlink 位置并导出；JSON 结构化清洗、文本凭据有界扫描、binary/超限/敏感文件显式排除，nested symlink/特殊文件拒绝。原始 `storage.db` 明确标记为 `sensitive-application-data` 且以 0600 保存，不声明为无凭据。案例清理本身不把备份位置暴露给 renderer。 |
| dataBackup.import                      | `{}`                                           | `{ canceled, importedFiles, mode: "merge", restartRequired }`        | 校验严格 manifest allowlist、SHA、SQLite integrity 与唯一 `storage.db` 敏感声明；所有源文件经 no-follow handle 复制到私有 source staging 并重新验 hash。导入 journal、immutable rollback copy、逐项恢复状态、fsync 与 DB commit marker 协调 filesystem publication/SQLite transaction 的回滚和中断恢复；目标碰撞保留本机 skills/agents/reports 文件及其他本机数据。 |
| case.library.metrics                  | `{}`                                           | `CaseLibraryMetrics`                                                 | Aggregate-only 只读指标；最近命中采用 `recentHitSince <= last_hit_at <= generatedAt`，禁止案例 ID、正文、证据、标签、路由决策、embedding 或路径跨 IPC。 |
| case.cleanup.preview                   | `{ staleDays? }`                               | `{ staleDays, cutoffAt, inventory, inventoryDigest, eligibleCount }` | 仅返回候选 ID、source、status、更新时间；不返回案例正文。                     |
| case.cleanup.pending                   | `{}`                                           | `CaseCleanupPlanView \| null`                                        | 读取重启后仍可恢复的 pending / terminal plan。                                |
| case.cleanup.create                    | `{ staleDays? }`                               | `{ status: "created", plan } \| { status: "backup_cancelled" }`      | 先执行完整数据备份；取消或失败时不得创建 plan。                               |
| case.cleanup.confirm                   | `{ planId, inventoryDigest, confirmed: true }` | `{ status: "completed" \| "cancelled" \| "inventory_changed", ... }` | confirmation 重算 exact inventory；digest 漂移返回冲突，禁止部分删除。        |
| case.cleanup.cancel                    | `{ planId }`                                   | `CaseCleanupPlanView`                                                | 取消 pending plan；取消与重复请求幂等。                                       |
| dataLifecycle.storageSummary           | `{}`                                           | `{ generatedAt, categories, totals }`                                | 只返回 kind、计数、估算值，以及总量 `byteEstimateBasis`、自动可回收 `automaticDeletableByteEstimateBasis`、保留/保护 `retainedOrProtectedByteEstimateBasis`；不得包含资源 ID、文件名、metadata 或本机路径。`filesystem-bytes` 可按文件字节展示，cases / tickets / audit 使用 `logical-bytes` 表示 canonical JSON 的序列化逻辑大小，preferences 使用 allowlist 配置文件的 filesystem bytes，attachments 仅统计应用自有自动 N2 私有 artifact root，用户手动下载目录不纳入，`unknown` 显示未知；没有项目的列必须返回已知的 `filesystem-bytes` 零值（展示为 `0 B`），`mixed` aggregate 不得伪装成统一磁盘占用。 |
| dataLifecycle.manualCleanup.preview  | `{}`                                           | `{ generatedAt, inventory, inventoryDigest, candidateCount, totalBytes }` | 仅列 diagnostics、repository-clones、默认 reports root 与 source-index；候选使用 opaque handle，并携带 `recovery` / `byteEstimateBasis`，不返回仓库 ID、名称、metadata、路径或文件列表。 |
| dataLifecycle.manualCleanup.confirm  | `{ inventoryDigest, handles, confirmed: true }` | `{ status: "completed", erasedCount, totalBytes }`                  | Renderer 的 `confirmed` 仅表示请求；主进程从 fresh preview 或原始 durable claim 重建已选 aggregate，明确 backup-required 与 rebuildable/免备份数量，要求主机原生确认后才执行。运行时再重验含 generation fingerprint / root identity 的 exact inventory digest；handle 格式、重复项、未知项、资源漂移或符号链接根均拒绝；确认前创建备份。 |
| dataLifecycle.workspaceCleanup.pending | `{}`                                           | `PendingWorkspaceCleanup \| null`                                    | 读取 workspace pending-cleanup plan。                                         |
| dataLifecycle.workspaceCleanup.confirm | `{ planId, itemIds, confirmed: true }`         | cleanup result                                                       | 重验任务状态、托管归属、路径边界和 inventory。                                |
| dataLifecycle.workspaceCleanup.cancel  | `{ planId }`                                   | cleanup result                                                       | 取消 workspace pending-cleanup plan。                                         |

audit 清理会先写入权限受限的 JSONL archive，再按 exact high-watermark digest 删除已归档前缀；归档期间新增审计继续保留。tickets 仅允许删除超过 `ticketRetentionDays` 且无 task_session 引用的 exact keys，并在同一 SQLite 事务写入幂等 receipt。preferences 只允许在完整备份后删除精确 allowlist 文件，并以 generation 复验和 tombstone rollback 保证一致性。attachments 仅允许清理未被持久化非终态任务引用的应用私有 artifact；运行中、排队中、暂停中的 task-referenced 目录保持 protected，DONE、FAILED 或 ABORTED 任务残留的 artifact 可按 orphan exact inventory 进入清理。任何 generic selected erasure 只要选择这些 aggregate（包括 preview 会排除的 protected 分组），以及任何 generic erase-all 请求只要在完整 inventory 中发现任一 inventory-only resource，都必须在创建 erasure plan 或写入 journal、backup、audit、erase 前整体拒绝。cases 删除仍只能通过 `case.cleanup.create` → `case.cleanup.confirm` 委托 CaseDao exact-plan 流程；cases selected cleanup-eligible bridge 已实现；其余对象以及 cases protected/erase-all bridge 尚未实现。

---

## 6. 事件主题清单（主进程 → 渲染进程推送）

| topic                          | payload                                                                                           | 消费方                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------- | ----------------------------------- |
| task.state_changed             | { taskId, from, to, by: "human"\|"ai"\|"system" }                                                 | 列表徽标/详情/流程页                |
| task.node                      | { taskId, nodeId, state: "started"\|"finished"\|"failed"\|"skipped", durationMs?, error? }        | 流程管道                            |
| task.waiting_human             | { taskId, gate: "G1"\|"G2"\|"G3"\|"G4", approvalId, payload }                                     | 审批卡弹出                          |
| task.progress                  | { taskId?, jobId, phase, percent, message }                                                       | 进度条                              |
| task.done                      | { taskId, summary }                                                                               | 总结页                              |
| task.timeline                  | { taskId, record: TaskRecordView, cursor }                                                        | 流程页持久化记录流                  |
| queue.changed                  | { queued, running }                                                                               | 队列角标                            |
| ticket.pulled                  | { cursor, count }                                                                                 | 列表底部进度                        |
| mcp.status_changed             | { serverId, state }                                                                               | MCP 状态灯/管理页                   |
| logs.entry                     | `{ streamIds, entry }`                                                                            | 按订阅 ID 隔离的日志查看器实时流    |
| filter.applied                 | { conditions }                                                                                    | 列表刷新                            |
| task.agent_skill_activation    | { taskId, activation: { skillId?, activationId?, status, sha256?, errorCode? } }                  | 流程页 / Skill 运行摘要             |
| task.agent_skill_tool_call     | { taskId, toolCall: { runId, callId, phase, status, skillId?, toolName?, backend?, errorCode? } } | 流程页 / Skill 运行摘要             |
| task.tool_loop                 | { taskId, snapshot: { runId, state, turns, toolCalls, stopReason? } }                             | 流程页恢复摘要                      |
| task.provider_profile.boundary | { taskId, snapshotId, profileId, profileRevision, configHash, externalDataBoundary, fallback }    | Provider/Profile 外发边界提示与审计 |
| scheduler.status_changed       | `SchedulerJobStatus`                                                                              | 高级设置的任务状态/下一次运行时间   |
| scheduler.alert                | `{ type: "consecutive_failures"\|"watchdog"\|"watermark", jobId, ... }`                           | toast/诊断入口                      |

---

## 7. 错误码

| code                             | 含义                       | 典型处理                   |
| -------------------------------- | -------------------------- | -------------------------- |
| E_CHANNEL_UNKNOWN                | channel 不存在/未在白名单  | 前端隐藏入口 + 上报        |
| E_TIMEOUT                        | 超时（默认 30s）           | 提示重试；长任务应走 jobId |
| E_VALIDATION                     | payload 校验失败           | 逐字段定位                 |
| E_AUTH                           | 凭证失效（PAT/token）      | 引导重新授权               |
| E_PERMISSION                     | 无权限（Jira/git 远端）    | 展示服务端错误             |
| E_NOT_FOUND                      | 对象不存在                 | 刷新列表                   |
| E_CONFLICT                       | 乐观锁/状态冲突            | 重新拉取后重试             |
| E_TASK_STATE                     | 任务状态不允许该操作       | 按钮禁用依据               |
| E_GATE_REQUIRED                  | 缺少/过期 approvalId       | 重新走审批卡               |
| E_SERVER                         | Jira/git 远端错误          | 透传脱敏详情               |
| E_CIRCUIT_OPEN                   | MCP 熔断中                 | 提示降级路径               |
| E_PAYLOAD_TOO_LARGE              | 单消息超 1MB               | 转流式/分页                |
| E_ABORTED                        | 任务被中止                 | 展示中止原因               |
| E_INTERNAL                       | 未预期错误                 | 写日志 + 生成诊断包入口    |
| E_SANDBOX_DENIED                 | 写入被沙箱策略拒绝         | 检查目标路径与授权范围     |
| E_DISK_FULL                      | 磁盘空间不足               | 清理工作区或降低资源占用   |
| E_SKILL_SOURCE_CHANGED           | Skill 源文件在激活期间变化 | 重新激活后重试             |
| E_SKILL_UNSAFE_PATH              | Skill 路径不安全或越界     | 修正 Root/资源路径         |
| E_SKILL_LIMIT                    | Skill 包超过资源限制       | 缩小包或调整受控限制       |
| E_SKILL_ACTIVATION_NOT_FOUND     | Activation Snapshot 不存在 | 重新 load Skill            |
| E_SKILL_NOT_FOUND                | Application Skill 不存在   | 刷新 Root 后重试           |
| E_SKILL_RESOURCE_NOT_FOUND       | Snapshot 资源不存在        | 检查声明资源路径           |
| E_SKILL_GRANT_REQUIRED           | Root 尚未获信任授权        | 在设置页审查并授权         |
| E_SKILL_GRANT_INVALID            | Root 授权无效              | 重新审查 Root              |
| E_SKILL_PYTHON_NOT_CONFIGURED    | 未配置 Python 解释器       | 配置受控 Python            |
| E_SKILL_PYTHON_INVALID           | Python 解释器不可用        | 修正解释器配置             |
| E_SKILL_RUNTIME_UNAVAILABLE      | Skill Runtime 不可用       | 检查 Runtime 配置          |
| E_SKILL_ENVIRONMENT_BUSY         | Skill 环境正被占用         | 等待后重试                 |
| E_SKILL_ENVIRONMENT_FAILED       | Skill 环境准备失败         | 查看脱敏诊断并修复         |
| E_SKILL_ENVIRONMENT_REQUIRED     | Skill 环境尚未准备         | 先准备环境                 |
| E_SKILL_TOOL_NOT_DECLARED        | Tool 未在 Skill 中声明     | 使用已声明 Tool            |
| E_SKILL_TOOL_INPUT_INVALID       | Tool 输入不符合 Schema     | 修正输入                   |
| E_SKILL_TOOL_OUTPUT_INVALID      | Tool 输出不符合 Schema     | 修复 Tool 输出             |
| E_SKILL_TOOL_PROTOCOL_INVALID    | Tool 协议返回无效          | 修复 Tool 协议实现         |
| E_SKILL_TOOL_TIMEOUT             | Tool 调用超时              | 重试或缩小任务             |
| E_SKILL_TOOL_CANCELLED           | Tool 调用已取消            | 重新确认后执行             |
| E_SKILL_TOOL_OUTPUT_LIMIT        | Tool 输出超过限制          | 缩小输出                   |
| E_SKILL_TOOL_EXIT_NONZERO        | Tool 进程失败退出          | 查看脱敏错误并修复         |
| E_SKILL_TOOL_ARTIFACT_INVALID    | Tool Artifact 无效         | 修正 Artifact 输出         |
| E_SKILL_TOOL_RUNTIME_UNAVAILABLE | Tool Runtime 不可用        | 检查后端和环境             |

---

## 8. 长任务、大负载与幂等

- 长任务（拉取/索引/下载/报告导出/重复查找）：invoke 立即返回 **jobId**，进度经 task.progress 推送；支持通过 task.abort 或专用取消通道中止。
- 大小限制：单消息 ≤ 1MB；diff/日志/列表用**分页或流**（logs.stream.subscribe、ticket.pull 游标）。
- 幂等：写操作（transition/approve/comment/clone）请求带 **idempotencyKey**，主进程去重表防重复执行。

---

## 9. 审批门禁链路（G1 示例，G2~G4 同构）

```mermaid
sequenceDiagram
    participant R as Renderer
    participant M as Main（Gate）
    M-->>R: evt task.waiting_human {gate: G1, approvalId, payload: 报告+diff}
    R->>R: 渲染审批卡（diff 双栏）
    R->>M: task.approve {taskId, approvalId, decision, payload?, note?}
    M->>M: 校验 approvalId、taskId、kind、TTL → 写 APPROVAL 记录
    M-->>R: evt task.node（G1 finished）+ evt task.state_changed
```

- 驳回：decision=reject + note 注入 Agent 上下文重新分析（主设计 §8 N9）。
- G4 审批记录必须绑定 `kind=G4`、`taskId`、`ticketKey`、`transitionId` 和最终写操作 `payloadHash`；transition payload 变更即视为不匹配。
- N16 在调用 Jira 前原子消费 approved 凭证；已消费、过期、跨任务/工单/transition/载荷的凭证均返回 `E_GATE_REQUIRED`，不会触发写操作。
- `ticket.transition` 仅为兼容旧客户端保留，主进程直接拒绝；真实走单只能通过 TaskRunner 的 N16。
- 未带 approvalId 或已过期的写操作 → E_GATE_REQUIRED。

---

## 10. 安全与约束

- **已实现**：preload 只暴露白名单 channel/topic，不暴露 ipcRenderer 原始对象；请求以 req envelope 发送，响应由 Renderer bridge 校验并解包。
- payload 双向经 Redactor 脱敏（日志分册 §10）；vault 值只进不出。
- v1 不绑定 HTTP 或 WebSocket 监听端口。未来若恢复 Web transport，必须使用随机 loopback 端口、一次性 token、严格 origin 校验与最小化事件重放，且通过独立安全验收后才能发布。
- 所有 req/evt 的 meta 与结果入审计与开发日志（traceId 贯通）。

---

## 11. 代码位置

```text
packages/shared-ipc/src/protocol.ts  # 信封、错误类型与 16 个错误码（事实源）
packages/shared-ipc/src/channels.ts  # Channel 与 Topic 常量（事实源）
packages/app-main/src/handlers.ts    # 当前主进程 handler 注册
packages/app-ui/src/bridge.ts        # 当前 UI 桥接接口
```

本节只列当前仓库实际路径；Electron preload 是 v1 唯一 UI transport。独立 WebSocket/HTTP transport 已从 v1 发布范围移除，不应被理解为已存在或可由 Vite 开发服务替代。

### 11.1 常量、handler 与事件发送覆盖（当前源码快照）

`CHANNELS` 是协议常量全集，不代表所有 Channel 都已经注册。以下差异由文档校验脚本与
`packages/app-main/src/handlers.ts` 的 `ipcMain.handle(...)` 注册点精确比较：

- 常量中未注册 handler：app.notify, app.openPath, applicationSkill.cancelRun, applicationSkill.checkPython, applicationSkill.getRun, applicationSkill.grantTrust, applicationSkill.import, applicationSkill.invoke, applicationSkill.list, applicationSkill.listProviders, applicationSkill.listRuns, applicationSkill.load, applicationSkill.prepareEnvironment, applicationSkill.readArtifact, applicationSkill.readResource, applicationSkill.reviewTrust, applicationSkill.revokeTrust, applicationSkill.runEvents, applicationSkill.runTool, applicationSkill.saveProvider, applicationSkill.testActivate, applicationSkill.testTool, index.build, index.clear, index.status, protocol.version, repo.selectDirectory, repo.sync, skillRoot.catalog, skillRoot.delete, skillRoot.list, skillRoot.rescan, skillRoot.save
- 已注册但未进入 CHANNELS：无
- TOPICS 中尚无生产发送点：applicationSkill.catalogChanged, filter.applied, task.done
- 已有生产发送点但未进入 TOPICS：无

按域汇总：`ticket`、`task`、`filter`、`skill`、`mcp`、`jiraMcp`、`archive` 的常量项及 `report.getConfig`、`report.saveConfig`、`report.selectDirectory`、`report.preview`、`report.export` 已注册；
`app` 仅注册 `app.getState`；`protocol`、`config`、`vault`、`repo`、`index`
尚未注册；`diag.export` 已注册并由 Electron IPC 与 CLI 共用本地诊断导出实现。`scheduler.status` / `scheduler.setEnabled` 已注册，且仅暴露会话级任务控制。当前已有发送点的 Topic 为 `task.node`、`task.progress`、`task.state_changed`、
`task.waiting_human`、`queue.changed`、`ticket.pulled`、`mcp.status_changed`、`scheduler.status_changed`、`scheduler.alert`。

`queue.changed` 由 `TaskRegistry` 在 `task.state_changed` / `task.waiting_human` 之后补发，
载荷为 `{ queued, running, waitingHuman, paused }`（比契约表多两个计数字段，顶栏角标直接用）。
当前 `TaskRegistry` 已按默认 3 个全局并发槽执行 FIFO 调度：超过槽位的任务进入 `QUEUED`，
等待人工的任务继续占槽，暂停/中止/完成/失败会释放槽位并自动补位；配置可在 `taskQueue.maxConcurrentTasks`
中设为 1~5。手动置顶/移除、仓库锁和 provider 信号量仍属于 `task-queue-concurrency.md` 的后续范围。

历史扩展通道（`dataBackup.*`、`case.cleanup.*`、`dataLifecycle.workspaceCleanup.*`、`logDownload.*`、`repo.selectDirectory`、
`ticket.duplicateConfirm`、`agent.setSkillBinding`）已纳入 `CHANNELS`；`mcp.callTool`、
`mcp.messages` 和 `skillRoot.catalog` 也已补齐注册。规划中的 config/vault/index/logs/diag
能力仍保留在契约表中，但不会因 preload 白名单而自动获得实现权限。

### 11.2 preload 白名单状态

`packages/app-main/src/preload.ts` 的 `invoke`/`on` 现在使用 shared-ipc 的完整白名单；未知
channel/topic 在进入 Electron 前返回 `E_CHANNEL_UNKNOWN`。请求 payload 必须是 JSON 对象且不超过
1 MiB；事件必须是完整 evt envelope，事件载荷不超过 256 KiB，单 Renderer 每个 topic 最多 32 个
订阅，事件速率为 120/10 秒。每个订阅返回幂等 unsubscribe，清理底层 listener 和计数。

---

## 12. 验收标准

- [x] Electron preload 的白名单、请求/响应信封、错误码与事件边界有自动化覆盖；v1 明确不发布独立 Web transport，因此不要求双传输同测。
- [ ] 任务 timeline 之外的通用事件按序/游标补发属于未来 Web transport 范围；恢复该目标前不得发布浏览器入口。
- [x] 带过期 approvalId 的 transition 被拒（E_GATE_REQUIRED）
- [x] G4 approvalId 绑定和单次消费契约测试通过；重放不会执行 Jira 写操作
- [x] 超 1MB payload 被拒并提示转流式（E_PAYLOAD_TOO_LARGE）
- [ ] 幂等键重复提交只执行一次

---

_契约 v1。变更走 §4 版本规则；本文由 P0-1 任务产出，结论回填 refinement-backlog。_

---

## 13. 目标应用契约（已批准架构，非当前 IPC）

本节与 [外部 API 的目标应用契约](external-api-spec.md#target-application-contract-approved-not-current-api)
共同落实 [Workflow 平台架构](../architecture/workflow-platform-architecture.md)。现有 Electron IPC、CLI 和
stdio MCP API 是兼容适配器；未来统一应用契约不由当前 Channel 表或 MCP tool DTO 定义，也不等于现在可运行的命令。
以下 `interaction.*`、`activity.*` 和 artifact 操作是目标语义名称，不表示已加入 `CHANNELS`、preload、handler 或外部操作注册表。
本目标不恢复浏览器产品入口，不引入公网 API、多租户或网络部署。

### 13.1 业务模块贡献 OperationDefinition

业务模块向应用层贡献 transport-neutral `OperationDefinition`，GUI/CLI/MCP 适配器调用同一业务实现。
业务定义不得继承 MCP tool 类型或 IPC DTO，不依赖 Electron event、preload 或 JSON-RPC 请求作为领域输入或授权来源。
IPC 的 `IpcEnvelope`/`IpcError` 继续由适配器负责封装和映射，不成为应用层的基类。

每个定义必须完整声明：

- `name`、数值 `version`、`kind: command | query`：操作语义和 schema 版本独立于 IPC 协议版本与 MCP 协商版本；适配器不得隐式改变语义。
- `inputSchema`、`outputSchema`、`errorSchema`：包含所有嵌套字段、必填项、边界、分支、可解析引用及脱敏规则；宽泛 `{}` 或仅有 input schema 不算完整契约。输出与错误必须区分受理、pending、成功和失败。
- `effects`：声明读取、应用状态修改、外部写入、破坏性影响及资源范围、重试/对账限制；MCP hint 不能替代这些约束。
- required authority：操作以 `requiredCapabilities` 与策略声明 grant、资源权限、决策者要求、委托执行策略和门禁，Interaction 单独带 `requiredAuthority`；接收侧在受理及受保护副作用发生前校验，不能从 UI 文本或 payload 自授权限。
- `interactionTypes` 与 `completion: immediate | activity`：声明可产生的交互与完成方式；Host 显式注册并检查冲突、依赖和版本，GUI 的专用视图之外须有通用 schema 输入/交互/结果呈现。

静态 catalog 是模块贡献的定义及版本集合；有效 capabilities 是对当前可信主体、host/facade grants、资源、策略、凭据、运行时和状态的求值结果。
两者分离：catalog 中有定义不等于当前可执行，capabilities 应给出不可用原因和限制且每次调用重新检查；发现元数据仍受权限与脱敏约束。
当前 `tools/list`、CLI operations 和 IPC 白名单不等于这套完整模型，§11.1 的常量/注册/发送覆盖差异仍独立有效。

### 13.2 CommandEnvelope 与接收侧持久 CommandReceipt

目标写请求按架构使用 `CommandEnvelope`，携带 `commandId`、`operation`、`schemaVersion`、`input`、`correlationId`，以及适用时的 `subjectRef`、`expectedRevision`、`causationId`。
接收侧按版本化 canonical 规则计算 `payloadHash`，绑定 operation、schema version、subject、revision 和 input 并存入 receipt；请求自带 hash 不能替代服务端计算。
`expectedRevision` 绑定被修改资源或 intent 的版本，修改有版本主体的操作必须要求它；创建/无前序版本操作须明确其省略规则，不能默认跳过并发保护。
主体、grants 和审批权限由可信 `ActorContext` 解析，不接受客户端伪造 `human` 或 gate authority。

接收应用在自身一致性边界内原子写入 durable `CommandReceipt`、去重记录、初始状态/事件或调度记录，提交后才执行副作用或回报受理，不要求无关模块参加共享事务。
receipt 提供 `commandId`、`payloadHash`、`admission: accepted | rejected` 及适用的 `activityRef`、`interactionRefs`、`resultRef` 或类型化 `error`；持久接纳记录绑定操作版本、revision、可信主体和时间，不能把接纳当业务完成：

- 在应用 owner 与授权主体作用域内，同 `commandId` 且操作/版本/hash/revision 绑定相同的重试返回原 receipt，不重复执行业务，重连或重启后仍成立；同 ID 换内容返回冲突。
- 初次执行校验 `expectedRevision`；合法重放读取原 receipt，不因首次执行已推进 revision 而再次写入或错误地重做。读取 receipt 仍需当前资源/结果访问权。
- accepted/running 不等于 completed；异步命令通过关联 Activity 给出最终结果。超时或断连后按 `commandId` 查询接收侧，不换 ID 盲目重发未知写入；保留期/过期须显式，不能因记录缺失而悄悄视为首次执行。
- IPC `requestId`、JSON-RPC id、一般 audit 记录、§8 的 `idempotencyKey` 意向以及已有 TaskEffects 不能被宣称为完整的通用 CommandReceipt。
- 外部副作用不因 receipt 获得跨系统 exactly-once 保证；未知结果必须保留证据并对账，不能宣称已回滚或自动重试。

### 13.3 持久 Interaction 的 list/get/respond

目标 `interaction.list` / `interaction.get` / `interaction.respond` 覆盖任务内外的业务交互，不依赖临时 GUI 卡片。
`Interaction` 必须持久化 `id`、`subjectRef`、可选执行关联、`kind`、`requestSchema` / `responseSchema` 及 schema version、`revision`、`intentHash`、`requiredAuthority`、`state`，并保留创建/消费证据。
expiry 策略须明确，适用时记录 `expiresAt`，不得以字段缺失绕过策略要求的过期时间。
list/get 提供权限过滤的分页读取；可读不等于可响应，respond 需校验当前主体对该精确资源的决策权限。

必须区分以下语义，不能统一当作 approve：

- **选择（selection）**：在受 schema 限定的选项中补全业务输入；改变意图须推进 revision/intentHash，旧内容的审批不能复用。
- **反馈（feedback）**：补充、修正或评价，不产生写权限。
- **VERIFY**：针对精确执行、产物与环境的人工验收及支持证据；自动检查通过不等于人工 VERIFY，验收也不等于安全批准或执行授权。
- **安全批准（safety approval）**：只批准被审阅的精确 intent、effects、scope、期限与策略，独立校验决策者资格，不能由其他 kind 推导。

respond 作为命令绑定 `interactionId`、预期 `revision`、`intentHash` 和 schema 合法的 answer。
接收侧在同一原子消费流程检查 pending 状态、expiry、权限、revision 和 intent，保存响应与 receipt 后才恢复后续业务。
每个交互只能消费一次；过期、被替换、取消或已消费的交互均不能再次授权副作用。
同一命令重放只返回原 receipt；另一命令不能再次消费。list/get 必须能在重启后读取 pending/resolved/expired/invalidated 状态及取消/替换原因，不能仅靠 `task.waiting_human` 推送恢复。
CLI 可 prompt 或提交结构化响应；MCP 返回 interaction reference 与 response schema 后用响应命令推进，不依赖客户端支持某个可选 MCP 交互扩展。

### 13.4 Activity 的 get/events/cancel 与结果语义

所有长工作（包括非 TaskRunner 工作）使用目标 `activity.get` / `activity.events` / `activity.cancel`。
受理返回 `activityRef`；get 返回持久化 revision、状态、时间、Interaction/Artifact 关联、result 或类型化 error。
queued、running、waiting、cancel-requested 是非终态；succeeded、failed、cancelled 是明确终态，终态不会因重启倒退为运行中。
interrupted 与 outcome_unknown 须作为不同的恢复/结果状态暴露，不能伪装成功或可安全重试；管理状态与业务交付结果分开记录，包括 Git 已交付但 Jira 待回写等部分成功。
异步失败不得表现为无限期 pending 或 `null`，调用受理成功也不能被当作业务完成成功。

events 按声明的 Activity 作用域持久有序，提供分页、不透明 cursor 和 high-watermark，支持重连补发、去重和终态补查。
游标失效或超出保留期返回明确 gap/resync 结果，不能伪装成空页成功；快照/事件使用同一资源权限检查。
§6 的即时 Topic 与当前 task-local audit timeline 不自动等于通用 Activity 事件服务。

cancel 是单独授权、带 receipt 的取消请求，可按能力和状态拒绝不支持的请求。
**取消请求被受理 != 业务已经中止，也 != 已回滚**；cancel-requested 不是 cancelled 终态。
已发出的写入必须结算，实际终态仍可能成功或失败；客户端继续查询真实结果，未知副作用进入对账而非重发。
MCP notifications/cancelled、CLI 中断与 Renderer unsubscribe 仅终止 transport 等待，不能自动映射为业务 abort。
当前 `task.abort` 仍按已有任务边界工作，不能推广为所有非任务工作的取消契约。

### 13.5 ArtifactRef 与受控 read/import/export

目标 `ArtifactRef` 使用不可变 opaque identity，核心元数据包括 `type`、`schemaVersion`、带算法的 `digest`、`size`、`producerExecutionRef`、`provenanceRefs`、`classification`。
类型化元数据还描述显示/文件名、media type、创建时间、来源身份及生成 operation/version、command/activity、适用的 task 与访问/保留规则；导入内容与应用生成内容须可区分。
Artifact ID、digest 或展示路径本身不是读取/写入授权。

受控 list/get/read/import/export 操作按权限提供有限读取/流、校验大小/类型/digest 后发布导入，并将导出限定在获准目标 handle 或配置根内，重验路径归属、符号链接、覆盖与副作用边界。
不得以任意 `path` 作为应用文件访问协议；兼容 DTO 中的本机路径不能变成任意文件能力，也不能将 vault secret 当产物导出。
未来 ArtifactRef 不改变现有报告、下载与 vault 的保护边界。

### 13.6 显式分支与全结果报告

目标 Activity 快照/事件必须暴露持久 branch 引用、definition/execution 身份、reason、revision、等待原因、Interaction/effect 引用和权限过滤后的合法 continuation。缺日志、补充输入、方案修订、验证失败、部分成功和外部写未知按[平台总纲](../architecture/workflow-platform-architecture.md) §7.4-7.6 分支处理，不从消息文本或通用错误推断下一步；GUI/CLI/MCP 使用同一命令/响应契约，不能任意选择重启节点或写 nodeIndex。

新输入/方案使相关验证与批准按依赖失效；无日志继续必须有明确允许的路径与决定。验证失败按代码问题/环境故障/取消/证据不足/未知效果分类，普通重试只针对已证明安全的检查。部分成功分别记录 completed/pending/failed/unknown 结果，只处理未完成的安全部分，不伪装全成功；终态后采用关联补救流程，不原地恢复。

未知写只读对账，结果区分“确认完成”“权威证明未生效”“仍未知/冲突”。查询未找到不等于未生效，即使已知未生效也按模块专用恢复契约处理，不能直接重置 pending/retry；新 commandId/attempt、重新批准或换入口不解除未知屏障。

所有已接纳运行在成功、失败、确认安全终止和部分成功结束时持久化结果与报告义务；独立暴露 report pending/ready/failed、受控 artifact 引用、证据和未决项。报告失败不覆盖业务结果；等待/对账期间的阶段报告不代表最终成功，终止请求也不等于实际终止。本节不增加当前 Channel/Topic 或新可运行操作，当前兼容实现和验收缺口仍按现有章节记录。

## 14. GUI / CLI / MCP 三入口对等（目标）

相同可信身份、资源 scope、grants 与策略下，三个入口必须通过统一应用层提供同等业务能力与结果，包括配置/业务输入、选择、反馈、VERIFY、被允许的安全决策、Activity 恢复和产物传输。
对等不要求相同 UI、CLI 拼写或消息封装，也不承诺没有授权的调用可以执行；权限拒绝和不可用原因应保持一致。

MCP 与 CLI 即使获得 `approve` 也不自动成为 `human`，GUI payload 同样不能自行声称 human 权限。
需要真人的策略必须验证可信响应者和绑定 intent 的决策证明；非 GUI 路径也须能完成这种可信交互，不能接受 `confirmed: true`、actor 字段或模型声称已获批准作为替代。
无人模型若没有该 authority，继续 fail closed；三入口对等不削弱审批、自动授权或 vault 保护。

目录 picker、OS 打开/定位等桌面便利动作可以 GUI-only；其背后的业务输入、审批和产物 read/import/export 必须有结构化、受控的非 GUI 完成路径。
不能把 native confirmation 或保存弹窗当成业务能力的永久 GUI-only 豁免。
现有 CLI/stdio MCP/host/grants/vault 的可运行说明见 [外部 API 与 CLI](external-api-spec.md)，不是用本节目标替换其现行调用方式。

## 15. 当前适配器差距与兼容边界（未修复）

- **report.export 外部 schema 不一致**：当前 handler 接受受报告根保护的 `destDir?` 并返回 `{ path, fileName }`，§5.7 已据此校准；外部 `external-operations.ts` 的 schema 只允许 `taskId`、`format`、`fileName`，会拒绝额外的 `destDir`。默认导出仍可运行，外部显式目标目录 schema 仍需后续统一；本次校正文档不代表实现对等，也不能借此放开任意路径。
- **非任务异步失败/pending 区分缺失**：部分 job 仅返回 jobId，失败仅走瞬时 `task.progress`。例如重复查找只将成功结果放入内存，`ticket.duplicate.result` 的 `null` 不能区分等待、失败、未知或重启丢失。§8 的长任务/幂等描述是既有契约意向，不证明所有列出的操作都返回 jobId、可持久补查失败、可取消或具有通用 receipt；现有报告导出实际同步完成。当前 task timeline 和已 awaited 的 `mcp.test` 不能填补全部非任务缺口。
- **native confirmation 仍待迁移**：升级/清理以及部分导入导出仍依赖主机原生确认或 picker callback，外部入口目前排除或不可用。保留 fail-closed 和 exact-plan/digest 校验；在可信、限 scope 的非 GUI Interaction/transfer 路径实现前，不以 grant 或布尔确认替代，不宣称业务审批已实现三入口对等。
- **清单与注册分离**：§5/§6 清单、§11.1 四项差异声明及已有未完成验收全部保留；它们分别表达契约条目、静态源码扫描与验证状态，不是目标 operation 的自动注册。§11.1 的直接 `handlers.ts` 扫描和域摘要也不能替代各独立注册模块的运行时覆盖核验。新增 OperationDefinition、CommandReceipt、Interaction、Activity、ArtifactRef 及相应 adapter 均需实现、注册和独立验证，本次没有交付这些能力。

## AgentRun v1 增量（2026-10-30）

实际注册的 10 个 `agentRun.*` 操作、权限区分、Schema 和状态详见 [AgentPort 当前契约](agent-port-spec.md)。安全 preload 白名单、外部 CLI/MCP 目录和 GUI 使用同一注册协议。普通输入与权限回应是不同授权操作，入口来源不构成人类证明。


## Jira Fix M3

`fix.writePlan` / `fix.writeStatus`（read）与 `fix.writeExecute`（approve + owner 原生确认）在同一宿主校验；分析快照不等于写入回执。见[受控写操作、启用条件和恢复边界](jira-fix-controlled-writes.md)。

## Jira Fix M4

`conversation.create/list/get/send/archive` 共享会话账本。`list/get` 是分页查询；`create/send/archive` 使用 commandId 去重，send/archive 还需要准确的会话 expectedRevision。send 的接纳回执不代表已回答。模型线程与历史接续不同，聊天不授权或执行任务动作。见[命令参数、权限与恢复](jira-fix-conversations.md)。


## Jira Fix M1：跨端只读分析

`fix.start`（control）与 `fix.list / fix.snapshot / fix.events`（read）注册在同一宿主；GUI preload 与外部操作目录使用相同校验。`taskId` 标识整项分析，`agentRunId` 标识本次执行，公开阶段事件按序号查询。请求不接收宿主文件路径、URL、模型命令或写操作。见[具体范围和权限](external-api-spec.md#jira-fix-m1)。

M2 在这组通道上增加 `fix.answer / fix.cancel`（control）、`fix.permit`（approve + 桌面宿主原生确认）。快照返回当前版本、待办及本入口可用动作。终端 attach 不注册额外 IPC，也不取得控制权。见[参数绑定、回执和冲突语义](external-api-spec.md#jira-fix-m2)。
