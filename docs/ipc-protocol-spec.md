# IPC 通道与消息协议规范（P0-1 契约）

> 定义客户端主进程（编排层/能力层）与渲染进程（UI）之间的全部通信契约：统一信封、channel 清单、事件主题、错误码、长任务与审批链路。Electron 与 Web 双形态共用同一套协议（仅传输层不同）。
>
> 文档类型：实现契约（v1）
> 实现状态：信封、16 个错误码及 Channel/Topic 常量已落地；Electron 主进程只注册其中一部分 Channel，常量全集不等于 handler 全集。双传输、补发、负载限制与 preload 白名单仍未完整实现。
> 验证依据：`packages/shared-ipc/src/protocol.ts`、`packages/shared-ipc/src/channels.ts`、`packages/app-main/src/handlers.ts`。
> 关联：UI 分册 §12、日志分册 §6.3 跨进程关联、主设计 §14 门禁

---

## 1. 目标与范围

- 渲染进程**只能通过白名单 channel** 与主进程通信，不直接触达文件系统/git/网络。
- 写操作（走单/提交/推送/审批）必须携带**门禁凭证 approvalId**，主进程 Gate 校验。
- 所有消息 meta 携带 taskId/traceId，与日志分册 trace 体系贯通。

---

## 2. 双形态传输

| 形态         | 传输                                                                         | 说明                                                   |
| ------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------ |
| Electron     | contextBridge（preload 白名单暴露）                                          | ipcRenderer.invoke / ipcMain.handle + webContents.send |
| CLI + Web UI | 本地 WebSocket（ws://127.0.0.1:port，随机端口 + token 鉴权）+ HTTP POST 兜底 | 同一 envelope，桥接层实现同一 IpcBridge 接口           |

```ts
// 双形态统一桥接接口（renderer 侧只依赖它）
interface IpcBridge {
  invoke<T>(channel: string, payload: unknown, meta?: IpcMeta): Promise<T>;
  on(topic: string, handler: (payload: unknown, meta: IpcMeta) => void): Unsubscribe;
  subscribe(topic: string, opts?: { afterEventId?: string }): Promise<{ streamId: string }>;
  unsubscribe(streamId: string): Promise<void>;
}
```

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

- 事件（evt）由主进程单向推送；**支持 afterEventId 游标补发**（重连/换页后不丢事件）。
- requestId / eventId 均为 UUID v4；同 requestId 的 res 只回一次。

---

## 4. 命名与版本协商

- channel 命名：<域>.<动作>（如 ticket.pull、task.approve）；事件主题：<域>.<状态>（如 task.state_changed）。
- 握手：renderer 启动先调 **protocol.version**，返回 { transport, version }；版本不匹配 → 提示升级并禁用写操作通道。
- 兼容规则：新增 channel / 新增可选字段向后兼容；删除或改语义必须升版本并维护迁移表。

---

## 5. Channel 清单（v1 全集）

### 5.1 应用与协议

| channel          | 请求               | 响应                                  | 说明              |
| ---------------- | ------------------ | ------------------------------------- | ----------------- |
| protocol.version | {}                 | { transport, version }                | 握手              |
| app.getState     | {}                 | { mcpAggStatus, queueCount, version } | 全局状态          |
| app.openPath     | { path, reveal? }  | { ok }                                | 打开本地文件，`reveal=true` 时打开文件所在位置 |
| app.notify       | { level, message } | { ok }                                | 系统通知          |

### 5.2 配置与凭证

