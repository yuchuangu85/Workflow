# 对话式工单 Agent — 会话子系统与对话框设计

> 版本：v0.3（平台边界与显式分支契约）　更新：2026-10-28　状态：目标设计，非已安装迁移或已交付对话界面
>
> 关联文档：[全流程平台架构](workflow-platform-architecture.md)、[产品设计基线](jira-agent-client-design.md)、[Agent 路由与编排](agent-routing-orchestration-design.md)、[UI 设计](../design/ui-design.md)、[资源预算](../design/resource-budgets.md)、[IPC 协议](../contracts/ipc-protocol-spec.md)、[外部 API 与 CLI](../contracts/external-api-spec.md)
>
> 边界声明：本文只定义会话、回合、上下文、引用、只读 Runtime 与呈现；全流程、业务模块和 GUI/CLI/MCP 的执行契约由平台总纲定义。Conversation 是可选入口与投影，不是工作流引擎、审批权威或权限授予者。当前 TaskRunner / GateManager / TaskEffects 仍是现有任务的执行实现，目标是保持单一状态所有权，而不是永久固定这一具体类链。

**后续落地（Jira Fix M4）**：针对同一托管 Jira Fix 任务，已实现本机持久会话、GUI/CLI 入口、证据引用、受限历史接续、归档与只读命令提示。参见[已交付契约](../contracts/jira-fix-conversations.md)。使用会话自有数据库与有界快照，不安装下文的完整目标 DDL/事件 outbox，不宣称 SDK 原生线程恢复。可选本机模型是无工具事实选择器，不是给 SDK 放开通用工具的另一条路。以下“计划”与验证清单保留为完整平台目标及历史基线。

### 当前实现与设计范围

本节及 Provider 能力矩阵的“当前”指 2026-10-28 开发工作区，其中部分 Runtime/外部接口代码尚在独立未提交改动中；本次文档提交不交付这些实现，版本历史中的实现状态须单独核对。

- **当前已有**：AgentRuntimeProvider、Codex/Claude SDK Runtime、ModelTransportToolLoop、WorkflowGateway、任务门禁/审批/TaskEffects，以及 ExternalOperationRegistry、私有 owner host、CLI/stdio MCP 薄适配器。外部接口的授权与恢复规则以[外部 API 契约](../contracts/external-api-spec.md)为准。
- **当前 Runtime guard**：§8.3 的 capabilities、`purpose` 准入、Registry 严格对话入口与 Claude 工具边界已实现；metadata 报告实际 capability 快照。文档检查不替代 Runtime 配套测试或真实 Provider 验收。
- **计划新增**：平台命令回执/Interaction/Artifact 契约、conversation-core、持久事件/投影/意图 outbox、ChatPage/SourceViewer、会话操作定义；§3.3 的 SQL 仅定义会话自有表，不在现有 MIGRATIONS 中。DSH 自动化适配能力不能等同于 DshAcpRuntime 已实现。
- **v0.3 替代项**：取消对 task/ticket/approval 私表的外键与共享创建事务；不再将所有交互限制为 approval.id，不再维护只容纳三种 task 操作的会话专属执行协议。旧 v0.2 SQL 约束与验证记录不作为本版目标证据。

---

## 1. 目标与非目标

### 1.1 目标

| 编号 | 目标 | 说明 |
| ---- | ---- | ---- |
| G1 | 工单上下文化对话 | 每个会话绑定 ticketKey，默认携带工单快照，引用可回溯 |
| G2 | 严格只读对话 | 对话 Runtime 始终只读；写需求通过统一应用命令委托，审批也不提升对话权限 |
| G3 | 全量可审计 | 会话事件 append-only；模型、Runtime、版本、权限、工具、决定全部落库 |
| G4 | 能力显式可替换 | 按实际 capabilities 准入，不支持严格隔离的 Provider 拒绝启动对话 |
| G5 | 源码即证据 | 校验文件引用后定位并回跳；blame 仅在已有可信数据且获准读取时显示 |
| G6 | 分析可交付 | 报告、补丁建议是数据；导出、应用补丁、日志获取仍经现有应用/任务处理器 |
| G7 | 会话可选、入口对等 | GUI/CLI/MCP 无会话也可完成流程；会话归档/取消不改变任务权威状态 |

### 1.2 非目标

- 不引入 Open WebUI、DSH Web 等通用聊天产品作为主界面；它们只作参考实现与调试台。
- 不做公网多租户、账号体系与云端同步；仍是本地单 owner host，支持桌面与 headless。
- 不在对话 Runtime 内执行 commit/push/Jira 回写；统一应用命令进入所属业务权威，经策略与副作用边界执行。
- 不定义第二个工作流、审批或产物平台，不要求业务模块参与会话事务。
- 不追求通用编码 Agent 的全部能力；优先覆盖“看单 → 定位 → 解释 → 修复 → 验证”。

---

## 2. 会话在平台中的位置

### 2.1 分层架构图

~~~text
GUI / IPC                 CLI                    MCP
   +-----------------------+----------------------+
                           |
             Application API / Operation Catalog
                  |                     |
       Conversation Service       Workflow / Capability Services
       Store / TurnOrchestrator   Engine / Definition / StepRegistry
       Context / Citation         业务模块与执行权威
       InteractionProjection      Policy / Interaction / Effect Journal
                  |                     |
       严格只读 Runtime           节点声明的能力 / Runtime / I/O ports
                  |
       run-scoped read-only Gateway

Conversation -> 同一应用命令准入 -> Workflow / Capability Services
Conversation <- 公开回执 / 事件 / Interaction / Artifact 投影
平台提供 Artifact / Activity / Audit / Durable Event，不由会话重建
~~~

关键点：

1. GUI/CLI/MCP 只适配统一应用契约；ChatPage 不直连模型。没有会话也可执行完整业务流程，不将 ChatPage 设为必经入口。
2. 对话 Runtime 按真实能力准入，见 [runtime.ts](../../packages/agent-runtime/src/runtime.ts) 与 §4.2。SDK 方法或协议存在不等于本仓库已接入；DSH Provider 尚属计划。
3. 对话只提出数据/意图。可信调用者通过同一应用命令准入委托所属业务服务；每种状态只有一个权威所有者。当前任务兼容层仍走既有门禁/TaskEffects；模型不能自批，审批不能解除 Runtime 只读限制。
4. `conversation_event` 仅为会话回放源；执行事实来自权威回执/事件。会话投影与任务最终一致，不共享任务事务或私表外键。原生 thread 恢复和历史文本重放分离，丢失 thread 时显式 rebase，不悄悄重发。

### 2.2 层间契约

| 层 | 允许 | 禁止 |
| -- | ---- | ---- |
| 入口适配器 | 编码、呈现、受信调用者上下文；调用公开应用操作 | 直接读私表/任意文件、直接调用 Runtime、自带 actor/grants |
| 会话模块 | 自有数据、只读上下文/回合；公开 Interaction/Artifact 投影与命令委托 | 写其他模块表/事务、shell、执行 patch、自建批准权威、模型代批 |
| 对话 Runtime | 受信 SDK 的只读循环，工具仅走当前 run 的宿主 gateway | 原生命令/写工具、项目 hooks/skills/配置注入、任意 MCP、数据库/密钥访问 |
| 平台服务 | 命令回执、授权、交互、副作用、产物、持久事件、审计 | 把会话投影当业务事实或授权 |

### 2.3 与现有包的映射

| 能力 | 现有实现 | 本次新增/改造 |
| ---- | -------- | ------------- |
| Runtime 抽象 | [runtime.ts](../../packages/agent-runtime/src/runtime.ts)、[codex-sdk-runtime.ts](../../packages/agent-runtime/src/codex-sdk-runtime.ts)、[Claude Runtime](../../packages/agent-runtime/src/claude-agent-sdk-runtime.ts)；已有 capability/purpose guards | 对话集成复用严格入口；DSH Provider 待实现；不增加通用 resolvePermission |
| Runtime 选择 | [agent-service.ts](../../packages/app-main/src/agent-service.ts) 的 Registry | 每回合冻结 Profile/Runtime/权限快照；切换不改变已入队回合 |
| 工具边界 | WorkflowGateway（MCP） | 每 run 注入精确只读 allowlist；与外部 API grants 分离 |
| 源码能力 | [source-index](../../packages/source-index/README.md) | 复用已有读取/搜索能力；blame 不是严格对话工具白名单的一部分 |
| 写路径 | task-runner + [gate.ts](../../packages/task-core/src/gate.ts) + TaskEffects | 统一应用命令/回执进入模块权威；兼容层复用旧门禁，不新增会话执行器 |
| 存储 | core-storage；已有 approval/task_effect | 会话仅迁移 conversation_ 自有表；外部 ID/事件引用，无跨模块 FK 或审批表索引 |
| 业务交互 | GateManager、任务 pending/VERIFY、独立工具确认尚不统一 | 平台 Interaction；会话仅投影并提交获授权响应 |
| 审计 | shared-telemetry | 增加 conversation.* span 与字段 |
| UI | [App.tsx](../../packages/app-ui/src/App.tsx) 十个页面 | 新增 ChatPage 与 SourceViewer，侧栏复用现有布局 |

`ModelTransportToolLoop` 是当前已有的宿主模型/工具循环机制，并非已完成的 `AgentRuntimeProvider` 适配器；对话不得增加直接执行器。无工具准入与该适配器均属未来工作，不能据目标 ask 模式宣称当前已可运行。未来适配也必须服从相同 capability、gateway 和任务权威边界。

---

## 3. 会话数据模型

### 3.1 实体关系

