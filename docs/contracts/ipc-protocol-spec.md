# IPC 通道与消息协议规范（P0-1 契约）

> 定义客户端主进程（编排层/能力层）与 Electron 渲染进程（UI）之间的通信契约：统一信封、channel 清单、事件主题、错误码、长任务与审批链路。未来 Web transport 可以复用协议词汇，但不是 v1 发布范围。
>
> 文档类型：实现契约（v1）
> 实现状态：统一 req/res/err/evt 信封、错误码、Channel/Topic 常量、Electron preload 白名单、sender/frame origin 校验、CSP、负载/订阅/事件速率限制已落地；任务详情已用持久化 `audit_event.id` 实现 timeline 高水位与定向补发。独立 Web UI、WebSocket/HTTP transport 和通用事件补发均明确不属于 v1 发布范围。
> 验证依据：`packages/shared-ipc/src/protocol.ts`、`packages/shared-ipc/src/channels.ts`、`packages/app-main/src/handlers.ts`。
> 关联：UI 分册 §12、日志分册 §6.3 跨进程关联、主设计 §14 门禁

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

### 5.3 工单（ticket）

| channel                    | 请求                                                           | 响应                                   | 说明                                                                                                                                                       |
| -------------------------- | -------------------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ticket.pull                | { projectName, filterId?, conditions?, cursor? }               | { items, nextCursor, finished, stats } | 模块名称必填（`projectName` 为兼容字段名，内部作为 Jira 项目标识）；每页写入工单和游标后返回。UI 可停止后续分页，再次调用时从持久化游标增量续拉（UI §5.2） |
| ticket.searchLocal         | { query, filter? }                                             | items                                  | 本地 FTS                                                                                                                                                   |
| ticket.searchJira          | { mode: "simple" \| "jql", projectName?, conditions? \| jql? } | items                                  | 工单列表的 jql 模式要求 projectName；顶部 simple 搜索保持全局搜索                                                                                          |
| ticket.import              | { keys[] }                                                     | { imported, failed[] }                 | 通过 Jira MCP 读取并导入本地                                                                                                                               |
| ticket.get                 | { key }                                                        | TicketDetail                           | 详情（含附件元数据/评论）                                                                                                                                  |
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
| task.create        | { key }                                                                  | { taskId }       | 开始分析                                     |
| task.queue         | { keys[] }                                                               | { queued[] }     | 批量入队                                     |
| task.list          | { filter?: { group?, ticketKey? } }                                      | TaskView[]       | 任务中心                                     |
| task.get           | { taskId }                                                               | TaskView         | 当前任务状态/节点                            |
| task.records       | { taskId }                                                               | TaskRecordView[] | 兼容读取：从持久化审计恢复记录流             |
| task.timeline.get  | { taskId, afterId?, limit?: 1..500 }                                     | TaskTimelinePage | 首次高水位读取或按 `audit_event.id` 定向补发 |
| task.pause         | { taskId }                                                               | { ok }           | 暂停（可暂停节点）                           |
| task.abort         | { taskId, reason? }                                                      | { ok }           | 中止并清理                                   |
| task.resume        | { taskId }                                                               | { ok }           | 恢复                                         |
| task.retry         | { taskId, nodeId? }                                                      | { ok }           | 失败重试/指定节点                            |
| task.approve       | { taskId, approvalId, decision: "approve" \| "reject", payload?, note? } | { ok }           | **G1~G4 统一审批**                           |
| task.overrideRoute | { taskId, agentIds[] }                                                   | { ok }           | 人工改派                                     |
| task.queueCounts   | {}                                                                       | QueueCounts      | 顶栏角标首帧快照                             |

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
| report.getConfig                                                            | {}                                                      | { root, configured }                                                 | 读取报告导出路径                                                                   |
| report.saveConfig                                                           | { root }                                                | { root, configured }                                                 | 保存报告导出路径                                                                   |
| report.selectDirectory                                                      | {}                                                      | string \| null                                                       | 调用系统目录选择器                                                                 |
| report.export                                                               | { taskId, format: "md" \| "html", fileName?, dir? }     | { path, jobId? }                                                     | 报告导出                                                                           |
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

- 常量中未注册 handler：app.notify, app.openPath, applicationSkill.checkPython, applicationSkill.grantTrust, applicationSkill.list, applicationSkill.load, applicationSkill.prepareEnvironment, applicationSkill.readResource, applicationSkill.reviewTrust, applicationSkill.revokeTrust, applicationSkill.testActivate, applicationSkill.testTool, index.build, index.clear, index.status, protocol.version, repo.sync, skillRoot.catalog, skillRoot.delete, skillRoot.list, skillRoot.rescan, skillRoot.save
- 已注册但未进入 CHANNELS：无
- TOPICS 中尚无生产发送点：applicationSkill.catalogChanged, filter.applied, task.done
- 已有生产发送点但未进入 TOPICS：无

按域汇总：`ticket`、`task`、`filter`、`skill`、`mcp`、`jiraMcp`、`archive` 的常量项及 `report.getConfig`、`report.saveConfig`、`report.selectDirectory`、`report.export` 已注册；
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