| channel      | 请求                           | 响应               | 说明                |
| ------------ | ------------------------------ | ------------------ | ------------------- |
| config.get   | { scope: "user" \| "project" } | ConfigView（脱敏） | 只读视图            |
| config.set   | { scope, patch }               | { applied }        | 校验后写入 + 热加载 |
| config.test  | { section }                    | { ok, issues[] }   | 校验/拨测           |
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
| ticket.attachment.download | { key, attachmentId }                                          | { jobId }                              | 长任务（进度事件）                                                                                                                                         |
| ticket.transition          | { key, transitionId, fields, approvalId, idempotencyKey }      | { newStatus }                          | **G4 门禁**                                                                                                                                                |
| ticket.comment             | { key, body, approvalId? }                                     | { commentId }                          | 评论回写                                                                                                                                                   |
| ticket.duplicate.find      | { mode: "byKey" \| "batch", key?, conditions? }                | { jobId }                              | 重复查找（AI 判定异步）                                                                                                                                    |
| ticket.duplicate.result    | { jobId }                                                      | FindResult（组/判定/候选）             | 异步结果查询（S20 增补）                                                                                                                                   |
| ticket.duplicate.confirm   | { groupId, action: "link" \| "unrelated" \| "clone", params? } | result                                 | 人工确认                                                                                                                                                   |
| ticket.clone               | { key, overrides }                                             | { newKey }                             | Jira 克隆                                                                                                                                                  |

### 5.4 任务（task）与门禁

| channel            | 请求                                                                     | 响应         | 说明                  |
| ------------------ | ------------------------------------------------------------------------ | ------------ | --------------------- |
| task.create        | { key }                                                                  | { taskId }   | 开始分析              |
| task.queue         | { keys[] }                                                               | { queued[] } | 批量入队              |
| task.list          | { filter?: { group?, ticketKey? } }                                      | TaskView[]   | 任务中心              |
| task.get           | { taskId }                                                               | TaskView     | 含当前节点/记录流游标 |
| task.records       | { taskId }                                                               | TaskRecordView[] | 从持久化审计记录恢复流程页记录流 |
| task.pause         | { taskId }                                                               | { ok }       | 暂停（可暂停节点）    |
| task.abort         | { taskId, reason? }                                                      | { ok }       | 中止并清理            |
| task.resume        | { taskId }                                                               | { ok }       | 恢复                  |
| task.retry         | { taskId, nodeId? }                                                      | { ok }       | 失败重试/指定节点     |
| task.approve       | { taskId, approvalId, decision: "approve" \| "reject", payload?, note? } | { ok }       | **G1~G4 统一审批**    |
| task.overrideRoute | { taskId, agentIds[] }                                                   | { ok }       | 人工改派              |
| task.queueCounts   | {}                                                                       | QueueCounts  | 顶栏角标首帧快照      |

### 5.4.1 历史归档（archive）

| channel      | 请求                                                     | 响应          | 说明                                      |
| ------------ | -------------------------------------------------------- | ------------- | ----------------------------------------- |
| archive.list | { query?, kind?: "all" \| "task" \| "report" }     | ArchiveItem[] | 从持久化任务与已导出报告读取只读历史条目 |
| archive.get  | { id }                                                   | ArchiveDetail | 任务返回审计时间线，报告返回原始文件内容  |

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

