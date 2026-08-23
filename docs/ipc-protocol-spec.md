# IPC 通道与消息协议规范（P0-1 契约）

> 定义客户端主进程（编排层/能力层）与渲染进程（UI）之间的全部通信契约：统一信封、channel 清单、事件主题、错误码、长任务与审批链路。Electron 与 Web 双形态共用同一套协议（仅传输层不同）。
>
> 状态：契约 v1（冻结后开发可并行）　关联：UI 分册 §12、日志分册 §6.3 跨进程关联、主设计 §14 门禁

---

## 1. 目标与范围

- 渲染进程**只能通过白名单 channel** 与主进程通信，不直接触达文件系统/git/网络。
- 写操作（走单/提交/推送/审批）必须携带**门禁凭证 approvalId**，主进程 Gate 校验。
- 所有消息 meta 携带 taskId/traceId，与日志分册 trace 体系贯通。

---

## 2. 双形态传输

| 形态 | 传输 | 说明 |
|---|---|---|
| Electron | contextBridge（preload 白名单暴露） | ipcRenderer.invoke / ipcMain.handle + webContents.send |
| CLI + Web UI | 本地 WebSocket（ws://127.0.0.1:port，随机端口 + token 鉴权）+ HTTP POST 兜底 | 同一 envelope，桥接层实现同一 IpcBridge 接口 |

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
  | { kind: "res"; requestId: string; ok: true;  data: unknown; meta: IpcMeta }
  | { kind: "err"; requestId: string; ok: false; error: IpcError; meta: IpcMeta }
  | { kind: "evt"; eventId: string; topic: string; payload: unknown; meta: IpcMeta };

interface IpcMeta {
  taskId?: string;        // 关联任务；与审计/日志 traceId 同源
  traceId?: string;       // 日志分册 traceId（缺省由主进程按 taskId 推导）
  correlationId?: string; // 一次用户操作串联的多次调用
  ts: number;
}