~~~mermaid
erDiagram
    conversation_session ||--o{ conversation_turn : has
    conversation_turn ||--o{ conversation_message : contains
    conversation_turn ||--o{ conversation_event : records_run
    conversation_message ||--o{ conversation_citation : cites
    conversation_message ||--o{ conversation_artifact : describes
    conversation_session ||--o{ conversation_workflow_link : links_public_run
    conversation_message ||--o{ conversation_interaction_projection : displays
    conversation_event ||--o{ conversation_command_outbox : records_intent
~~~

所有回合数据通过模块内复合外键锁定 conversation/turn/run；引用和产物再锁定 message，不能用不同会话的合法 ID 拼接。只有会话创建/归档事件没有 turn/run。一个会话可链接多个 workflow run；workflow、interaction、artifact、ticket 均通过公开引用/快照关联，不引用其私有表。历史 taskId/attempt 的映射属于任务兼容层，不成为会话永久数据契约。

### 3.2 事件类型

对话采用持久事件 + 投影：在自己的事务内追加事件、更新 message/turn/会话高水位并写入必要的 command outbox，提交后才 ack/发提示。接收方独立原子接纳命令并保存回执，会话根据回执/公开事件更新关联投影。对话事件不能反向重建业务写操作。

| 事件 | 关键载荷 | 投影 |
| ---- | -------- | ---- |
| conversation.created / conversation.archived | ticketKey、mode | 会话头；仅这两类可无 turn/run |
| turn.queued / turn.started | turnId、runId、冻结 Profile/Runtime/capabilities/policy | 回合分隔 |
| user.message | clientRequestId、requestHash、text、引用 | 用户消息；重试不得新增回合 |
| assistant.message.delta | messageId、textChunk | 仅 text-delta 能力时的流式正文 |
| assistant.message | messageId、markdown、citations | 助手消息 |
| reasoning.summary | messageId、summary | 仅真实提供且可展示的摘要，不臆造推理过程 |
| tool.started | toolCallId、name、kind、argsSummary | 工具卡片 |
| tool.updated | toolCallId、status、outputRef | 工具卡片更新 |
| workflow.event.projected | workflowRunId、nodeExecutionId、sourceEventId、sourceRevision、artifactRefs | 已关联运行的只读过程，不是对话 Runtime 命令 |
| diff.proposed / workflow.diff.projected | artifactRef、stats、来源执行身份 | 区分补丁建议与已执行结果 |
| interaction.projected / interaction.reconciled | interactionId、kind、subjectRef、revision、状态/摘要/权限要求 | 输入/方案反馈/VERIFY/安全批准各自呈现；投影不授予权限 |
| command.recorded / command.reconciled | commandId、operation、receiptRef、接纳状态 | 区分意图记录、命令接纳、活动完成与外部效果 |
| evidence.attached | citationId、repoId、path、lines、source | 证据卡/引用 chip |
| plan.updated | steps[]、origin | 真实原生计划或明确标注的宿主摘要；不提升权限 |
| report.produced | reportRef、hypotheses、confidence | 报告卡 |
| artifact.projected | artifactRef、type/schemaVersion、digest、size、来源 | 平台产物引用；不暴露任意宿主路径 |
| usage.updated | inputTokens、outputTokens、reasoningTokens | 回合底部 |
| turn.cancel_requested | runId、requestedBy | 正在停止，不是已取消 |
| turn.completed / turn.failed / turn.cancelled / turn.interrupted | stopReason、errorCode、确认/中断依据 | 区分确认终态与待恢复状态 |
| runtime.rebased | oldThreadId、newThreadId、reason、contextDigest | 显式新 thread，不伪装原生恢复 |
| error.raised | errorCode、message、retryable、diagnosticRef | 错误卡 |

### 3.3 存储设计 SQL（可执行，未安装）

前置条件：SQLite 连接启用外键。下列**唯一 SQL 块**只定义会话自有 schema，可在空隔离库执行，也可与 [core-storage 现有迁移](../../packages/core-storage/src/migrations.ts)共存；不依赖 ticket/task/approval 表，不向这些表增加索引，不改核心数据或 schema version。它不是已注册迁移，也不应直接在生产库执行。JSON、外部引用、权限和状态转移仍由服务校验，DDL 不实现平台服务。

~~~sql
PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE conversation_session (
  id TEXT NOT NULL PRIMARY KEY,
  ticket_key TEXT NOT NULL,
  title TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('ask', 'analyze', 'delegate')),
  workspace_json TEXT,
  status TEXT NOT NULL CHECK(status IN ('active', 'archived')),
  high_watermark INTEGER NOT NULL DEFAULT 0 CHECK(high_watermark >= 0),
  projected_seq INTEGER NOT NULL DEFAULT 0 CHECK(projected_seq >= 0 AND projected_seq <= high_watermark),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE conversation_turn (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversation_session(id),
  seq INTEGER NOT NULL CHECK(seq > 0),
  client_request_id TEXT NOT NULL CHECK(length(client_request_id) > 0),
  request_hash TEXT NOT NULL CHECK(length(request_hash) > 0),
  run_id TEXT NOT NULL UNIQUE,
  runtime_id TEXT NOT NULL,
  profile_snapshot_json TEXT NOT NULL,
  capability_snapshot_json TEXT NOT NULL,
  policy_snapshot_json TEXT NOT NULL,
  thread_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'cancel_requested', 'completed', 'failed', 'cancelled', 'interrupted')),
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT,
  usage_json TEXT,
  stop_reason TEXT,
  UNIQUE (conversation_id, seq),
  UNIQUE (conversation_id, client_request_id),
  UNIQUE (conversation_id, id, run_id),
  CHECK(status NOT IN ('completed', 'failed', 'cancelled') OR ended_at IS NOT NULL)
);

CREATE UNIQUE INDEX conversation_one_active_turn
  ON conversation_turn(conversation_id) WHERE status IN ('running', 'cancel_requested');

CREATE TABLE conversation_message (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK(ordinal > 0),
  role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system', 'tool')),
  status TEXT NOT NULL CHECK(status IN ('pending', 'streaming', 'settled', 'failed', 'cancelled')),
  content_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id, turn_id, run_id) REFERENCES conversation_turn(conversation_id, id, run_id),
  UNIQUE (conversation_id, turn_id, run_id, id),
  UNIQUE (conversation_id, turn_id, ordinal)
);

CREATE TABLE conversation_event (
  event_id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn_id TEXT,
  run_id TEXT,
  message_id TEXT,
  seq INTEGER NOT NULL CHECK(seq > 0),
  schema_version INTEGER NOT NULL CHECK(schema_version >= 1),
  type TEXT NOT NULL CHECK(length(type) > 0),
  payload_json TEXT NOT NULL,
  at TEXT NOT NULL,
  FOREIGN KEY (conversation_id) REFERENCES conversation_session(id),
  FOREIGN KEY (conversation_id, turn_id, run_id) REFERENCES conversation_turn(conversation_id, id, run_id),
  FOREIGN KEY (conversation_id, turn_id, run_id, message_id) REFERENCES conversation_message(conversation_id, turn_id, run_id, id),
  UNIQUE (conversation_id, seq),
  UNIQUE (conversation_id, turn_id, run_id, event_id),
  CHECK(
    (type IN ('conversation.created', 'conversation.archived') AND turn_id IS NULL AND run_id IS NULL AND message_id IS NULL)
    OR (type NOT IN ('conversation.created', 'conversation.archived') AND turn_id IS NOT NULL AND run_id IS NOT NULL)
  )
);

CREATE TABLE conversation_citation (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  repo_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  path TEXT NOT NULL,
  start_line INTEGER NOT NULL CHECK(start_line > 0),
  end_line INTEGER NOT NULL CHECK(end_line >= start_line),
  snippet_hash TEXT NOT NULL,
  source TEXT NOT NULL,
  FOREIGN KEY (conversation_id, turn_id, run_id, message_id) REFERENCES conversation_message(conversation_id, turn_id, run_id, id)
);

CREATE TABLE conversation_artifact (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(length(kind) > 0),
  storage_ref TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  byte_length INTEGER NOT NULL CHECK(byte_length >= 0),
  created_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id, turn_id, run_id, message_id) REFERENCES conversation_message(conversation_id, turn_id, run_id, id)
);

CREATE TABLE conversation_workflow_link (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  origin_turn_id TEXT NOT NULL,
  origin_run_id TEXT NOT NULL,
  workflow_run_id TEXT NOT NULL CHECK(length(workflow_run_id) > 0),
  origin_command_id TEXT NOT NULL CHECK(length(origin_command_id) > 0),
  created_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id, origin_turn_id, origin_run_id) REFERENCES conversation_turn(conversation_id, id, run_id),
  UNIQUE (conversation_id, workflow_run_id)
);

CREATE TABLE conversation_interaction_projection (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  subject_ref TEXT NOT NULL CHECK(length(subject_ref) > 0),
  node_execution_id TEXT,
  interaction_id TEXT NOT NULL CHECK(length(interaction_id) > 0),
  interaction_kind TEXT NOT NULL CHECK(length(interaction_kind) > 0),
  observed_revision INTEGER NOT NULL CHECK(observed_revision >= 0),
  observed_status TEXT NOT NULL,
  observed_payload_hash TEXT,
  response_schema_json TEXT NOT NULL,
  source_event_id TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id, turn_id, run_id, message_id) REFERENCES conversation_message(conversation_id, turn_id, run_id, id),
  UNIQUE (conversation_id, message_id, interaction_id, observed_revision),
  UNIQUE (conversation_id, id, interaction_id, observed_revision)
);

CREATE TABLE conversation_command_outbox (
  id TEXT NOT NULL PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  command_id TEXT NOT NULL UNIQUE CHECK(length(command_id) > 0),
  operation TEXT NOT NULL CHECK(length(operation) > 0),
  operation_version INTEGER NOT NULL CHECK(operation_version >= 1),
  subject_ref TEXT,
  expected_revision INTEGER CHECK(expected_revision >= 0),
  payload_json TEXT NOT NULL,
  payload_hash TEXT NOT NULL CHECK(length(payload_hash) > 0),
  delegation_ref TEXT,
  interaction_projection_id TEXT,
  interaction_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'claimed', 'accepted', 'rejected', 'authorization_required', 'reconcile_required')),
  claimed_by TEXT,
  claimed_at TEXT,
  claim_version INTEGER NOT NULL DEFAULT 0 CHECK(claim_version >= 0),
  receipt_ref TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (conversation_id, turn_id, run_id, event_id) REFERENCES conversation_event(conversation_id, turn_id, run_id, event_id),
  FOREIGN KEY (conversation_id, interaction_projection_id, interaction_id, expected_revision) REFERENCES conversation_interaction_projection(conversation_id, id, interaction_id, observed_revision),
  CHECK(
    (interaction_projection_id IS NULL AND interaction_id IS NULL)
    OR (interaction_projection_id IS NOT NULL AND interaction_id IS NOT NULL AND expected_revision IS NOT NULL)
  ),
  CHECK(status <> 'claimed' OR (claimed_by IS NOT NULL AND claimed_at IS NOT NULL)),
  CHECK(status <> 'accepted' OR receipt_ref IS NOT NULL)
);