| channel                              | 请求                                                    | 响应                                                                 | 说明                                                               |
| ------------------------------------ | ------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------ |
| mcp.list / add / update / remove     | { config? }                                             | servers / { ok }                                                     | MCP 管理（MCP 分册 §10）                                           |
| mcp.tools                            | `{}`                                                    | `{ tool, qualifiedName, serverId, description?, enabled, source }[]` | 当前已发现工具，供管理页浏览和运行时自动能力识别                   |
| mcp.importConfig                     | `{ version: 1, defaults?, servers: McpServerConfig[] }` | `{ imported, updated, total, ids }`                                  | 校验后合并 JSON 配置；同 id 更新，其余保留                         |
| mcp.reconnect                        | `{ id }`                                                | `McpListItem`                                                        | 仅允许对 `FAILED` 且已启用的服务器执行手动重连                     |
| mcp.exportConfig                     | `{}`                                                    | `{ content, path, fileName, count, canceled }`                       | 通过主进程原生保存对话框导出当前规范 v1 JSON，并返回内容供 UI 展示 |
| mcp.test                             | { draftConfig }                                         | { protocolVersion, tools, latencyMs }                                | 测试连接                                                           |
| mcp.enableTool / disableTool         | { serverId, tool }                                      | { ok }                                                               | 工具级开关                                                         |
| jiraMcp.getConfig                    | `{}`                                                    | `{ configured, config }`                                             | 读取独立必填配置 `jira-mcp.json`                                   |
| jiraMcp.saveConfig                   | `{ version: 1, serverId }`                              | `{ ok, config }`                                                     | 校验 MCP 服务器存在后原子保存；不保存具体工具名                    |
| jiraMcp.test                         | `{}`                                                    | `{ ok, count, total }`                                               | 自动发现查询工具并读取一条工单验证配置                             |
| skill.list / save / delete / restore | { manifest? }                                           | skills / { ok }                                                      | Skill 管理（UI §10）                                               |
| skill.purge                          | { id }                                                  | { ok }                                                               | 回收站永久删除（仅自定义 skill）                                   |
| skill.setEnabled                     | { id, enabled }                                         | { ok }                                                               | 启用/禁用（新创建默认禁用，人工启用生效）                          |
| skill.import / export                | { content? / ids? }                                     | 结果 / json                                                          | 导入导出                                                           |
| skill.setDefault                     | { node, id }                                            | { ok }                                                               | 每节点默认 skill                                                   |
| skill.testRender                     | { id, sampleContext? }                                  | { output, ruleResults[] }                                            | 测试渲染                                                           |
| skillRoot.list / save / delete / rescan / catalog | { root?/id? } | roots / { ok } / catalog | 显式 Application Skill Root 管理 |
| applicationSkill.list / load / readResource | { skillId?/activationId?/path? } | skills / activation / resource | Snapshot 只读访问；不返回本地路径，也不允许读取 `scripts/*` |
| applicationSkill.reviewTrust / grantTrust / revokeTrust | { skillId } | trust grant | Root、Bundle Hash、能力和 Runtime 绑定的信任门禁 |
| applicationSkill.checkPython / prepareEnvironment / testActivate / testTool | { skillId?/tool? } | readiness / Tool result | 受控 Runtime 与 Tool 验证；Tool Artifact 只返回 opaque handle、相对名和字节数 |
| agent.setSkillBinding                | { agentId, binding }                                   | { ok }                                                               | Agent 与 Application Skill 逻辑 ID 绑定                           |
| report.getConfig                     | {}                                                           | { root, configured }                                                  | 读取报告导出路径                                                   |
| report.saveConfig                    | { root }                                                     | { root, configured }                                                  | 保存报告导出路径                                                   |
| report.selectDirectory               | {}                                                           | string \| null                                                        | 调用系统目录选择器                                                 |
| report.export                        | { taskId, format: "md" \| "html", fileName?, dir? }     | { path, jobId? }                                                     | 报告导出                                                           |
| repo.list / add / remove             | { config? }                                             | repos / { ok }                                                       | 源码仓库配置                                                       |
| repo.sync                            | { id, mode? }                                           | { jobId? }                                                           | 手动同步                                                           |
| index.build / index.status           | { repoId? }                                             | { jobId } / { repoId: {...} }                                        | 索引构建                                                           |

### 5.8 日志与诊断

| channel                 | 请求                        | 响应         | 说明           |
| ----------------------- | --------------------------- | ------------ | -------------- |
| logs.stream.subscribe   | { filters?, afterEventId? } | { streamId } | 订阅实时日志流 |
| logs.stream.unsubscribe | { streamId }                | { ok }       | —              |
| logs.query              | { filters, range }          | entries      | 历史日志       |
| diag.export             | {}                          | { path }     | 诊断包         |

---

## 6. 事件主题清单（主进程 → 渲染进程推送）