interface IpcError {
  code: IpcErrorCode;     // §7 错误码
  message: string;        // 用户可读
  detail?: string;        // 技术细节（脱敏后）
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

| channel | 请求 | 响应 | 说明 |
|---|---|---|---|
| protocol.version | {} | { transport, version } | 握手 |
| app.getState | {} | { mcpAggStatus, queueCount, version } | 全局状态 |
| app.openPath | { path } | { ok } | 打开本地目录/文件 |
| app.notify | { level, message } | { ok } | 系统通知 |

### 5.2 配置与凭证

| channel | 请求 | 响应 | 说明 |
|---|---|---|---|
| config.get | { scope: "user" \| "project" } | ConfigView（脱敏） | 只读视图 |
| config.set | { scope, patch } | { applied } | 校验后写入 + 热加载 |
| config.test | { section } | { ok, issues[] } | 校验/拨测 |
| vault.set | { entry, value } | { ok } | value 只进钥匙串 |
| vault.delete | { entry } | { ok } | — |
| vault.list | {} | string[] | 仅条目名 |

### 5.3 工单（ticket）

| channel | 请求 | 响应 | 说明 |
|---|---|---|---|
| ticket.pull | { filterId?, conditions?, cursor? } | { items, nextCursor, finished, stats } | 增量拉取（UI §5.2） |
| ticket.searchLocal | { query, filter? } | items | 本地 FTS |
| ticket.searchJira | { mode: "simple" \| "jql", conditions? \| jql? } | items | 服务器搜索 |
| ticket.import | { keys[] } | { imported, failed[] } | 导入本地 |
| ticket.get | { key } | TicketDetail | 详情（含附件元数据/评论） |
| ticket.refreshStatus | { key } | { jiraStatus } | 刷新 Jira 状态 |
| ticket.attachment.download | { key, attachmentId } | { jobId } | 长任务（进度事件） |
| ticket.transition | { key, transitionId, fields, approvalId, idempotencyKey } | { newStatus } | **G4 门禁** |
| ticket.comment | { key, body, approvalId? } | { commentId } | 评论回写 |
| ticket.duplicate.find | { mode: "byKey" \| "batch", key?, conditions? } | { jobId } | 重复查找（AI 判定异步） |
| ticket.duplicate.result | { jobId } | FindResult（组/判定/候选） | 异步结果查询（S20 增补） |
| ticket.duplicate.confirm | { groupId, action: "link" \| "unrelated" \| "clone", params? } | result | 人工确认 |
| ticket.clone | { key, overrides } | { newKey } | Jira 克隆 |

### 5.4 任务（task）与门禁

| channel | 请求 | 响应 | 说明 |
|---|---|---|---|
| task.create | { key } | { taskId } | 开始分析 |
| task.queue | { keys[] } | { queued[] } | 批量入队 |
| task.list | { filter? } | tasks | 任务中心 |
| task.get | { taskId } | TaskView | 含当前节点/记录流游标 |
| task.pause | { taskId } | { ok } | 暂停（可暂停节点） |
| task.abort | { taskId, reason? } | { ok } | 中止并清理 |
| task.resume | { taskId } | { ok } | 恢复 |
| task.retry | { taskId, nodeId? } | { ok } | 失败重试/指定节点 |
| task.approve | { taskId, approvalId, decision: "approve" \| "reject", payload?, note? } | { ok } | **G1~G4 统一审批** |
| task.overrideRoute | { taskId, agentIds[] } | { ok } | 人工改派 |

### 5.5 筛选（filter）

| channel | 请求 | 响应 | 说明 |
|---|---|---|---|
| filter.save | { name, conditions, logic } | { filterId } | 收藏筛选器 |
| filter.list | {} | filters | — |
| filter.delete | { filterId } | { ok } | — |
| filter.export | { filterIds? } | json | 导出备份 |
| filter.import | { content } | { imported, conflicts[] } | 导入（冲突清单） |

### 5.6 MCP / Skill / 报告 / 源码

| channel | 请求 | 响应 | 说明 |
|---|---|---|---|
| mcp.list / add / update / remove | { config? } | servers / { ok } | MCP 管理（MCP 分册 §10） |
| mcp.test | { draftConfig } | { protocolVersion, tools, latencyMs } | 测试连接 |
| mcp.enableTool / disableTool | { serverId, tool } | { ok } | 工具级开关 |
| skill.list / save / delete / restore | { manifest? } | skills / { ok } | Skill 管理（UI §10） |
| skill.purge | { id } | { ok } | 回收站永久删除（仅自定义 skill） |
| skill.setEnabled | { id, enabled } | { ok } | 启用/禁用（新创建默认禁用，人工启用生效） |
| skill.import / export | { content? / ids? } | 结果 / json | 导入导出 |
| skill.setDefault | { node, id } | { ok } | 每节点默认 skill |
| skill.testRender | { id, sampleContext? } | { output, ruleResults[] } | 测试渲染 |
| report.export | { taskId, format: "md" \| "html", fileName?, dir? } | { path, jobId? } | 报告导出 |
| repo.list / add / remove | { config? } | repos / { ok } | 源码仓库配置 |
| repo.sync | { id, mode? } | { jobId? } | 手动同步 |
| index.build / index.status | { repoId? } | { jobId } / { repoId: {...} } | 索引构建 |

### 5.7 日志与诊断

| channel | 请求 | 响应 | 说明 |
|---|---|---|---|
| logs.stream.subscribe | { filters?, afterEventId? } | { streamId } | 订阅实时日志流 |
| logs.stream.unsubscribe | { streamId } | { ok } | — |
| logs.query | { filters, range } | entries | 历史日志 |
| diag.export | {} | { path } | 诊断包 |

---

## 6. 事件主题清单（主进程 → 渲染进程推送）

| topic | payload | 消费方 |
|---|---|---|
| task.state_changed | { taskId, from, to, by: "human"\|"ai"\|"system" } | 列表徽标/详情/流程页 |
| task.node | { taskId, nodeId, state: "started"\|"finished"\|"failed"\|"skipped", durationMs?, error? } | 流程管道 |
| task.waiting_human | { taskId, gate: "G1"\|"G2"\|"G3"\|"G4", approvalId, payload } | 审批卡弹出 |
| task.progress | { taskId?, jobId, phase, percent, message } | 进度条 |
| task.done | { taskId, summary } | 总结页 |
| queue.changed | { queued, running } | 队列角标 |
| ticket.pulled | { cursor, count } | 列表底部进度 |
| mcp.status_changed | { serverId, state } | MCP 状态灯/管理页 |
| logs.entry | { entry } | 日志查看器实时流 |
| filter.applied | { conditions } | 列表刷新 |

---

## 7. 错误码

| code | 含义 | 典型处理 |
|---|---|---|
| E_CHANNEL_UNKNOWN | channel 不存在/未在白名单 | 前端隐藏入口 + 上报 |
| E_TIMEOUT | 超时（默认 30s） | 提示重试；长任务应走 jobId |
| E_VALIDATION | payload 校验失败 | 逐字段定位 |
| E_AUTH | 凭证失效（PAT/token） | 引导重新授权 |
| E_PERMISSION | 无权限（Jira/git 远端） | 展示服务端错误 |
| E_NOT_FOUND | 对象不存在 | 刷新列表 |
| E_CONFLICT | 乐观锁/状态冲突 | 重新拉取后重试 |
| E_TASK_STATE | 任务状态不允许该操作 | 按钮禁用依据 |
| E_GATE_REQUIRED | 缺少/过期 approvalId | 重新走审批卡 |
| E_SERVER | Jira/git 远端错误 | 透传脱敏详情 |
| E_CIRCUIT_OPEN | MCP 熔断中 | 提示降级路径 |
| E_PAYLOAD_TOO_LARGE | 单消息超 1MB | 转流式/分页 |
| E_ABORTED | 任务被中止 | 展示中止原因 |
| E_INTERNAL | 未预期错误 | 写日志 + 生成诊断包入口 |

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

- preload 只暴露白名单 channel（§5 全表即白名单），不暴露 ipcRenderer 原始对象。
- payload 双向经 Redactor 脱敏（日志分册 §10）；vault 值只进不出。
- WebSocket 形态：随机端口 + 一次性 token（启动时打印/注入），仅绑定 127.0.0.1。
- 所有 req/evt 的 meta 与结果入审计与开发日志（traceId 贯通）。

---

## 11. 代码位置

```text
src/shared/ipc/protocol.ts      # 信封/通道常量/事件主题/错误码（唯一事实源）
src/main/ipc/handlers/          # 每域一个 handler 模块（ticket/task/filter/mcp/skill/...）
src/main/ipc/router.ts          # 白名单校验 + 超时 + 幂等 + 审计
src/renderer/preload/index.ts   # contextBridge 白名单暴露
src/renderer/ipc/bridge.ts      # IpcBridge 双形态实现（Electron / WebSocket）
```

---

## 12. 验收标准

- [ ] Electron 与 Web 两种传输跑通同一组契约测试（invoke/evt/错误码全覆盖）
- [ ] 事件按序到达；断线重连后按 afterEventId 补发无丢失
- [ ] 带过期 approvalId 的 transition 被拒（E_GATE_REQUIRED）
- [ ] 超 1MB payload 被拒并提示转流式（E_PAYLOAD_TOO_LARGE）
- [ ] 幂等键重复提交只执行一次

---

*契约 v1。变更走 §4 版本规则；本文由 P0-1 任务产出，结论回填 refinement-backlog。*