CREATE INDEX conversation_turn_queue ON conversation_turn(conversation_id, status, seq);
CREATE INDEX conversation_message_order ON conversation_message(conversation_id, turn_id, ordinal);
CREATE INDEX conversation_citation_message ON conversation_citation(conversation_id, turn_id, message_id);
CREATE INDEX conversation_artifact_message ON conversation_artifact(conversation_id, turn_id, message_id);
CREATE INDEX conversation_workflow_identity ON conversation_workflow_link(workflow_run_id);
CREATE INDEX conversation_outbox_dispatch ON conversation_command_outbox(status, created_at, id);

COMMIT;
~~~

约束：

- `clientRequestId` 映射到 `client_request_id`：同会话重复提交同 ID/同 requestHash 返回原 turn/run/ack；同 ID 不同内容拒绝，不再次调用 SDK。Profile、Runtime、capability/policy 与 runId 在入队时冻结，不随设置变化改写。
- `(conversation_id, seq)` 连续递增，`event_id` 全局唯一；`schema_version` 是事件结构版本，不是文档版本。每个 Runtime 事件携带精确 turn/run，只有会话级创建/归档事件例外。SQL 约束不自动生成序号或禁止 UPDATE；服务须只开放 append，归档/保留走受控生命周期。
- 同一会话只允许一个 `running/cancel_requested` 回合，可有多个 `queued`。状态转移、引用/JSON 校验、快照不可变、归档禁止新回合及高水位连续性由应用事务保证，不把 DDL 当完整状态机。
- 外部引用由公开回执/事件产生；关联、投影和 dispatch 时由宿主查询权威服务，校验访问、subject、执行身份、revision、摘要、期限和消费状态。SQL 接受不透明 ID 不等于允许模型任意绑定对象。
- `conversation_interaction_projection` 记录不可变的观察版本，包括安全批准、VERIFY、选择和反馈；不是批准权威。新版本写新观察，不覆盖旧命令绑定的投影。类型 schema、来源和业务状态由应用校验，不向核心 approval 表增加外键。
- outbox 的 operation/version 从应用目录验证，不硬编码 task 操作枚举；`operation_version` 对应统一 CommandEnvelope.schemaVersion 所选操作定义版本，不是传输协议版本。响应交互必须绑定本地精确投影/version，接收方仍重新核验。`accepted` 只表示持久接纳回执已取得，不表示活动或外部副作用完成。
- 首次委托使用 Workflow 自己拥有的 StartWorkflow 命令和接收回执；会话事务只写意图/event/outbox，Workflow 事务只写自身接纳/run/事件。响应丢失按同一 commandId 对账，不要求跨模块原子关联，也不把当前 task.create 先创建后补关联冒充已具备接收去重。该平台准入尚未实现。
- 大正文在服务校验、脱敏与配额内保存为受控引用；引用/哈希入库。JSON 结构、path/hash、字节上限和追加不可变性须由应用校验，SQL 不依赖 JSON 扩展或自定义函数。保留策略沿用[数据生命周期](../design/data-lifecycle.md)。

### 3.4 状态机

~~~text
消息：  pending ──► streaming ──► settled
                          └────► failed
                          └────► cancelled

回合：  queued ──► running ──┬──► completed / failed（确认后）
                            └──► cancel_requested ──► cancelled（确认停止后）
                          宿主中断 ──► interrupted（待对账，不宣称停止）

交互投影：读取平台 Interaction 的待办 / 决定 / 过期 / 失效与 revision
          安全批准与 VERIFY/输入分类型；投影不是授权状态机
~~~

尚未启动的 queued 回合可在确认无执行后直接取消；运行中超时先请求停止，不立即伪造 cancelled。取消与完成竞态按真实确认结果终结。交互响应登记统一命令，由权威方核验 revision/权限并一次消费；兼容层将旧审批与 VERIFY 映射为相应交互。会话状态不驱动任务状态，不同步为 Runtime 写权限。

---

## 4. 回合执行与事件映射

### 4.1 一次对话回合

~~~text
可信用户/薄适配器 -> Application API：send(clientRequestId, conversationId, text)
会话服务 -> 自有数据库事务：去重；冻结 turn/run/Profile/policy；append + project；提交后 ack
回合编排器 -> Registry.executeConversation：强制 purpose=conversation；启动前严格准入
获准 Runtime -> 当前 run 的 WorkflowGateway：仅 source.read/search/list、jira.getIssue/search/getAttachment
Runtime -> 会话服务：真实能力支持的消息/工具事件；事务追加并更新投影、高水位
界面 -> 事件补拉：按持久 seq 读取；广播只提示有更新

模型提出修复 -> 界面：仅补丁/计划建议，无原生命令执行
可信用户 -> 会话服务：显式委托；核验宿主身份/当前策略
会话服务 -> 会话事务：记录固定 commandId 的 StartWorkflow 意图/事件/outbox
提交后 dispatcher -> Application API：重新证明委托，提交同一命令
Workflow Service -> 自有事务：接纳去重 + 持久 CommandReceipt + run/初始事件；提交后调度
CommandReceipt / 公开事件 -> 会话投影：关联 workflowRunId；结果丢失按同 commandId 查询/投递
Workflow / Interaction Service -> 会话：输入、方案反馈、VERIFY、安全批准等公开待办
可信用户 -> 统一 Interaction.respond：commandId + interactionId + expectedRevision + typed response
权威服务 -> Policy / Interaction / Effect Journal：重新校验、消费、按流程执行，未知外部写先对账
公开 Activity / Artifact / 事件 -> 对话投影：真实状态与结果；Runtime 仍只读，不收到 resolve(allow)
~~~

会话外的现有 GUI/CLI 可继续直接调用 task.approve；其权威结果被对话只读投影，不为该决定再生成一条审批 outbox。会话内采用“意图 → dispatcher”的单一路径，不能先直接批准再由 dispatcher 重复批准。

### 4.2 当前能力矩阵与事件映射

下表描述仓库适配器实际暴露能力，不把上游 SDK/协议的全部能力当作产品能力；`none` 不禁止宿主生命周期事件或最终回答，但禁止伪造实时文本/工具流。

| 当前路径 | streamGranularity / resume / steer | permissionInteraction / plan / usage / toolIsolation | 严格对话 |
| -------- | ---------------------------------- | -------------------------------------------------- | -------- |
| Codex SDK：当前 `thread.run` | `none` / `thread` / `false` | `none` / `false` / `true` / `runtime-native` | **DENIED**；原生工具边界不能由 gateway allowlist 证明，启动 CLI 探测/SDK 前拒绝 |
| Claude Agent SDK：当前 item 事件 | `items` / `thread` / `false` | `policy-only` / `false` / `true` / `gateway-only` | 当前可准入的严格 Provider；还须通过 §7/§8 的实际策略检查 |
| DSH 自动化适配器 | 未暴露原始文本 delta/plan；不在本 Provider 注册契约中宣称能力 | ACP 协议存在 plan 不代表此适配器已透传 | 无可验证 gateway-only Provider 时拒绝；DshAcpRuntime 未实现 |
| ModelTransportToolLoop | 已有机制，不是 AgentRuntimeProvider adapter | 不从它推导 SDK capability，不新增直接执行器 | 未来适配通过同一 guard 后才能接入 |

- Codex 当前将 `thread.run` 的最终结果映射成最终回答、thread 与 usage；上游可选 `runStreamed` 是未来接入项，不是当前流式证据，也不改变当前 DENIED 结论。
- Claude item 事件映射成完整项/工具状态/最终回答；`items` 不等于 `text-delta`，不切分完整文本伪造原始 delta。权限为宿主 policy-only，不是交互式权限请求。
- ACP 协议的消息 chunk、tool update、plan 和 permission 只是未来适配输入；当前 DSH 自动化路径不暴露 plan/raw delta，不能据协议展示功能。原生 permission 请求不得映射成可放行 Runtime 写入的对话审批。
- `plan=true` 才显示原生计划；宿主总结的建议步骤必须标注来源，不冒充原生 plan。usage 缺失显示“未提供”，不填零或估造 token。

### 4.3 原子追加、outbox 与未知结果