| topic              | payload                                                                                    | 消费方               |
| ------------------ | ------------------------------------------------------------------------------------------ | -------------------- |
| task.state_changed | { taskId, from, to, by: "human"\|"ai"\|"system" }                                          | 列表徽标/详情/流程页 |
| task.node          | { taskId, nodeId, state: "started"\|"finished"\|"failed"\|"skipped", durationMs?, error? } | 流程管道             |
| task.waiting_human | { taskId, gate: "G1"\|"G2"\|"G3"\|"G4", approvalId, payload }                              | 审批卡弹出           |
| task.progress      | { taskId?, jobId, phase, percent, message }                                                | 进度条               |
| task.done          | { taskId, summary }                                                                        | 总结页               |
| queue.changed      | { queued, running }                                                                        | 队列角标             |
| ticket.pulled      | { cursor, count }                                                                          | 列表底部进度         |
| mcp.status_changed | { serverId, state }                                                                        | MCP 状态灯/管理页    |
| logs.entry         | { entry }                                                                                  | 日志查看器实时流     |
| filter.applied     | { conditions }                                                                             | 列表刷新             |
| task.agent_skill_activation | { taskId, activation: { skillId?, activationId?, status, sha256?, errorCode? } } | 流程页 / Skill 运行摘要 |
| task.agent_skill_tool_call | { taskId, toolCall: { runId, callId, phase, status, skillId?, toolName?, backend?, errorCode? } } | 流程页 / Skill 运行摘要 |
| task.tool_loop | { taskId, snapshot: { runId, state, turns, toolCalls, stopReason? } } | 流程页恢复摘要 |

---

## 7. 错误码

| code                | 含义                      | 典型处理                   |
| ------------------- | ------------------------- | -------------------------- |
| E_CHANNEL_UNKNOWN   | channel 不存在/未在白名单 | 前端隐藏入口 + 上报        |
| E_TIMEOUT           | 超时（默认 30s）          | 提示重试；长任务应走 jobId |
| E_VALIDATION        | payload 校验失败          | 逐字段定位                 |
| E_AUTH              | 凭证失效（PAT/token）     | 引导重新授权               |
| E_PERMISSION        | 无权限（Jira/git 远端）   | 展示服务端错误             |
| E_NOT_FOUND         | 对象不存在                | 刷新列表                   |
| E_CONFLICT          | 乐观锁/状态冲突           | 重新拉取后重试             |
| E_TASK_STATE        | 任务状态不允许该操作      | 按钮禁用依据               |
| E_GATE_REQUIRED     | 缺少/过期 approvalId      | 重新走审批卡               |
| E_SERVER            | Jira/git 远端错误         | 透传脱敏详情               |
| E_CIRCUIT_OPEN      | MCP 熔断中                | 提示降级路径               |
| E_PAYLOAD_TOO_LARGE | 单消息超 1MB              | 转流式/分页                |
| E_ABORTED           | 任务被中止                | 展示中止原因               |
| E_INTERNAL          | 未预期错误                | 写日志 + 生成诊断包入口    |
| E_SANDBOX_DENIED    | 写入被沙箱策略拒绝        | 检查目标路径与授权范围     |
| E_DISK_FULL         | 磁盘空间不足              | 清理工作区或降低资源占用   |
| E_SKILL_SOURCE_CHANGED | Skill 源文件在激活期间变化 | 重新激活后重试 |
| E_SKILL_UNSAFE_PATH | Skill 路径不安全或越界 | 修正 Root/资源路径 |
| E_SKILL_LIMIT | Skill 包超过资源限制 | 缩小包或调整受控限制 |
| E_SKILL_ACTIVATION_NOT_FOUND | Activation Snapshot 不存在 | 重新 load Skill |
| E_SKILL_NOT_FOUND | Application Skill 不存在 | 刷新 Root 后重试 |
| E_SKILL_RESOURCE_NOT_FOUND | Snapshot 资源不存在 | 检查声明资源路径 |
| E_SKILL_GRANT_REQUIRED | Root 尚未获信任授权 | 在设置页审查并授权 |
| E_SKILL_GRANT_INVALID | Root 授权无效 | 重新审查 Root |
| E_SKILL_PYTHON_NOT_CONFIGURED | 未配置 Python 解释器 | 配置受控 Python |
| E_SKILL_PYTHON_INVALID | Python 解释器不可用 | 修正解释器配置 |
| E_SKILL_RUNTIME_UNAVAILABLE | Skill Runtime 不可用 | 检查 Runtime 配置 |
| E_SKILL_ENVIRONMENT_BUSY | Skill 环境正被占用 | 等待后重试 |
| E_SKILL_ENVIRONMENT_FAILED | Skill 环境准备失败 | 查看脱敏诊断并修复 |
| E_SKILL_ENVIRONMENT_REQUIRED | Skill 环境尚未准备 | 先准备环境 |
| E_SKILL_TOOL_NOT_DECLARED | Tool 未在 Skill 中声明 | 使用已声明 Tool |
| E_SKILL_TOOL_INPUT_INVALID | Tool 输入不符合 Schema | 修正输入 |
| E_SKILL_TOOL_OUTPUT_INVALID | Tool 输出不符合 Schema | 修复 Tool 输出 |
| E_SKILL_TOOL_PROTOCOL_INVALID | Tool 协议返回无效 | 修复 Tool 协议实现 |
| E_SKILL_TOOL_TIMEOUT | Tool 调用超时 | 重试或缩小任务 |
| E_SKILL_TOOL_CANCELLED | Tool 调用已取消 | 重新确认后执行 |
| E_SKILL_TOOL_OUTPUT_LIMIT | Tool 输出超过限制 | 缩小输出 |
| E_SKILL_TOOL_EXIT_NONZERO | Tool 进程失败退出 | 查看脱敏错误并修复 |
| E_SKILL_TOOL_ARTIFACT_INVALID | Tool Artifact 无效 | 修正 Artifact 输出 |
| E_SKILL_TOOL_RUNTIME_UNAVAILABLE | Tool Runtime 不可用 | 检查后端和环境 |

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
    M->>M: 校验 approvalId 有效且未过期 → 写 APPROVAL 记录
    M-->>R: evt task.node（G1 finished）+ evt task.state_changed