1. 会话自己的事务分配持久 seq，追加事件、更新投影/highWatermark 并写必要 outbox；整体提交或回滚，提交后才 dispatch。不把任务、Interaction 或 Artifact 权威记录并入该事务。
2. dispatcher 用 CAS 领取 `pending`，更新 claimed_by/claimed_at/claim_version；completion 核验领取版本。固定 commandId 绑定规范化载荷、operation/version、subject/revision 和受信委托；不得换键重发。接收方有独立持久去重与接纳回执，会话 outbox 不是去重权威。
3. 领取后崩溃/接纳响应丢失进入 `reconcile_required`，先查同一命令回执；接收方协议允许时只投递相同键/载荷并返回原接纳结果，不由会话检查某个 phase 猜测命令已执行。`accepted` 仅表示接纳，活动和外部效果还要分别查询。
4. 命令去重不等于副作用可重试。TaskEffects 兼容层及未来 Effect Journal 的未知写保持阻塞，由权威模块/provider 对账；不能因重新授权、过期 claim、新 attempt 或新会话重做。跨外部系统不承诺 exactly-once。
5. outbox/delegation_ref 不是权限。dispatch 重新证明有效调用者委托与当前策略；序列化 actor/grants 只作审计。无法证明则标 `authorization_required`；已有未知接纳先对账，不能以重新确认跳过。模型不能生成可信批准或写审批 outbox。
6. StartWorkflow 由 Workflow Service 原子持久化自己的 receipt/run/事件，提交后调度；会话通过 receipt 和公开事件最终关联。外部 ID 不能授予访问权。当前 task.create 和本版 SQL 都尚未实现该接收协议；不再要求会话参与任务共享创建事务。

### 4.4 持久回放、多端与恢复

- 首次加载取投影与同一快照下的 durable highWatermark，随后按 `afterSeq` 顺序补拉。页返回 lastSeq/highWatermark/hasMore；客户端只前移到已经应用的连续 seq，按 eventId/seq 幂等合并，缺口重新补拉。
- 批量同时限制条数与 UTF-8 序列化字节数（包含 envelope），不超过现有 `MAX_IPC_PAYLOAD_BYTES` 请求上限、`MAX_IPC_RESPONSE_BYTES` 响应上限和 `MAX_IPC_EVENT_BYTES` 广播上限；见 [security.ts](../../packages/shared-ipc/src/security.ts)。超大正文转受控 artifact 引用，不发送单个超限事件，CLI/stdio 还须遵守现有帧/队列上限。
- 广播是可丢失的“高水位可能变化”提示，不是记录源；断线、序号缺口、重新获得焦点时补拉，并在订阅期间周期轮询持久 highWatermark。即使唯一的终态广播丢失且再无新消息，也能通过轮询收敛。
- 历史回放只读会话与公开事实，不启动 SDK、不重建任务、不重发 outbox。恢复关联时 attach 同一个 workflowRunId/原执行身份并对账；旧 taskId/attempt 经兼容层解释，不从聊天重新执行修复。跨模块事件流没有会话全局 seq，投影记录来源事件/游标后再分配本地 seq。
- 原生 resume 仅在能力为 `thread` 且 thread/Profile/Runtime 绑定一致时使用；设置切换只影响新回合。thread 丢失或 Profile 不兼容时，显式请求新 thread/rebase，记录原因、上下文摘要与新旧绑定。历史文本是新输入而非原生 resume，不保留旧权限或自动重发原请求。
- Runtime 崩溃/宿主重启后保留 `interrupted` 或待对账状态；无自动重启重发。先证明原 run 已停止或仍可关联，再由显式继续动作准入新回合，防止失联进程与新 run 并行。

---

## 5. 对话框内容设计

### 5.1 页面布局

~~~text
┌──────────────────────────────────────────────────────────────────────────────┐
│ 顶部工具条  MX-1234 · 崩溃分析 · 状态徽章 · 模式(问答/分析/委托任务) · 模型     │
├───────────────┬──────────────────────────────────────────┬───────────────────┤
│ 左：工单上下文 │ 中：对话                                  │ 右：证据 / 源码    │
│ ┌───────────┐ │ ┌──────────────────────────────────────┐ │ ┌───────────────┐ │
│ │ 标题/状态  │ │ │ 系统提示（可折叠）                    │ │ │ 搜索/符号/文件树│ │
│ │ 复现步骤   │ │ │ 用户消息（引用块 + 附件）             │ │ ├───────────────┤ │
│ │ 环境/版本  │ │ │ 助手消息：推理折叠 + Markdown + 引用  │ │ │ 源码查看器     │ │
│ │ 日志片段   │ │ │ 工具调用卡（只读检索/受限 MCP）       │ │ │ 行号/高亮/证据 │ │
│ │ 关联单     │ │ │ 证据卡（file:line + 片段）            │ │ ├───────────────┤ │
│ │ 历史任务   │ │ │ 既有任务审批投影（task/attempt）      │ │ │ diff / 日志预览│ │
│ │ 相关会话   │ │ │ diff 卡（按文件折叠）                 │ │ │ 报告预览       │ │
│ │           │ │ │ 报告卡（结论/假设/置信度/导出）       │ │ │               │ │
│ └───────────┘ │ └──────────────────────────────────────┘ │ └───────────────┘ │
│               │ ┌──────────────────────────────────────┐ │                   │
│               │ │ 输入区 @文件/符号 · /命令 · 附件 · 发送│ │                   │
│               │ └──────────────────────────────────────┘ │                   │
└───────────────┴──────────────────────────────────────────┴───────────────────┘
~~~

- 左栏可整体折叠（窄窗口 ≤1100px 时默认折叠为图标条）。
- 右栏按需出现：首次引用文件时展开；可被“在源码中打开”复用。
- 沿用 [UI 设计](../design/ui-design.md) 的 4/8/12/16/24 间距、13px 正文、10–14px 圆角与语义色，不引入新视觉体系。
- 本节保留目标 UI 规格，不代表 ChatPage 或这些控件已交付。文本增量、工具过程、计划、用量与 blame 均按能力/数据存在性显示，不为不支持的 Provider 伪造占位结果。

### 5.2 消息类型目录

| 类型 | 方向 | 数据来源 | 默认形态 | 关键交互 |
| ---- | ---- | -------- | -------- | -------- |
| ticket.context | 宿主 | 工单快照 | 会话头部，非消息 | 跳工单、刷新 |
| system.notice | 宿主 | 会话/权限/重连 | 细分隔行 | 查看详情 |
| user.message | 用户 | 输入 + 引用 | 右对齐气泡 | 显式编辑为新请求、复制、引用；网络重试沿用原 clientRequestId |
| assistant.message | 模型 | Markdown + 引用 | 左对齐，无气泡 | 复制、保存为报告、引用 |
| assistant.reasoning | 模型 | thinking 摘要 | 折叠一行 | 展开/收起、默认策略 |
| tool.call | 模型 | 真实只读工具事件 | 单行卡 + 状态点 | 展开参数/结果；只读且明确支持时重试 |
| command.execution | 已关联任务 | 任务权威事件 | 终端片段 | 只读查看/复制；无对话 shell 或执行按钮 |
| file.change | 已关联任务 | 任务结果 | 文件列表 | 打开 diff、跳转文件 |
| diff | 模型建议/任务结果 | 带来源的 patch | 按文件分组 | 展开行、显式委托现有任务，不直接采纳写盘 |
| interaction.request | 平台交互权威 | kind/schema/revision/权限要求 | 按类型呈现 | 选择、反馈、VERIFY、安全批准分开；通用 schema 兜底 |
| evidence.card | 宿主 | source-index/日志 | 引用块 | 跳源码、加入上下文 |
| plan.card | 模型/宿主 | 原生 plan 或标注来源的建议摘要 | 步骤清单 | 折叠、跳步骤；无能力时不显示原生 plan |
| report.card | 宿主 | report-engine | 结论卡 | 通过既有处理器导出；Jira 回写委托任务门禁 |
| artifact.card | 宿主 | 文件存储 | 文件行 | 打开、另存、复制哈希 |
| error.card | 宿主 | 错误码 | 红色卡片 | 只读请求按策略重试、未知写只对账、复制诊断、查看日志 |
| usage.card | 宿主 | 用量事件 | 回合底部一行 | 展开明细 |

### 5.3 卡片规格

#### 5.3.1 工单上下文头

固定显示：工单号、标题、状态、优先级、项目、最近同步时间、当前任务（若有）、当前 Provider/模型。折叠时只留一行“MX-1234 · header”，展开显示摘要与“重新拉取”。

#### 5.3.2 用户消息

- 结构：引用块（可多条，来自助手消息或证据卡）+ 正文 + 附件缩略图 + 时间。
- 引用块展示“被引用内容的摘要 + 来源标签”，hover 高亮原文。
- 发送后以 tempId 乐观渲染，服务端持久提交后返回真实 turn/message/run ID；传输失败只用同 clientRequestId 查询/去重重试，不自动创建新回合。

#### 5.3.3 助手消息与引用

- Markdown 渲染沿用现有 RichText（rich-text.ts），禁止原始 HTML。
- 文件引用统一渲染为 chip：path:line，点击在右栏打开并定位；本仓库文件用相对路径，仓库外文件显示仓库标签。
- 行内代码与命令可一键复制；长代码块默认折叠超过 20 行。

#### 5.3.4 推理摘要

- 有可展示摘要才折叠成“分析摘要”；耗时/段数仅显示真实测量值，不以等待时长冒充模型思考时间。
- 只展示模型提供的摘要或经脱敏的片段；不展示原始 chain-of-thought 细节（若 Runtime 不提供则不显示）。
- 只有真实摘要增量可实时更新；仅 item/最终结果时整项显示，结束后折叠。

#### 5.3.5 工具调用

~~~json
{
  "toolCallId": "tc_01J...",
  "name": "source.search",
  "kind": "mcp",
  "status": "completed",
  "argsSummary": "query=NullPointerException at CrashHandler, topK=5",
  "startedAt": "2026-10-27T23:40:01+08:00",
  "durationMs": 812,
  "outputRef": "blob://tool/tc_01J..."
}
~~~

- 单行显示：图标 + 工具名 + 一句话参数 + 状态点 + 耗时。
- 展开：完整参数（截断 2KB）、结果摘要（前 1KB）、“在日志中查看”链接。
- 失败时显示错误码与“重试此工具”（仅只读工具允许重试）。

#### 5.3.6 命令执行

- 头部：$ command，右侧退出码与耗时。
- 仅呈现已获准 workflow/node execution 的真实输出；旧 taskId/attempt 由兼容层映射。默认尾部 20 行，有真实增量才追加，“展开全文”受控读取产物。
- 卡片链接公开交互、验证与效果回执，不能把“已批准”显示成“已执行”。严格对话 Runtime 即使只想运行测试，也不能执行原生命令；宿主只读 source 工具不经 shell。

#### 5.3.7 文件变更与 diff

- 变更聚合：3 个文件 · +42 −17，逐个文件行显示增删统计与状态（pending/applied/failed）。
- diff 卡：unified diff，语法高亮，行号可点击跳右栏；超过 500 行按文件分页。
- 建议 patch 与已应用 diff 分开标记；“发起修复”通过统一应用命令委托修复流程，对话没有直接应用 patch 的动作。

#### 5.3.8 业务交互与安全批准

~~~json
{
  "projectionId": "cip_01",
  "interactionId": "interaction_01",
  "subjectRef": "workflow:run_01",
  "nodeExecutionId": "execution_01",
  "kind": "repair.plan.approval",
  "revision": 3,
  "title": "修复计划审批",
  "observedStatus": "pending",
  "intentHash": "sha256:exact-plan-and-scope",
  "responseSchema": { "type": "object", "required": ["decision"], "properties": { "decision": { "enum": ["approve", "reject"] } }, "additionalProperties": false },
  "scopeSummary": { "repository": "repo_01", "files": ["src/example.ts"] },
  "expiresAt": "2026-10-28T23:45:00+08:00",
  "requiredAuthority": "repair.plan.approve"
}
~~~

- 视觉：高对比边框 + 风险标签；默认焦点在“拒绝”，避免误触。
- 显示类型、范围、revision、有效期、消费与结果。响应统一使用 interactionId/expectedRevision/commandId，由权威服务重新校验；过期、摘要变化和旧版本不能消费。
- 资源选择、方案反馈、人工 VERIFY 不伪装成安全批准；kind/response schema 决定呈现。未知类型用通用 schema 输入与结果视图，不为新增模块修改会话审批 switch。
- 无 `allow_session` 或“本会话允许同类”。GUI、CLI、MCP 使用同一交互响应契约；会话可记录意图后发送，也可由入口直接提交，再投影同一回执，不得双重发送。
- actor/决定权限由受信上下文证明，不来自 payload；CLI/MCP 都不自动成为 human。对话模型的 gateway 不包含交互响应/批准命令，不能自批；任何决定都不解除 Runtime 只读限制。
- 接纳响应丢失先查 command receipt；真正未知外部写由业务模块对账，不重新批准或换键重发。重启后无法证明委托显示待重新授权，持久 actor/grants 不能代替凭证。

#### 5.3.9 证据

- 结构：来源标签（符号/语义/blame/日志/Jira）+ path:line + 片段（≤5 行）+ 相关性分数（可隐藏）。
- 片段带缓存哈希；文件变化导致行号漂移时显示“行号可能已过期”，点击重新定位。
- “加入下一次提问”把证据转为引用 chip。

#### 5.3.10 计划

- 步骤列表：待办/进行中/完成/跳过；每步可含一条证据引用。
- 原生计划要求 `plan=true` 且实际事件存在。ACP 协议有 plan，但当前 DSH 自动化适配器不透传；可另行显示宿主建议摘要并标注“宿主摘要，非原生计划”，不据此推进任务状态。

#### 5.3.11 报告

- 结论一句话 + 假设列表（置信度、证据引用）+ 建议动作（只读建议 / 发起修复）。
- “导出报告”通过既有应用处理器调用 report-engine，文件名默认 <JIRA-KEY>-analysis-report.md；不让模型得到任意文件写入能力。
- “发起修复”使用固定 commandId 委托 StartWorkflow；权威接纳并返回 receipt/activity/workflow 引用后跳转流程视图。会话关联可最终一致，不参加任务事务。当前 task.create 不具备新接收回执契约，功能未实现前不宣称去重/关联已完成。
- 零条可验证证据时明确显示“证据不足”，不强制凑足条数或生成虚假引用；只有真实证据支持时才陈述结论与置信度。
- 失败、确认终止、部分成功也显示对应结果报告；等待输入/对账中可读阶段快照，明确未定事项。报告自身 pending/failed 与业务结果分开，不因报告未生成就隐藏原失败或显示“全部完成”；报告契约见平台总纲 §7.6。

#### 5.3.12 产物

- 展示类型、大小、哈希、生成时间；操作：打开、另存、复制哈希、在归档中查看。
- 补丁建议只是数据，无“已审批/已应用”含义。产物经平台 ArtifactRef 的 type/schemaVersion、digest、size、来源执行与证据引用交接；会话表只存引用/展示快照，不是第二产物存储。GUI 打开文件是便利功能，CLI/MCP 通过同一受控读取/导出完成业务，不向 Runtime 暴露写接口。

#### 5.3.13 错误与取消

- 错误卡：错误码（E_ 前缀）、可读说明、可重试标记、诊断包链接。
- 取消聊天先显示“正在停止”，收到原 run 的确认终态后再显示“已取消”；崩溃或失联显示待对账。保留内容不代表回滚，停止聊天不取消关联任务；“取消任务”是独立的既有 task.abort 操作，也不保证已接纳副作用回滚。

#### 5.3.14 用量

- 一行折叠：“12.3k in / 2.1k out · 推理 800 · 18s · deepseek-v4-pro”。
- 展开显示缓存命中、上下文占用与预算百分比。
- 数字仅在 Provider 实际上报时显示；不支持的明细标“未提供”，不能从等待时长或字符数冒充 SDK 用量。

### 5.4 组合、折叠与流式规则

1. 按回合分组：每回合一个区块，回合间分隔线 + 时间 + 模型徽章。
2. 过程折叠：同一回合的 reasoning/tool/command/diff 归入“过程”折叠区，默认收起；最终回答永远可见。
3. 能力分级：`text-delta` 才显示增量光标；`items` 按完整项更新；`none` 只显示等待/最终结果。pending/settled 与失败/取消状态保留，但不伪造 token 流。
4. 长内容：正文超过 8k 字或输出超过 2k 行时，主区只保留摘要 + “展开”，全文进右栏。
5. 去重：同一文件多处引用合并为 chip 计数（path:12 +2）；同一证据多次命中合并。
6. 顺序保证：以 seq 为准；乱序到达的事件先缓存，缺口补齐后渲染，避免过程卡错位。
7. 滚动：默认跟随最新；用户上滚后暂停跟随并显示“回到最新”。

### 5.5 输入区

- 目标模式切换：问答（只读、目标支持无工具）/ 分析（严格只读工具）/ 委托任务（提出建议、显式链接任务）。当前严格 guard 要求非空只读 gateway，空工具集/无 gateway 不准入；无工具 ask 与 ModelTransport 适配尚未实现，不能认为所有 ask 请求已能运行。三种目标模式都不开放 Runtime 写工具；切换只影响新回合，已入队的 Profile/Runtime/policy 保持冻结。
- @ 引用：文件、符号、工单、日志片段、历史证据；选择后生成 chip，发送前可删除。
- / 命令：/analyze、/locate、/report、/fix、/stop、/clear（只做快捷输入，不绕过门禁）。
- 附件：日志、截图、报告；受 [资源预算](../design/resource-budgets.md) 限制，超限给出明确提示。
- 发送前预算：显示预计上下文占用；超出阈值提示“将摘要化历史”或“仅引用证据”。
- 运行中：发送按钮变“停止聊天”；可追加消息进入队列。仅实际声明并实现 `steer=true` 时按冻结契约处理追加，当前 SDK 路径不支持，排队到下一回合；不能为 steer 静默切换 Runtime。
- 快捷键：Enter 发送、Shift+Enter 换行、Cmd/Ctrl+K 命令面板、Esc 关闭浮层/停止流式。

### 5.6 引用与跳转

- chip 点击 → 右栏打开文件并滚动到行；再次点击切换“钉住/取消钉住”。
- 右栏维护返回栈：证据 → 源码 → 定义 → 引用者，可回退。
- 引用失效（文件删除/重命名）显示占位与“搜索同名符号”。
- 所有跳转都记录在会话事件中，便于复盘“用户看过哪些证据”。

### 5.7 空态、加载与错误

| 场景 | 表现 |
| ---- | ---- |
| 新会话 | 建议问题 3 条（基于工单元数据）+“带上下文开始”开关 |
| 加载历史 | 事件回放骨架屏，按回合渐进渲染 |
| Runtime 启动中 | 顶部状态条“正在启动分析进程”，可取消 |
| Runtime 崩溃 | 错误卡 + interrupted/待对账；保留 thread 绑定，无自动重启或重发 |
| Provider 不支持严格对话 | 启动前拒绝并说明能力缺口；不降级到原生工具或 task purpose |
| 离线/无凭据 | 阻止发送，提示配置入口，不产生半截会话 |

### 5.8 键盘与可访问性

- 全部卡片可键盘聚焦；审批卡支持 Tab 选项、Enter 确认、Esc 取消。
- 流式内容使用 aria-live="polite"，避免每 token 朗读；状态变化播报一次。
- 颜色不作为唯一状态标识：状态点 + 文本标签并存。

---

## 6. 关键交互流程

### 6.1 只读问答