```

- 驳回：decision=reject + note 注入 Agent 上下文重新分析（主设计 §8 N9）。
- 未带 approvalId 或已过期的写操作 → E_GATE_REQUIRED。

---

## 10. 安全与约束

- **planned**：preload 只暴露白名单 channel/topic，不暴露 ipcRenderer 原始对象；当前实现状态见 §11.2。
- payload 双向经 Redactor 脱敏（日志分册 §10）；vault 值只进不出。
- WebSocket 形态：随机端口 + 一次性 token（启动时打印/注入），仅绑定 127.0.0.1。
- 所有 req/evt 的 meta 与结果入审计与开发日志（traceId 贯通）。

---

## 11. 代码位置

```text
packages/shared-ipc/src/protocol.ts  # 信封、错误类型与 16 个错误码（事实源）
packages/shared-ipc/src/channels.ts  # Channel 与 Topic 常量（事实源）
packages/app-main/src/handlers.ts    # 当前主进程 handler 注册
packages/app-ui/src/bridge.ts        # 当前 UI 桥接接口
```

本节只列当前仓库实际路径；Electron preload 与 WebSocket 双形态的目标结构不应被理解为已存在的文件。

### 11.1 常量、handler 与事件发送覆盖（当前源码快照）

`CHANNELS` 是协议常量全集，不代表所有 Channel 都已经注册。以下差异由文档校验脚本与
`packages/app-main/src/handlers.ts` 的 `ipcMain.handle(...)` 注册点精确比较：

- 常量中未注册 handler：app.notify, app.openPath, applicationSkill.checkPython, applicationSkill.grantTrust, applicationSkill.list, applicationSkill.load, applicationSkill.prepareEnvironment, applicationSkill.readResource, applicationSkill.reviewTrust, applicationSkill.revokeTrust, applicationSkill.testActivate, applicationSkill.testTool, config.get, config.set, config.test, diag.export, index.build, index.status, logs.query, logs.stream.subscribe, logs.stream.unsubscribe, protocol.version, repo.sync, skillRoot.catalog, skillRoot.delete, skillRoot.list, skillRoot.rescan, skillRoot.save, vault.delete, vault.list, vault.set
- 已注册但未进入 CHANNELS：agent.setSkillBinding, dataBackup.export, dataBackup.import, download.engineStatus, download.start, logDownload.delete, logDownload.getConfig, logDownload.list, logDownload.saveConfig, repo.selectDirectory, ticket.duplicateConfirm
- TOPICS 中尚无生产发送点：applicationSkill.catalogChanged, filter.applied, logs.entry, task.done
- 已有生产发送点但未进入 TOPICS：task.agent_skill_activation, task.agent_skill_tool_call, task.tool_loop

按域汇总：`ticket`、`task`、`filter`、`skill`、`mcp`、`jiraMcp`、`archive` 的常量项及 `report.getConfig`、`report.saveConfig`、`report.selectDirectory`、`report.export` 已注册；
`app` 仅注册 `app.getState`；`protocol`、`config`、`vault`、`repo`、`index`、`logs`、`diag`
尚未注册。当前已有发送点的 Topic 为 `task.node`、`task.progress`、`task.state_changed`、
`task.waiting_human`、`queue.changed`、`ticket.pulled`、`mcp.status_changed`。

`queue.changed` 由 `TaskRegistry` 在 `task.state_changed` / `task.waiting_human` 之后补发，
载荷为 `{ queued, running, waitingHuman, paused }`（比契约表多两个计数字段，顶栏角标直接用）。
当前 `TaskRegistry` 已按默认 3 个全局并发槽执行 FIFO 调度：超过槽位的任务进入 `QUEUED`，
等待人工的任务继续占槽，暂停/中止/完成/失败会释放槽位并自动补位；配置可在 `taskQueue.maxConcurrentTasks`
中设为 1~5。手动置顶/移除、仓库锁和 provider 信号量仍属于 `task-queue-concurrency.md` 的后续范围。

已注册但未进入 `CHANNELS` 的 `ticket.duplicateConfirm` 是旧命名，另有规范内的
`ticket.duplicate.confirm` handler。`dataBackup.*`、`logDownload.*` 与 `repo.selectDirectory`
是当前已落地但尚未纳入协议常量的扩展通道；后续应通过代码变更将它们纳入常量，而不是把
差异默认为稳定协议。

### 11.2 preload 白名单状态

当前 `packages/app-main/src/preload.ts` 的 `invoke(channel: string, ...)` 与 `on(topic: string, ...)`
接受任意字符串，没有使用 `CHANNELS`/`TOPICS` 做白名单校验。因此 §10 的“preload 只暴露白名单”
是 **planned 安全约束**，不是当前保证；在白名单落地前，`invoke` 仅由主进程已注册 handler 限制，
`on` 也可订阅任意 topic 名称（是否收到事件取决于主进程发送点）。

---

## 12. 验收标准

- [ ] Electron 与 Web 两种传输跑通同一组契约测试（invoke/evt/错误码全覆盖）
- [ ] 事件按序到达；断线重连后按 afterEventId 补发无丢失
- [ ] 带过期 approvalId 的 transition 被拒（E_GATE_REQUIRED）
- [ ] 超 1MB payload 被拒并提示转流式（E_PAYLOAD_TOO_LARGE）
- [ ] 幂等键重复提交只执行一次

---

_契约 v1。变更走 §4 版本规则；本文由 P0-1 任务产出，结论回填 refinement-backlog。_