打开工单 → 新建会话（ask/analyze）→ 工单/任务只读快照 → 持久去重提交 → Provider 严格准入 → 当前 run 的精确只读 gateway → 证据卡 + 回答。无证据明确标不足；blame 仅显示已有可信结果，不暗中运行 git；导出由可信用户另行调用现有应用处理器。对话 Runtime 全程无写审批。

### 6.2 从对话到修复

目标流程：助手给出引用化建议 → 可信调用者显式委托 → 会话记录固定 commandId 意图 → 统一应用命令准入 → Workflow 自有事务持久接纳/run/事件 → 提交后按固定流程版本执行 → 回执/公开事件关联会话 → Interaction 展示输入、反馈、VERIFY、安全批准 → 有权限的调用者通过同一响应命令推进 → 公开 Activity/Artifact 汇总结果。接纳响应丢失查询同一命令，外部效果未知单独对账，不从聊天重做。完整日志到归档流程、本地前置验证和异常分支见[平台总纲](workflow-platform-architecture.md)；新平台协议及会话委托均未实现，worktree 也不是 OS 安全边界。

### 6.3 审批超时与拒绝

Interaction 到期/失效/拒绝 → 权威服务按该类型和流程分支处理 → 会话刷新公开投影 → 说明待补充/未授权/需修订 → 助手可给只读建议。安全批准、人类验收和方案反馈的拒绝语义不混用；原生 Runtime 权限请求始终不能通过此卡放行。

### 6.4 运行中追加与取消

- 追加：当前 SDK 路径按 clientRequestId 入队；未来 steer 仅在真实能力支持且不改变当前 turn 快照时开放。
- 取消聊天：先事务写 `cancel_requested`/事件，再调用原 run 的取消入口；确认停止后写终态，若同时真实完成则记录 completed，不把取消请求当成功停止。
- 取消业务：独立有权限命令引用精确 workflow/activity 与 revision，兼容层可映射 task.abort；不与聊天取消联动，不保证回滚已发写操作。入口断线或 MCP request cancellation 不等于业务中止。
- 断线重连：以 durable seq/highWatermark 补拉并周期轮询，包括丢失最后一条终态提示；不自动重启模型或重做业务。恢复 attach 原运行；会话关闭/归档不影响工作流继续。

### 6.5 异常分支、补充输入与结果投影

显式分支与允许出口由[平台总纲](workflow-platform-architecture.md) §7.4-7.6 定义，会话只呈现公开 branch/Interaction/Activity 记录，不创建会话专属恢复逻辑。以下为目标呈现，不代表控件或操作已实现。

| 平台分支 / 结果 | 会话呈现 | 有权限的后续动作 |
| --- | --- | --- |
| 缺日志 / 日志获取失败 | 显示无附件、无权限、失败或超预算的具体原因和影响 | 选择获准附件、受控导入/补充；仅在模板/策略允许且有相应决定时无日志降级，不显示下载成功 |
| 待补充输入 | typed schema、缺失字段、资源范围、期限与 revision | 提交结构化响应产生新输入版本；聊天文本不会自动成为可信业务输入或批准 |
| 方案修订 | 原 PlanRevision、反馈、修订状态与已失效批准 | 请求新方案并重新审阅；不在原批准上直接改计划或重放执行 |
| 验证失败 | 本地/发布后/人工验收阶段、精确代码摘要、失败分类和证据 | 按平台给出的出口返工、安全检查重试或结束；无通用“一键重跑所有写” |
| 部分成功 | 已完成交付、未完成项、失败/未知效果分别列出 | 在运行仍可继续时仅处理未完成安全部分；终态后关联补救流程，不重推已成功 commit |
| 外部写未知 | 显示原 effect、请求摘要、对账状态和证据缺口 | 只读对账或有证据/权限的人工核对；不提供普通重试、改键或重新批准解锁 |
| 失败 / 安全终止 | 保留实际退出原因、证据、产物、报告生成状态和合法后续入口 | 查看/导出报告；终止请求未停妥不显示已终止，阶段报告不冒充最终结果 |

所有动作使用同一应用命令/交互响应和 expectedRevision，不将自然语言猜测映射成决定。更换入口、关闭对话或历史回放不会解除等待、复用失效验证、重做外部写或恢复终态；GUI、CLI、MCP 对同一分支应看到相同事实和权限过滤后的合法出口。

---

## 7. 安全、审计与预算

### 7.1 权限边界

严格对话要求受信 SDK/适配器执行工具边界，而非把同 UID 的 SDK/子进程视为敌对代码后仍声称可安全约束。**独立 HOME 是配置隔离，不是 OS sandbox**；只读 worktree/路径标签、`sandboxMode` 字段、gateway 名单也不能单独证明进程级隔离。

| 边界 | 当前实现/集成要求 | 不能据此宣称 |
| ---- | ----------------- | ------------ |
| 配置 | 独立且显式 SDK HOME/环境减少继承；Claude 严格会话 `settingSources: []`，禁项目/用户 settings、原生 hooks/skills/extensions，仅保留必需宿主策略 hook | 改 HOME 会阻止文件/网络访问，或所有 Provider 都已支持相同配置隔离 |
| 文件系统 | Runtime 只经 gateway 的 source.read/search/list；宿主使用 [path-security](../../packages/source-index/src/path-security.ts) 校验允许仓库、路径穿越、symlink/真实路径与大小；artifact 由宿主管理 | 同 UID 恶意进程无法绕过 SDK 直接读取宿主文件；worktree 等于安全沙箱 |
| 进程 | 禁止对话原生命令、shell、python.run、Skill 执行、日志下载流程及任意 MCP 子进程；仅宿主配置的受信 SDK/gateway 进程 | deny 工具即可阻止恶意 SDK 的 OS spawn；所有现有 task SDK 行为已改成只读 |
| 网络 | SDK 仅按受信实现连接选定模型服务；Jira 读取由宿主 gateway 处理，遵守现有 egress、域名/重定向、附件大小与审计限制；不开放任意 URL/日志下载工具 | HOME 或 SDK 只读工具策略是内核网络隔离/防火墙 |
| 密钥 | Renderer/会话数据库/模型输出不含明文凭据；Jira/Vault 密钥留在现有宿主边界，SDK 只获得所需模型认证，gateway 使用 run-scoped 身份，不给 Runtime 访问 Vault/数据库的工具 | 同 UID 恶意程序无法读取进程环境、内存或用户文件 |

source/Jira Gateway 仍是宿主授权边界，工具名在只读名单内不等于数据范围已获授权。**未来 ConversationService/source-scope 集成要求（尚未实现）**：在租借或下发源码范围前，按规范化真实路径拒绝过宽或与敏感路径重叠的仓库根；Workflow 数据库及 WAL/SHM、Vault、应用配置和 Provider 私有 HOME 必须排除在对话 source 范围之外，即使已启用仓库是这些路径的祖先也不得继承读取/搜索/列举权限。现有 path-security 的路径校验本身不提供这项敏感范围排除，不能把该要求写成已有保护。

Claude 严格会话当前采用：`tools: []`（固定 SDK 的内置工具关闭语义）、`settingSources: []`、严格宿主 MCP 配置、禁原生 hooks/skills/extensions，并安装不可省略的宿主 `PreToolUse` deny hook：除当前 gateway 的精确只读工具名之外一律拒绝；`canUseTool` 以 default-mode policy 做同一边界校验，不弹出交互授权。宿主策略 hook 不是可由项目注入的原生扩展。guard 必须在真实 SDK 启动前执行，metadata 记录实际 capability 快照。

精确工具集仅为 `source.read`、`source.search`、`source.list`、`jira.getIssue`、`jira.search`、`jira.getAttachment` 的获准子集。附件 API 的受限读取不等于开放日志下载 Agent、URL 下载、Skill 执行或工具注册。禁止 `workspace-write`、python.run、native commands 和任何写能力；未知工具或缺失/未知 toolIsolation 拒绝。当前 Codex 为 `runtime-native`，严格对话在 CLI 探测/SDK 启动前拒绝，不静默降级成 task purpose。

源码、日志、附件和模型输出均为不可信数据；prompt 标记只帮助语义区分，不能提升工具权限、设置 caller 身份或批准任务。若部署要求抵御敌对同 UID 程序，须另行提供经验证的 OS 用户/容器/进程/网络/密钥隔离；当前设计不满足该威胁模型，不能以 HOME 隔离宣称验收通过。

### 7.2 审计字段

事件 envelope 包含 eventId、seq、schemaVersion、conversationId 和精确 turnId/runId（会话创建/归档除外）；关联冻结的 runtimeId、provider/Profile/revision、model、实际 capabilitySnapshot、sandbox/policy、gitHead/configHash。cliVersion/usage/duration 只记实际观测值，缺失不伪造。actor 来自受信传输/宿主上下文，区分 desktop human、CLI、stdio MCP、system/model；外部 payload 不能声明自己是 human。交互投影记录 interactionId/subject/nodeExecutionId/revision/intentHash/期限及来源事件；命令记录 commandId/receiptRef/因果，权威决定与副作用结果仍归平台/业务模块。

### 7.3 预算

| 项 | 默认 | 超限行为 |
| -- | ---- | -------- |
| 单次请求上下文 | 模型窗口 80% | 摘要历史/仅保留引用 |
| 单条命令输出 | 主区 2k 行 | 截断并转右栏全文 |
| diff 渲染 | 500 行/文件 | 分页加载 |
| 事件/分页字节 | 遵守现有 IPC 请求/响应/广播及 stdio 帧上限 | 按 UTF-8 envelope 字节拆批，超大内容外置引用 |
| 会话保留 | 跟随数据生命周期 | 归档/清理前提示 |

---

## 8. 包结构、接口与契约

### 8.1 目录

以下仅是**计划新增**目录，不是现有实现清单；现有 Runtime guard 和 external host 不依赖这些文件存在。

~~~text
packages/conversation-core/         新增
  src/types.ts                      实体与事件类型
  src/store.ts                      append-only 事件 + 投影
  src/orchestrator.ts               回合编排、取消、超时
  src/interactions.ts               公开交互读取/版本化投影
  src/delegation.ts                 统一命令意图/回执关联，不执行任务
  src/ports.ts                      应用命令、查询、事件、产物与 Runtime ports
  src/context.ts                    工单快照与预算
  src/citation.ts                   引用解析与失效检测

packages/agent-runtime/src/dsh-acp-runtime.ts   新增 Provider
应用 composition / operation catalog             注册会话服务与操作
GUI IPC / CLI / MCP adapters                     映射同一应用契约
packages/app-ui/src/pages/ChatPage.tsx           新增页面
packages/app-ui/src/components/chat/*            新增卡片组件
packages/app-ui/src/components/SourceViewer.tsx  新增侧栏查看器
~~~

### 8.2 GUI / CLI / stdio MCP 薄适配器与拟议通道

开发快照中的 `packages/app-main/src/external-operations.ts`、`packages/app-main/src/external-host.ts` 及 CLI/stdio MCP 已复用既有应用处理器、任务和审批；相关实现不随本次文档提交，也不是新平台契约已完成的证据。所有权、Unix socket/Windows pipe、grants、审计身份与未知结果规则见[外部 API 契约](../contracts/external-api-spec.md)。

未来 conversation 模块贡献一次 transport-neutral OperationDefinition/处理器，含完整输入/输出/错误 schema；GUI 白名单 IPC、CLI 和 MCP 从同一目录适配，不让应用服务继承 IPC/MCP DTO 或接收 Electron event。服务通过 ports 依赖其他模块，不由 registerIpcHandlers 兼任业务装配。以下仅为目标操作语义，通道尚未安装。

| 通道 | 方向 | 说明 |
| ---- | ---- | ---- |
| conversation.create | invoke | 以 ticketKey/mode 创建会话 |
| conversation.list / conversation.get | invoke | 列表与详情（含事件分页） |
| conversation.send | invoke | clientRequestId 去重发送；提交后返回 turn/run/message、seq/highWatermark |
| conversation.events | invoke | 按 afterSeq 和字节/数量限制读取持久事件页 |
| conversation.cancel | invoke | 只请求停止指定聊天 run；不取消任务，不宣称回滚 |
| conversation.workflow.attach | 拟议应用命令 | 核验公开运行访问权/执行身份后关联，不直接查询 task 私表；裸 ID 不授予权限 |
| conversation.delegate | 拟议应用命令 | 明确许可的意图绑定统一 commandId/operation/version/subject；写会话 outbox，接收方独立准入 |
| interaction.list/get/respond | 拟议平台操作 | 所有入口直接使用同一交互契约；会话投影反馈/VERIFY/批准等类型，无会话专属批准协议 |
| activity / artifact 查询与传输 | 拟议平台操作 | 统一终态/游标与受控产物读取、导入/导出；不以桌面窗口作为业务前提 |
| task.approve / task.abort | 现有兼容操作 | 迁移期间继续按旧任务边界执行；未来映射到同一应用权威，不同时推进两套执行器 |
| conversation.event | GUI 提示 topic | 可丢失高水位提示；外部端仍用有界分页/轮询，不开放原始广播 |
| 证据读取/导航 | invoke | 复用已有 source 处理器/数据；不据此开放任意 fs 或原生命令 |

目标操作实现并完成 schema/权限验证后，才能映射登记到 [ipc-security](../../packages/app-main/src/ipc-security.ts) 等传输协议。会话可委托类型由受信策略显式限制，应用目录存在某操作不等于可从对话任意代理配置/维护写入。内部 gateway 是模型只读工具边界，外部 grants 是调用者边界，两者不互相提权；CLI/MCP 不因接入成为 human。本应用对话模型不获自批能力。dispatcher 必须重新证明委托，持久 actor/grants 不是授权凭证。完整三入口验收按[平台总纲](workflow-platform-architecture.md)执行，不以共享 handler 数量作为完成证明。

### 8.3 当前 Provider 能力与严格入口契约

与当前 [runtime.ts](../../packages/agent-runtime/src/runtime.ts) 对齐。下列 TypeScript 是相关声明摘录（AgentRuntimeInput 的其他既有字段省去），不是新增一套 Runtime API。

~~~ts
interface AgentRuntimeCapabilities {
  streamGranularity: "none" | "items" | "text-delta";
  resume: "none" | "thread";
  steer: boolean;
  permissionInteraction: "none" | "policy-only" | "interactive";
  plan: boolean;
  usage: boolean;
  toolIsolation: "unknown" | "runtime-native" | "gateway-only";
}

interface AgentRuntimeInput {
  purpose?: "task" | "conversation";
}

interface AgentRuntimeProvider {
  readonly id: string;
  readonly capabilities?: Readonly<AgentRuntimeCapabilities>;
  execute(input: AgentRuntimeInput): Promise<AgentRuntimeResult>;
  cancel(runId: string): Promise<void>;
  resume?(input: AgentRuntimeInput, threadId: string): Promise<AgentRuntimeResult>;
  steer?(runId: string, input: string): Promise<void>;
}

declare function getRuntimeCapabilities(provider: AgentRuntimeProvider): Readonly<AgentRuntimeCapabilities>;
declare function prepareRuntimeInput(provider: AgentRuntimeProvider, input: AgentRuntimeInput): AgentRuntimeInput;

interface ConversationRegistryEntry {
  capabilities(id: string): Readonly<AgentRuntimeCapabilities>;
  executeConversation(providerId: string, input: Omit<AgentRuntimeInput, "purpose">): Promise<AgentRuntimeResult>;
}
~~~

`ConversationRegistryEntry` 仅摘录 `AgentRuntimeRegistry` 的现有成员，不是另建 Registry。调用链规则：

1. `getRuntimeCapabilities(provider)` / `Registry.capabilities(id)` 对缺失或未知声明默认拒绝相应能力：none/none/false/none/false/false/unknown；resume/steer 还要求实际方法存在。不从 provider 名字、UI 选项或协议宣传推断能力。
2. `Registry.executeConversation(providerId, input)` 强制覆盖 `purpose: 'conversation'`，调用者不能选 task；有 threadId 时还核验 resume 能力。对话处理器不得绕过这个入口去调用宽松的 task 路径。
3. `prepareRuntimeInput` 在真实 SDK 调用前核验只读 sandbox（未填按 read-only）、gateway-only 和精确获准的非空只读工具子集，要求存在 gateway，校验其身份/参数/环境并冻结输入与 allowlist。当前不支持无工具准入；目标 ask/no-tool 路径须另行实现，不能通过模式标签绕过此 guard。它不是“提示模型别写”，也不靠删掉工具列表来限制 Codex 原生工具。
4. Codex 自身 execute/resume 路径的 guard 在 CLI 探测/SDK 启动前拒绝 conversation；Claude 按 §7.1 的 pinned SDK built-in disable、严格 MCP、宿主 deny hook/默认策略执行。metadata 报告实际 capabilitySnapshot，不能伪报 text-delta/interactive。
5. `purpose` 缺失或为 task 时保留既有 task SDK 行为；严格对话入口不会静默更改任务执行策略，也不允许用户/模型用 purpose 字段降级绕过。对话没有通用 `resolvePermission` 写权限 API；policy-only 不是审批放行器。

会话事件是未来应用层 envelope，可从当前 Runtime 事件派生；本文不宣称 citation/plan/原始 delta 已加入现有 Runtime union，也不要求不支持的 Provider 产出这些事件。

### 8.4 错误码

前四个 conversation 错误语义为拟议，需实施时登记；后三个 Runtime guard 错误标识对应当前 Runtime 代码，不代表所有标识都已加入公共 IPC 错误 union。跨边界须按现有错误映射返回，不能只在设计文档声明即视为协议落地。

| 错误码 | 场景 |
| ------ | ---- |
| E_CONVERSATION_NOT_FOUND | 会话不存在或已归档 |
| E_CONVERSATION_RUNNING | 同会话已有运行中回合 |
| E_CONVERSATION_REQUEST_CONFLICT | 同 clientRequestId 但内容摘要不同 |
| E_CONVERSATION_RECOVERY_REQUIRED | run/thread 或任务未知结果必须对账 |
| E_AGENT_RUNTIME_INVALID_PURPOSE | 非法 purpose |
| E_AGENT_RUNTIME_CONVERSATION_UNSUPPORTED | Provider 无法满足严格隔离/恢复能力 |
| E_AGENT_RUNTIME_CONVERSATION_PERMISSION_DENIED | sandbox、gateway、工具或环境越权 |

---

## 9. 里程碑与验收

原日历周数未经实现/资源验证，取消时长承诺；以下是有依赖和退出证据的里程碑，不把设计闭环当产品完成。

### 9.1 M0：权威与 Provider 准入

范围：当前 Runtime capability/purpose guards、共享 host/handler 边界的配套回归核验；在其通过前不启动严格对话集成。

验收：

1. missing/unknown capabilities、workspace-write、python.run、Skill/日志下载与原生命令均在 SDK 启动前拒绝；Codex 严格对话拒绝，CLI 探测/SDK 工厂调用次数为零，既有 task 测试不回归。
2. Claude `tools: []` / `settingSources: []`、严格 MCP、必需宿主 PreToolUse deny 与 canUseTool policy 测试通过；项目 hooks/skills/extensions 不激活，非获准工具被拒绝。
3. metadata 等于实际 capabilitySnapshot，items 不被解释成 text-delta；无通用 Runtime 写授权接口。受信 SDK 测试不宣称敌对同 UID OS 隔离。

### 9.2 M1：持久只读对话与目标 UI

依赖 M0。范围：拟议 conversation 存储/事务、共享处理器、ChatPage/SourceViewer 与能力分级呈现；不是必须先接入 runStreamed/DSH。

验收：

1. SQL 可在空隔离库独立执行，也可与全部 core migrations 共存；无外部表 FK/索引，核心 schema/data/version 不变。覆盖内部 conversation/turn/run/message 混接、重复 eventId/seq/clientRequestId、活动回合并发与多 queued。
2. append+project+outbox 的故障注入只能全部提交或全部回滚；重复发送返回同一 turn，不能重复 SDK 调用。事件/投影快照与持久 highWatermark 一致，超限内容引用化。
3. 有真实证据时每条引用能定位到匹配 revision/hash；零证据明确说“证据不足”，不能为了验收制造至少两条引用。blame 仅在现有可信数据可用时验收，不是必达原生功能。
4. text-delta/items/none 的 UI 分别测试；无 plan/usage/blame 时正确隐藏或显示未提供。多窗口、断线、丢失唯一终态提示后，周期轮询仍收敛；聊天取消请求与确认终态分离。

### 9.3 M2：统一平台委托与分析出口

依赖 M1 和平台应用契约/接收回执/Interaction/Artifact 服务。范围：公开运行关联、交互投影、命令准入与 outbox 对账、diff/报告出口；保留本地 owner host，不新增会话权限/执行系统。DSH/可选流式作为独立能力，有证据后才准入。

验收：

1. 接收方原子保存 command receipt/run/事件，提交前无外部执行；会话关联最终一致。响应丢失后同一键返回原回执，相同键换内容拒绝；会话不参加任务事务，不靠跨模块 FK 保证授权。
2. 并发 outbox CAS 只有一个有效领取版本；领取崩溃先查询接纳回执。命令去重、节点恢复、外部 effect 对账各自验证；未知写不重发，不用新 attempt 绕过。
3. 停止/归档聊天不停止业务；业务取消不暗示 rollback；重启 attach 原运行，不从 transcript 重建写操作。删除会话或工单缓存不应因外部 FK 阻塞或改变执行事实。
4. 选择、反馈、VERIFY、安全批准均可呈现并通过平台命令响应；旧 revision/摘要/期限或无权限响应拒绝，一次消费。入口直接决定仅投影，不能再由会话重复 dispatch；重启无法证明委托时保持待授权。
5. GUI/CLI/MCP 在同等授权下完成同一全流程及失败/恢复分支，并可中途换入口；不需要 ChatPage 或原生确认窗口。产物读/导出有非 GUI 路径，真实服务/客户端验收与 fixture 分开。

### 9.4 测试策略

- SQL 独立验证：从 §3.3 提取唯一 SQL 块，分别在空库和现有 MIGRATIONS 库执行；验证全部 FK 只指向 conversation_ 表，核心 schema/approval 不变、内部身份、去重、活动回合、交互版本与 outbox 回执/claim 约束。DDL 不证明外部引用授权或接收协议已实现。
- 单测/契约：Provider 启动前拒绝、真实 capability 降级、Claude deny hook、身份/grants、引用与预算；后续 DSH 映射只测实际实现，不以 ACP 协议替代适配代码。
- 集成故障注入：会话意图与接收方接纳的各提交点、响应丢失、并发 claim/同命令去重/同交互竞争、入口直接响应仅投影、重启重新证明授权、未知效果、丢终态广播、重复 clientRequestId、取消/完成竞态、原生 resume 与显式 rebase。旧 runner 与新 engine 不能双重推进同一运行。
- GUI/E2E：未来界面落地后验证布局/引用/能力状态；真实 Provider opt-in 验收与本地 stub 分开。当前只验证获准的 Claude 严格路径；Codex/未实现 DSH 的正确结果是拒绝，不要求强行跑通。

---

## 10. 风险与开放问题

| 风险 | 影响 | 缓解 |
| ---- | ---- | ---- |
| DSH Provider 未实现/能力不透明 | 将协议功能误当产品保证 | 无 capability 证据拒绝准入；适配完成后锁版本/契约测试 |
| 交互/取消/dispatch 崩溃竞态 | 接纳与外部效果不确定 | 统一接收回执、精确执行/revision、事务/CAS、效果对账 |
| Runtime 能力误报 | 展示虚假流式或绕过只读边界 | metadata 实际快照、启动前 guard、适配器方法/策略契约测试 |
| 把独立 HOME 当安全沙箱 | 同 UID 敌对进程可绕过工具边界 | 明确受信 SDK 假设；更强部署另验 OS/网络/密钥隔离 |
| 大 diff/日志拖垮渲染 | 界面卡顿 | 主区摘要 + 右栏按需加载 + 虚拟列表 |
| 引用行号漂移 | 证据失真 | 片段哈希校验 + 重新定位提示 |
| 对话被当作新写路径 | 绕过门禁 | 模型只读；统一应用命令进入所属权威，不授予 Runtime 写权限 |
| 上下文超预算 | 回答质量下降 | 发送前预算提示 + 证据化裁剪 |

开放问题：

1. 已决定一对多公开运行关联、模块内事务与统一命令接纳，不要求会话参与任务创建事务。待实现平台回执/交互/产物服务、旧任务映射、会话意图授权、保留/归档及故障清理；模块并发不由会话活动回合唯一索引控制。
2. 历史会话先只做同工单引用；跨工单长期记忆、语音及进一步多模态能力留待独立范围评审，不作为本设计已交付项。
3. 待定义真实服务、固定 SDK 版本、OS 环境与外部客户端验收矩阵。没有这些证据时，只能说本地契约/设计检查通过，不能宣称生产安全、完整 GUI 或发布验收。

---

## 11. 评审修订与证据边界

以下保留历史六项评审 ID，并按 v0.3 更新其设计位置；v0.2 的跨模块外键、共享预留事务和仅 task 审批协议已被替代。**设计修订完成不等于实现验收通过**；未采集证据的项目保持缺口。

| ID / 级别 | 设计闭环位置与语义 | 所需验收证据 / 当前边界 |
| --------- | ------------------ | ------------------------ |
| F-01 / P0 唯一执行权威 | §2、§4.1/4.3、§5.3.8、§6 及平台总纲：每种状态一个所有者；统一命令准入，旧任务链只作兼容实现 | 模型自批/原生写拒绝、命令去重/交互消费/未知效果分别验证；新平台与委托未实现 |
| F-02 / P0 威胁边界 | §7.1、§8.3：配置/fs/进程/网络/密钥分开；HOME 非 OS sandbox；受信 SDK；严格 conversation guard | Runtime guard/Claude hook 配套测试与 Codex 启动前拒绝；本次文档检查不证明敌对同 UID 隔离 |
| F-03 / P1 真实能力 | §4.2、§5、§8.3：当前矩阵、无伪造 streaming/plan；冻结快照；native resume 与显式 rebase 分离 | 真实 metadata 与能力契约测试；runStreamed/DSH Provider/对话恢复尚未接入，GUI 未交付 |
| F-04 / P1 SQL 与模块所有权 | §3.1/3.3：会话自有表、内部复合 FK、外部 opaque refs；Interaction 覆盖 VERIFY 与非安全输入；无核心表外键/索引 | 空库与核心迁移库执行/约束测试；外部授权仍待服务验证，DDL 非生产迁移 |
| F-05 / P1 一致性与恢复 | §4.3/4.4、§6.4：各自事务、接收回执、版本化交互、CAS、高水位/轮询、attach 不重放 | 接纳/发送/响应丢失、授权丢失、并发和未知效果故障注入；平台与会话实现仍缺失 |
| F-06 / P1 三入口与模块扩展 | §8.2 及平台总纲：独立应用目录、薄适配器、公开交互/产物/活动，不要求会话或原生窗口 | 同场景全流程/失败/恢复与换入口测试，新增模块不改既有模块；当前仍有契约/交互差距 |

### 11.1 验证入口与未完成项

- 文档结构/链接/现有协议清单：`pnpm docs:check`；它不证明目标操作已注册。
- v0.3 SQL 契约：[conversation-architecture-contract.test.ts](../../packages/app-main/test/conversation-architecture-contract.test.ts)，命令 `pnpm --filter @jira/app-main exec vitest run test/conversation-architecture-contract.test.ts`。验证空库独立性、核心 schema/data 不变、模块内关系、去重、交互版本和回执/claim 字段；不安装迁移、不证明引用授权、命令接收方或 dispatcher 已实现。旧 v0.2 用例数量和外部 FK 测试结果不用于本版验收。
- Runtime 回归：`pnpm --filter @jira/agent-runtime test`；开发快照的严格策略测试位于 `packages/agent-runtime/test/conversation-runtime-policy.test.ts`，与其 Runtime 实现独立提交；既有 [Codex](../../packages/agent-runtime/test/codex-sdk-runtime.test.ts)/[Claude](../../packages/agent-runtime/test/claude-agent-sdk-runtime.test.ts) 回归分开记录。本版保留目标能力和安全边界，不由文档推导已提交 Runtime、真实 Provider 或敌对同 UID 隔离通过。
- 尚未实现/验证：平台 OperationDefinition/CommandReceipt/Interaction/Activity/Artifact 契约及模块引擎迁移、会话存储/dispatcher/GUI、端到端故障注入、DSH Provider、真实服务和外部客户端。文档选择与 SQL 可执行均不关闭这些缺口。

最终验收必须分别给出：文档与 SQL 验证、Runtime/host 配套测试、会话处理器故障注入、真实 Provider、GUI 和外部客户端证据。缺失项明确标“未验证/未实现”；零条证据只允许“证据不足”，不能为了关闭评审项编造引用、执行结果或完成声明。
