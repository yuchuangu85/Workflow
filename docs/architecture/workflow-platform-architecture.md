# Workflow 全流程平台架构

> 版本：v0.5（三大职责与 AgentPort 本机实现）　更新：2026-10-30　状态：共享宿主、统一 Skill 与通用 AgentPort/AgentRun 已实现；业务公共审批关联、通用图引擎与外部验收仍有缺口
>
> 本文同时记录当前落地边界（§1.3-1.4）和全流程平台的目标契约（§2-9）。统一 Application Skill 已经使用共享宿主、持久回执与跨入口调用；这不代表固定 `TaskRunner` 已迁移成通用图引擎，也不代表所有业务操作已有统一 Interaction/Activity/Artifact 契约。
>
> 关联：[产品与现有设计基线](jira-agent-client-design.md)、[对话子系统](conversation-agent-architecture.md)、[Agent 路由](agent-routing-orchestration-design.md)、[外部 API 与 CLI](../contracts/external-api-spec.md)、[IPC](../contracts/ipc-protocol-spec.md)、[暂停与恢复](../design/task-pause-abort-resume.md)、[队列与资源锁](../design/task-queue-concurrency.md)。
>
> 当前使用顺序见[项目功能流程](project-functional-flows.md)；Skill 的已实现接口、脚本与安装契约见[统一 Application Skills](unified-application-skills.md)。
>
> **本轮设计结论与待补充项**：采用“三大职责 + 统一应用接口 + 共享能力”的模块化单体，见 §2.1；业务/Agent 通过命令、事件、输入请求及结果协作，见 §4.5。§8.3 按当前本机实现与未完成范围标注边界和验收条件；已实现 API 不等于发布认证。

## 1. 目标、约束与当前差距

### 1.1 架构目标

- 同等显式授权下，GUI、CLI、MCP 均可发起、观察、补充输入、审批、恢复、终止和完成同一业务流程；执行中可以换入口，不依赖会话或原生窗口存活。
- 工单、日志获取、解析、定位、方案、修复、验证、Git 交付、工单回写和归档是可独立测试、替换和组合的模块。
- 不改变公开契约的实现变更局部化；新增模块只增加模块、注册和流程定义，不修改既有模块代码。破坏公共契约的变更必须版本化，不能承诺所有变更零影响。
- 安全、幂等、恢复、证据来源与版本兼容是基础契约，不因入口、人工/自动模式或模型选择而降低。
- 缺日志、补充输入、方案修订、验证失败和部分成功是显式业务分支；失败/终止也产生报告，未知外部写进入独立对账分支，不进入普通重试。
- 不以开发工作量改变上述目标；实施分阶段只控制迁移风险，不把过渡结构当最终架构。

### 1.2 部署形态与非目标

采用**模块化单体 + Ports / Adapters + 持久工作流**。保持本地优先、每个 `MX_AGENT_HOME` 一个 owner host；可以共进程、共 SQLite 文件，不要求网络微服务、消息中间件、公网 API 或多租户。模块隔离首先是依赖、状态所有权和契约隔离，不是目录数量或进程数量。

操作系统窗口、打开本机文件等便利功能可只存在于 GUI；完成业务必须的资源输入、决定、结果读取和恢复不可只通过 GUI 暴露。凭证解锁和人类专属授权仍遵循平台安全限制，不为“入口对等”放宽。

### 1.3 当前实现与目标的区别

以下保留 2026-10-29 的平台差距快照；2026-10-30 的 AgentPort 增量见下段与 §8.3。共享宿主、日志 Agent、运行时接线和统一 Skill 已在 `51400f7` 中提交；工作区中的独立任务自动化界面与文档整理仍有未提交改动。本文说明代码边界，不把文档更新、提交或本机打包等同于正式发布。

| 当前事实 | 目标变化 | 不能据此宣称 |
| --- | --- | --- |
| `app-main/task-runner.ts` 内嵌 N1-N16、自动策略、业务决定和返工；`task-core` 有固定 FSM/Pipeline | 通用引擎、流程定义、业务节点分离 | 已有可插拔持久图引擎 |
| GUI、CLI、stdio MCP 共用 owner host，GUI 可附着既有 headless；各入口有独立 actor/token/grants | 将所有业务能力迁移到传输无关的应用操作目录 | 所有旧查询、原生确认或维护流程均已三入口对等；已有独立受监督 daemon |
| `applicationSkill.*` 已有完整目录导入、Agent 调用、脚本执行、Profile 配置和运行/事件/产物查询 | 将明确的版本、完成回执与恢复语义推广到其他业务模块 | 任意外部包均能零配置执行；通用 Activity/Artifact 服务已经实现 |
| Skill run 先持久化接收回执，再执行；相同 commandId/等价 JSON 返回原回执，重启未完成项标记 interrupted | 接纳身份、保留、授权和重投规则形成全平台契约 | 工单创建或外部写已经具备相同幂等契约；跨系统 exactly-once |
| GateManager / TaskEffects 已有门禁与未知写阻塞 | 持久 Interaction、命令接收回执、节点级 effect identity | 已具备通用命令去重或跨系统 exactly-once |
| 日志获取 Agent 已使用受控附件 ID 和宿主 ports | 将获取、解析等提升为完整能力模块 | 所有流程都已模块化，或每步都需要 LLM |
| 自动任务在 N10 做前置验证，通用 N14 验证位于 push 后 | 所有模式统一推送前本地质量检查；发布后验收独立 | 人工路径已有相同前置验证 |
| ConversationStore、ChatPage、本文新平台契约尚未实现 | 会话作为可选自然语言入口与投影 | 本次文档更新交付了新 API、迁移或 GUI |

2026-10-30 增量：[AgentPort 当前契约](../contracts/agent-port-spec.md)已实现持久 AgentRun、Interaction、manager、能力回执和三入口查询；四类 TaskEffects 已关联精确 consumed Gate，历史/无 Agent 任务与独立 Jira journal 均有只读查询。A06 在本地已声明范围关闭，不伪造历史证明。该增量不交付通用图引擎、ConversationStore 或全平台审批迁移，F02/A08 的剩余边界见[修复验收](../quality/agent-architecture-repair-validation.md)。

源码依据：[TaskRunner](../../packages/app-main/src/task-runner.ts)、[Pipeline](../../packages/task-core/src/pipeline.ts)、[FSM](../../packages/task-core/src/fsm.ts)、[TaskEffects](../../packages/app-main/src/task-effects.ts)、[外部操作目录](../../packages/app-main/src/external-operations.ts)、[Skill 执行服务](../../packages/app-main/src/application-skill-execution.ts)、[日志获取 Agent](../../packages/app-main/src/log-acquisition-agent.ts)。

### 1.4 当前已落地的宿主与 Skill 架构

```mermaid
flowchart TD
    GUI["Electron GUI / trusted renderer IPC"] --> OWNER["每个 MX_AGENT_HOME 一个 owner host"]
    CLI["jira-agent CLI / 短命令"] --> SOCKET["私有 socket / 独立 actor 与 grants"]
    MCP["stdio MCP facade / JSON-RPC"] --> SOCKET
    ATTACH["附着已有宿主的 GUI"] --> SOCKET
    SOCKET --> OPS["ExternalOperationRegistry / Schema 与权限检查"]
    OPS --> OWNER
    OWNER --> TASK["TaskRegistry / 固定 TaskRunner / Gate 与 TaskEffects"]
    OWNER --> EXEC["ApplicationSkillExecutionService / 持久 run"]
    EXEC --> IMPORT["完整包导入 / 内置包注册 / 显式 Root"]
    EXEC --> AGENT["AgentService / invoke"]
    EXEC --> RUNNER["ApplicationSkillToolRunner / runTool"]
    AGENT --> LOOP["Model Transport Tool Loop"]
    AGENT --> SDK["Codex / Claude SDK Runtime"]
    SDK --> GATEWAY["按 run 受限的 Workflow Gateway"]
    LOOP --> SERVICES["共享 Catalog / Activation / Trust / Environment"]
    GATEWAY --> SERVICES
    SERVICES --> RUNNER
    RUNNER --> PROCESS["Python / Node / Shell / Python Container"]
    EXEC --> RECORD["运行记录 / 事件 / 宿主确认产物"]
    TASK --> SQLITE["SQLite / 审计 / 工单检查点"]
```

- `registerIpcHandlers()` 仍是生产装配入口，业务规则尚未全部下沉成独立模块；上图不代表已完成 §2 的依赖解耦。
- `invoke` 由模型按一个 Skill 的快照完成工作，`runTool` 直接运行声明工具，不经过模型；两者都不是创建 N1-N16 工单任务。
- 统一 Skill 服务不依赖个人 Codex/Claude 的 Skill 目录；独立 Skill 的 SDK 调用使用应用 Profile/Vault 和应用配置目录，通过 run 级 Gateway 回到宿主能力。不能据此推断所有遗留工单 Runtime 都已采用相同的凭证装配路径。
- 内置包和导入包共享执行契约，但不共享隐式信任。Node/Shell 使用显式解释器和 `externalProcess` 权限；本机进程限制不是操作系统沙箱。
- GUI 关闭最后一个窗口时 owner 可以继续服务，显式退出会排空/中断执行；附着 GUI 退出不关闭别人的 host。headless 不解锁或降级 GUI 保护的 Vault。
- Skill 状态文件、工具回执、产物分页读取与 TaskRunner 的 SQLite 检查点各有范围；不能将 Skill 的重启不重放规则推广成所有工单副作用的保证。

装配来源：[main.ts](../../packages/app-main/src/main.ts)、[external-runtime.ts](../../packages/app-main/src/external-runtime.ts)、[application-skill-services.ts](../../packages/app-main/src/application-skill-services.ts)、[application-skill-provider.ts](../../packages/app-main/src/application-skill-provider.ts)、[workflow-gateway-runtime.ts](../../packages/app-main/src/workflow-gateway-runtime.ts)。本机真实脚本、协议闭环和打包 Electron 的证据及未验收范围见[验证基线](../quality/application-skill-runtime-validation.md)。

## 2. 分层与依赖方向

以下是迁移目标，不是上述当前模块已经完全满足的依赖图。

### 2.1 三大职责与横切能力（目标）

**设计判断：GUI、业务、Agent 的职责划分合理，但不能仅按三个目录拆分。** 保留三个主要责任区；统一应用接口与共享能力提供边界，不要求引入微服务、消息中间件或额外进程。Electron 主进程是宿主位置，不等于 GUI 层，也不能据进程位置判定业务归属。

```mermaid
flowchart TD
    UI["接入层 / GUI、CLI、MCP"] --> API["统一应用接口 / 命令、查询、事件"]
    API --> BUSINESS["业务层 / Jira 领域服务与流程编排"]
    API --> DIRECT["独立 Agent 或 Skill 执行入口"]
    BUSINESS -->|启动、补充输入、取消| PORT["AgentPort / 版本化协作契约"]
    PORT --> AGENT["Agent 服务 / Coordinator 与 AgentRun"]
    AGENT -->|事件、输入请求、结构化结果| PORT
    PORT -->|公开投影| BUSINESS
    DIRECT --> AGENT
    DIRECT -->|无模型 runTool| CAP["共享能力网关 / 授权与实际执行"]
    AGENT --> EXPERT["内置或外部专家 Agent / ANR、Crash 等"]
    AGENT --> MODEL["Model / Runtime Adapter"]
    AGENT --> CAP
    BUSINESS --> CAP
    CAP --> TOOLS["Jira、Git、Skill Runner、文件与验证工具"]
    API --> STATE["运行状态、事件、审计和产物服务"]
    BUSINESS --> STATE
    AGENT --> STATE
```

三大责任区分别遵循以下约束：

- **GUI/接入层**：显示业务与 Agent 的公开状态，提交用户输入、配置和审批决定；不直接拥有业务相位、审批有效性或 Agent 执行对象。CLI/MCP 是同级适配器，关闭连接不等于撤销已接纳工作。
- **业务层**：内部区分 Jira 领域服务与流程编排。领域服务封装工单、附件、评论、流转等规则；流程编排决定何时调用 Agent、何时需要审批、如何验证和交付。Agent 的 completed 不是工单已解决，模型置信度也不能代替业务验收。
- **Agent 层**：组织一次有范围的智能任务，选择专家、组合上下文、调用模型和申请工具；不拥有外层 Jira 流程、Git/Jira 写入批准或其他业务模块的表。它可以在一个业务流程的多个步骤被反复调用，也可被独立执行入口调用。

业务和 Agent 都通过受控能力接口工作。业务不应为了执行确定性 Jira 读取或既定验证而强制经过模型；Agent 请求脚本、Jira 写入、commit/push 时，仍由宿主或工具服务校验权限、执行并返回回执。外部 MCP Server 可实际执行自己的工具；共享网关负责调用授权，不意味着所有外部工具都在同一个宿主进程执行。

**两级编排不能争夺控制权：**业务负责“为什么做、何时做、何时交付完成”，Agent 负责“如何完成本次智能任务”。优先采用主 Agent 调用专家并收回结果的 manager 模式；只有任务确需转移控制时才使用受控 handoff。不是每一步都需要多 Agent，也不允许专家无限互调。

**当前边界：通用协议已落地，旧业务 DTO 通过兼容层转换。** `AgentExecutionService` 继续把 route/analyze/日志获取提供给 TaskRunner，其 Jira ticket、Gate 与恢复信息保留在宿主兼容层；公开 AgentPort 使用传输/领域无关的版本化请求。持久 AgentRun 委托现有 AgentService/Runtime，Skill 和 Gateway 不另建第二套执行器。全部业务公共协议迁移和通用图引擎仍未完成。源码：[AgentExecutionService](../../packages/app-main/src/agent-service.ts)、[TaskRunner](../../packages/app-main/src/task-runner.ts)。具体补充项见 §8.3。

### 2.2 目标模块与依赖规则

```text
GUI / IPC Adapter       CLI Adapter       MCP Adapter
        |                    |                  |
        +------ Application API / Operation Catalog ------+
                    |                         |
             Workflow Service          Capability Services
                    |                         |
       Durable Engine + Definition + StepRegistry         |
                    |                         |
       Ticket / Log / Source / Planning / Repair / ... ---+
                    |
          Public Ports / Versioned Contracts
                    |
   Jira / Git / Filesystem / Parser / Runtime / Validation Adapters

平台服务：Policy、Interaction、Command Receipt、Effect Journal、
          Activity、Artifact、Durable Event Log、Audit、Resource Lease

可选 Conversation -> 同一 Application API / Query / Event 投影
Host / Composition -> 组装模块与平台适配器，不承载业务规则
```

依赖规则：

1. 业务模块不依赖 Electron、CLI 解析器、JSON-RPC 或 MCP tool DTO。适配器把应用操作映射成传输协议，不能由传输类型定义业务能力。
2. Workflow Engine 只认识执行、依赖、状态和受控恢复，不认识 Jira 字段、日志格式、G1-G4 名字或具体 Agent。
3. 节点不调用“下一个节点”，不写全局 `output`，不手动改 `nodeIndex`，不读写其他模块 DAO/私表。
4. 同步请求和流程依赖使用显式类型化 ports；事件用于公开事实、投影与集成，不用隐式订阅链替代关键业务编排或强一致授权。
5. 短命令/查询可直接进入所属能力服务，不必伪装成长工作流；长流程由 Workflow Service 接纳和协调。
6. SDK Runtime、Agent 策略、Application Skill、Node Skill 和 Workflow Step 是不同概念；不为复用同名“Agent”混合它们的生命周期或权限。

## 3. 状态与事务所有权

| 所有者 | 拥有的状态 | 不拥有的状态 |
| --- | --- | --- |
| Workflow Service / Engine | run、固定版本、节点执行、依赖、等待原因、检查点、资源租约、运行投影 | 业务模块内部数据与模型会话 |
| AgentRun Service（待补充通用契约） | 单次智能任务状态、父子运行关联、候选/输入请求、预算和 Agent 结果 | Jira 工单相位、业务审批、已交付判定和共享能力的授权根 |
| 命令接收方 | command receipt、载荷哈希、接纳决定、结果引用 | 调用方聊天记录、外部系统真实结果 |
| Interaction / Policy | 输入请求、决定权限、revision、绑定摘要、有效期、消费记录 | 会话/UI 状态或任意 Runtime 权限提升 |
| Effect Journal | 发送许可、精确请求、完成结果、未知结果、对账记录 | 宣称不支持幂等键的外部系统 exactly-once |
| Artifact Service | 受控内容、类型/版本、摘要、来源、分类、访问和保留 | 任意本机路径访问许可 |
| 业务模块 | 自己的领域规则、私有存储、公开结果与副作用语义 | 其他模块的存储结构 |
| Conversation | 消息、回合、引用、意图发送记录、公开事实投影 | workflow/task/approval 权威表与执行游标 |

### 3.1 模块内事务，跨模块命令和回执

模块可共用 SQLite，但只能在自己的事务里修改自己拥有的数据。模块内可使用复合外键保证身份归属；跨模块使用不透明引用和公开查询/事件，不要求外键到他方私表，不向他方核心表增加索引。外部引用存在、可访问和未过期由权威服务核验，不能把取消外键理解成放弃校验。

Workflow 接纳 `StartWorkflow` 时，在其一致性边界原子写入命令回执、run、初始状态和自己的事件/outbox；同进程平台实现可参与该事务，但不要求 Conversation 或任意业务能力表加入。提交前不启动 Runtime/外部 I/O，提交后才调度。

Conversation 记录意图与自己的 outbox 后，按固定 commandId 发送；响应丢失查询接收回执，关联投影可以最终一致。关闭会话不能撤销已接纳流程。若产品确需“先准备、确认后启动”，提供 Workflow 自己拥有的 `prepare/start` 命令，而不是让会话预分配任务并参加共享创建事务。

### 3.2 事件与读取模型

权威服务在自身状态变更事务中追加 durable event；投影记录 `eventId`、来源版本和游标，按事件身份幂等。快照和起始游标必须来自一致读取视图。事件按流有序，不假定所有模块共享全局顺序；跨流因果用 `correlationId/causationId/subjectRevision` 表达。

通知可丢失，只提示高水位变化。查询支持按条数/字节上限分页、连续游标补拉和周期核对；游标过期返回明确的重新取快照要求。回放不启动模型、不重新批准、不发送副作用。敏感数据清除/产物到期可留下脱敏引用或 tombstone，但不能把“未读取到”伪装成“未执行”。

## 4. 全入口应用契约

本节是目标契约，以下类型不代表已经导出或注册。现有 `task.*` 等接口在迁移期间保持兼容。

### 4.1 操作目录

```ts
interface OperationDefinition {
  name: string;
  version: number;
  kind: "command" | "query";
  inputSchema: SchemaRef;
  outputSchema: SchemaRef;
  errorSchema: SchemaRef;
  requiredCapabilities: CapabilityRequirement[];
  effects: EffectDeclaration[];
  interactionTypes: InteractionTypeRef[];
  completion: "immediate" | "activity";
}
```

业务模块贡献目录和处理器，Host 显式注册并校验命名冲突、依赖与版本；适配器派生 IPC 白名单、CLI 参数/通用调用与 MCP tools。所有操作包括输出和失败结构都必须有完整 schema，不能以任意 object 兜底。GUI 可以有专用呈现，但必须有通用的 schema 输入/交互/结果呈现覆盖新能力。

区分“已安装静态目录”和“当前 actor 在当前策略/资源下可调用的能力”。有效发现返回 blocked/unsupported 原因；文档中的操作数不是运行能力承诺。配置、维护、host 生命周期与业务执行分命名空间/授权，运行工单不要求通用 configure 权限。

### 4.2 命令接纳和去重

```ts
interface CommandEnvelope {
  commandId: string;
  operation: string;
  schemaVersion: number;
  subjectRef?: string;
  expectedRevision?: number;
  input: unknown;
  correlationId: string;
  causationId?: string;
}

interface CommandReceipt {
  commandId: string;
  payloadHash: string;
  admission: "accepted" | "rejected";
  activityRef?: string;
  interactionRefs?: string[];
  resultRef?: string;
  error?: TypedApplicationError;
}
```

受信适配器单独构造 ActorContext；payload 中自报的 actor、grants、human、confirmed 不参与授权。服务端校验 schema 后按版本化规范化规则计算哈希，绑定 operation、subject、revision 和 input；请求不能自带一个哈希替代服务端计算。

`CommandEnvelope.schemaVersion` 选择该 operation 的 `OperationDefinition.version`，不是 IPC envelope 或 MCP 协议版本；各 SchemaRef 再固定具体数据结构版本。会话 SQL 的 `operation_version` 持久化此选择，不能由适配器隐式改用最新定义。

命令去重键绑定接收方、受信主体/委托和 commandId。相同键/相同规范化内容返回原回执；不同内容拒绝。重复查询/投递仍须有读取原回执的权限；不能通过换入口冒用其他主体的 commandId。授权/并发前置条件由权威方接纳时检查，排队后执行副作用前再检查当前有效授权。

回执接纳不等于业务完成。命令回执保留期必须覆盖所有合法重投窗口；过期后明确拒绝旧键或保留去重 tombstone，不静默当新命令执行。接纳结果未知时只查询或投递同一键，不换键重做未知写。

### 4.3 Interaction

统一持久交互支持资源输入、候选选择、路由确认、方案反馈、业务信息补全、安全批准与人工验收，但保留不同的类型与权限语义。

```ts
interface Interaction {
  id: string;
  subjectRef: string;
  nodeExecutionId?: string;
  revision: number;
  kind: string;
  requestSchema: SchemaRef;
  responseSchema: SchemaRef;
  intentHash: string;
  requiredAuthority: AuthorityRequirement;
  expiresAt?: string;
  state: "pending" | "resolved" | "expired" | "invalidated";
}
// list/get/respond；respond 是带 commandId 和 expectedRevision 的命令。
```

决定必须绑定精确执行身份、输入/产物摘要和有效权限，一次消费；旧 revision、过期和重复响应返回明确结果。计划、diff、commit、remote 或 Jira 写入意图改变时，相应授权失效。`VERIFY` 是合法的人工验收交互，不要求伪装成 approval 表记录；普通输入、选择、反馈也不授予写权限。

GUI 显示表单/对话框；CLI 可 prompt 或提交结构化响应；MCP 返回 interactionRef 和 response schema 后通过响应命令推进，不要求客户端支持某个可选协议扩展。人类专属决定可以保持待办，MCP/CLI 接入本身不是人类在场的证明。外部 Agent 只可在明确授予该类决定权限时自动响应；Workflow 内部只读对话模型没有审批权。

### 4.4 Activity 与 Artifact

所有耗时活动都提供持久 receipt 和 `get/events/cancel`，包括工单同步、查重、索引、Agent Run 和流程执行。状态明确区分 queued/running/waiting/succeeded/failed/cancelled/interrupted/outcome_unknown；结果/错误、等待交互、产物和游标可查询。不是所有活动都必须变成长工作流，但不能以仅内存 map 和 GUI 广播表示失败。

传输取消只结束当前等待/响应；业务取消是有权限的命令，可能停在安全边界，并不撤回已发送写操作。业务终态、交付结果和管理状态分开记录，例如“代码已推送，Jira 回写待处理”；不能把部分成功压成一个无解释的 DONE/FAILED。

ArtifactRef 包含不可变 ID、type/schemaVersion、digest、size、producerExecutionRef、provenanceRefs、classification。提供有界 `list/get/read` 和授权 `import/export`；验证来源、资源所有权、实际路径与 symlink、内容类型和预算。能力之间通过引用与明确数据契约交接，不传任意宿主路径或整个共享 JSON。外部系统不支持幂等/内容寻址时，不能由本地 artifact ID 推导外部写完成。

### 4.5 业务与 Agent 的通信（待补充契约草案）

> 2026-10-30 增量：通用 AgentPort、持久 AgentRun/Interaction、manager、受控 Skill 能力回执及三入口已按 [当前实现契约](../contracts/agent-port-spec.md) 落地；四类 TaskEffects 的 Gate 关联、全部轮次/历史/无 Agent 任务与独立 Jira journal 只读回执已纳入 A06 本地支持范围。下面保留完整目标，不能将其余平台服务/通用图引擎或真实外部验收视为已完成。

**状态：目标，不是当前 IPC、CLI 或 SDK 已实现的通用 API。** “业务随时调用和通信”指能够发送受支持的命令并观察其接收/执行结果，不保证任何后端都能即时插入模型上下文、暂停进程或自动恢复。

建议用一次调用一个 Agent Run 的协作边界，而不是双方直接互调内部对象或共享可变任务状态：

| 协作操作 | 目标语义 | 仍需补充的关键约束 |
| --- | --- | --- |
| `AgentPort.start(request)` | 持久接收并返回 agentRunId/回执，再调度执行 | commandId 去重、输入版本、业务步骤关联、宿主固定的权限与预算；接纳不等于完成 |
| `AgentPort.get(runId)` | 返回当前公开状态、结果/错误、待办与产物引用 | 不读取 Agent/TaskRunner 私有对象，不将模型 thread ID 当业务 run ID |
| `AgentPort.events(runId, cursor)` | 有界补拉状态、工具回执、输入请求与完成事件 | 事件身份、顺序、游标、重连补拉、终态与快照一致；不伪造百分比或输出内部推理全文 |
| `AgentPort.provideInput(reply)` | 回应明确的输入请求，在允许的状态继续执行 | runId/requestId/revision、响应 Schema、期限、一次消费；普通输入不授予写权限 |
| `AgentPort.cancel(command)` | 接收取消请求，执行结算后发布终态 | 幂等、父子运行传播、在途工具 drain 和未知外部写保护；不能撤销已发生效果 |
| 可选 `steer` / `resume` | 仅对能力已证明的后端提供改变后续决策或恢复的操作 | 支持声明与测试、可生效边界、失败结果和权限复核；不能用普通 sendMessage 冒充 |

通用请求至少定义目标、结构化输入或 ArtifactRef、输入 Schema/version、业务 run/step 关联、Agent 选择条件、所选 Profile/定义版本、预算和授权引用。业务适配器把 Jira 数据装配为上下文，不要求通用 Agent 内核依赖 Jira API DTO、G1-G4 名字或 TaskRunner nodeIndex。权限引用必须由宿主验证，模型/GUI 自报的 allowed-tools、confirmed 或 capabilities 不能提升权限。

Agent 结果应有版本化输出 Schema，区分结论/候选、证据引用、置信度及其来源、产物、限制、错误和已确认工具回执。模型 usage 缺失时保持未知；文字总结不能替代工具成功证据。业务层校验结果并决定下一步或结束任务，不能由 Agent 直接把业务状态写成 DONE。

建议的 AgentRun 生命周期为 queued/running/waiting_input/waiting_permission/cancelling 及 completed/failed/cancelled/interrupted；它与业务 TaskPhase、SDK thread 和工具 invocation 是不同状态维度。外部副作用的 outcome_unknown 继续由 Effect Journal/业务对账管理，不因 Agent 已失败或取消而变成“没有发生”。这些状态是待实现设计，不是当前枚举清单。

输入和权限请求通过业务的持久 Interaction 对外呈现。Agent 不直接引用 GUI 对话框，也不靠对话文本绕过审批；权限回复由可信授权路径生成精确执行证明，再交能力服务复核。父子 Agent 和工具调用使用独立身份关联到同一业务步骤；事件回放只重建投影，不再次执行模型或脚本。

```mermaid
sequenceDiagram
    participant B as 业务流程
    participant A as AgentPort / AgentRun
    participant E as 专家 Agent / 模型
    participant T as 受控工具服务
    B->>A: start / commandId + 目标 + 证据引用
    A-->>B: 持久接收回执 / agentRunId
    A->>E: 固定上下文、能力、预算和定义版本
    E-->>A: needs_input / requestId + Schema
    A-->>B: 持久输入请求 / 公开事件
    B->>A: provideInput / requestId + revision
    A->>E: 通过校验的补充输入
    E->>T: 请求声明工具 / 受限参数
    T-->>A: 经过授权校验的执行回执与产物
    A-->>E: 工具结果
    E-->>A: 结构化结果 / 证据 / 限制
    A-->>B: completed / resultRef
    Note over B: 业务验证、审批并决定下一步，不自动等同工单完成
```

**已有基础不能被夸大：**当前 `AgentRuntimeProvider` 的 resume/steer 是可选方法，Codex 适配器声明 `steer: false`，通用等待输入与持久交互还未实现；独立 Skill run 重启后为 interrupted，没有 resume。可复用现有事件、取消、Profile 与 Skill 回执，但不能将它们写成上述通用通信已经交付。源码：[Runtime 契约](../../packages/agent-runtime/src/runtime.ts)、[Codex 能力](../../packages/agent-runtime/src/codex-sdk-runtime.ts)、[Skill 执行服务](../../packages/app-main/src/application-skill-execution.ts)。

## 5. WorkflowDefinition 与节点契约

### 5.1 定义与执行分离

WorkflowDefinition 声明稳定 `definitionId/version`、节点 ID/类型/版本、输入映射、依赖、条件分支、合流、可选阶段、受控迭代、失败/终止/finalizer 策略。分支也有稳定 ID、类型化触发条件、等待/交互声明、允许出口、恢复前置条件、预算和结果/报告要求，不能仅靠异常文本或隐藏 UI 按钮表示；具体约束见 §7.4-7.6。节点类型是可注册能力，节点实例是流程图的一次配置，node execution 是一次实际执行，三者不可混用。

引擎持久化 runId、nodeId、nodeExecutionId、iteration、状态 revision、输入/产物摘要和检查点。引擎生命周期、节点状态、Interaction、Effect outcome 和 Conversation turn 是不同状态机；业务阶段作为流程定义/投影元数据，不向全局 TaskPhase 增加一项来注册新模块。

### 5.2 节点输入、输出和恢复

```ts
interface NodeDefinition {
  type: string;
  version: string;
  inputSchema: SchemaRef;
  outputSchema: SchemaRef;
  configSchema: SchemaRef;
  requiredCapabilities: CapabilityRequirement[];
  effects: EffectDeclaration[];
  retryPolicy: RetryPolicy;
  reusePolicy: ReusePolicy;
  timeout: TimeoutPolicy;
  recoveryPolicy: RecoveryPolicy;
  execute(context: NodeContext, input: unknown): Promise<NodeOutcome>;
}

type NodeOutcome =
  | { kind: "completed"; artifactRefs: ArtifactRef[] }
  | { kind: "waiting"; interactionRef: string }
  | { kind: "failed"; error: TypedApplicationError }
  | { kind: "outcome_unknown"; effectRef: string };
```

`NodeContext` 只提供当前执行必需的 ports、预算、取消、日志和产物服务，不注入所有模块 DAO 的大容器。节点消费公开 artifact/schema，不读其他节点临时对象。等待的恢复处理器消费对应交互结果；恢复协议声明如何查询/关联已有执行，不把恢复默认实现成重新调用 execute。

定义加载时验证无缺失依赖、schema 兼容、合法分支与合流、循环预算、所需能力和恢复实现。运行时再验证真实输入、输出、权限与资源，不能只相信 manifest 声明。

### 5.3 版本、并发与扩展

- 实例固定流程定义、节点实现/契约、配置/输入快照、Skill Activation 和 Runtime capability/policy 版本；设置变化只影响新实例或明确重新准入。
- 新增/重排节点发布新流程版本；旧实例保留可恢复实现，或在受控检查点显式迁移。禁止用新数组位置解释旧 checkpoint。
- 重做产生新的 nodeExecutionId/iteration，并记录因果；不覆盖已完成记录，不借新 attempt 逃避未知外部结果对账。
- 独立读取可并行；共享工作区、分支或工单写入必须取得资源租约。恢复使用执行 generation/fencing 防止旧执行写入新状态；外部系统无 fencing 能力时，失联执行未停妥不得启动冲突的新写。
- 模块 manifest 声明 commands/queries、node types、artifact/interaction schemas、policy requirements、依赖和自身迁移。显式受信注册，不因扫描目录自动执行第三方代码或授予权限。
- Application Skill 和 Node Skill 沿用现有 Trust Grant/Bundle Hash/能力边界；新增节点不能绕过这些约束。

### 5.4 返工、结果失效与合流一致性

返工由流程定义声明允许回到的节点、依赖影响范围和迭代预算，由引擎执行；业务模块只返回结果或返工请求，不负责清理其他节点状态。

1. 新的输入/配置/产物版本产生后，引擎按声明的数据与控制依赖，使受影响后继在当前执行 generation 中的完成条件失效。保留历史 node execution 与产物，不把历史成功记录删除或改写成未执行。
2. 每条依赖边与合流条件绑定具体 nodeExecutionId、产物 ID/digest、契约/配置版本及迭代上下文；不能只检查“同名节点曾成功”。合流可以引用经显式固定的上游快照，但不能混合不兼容的旧方案、新补丁与旧验证回执。
3. 默认不复用失效结果。只有节点声明允许复用，且引擎通过复用校验证明输入、配置、实现/契约版本及相关环境一致、来源可验证时，才关联既有只读产物；涉及时间敏感授权、资源新鲜度或外部写时还需重新核验当前条件，不能仅凭缓存恢复执行许可。
4. 新补丁使绑定旧代码摘要的本地检查/扫描/验收不能继续作为新轮完成依据，相关交互/批准按精确意图失效。在途受影响执行先取消并确认停止或以 fencing 隔离，避免旧结果写入新 generation。
5. 结果失效不撤销既有 commit/push/Jira 事实，也不清除 effect identity/未知屏障。受影响外部效果先对账；新一轮合法写入使用新的执行身份和重新授权，但不能以失效或返工为理由重发上一轮未知写。

## 6. 业务能力模块

模块是领域职责边界，不要求每行一个独立 npm 包；拆包遵循依赖与测试隔离，而不是逐节点机械建包。

| 模块 | 私有职责与 ports | 公开产物 / 输出 | 不拥有 |
| --- | --- | --- | --- |
| Ticket | 工单查询/同步/快照、附件元数据、Jira read port | TicketSnapshot、AttachmentInventory | 日志 I/O、修复流程 |
| Log Acquisition | 受控选择/下载/导入/解包、限额、获取授权；可选 Agent 策略 | LogBundle、AcquisitionReceipt | 日志分析和源码定位 |
| Log Analysis | 格式识别、parser、堆栈/错误与结构化证据 | EvidenceBundle | 附件授权、Git |
| Knowledge / Duplicate | 案例和相似工单检索、归因/反馈 | CandidateSet、CaseRefs | 任务执行游标 |
| Routing / Source | Agent 候选、仓库/源码范围选择、只读索引 | RouteDecision、SourceScope | 写工作区和全局流程 |
| Investigation / Planning | 根因证据、嫌疑点、方案与反馈修订 | Diagnosis、PlanRevision | 批准自身或应用补丁 |
| Workspace / Repair | 隔离副本、范围内补丁应用、冲突与真实 diff | WorkspaceRef、PatchArtifact | commit/push/Jira 决定 |
| Validation | 本地 build/test/lint/scan；远程/设备验证 ports | ValidationReceipt | 无证据宣称通过 |
| Git Delivery | 真实 commit、push、各自对账；分别注册节点 | CommitReceipt、PushReceipt | 上游方案/日志状态 |
| Ticket Update | 评论/附件/字段/transition 计划与执行、对账 | TicketUpdateReceipt | 把 Git 成功等同 Jira 成功 |
| Report / Archive | 从公开事实生成报告、索引、归档、保留 | ReportArtifact、ArchiveRef | 其他模块私表 |
| Conversation | 聊天、回合、引用、意图解释、公开事实投影 | Message、Intent、LinkProjection | 任务、审批、效果的权威状态 |

日志 Agent 的模式应推广：**Agent 选择策略 + typed result + 宿主 capability ports + 真实 receipt**。获取模块包含无日志、超预算、人工选择/授权和失败转人工分支，不将这些细节留给通用引擎理解。确定性解析、文件校验、Git、授权消费与对账不需要交给 LLM。

## 7. 完整流程与异常分支

### 7.1 推荐完整交付模板

| 阶段 | 节点 / 能力 | 输出及后继条件 | 异常与受控分支 |
| --- | --- | --- | --- |
| 0 | 准入、资源与创建 | 固定版本/授权/输入，持久命令回执 | 缺配置、凭证、资源时等待，不隐式提权 |
| 1 | 工单与附件清单 | TicketSnapshot、AttachmentInventory | 来源不可用/过期显式失败或刷新 |
| 2 | 日志获取 | 选择/授权、下载或导入、解包，LogBundle | 无日志/超预算/失败转人工；策略允许时明确无日志继续 |
| 3 | 解析、证据与案例 | EvidenceBundle；案例/查重可并行 | 不支持格式可换 parser；不足则补充证据 |
| 4 | 路由、源码与定位 | RouteDecision、SourceScope、Diagnosis | 选择/改派是 Interaction；缺证据回补 |
| 5 | 方案与 G1 | PlanRevision 与精确范围授权 | 反馈有界迭代；方案改变使旧批准失效 |
| 6 | 隔离修复 | WorkspaceRef、PatchArtifact | 冲突、越界、无真实 diff 不进入交付 |
| 7 | 范围与本地质量检查 | diff/scope、build/test/lint/scan 回执 | 人工/自动一致；失败回到受控修复，不重做外部写 |
| 8 | G2 与 commit | 批准精确 diff，CommitReceipt | 校验改变文件则重算/重验/重批；未知先对账 |
| 9 | G3 与 push | 批准精确 commit/remote，PushReceipt | 失败恢复当前节点，不自动重复 commit |
| 10 | 发布后验收 | 可选 CI/集成/设备检查与人工 VERIFY | 绑定精确 commit/环境；失败开新修复迭代，不假定可撤销远端写 |
| 11 | G4 与工单回写 | 精确回写计划与 TicketUpdateReceipt | Git 已交付但 Jira 失败记录部分成功/待回写 |
| 12 | 结果汇总、报告 finalizer 与归档 | 所有结果出口汇总证据与真实回执，不只从 G4 成功后进入 | 失败/终止/部分成功必有报告任务；未知结果先产出未定快照且不清除证据 |

G1-G4 是此业务模板的授权交互类型，不是引擎必须认识的枚举。阶段 7 的本地质量检查与阶段 10 的发布后验收不可混为一个“验证”；检查回执必须记录代码摘要、配置、命令/环境和适用范围。仅有本地测试不代表设备、远端或人工验收。

### 7.2 模板、人工与自动

支持完整交付、仅分析、修复但不推送等独立模板；分支及“不适用”由流程定义显式声明，不把跳过步骤包装成完成。所有已接纳流程均配置独立结果/报告 finalizer，而非仅将报告放在正常路径末尾；业务结果、报告生成和清理状态分开记录，报告/清理失败不覆盖主结果。

人工与自动运行同一节点图、输入/输出和安全检查，只是 Interaction 的 Decision Resolver 不同。自动 resolver 需要精确范围、能力、期限与预算；缺失输入、低置信度、越界、失效策略或人类专属决定保持待办。接管/中止/恢复不能延续被撤销的自动授权，历史决定也不能变成对话 Runtime 的写权限。

### 7.3 副作用、恢复与部分成功

Effect identity 至少绑定 runId、nodeExecutionId、logicalEffectId 和规范化请求摘要，不能仅用“本轮 commit/push 类型”。同一逻辑动作重试沿用身份，多个同类节点有不同身份。claim 提交先于发送；模块/provider 提供 execute/reconcile，结果未知保持阻塞。外部系统支持幂等键时透传，否则只提供去重与对账，不宣称 exactly-once。

发送后崩溃、授权被接管、响应丢失和对账失败都不得以新 commandId/attempt 再发。可逆本地动作的补偿必须显式声明并保留证据；commit、push、Jira 回写不默认自动回滚。恢复决策区分命令是否接纳、节点是否执行和外部效果是否完成，不能用一条当前 phase 推断三者。

### 7.4 显式业务分支与等待契约

以下是完整交付模板必须声明的分支，不是全局 TaskPhase 枚举或引擎内业务 switch。业务模块提供 namespaced reason code、schema 和证据，引擎按固定版本流程定义选择出口、管理等待与恢复；新增分支不要求其他业务模块理解这个 reason code。

每次进入分支持久化 `branchDefinitionId/branchExecutionId`、run/node execution、触发原因与输入/产物版本、revision、等待原因、interaction/effect 引用、进入时间、允许的 continuation 和结果。公开 Activity 快照/事件携带该记录的引用及权限过滤后的可选动作；入口只能提交定义中已声明的命令，不能自选任意跳转节点或修改游标。

| 分支 ID（模板示例） | 触发条件 | 等待与交互 | 允许的出口 | 约束与证据 |
| --- | --- | --- | --- | --- |
| `logs.unavailable` | 工单无日志、授权拒绝、获取失败、格式不可用或超预算 | `waiting` + 具体原因；附件选择/受控导入/补充材料 Interaction | 补充后重新进入获取/解析；模板与策略允许且有对应决定时，无日志降级分析；放弃则终止 | 区分无附件、无权限、失败、未选择，不能以空 LogBundle 表示下载成功；无日志降级只证明信息不足，不授权直接跳过修复/交付校验 |
| `inputs.required` | 缺仓库、环境、复现步骤、必填 Jira 字段或其他必要输入 | typed response schema、资源范围、期限和当前 revision | 校验并保存新 InputRevision 后继续受影响节点；拒绝/到期按定义继续等待或结束 | 不猜默认值、不读取越权资源；过期/重复响应和迟到响应不能恢复旧 execution；输入改变按 §5.4 失效后继 |
| `plan.revision_required` | 人工反馈、方案不完整、证据变化或 G1 要求修改 | 反馈/修订 Interaction；不是已批准状态 | 返回定位/方案能力生成新 PlanRevision，再审；拒绝继续或迭代预算耗尽则结束 | 保留原方案/反馈，旧 G1 和依赖旧计划的后续决定失效；不能以修改旧 JSON 或通用 retry 代替方案修订 |
| `validation.failed` | 本地质量检查不通过、检查执行异常、远程/设备失败或人工 VERIFY 不通过 | 持久 ValidationReceipt 和失败分类；必要时请求修复选择/证据 | 代码/行为问题回到方案或修复；已证明可安全重放的环境故障可有限重试检查；无法解决则失败/终止 | 绑定检查阶段、精确代码/配置/环境；新补丁不能复用旧通过结果，本地未通过不能进入提交/推送；推送后失败保留真实交付事实 |
| `delivery.partial` | 已完成部分真实效果，但本模板其余目标未完成，如 commit 成功/push 失败、push 成功/Jira 回写失败 | 独立 business outcome `partial`；列出 completed/pending/failed/unknown 结果及待办 | 保留已完成效果，仅恢复未完成且可安全执行的部分；策略允许的显式决定可停止后续并以部分成功结束 | 不回滚或重复已完成 commit/push，不伪装整流程成功；存在未知效果先转对账；终态后不原地 resume，后续补救走引用原回执的关联流程 |
| `effects.reconciliation_required` | 已领取/已发送写请求后超时、断线、崩溃或结果无法证明 | `outcome_unknown`/恢复阻塞；effectRef、原命令和执行身份、请求摘要及对账原因 | 只读对账，按 §7.5 的明确结果推进或继续阻塞 | 不是普通 `failed/retryable`，不重发写请求、不清许可、不换 commandId/attempt；人工核对也须证据与权限，不以 confirmed 布尔值解锁 |

分支可以嵌套或迭代，但必须固定来源执行和预算，不能无界自动追问、重做方案或重跑验证。日志获取等有副作用的节点进入“获取失败”前也必须判定效果是否已知；不能把含未知写的错误先归类为普通缺输入或可重试失败。

等待不等于用户暂停，也不等于失败或完成。取消/超时有各自显式出口：安全停妥后记录终止；存在在途/未知写时保留控制请求和对账屏障。未知分支类型或没有合法出口时明确失败/阻塞，不自动向主路径推进。分支事实变更时追加持久事件和 revision，重启后可从任何入口补查并回应同一交互。

```text
任意业务节点
  +-- 缺日志/缺输入 --> 持久待办 --> 校验新输入 --> 受影响节点重新准入
  |                     +-----> 获准无日志降级 / 失败 / 安全终止
  +-- 方案需修订 ----> 新方案与依赖失效 --> 重新审阅
  +-- 验证失败 ------> 分类 --> 有界修复 / 安全检查重试 / 失败
  +-- 部分成功 ------> 仅处理未完成部分 / 显式以 partial 结束
  +-- 外部写未知 ----> 对账专用分支 --> 已完成 / 已知未生效 / 仍未知

成功 / 失败 / 安全终止 / 部分成功结束 --> 持久结果 + 报告 finalizer
仍在等待 / 对账中 ------------------> 可读取阶段报告，不伪装最终成功
```

### 7.5 验证失败分类与未知写对账

验证结果必须区分：代码/行为不符合要求、环境/执行故障、明确取消、外部效果未知和证据不足。命令非零退出不自动意味着环境故障，超时也不证明进程已停止或外部写未发生；节点需提供结构化分类和执行/日志引用，无法证明时保守阻塞。

普通检查重试仅适用于节点声明允许重试、相同输入/代码/配置版本、原执行已停止或隔离、所有相关效果已知可重放、当前权限/资源租约有效且未超预算的情况。代码问题或人工验收拒绝走修订/返工分支，不靠反复执行检查“刷到通过”。新一轮修复按 §5.4 失效后继；推送后失败不抹除旧 push receipt，也不假定能撤回已交付代码。

未知写始终由所属能力模块/provider 的 reconcile port 只读核验原 effect identity，不由入口、会话或引擎猜测外部业务结果：

| 对账结论 | 必需依据 | 状态与下一步 | 不能做 |
| --- | --- | --- | --- |
| 确认原操作完成 | 与原操作键、精确请求/目标对应的可信回执或等价因果证据 | 保存原 effect 的完成结果/证据，按原执行检查点继续，不再发送该写 | 仅凭工单状态相似、branch 存在或文本“成功”认定本次完成 |
| 确认原操作未生效 | 权威来源可证明未执行/未生效，并确认没有仍在运行的原写 | 保存已知未生效结果；按模块专用恢复契约和重新授权决定失败或新的补救动作 | 把查询无结果/404/超时当证明，或直接退回 pending/通用 retry；旧发送记录不删除 |
| 仍未知/证据冲突/对账不可用 | 保存查询结果、来源、时间和缺口 | 保持未知与阻塞，可有限重试只读对账或升级人工核对，提供阶段报告 | 自动重发写、新建 attempt 绕过、以重新批准/终止/换入口清除屏障 |

查命令接纳回执与查外部效果是两层：同 commandId 重投只能让接收方返回原接纳结果，不能解除 effect unknown。专用补救动作也不得掩盖旧未知结果；在证据不足时没有安全写出口，必须持续保留未决事实。

### 7.6 失败、终止与部分成功报告

报告是所有已接纳运行的结果契约，不只是成功路径的最后一步。运行失败、确认安全终止、按策略以部分成功结束时，所属服务在保存结果的同一一致性边界内持久化报告义务/调度记录，随后由 Report / Archive 模块生成产物；宿主重启继续履行该义务。接纳前拒绝的命令返回持久拒绝回执，不伪造一个运行或运行报告。

报告至少包含：

- run/definition/node execution/迭代版本、输入和代码摘要、业务目标及授权范围。
- 实际退出原因、触发分支、最近检查点，以及已经完成、明确失败、未执行、不适用和未知的步骤/效果；这些类别不能混写。
- 已生成的方案/补丁、ValidationReceipt、commit/push/Jira 回执和来源证据；缺日志/无日志继续/证据不足要明确披露，不伪造成功或引用。
- 待补充输入、未决 Interaction、未知 effect、下一步合法动作及所需权限；已经终态的运行只列关联补救入口，不提供原地恢复承诺。
- 取消请求与实际停止结果、保留工作区/分支/日志位置的受控引用、自动策略与决定记录、报告生成和清理状态。

报告内容按精确 outcomeRevision 固定来源快照。使用 runId、outcomeRevision 和报告契约版本去重；新事实产生新版不可变报告并关联旧版，不覆盖旧证据。等待输入或未知结果期间可生成标注“阶段性/结果未定”的快照，但不得当作最终完成证明；对账后再发布对应结果版本。

业务结果、report pending/ready/failed 和清理状态分别查询。报告生成失败保留可恢复义务与错误，不覆盖主失败/部分成功，也不让入口静默显示“全部完成”；GUI/CLI/MCP 都可读取相同结果摘要、产物引用与未决项。清理必须在证据/保留策略允许后进行，未知效果未解前不能销毁对账材料。

## 8. 迁移边界与文档职责

### 8.1 兼容迁移原则

1. 先定义应用目录、命令回执、Interaction/Artifact/Activity 与节点公开契约；用兼容适配器包装现有业务能力，不新增第二套 Agent/日志/修复执行器。
2. Host 生命周期和服务装配从 `registerIpcHandlers` 分离，desktop/headless 注入平台适配器；保持现有 owner 锁、grants、Vault 和关闭 drain 规则。
3. 逐模块提取业务规则与状态，流程定义组合它们；旧任务固定旧执行实现，新任务显式选新定义。一个 run 不允许旧 runner 与新 engine 同时推进。
4. 旧 taskId/attempt/approvalId 由兼容层映射到公开执行/交互引用，尤其覆盖 VERIFY；不通过会话直接写旧 approval/task 表。
5. 会话只在应用协议就绪后委托；无工具 ask/DSH/新 Runtime 仍各自通过真实 capability 准入，不以设计更新宣称已支持。

### 8.2 文档所有权

- 本文：全流程、依赖方向、运行一致性、模块与跨入口契约目标。
- 产品主设计：产品范围与已有设计/实现基线；旧固定节点/相位是兼容说明，不再作为新增模块方式。
- Conversation：会话自身数据、回合、上下文、引用、Runtime 与呈现；不定义任务私表、统一命令权威或第二审批系统。
- Agent 路由：单个分析能力内部的专家协作/仲裁/受控 handoff；不是整个任务的第二工作流引擎。
- IPC/外部 API：现有通道及目标应用契约的传输映射；新增操作实现并注册之前明确标为目标，不添加虚假的可运行命令。
- 项目功能流程：当前用户从启动、配置到任务/Skill 执行、取消与结果读取的操作顺序；不另建完成状态清单。
- 统一 Application Skills：已实现的 Skill 包、Profile、运行时、回执、权限与产物契约；不替代全平台的目标 Activity/Artifact 设计。

### 8.3 三层协作需要补充的内容

本节是架构差距与验收条件，不是第二份完成统计。`ARCH-A*` 是本文定位 ID，不是已创建的 GitHub Issue；实施跟踪已登记在[实现 TODO §6](../planning/implementation-todo.md#6-gui业务agent-架构审查补充2026-10-29)，后续按[Issue 约定](../agents/issue-tracker.md)关联，不因文档已补充而勾选实现完成。

| ID / 优先级 | 当前依据与状态 | 需要补充的内容 | 验收条件 |
| --- | --- | --- | --- |
| ARCH-A01 / 优先 | **本机契约完成**：通用 AgentPort 与 Jira 兼容适配器接通，旧 DTO/门禁/恢复保留在宿主私有层 | 定义通用 AgentPort；业务内分离 Jira 领域操作与流程编排，使用适配器转换旧 DTO，保持已有行为 | 不依赖 Electron/Jira DTO 的 Agent 契约测试可运行；替换 Agent 后端不修改 Jira 规则，旧任务回归不退化 |
| ARCH-A02 / 优先 | **本机契约完成**：AgentRunService 持久运行、命令去重与输入/定义/Profile 绑定，不用 SDK thread 充当业务 run | 版本化 AgentRequest/AgentResult、独立 agentRunId、命令回执、输入/定义/Profile 绑定及 query/events | 同一业务步骤可多次调用不同 Agent；重复命令不重复执行，重连/崩溃不丢失接收和终态事实 |
| ARCH-A03 / 优先 | **本机契约完成**：持久输入/权限待办、Schema/revision/期限/一次消费与人类证明复核；不支持的 resume/steer 拒绝 | AgentRun 状态、needs_input/needs_permission、持久 Interaction、provideInput 及支持度感知的取消/steer/resume | 重复、过期、旧 revision 回复拒绝；普通输入不授予权限；不支持的 steer/resume 明确拒绝，不能假成功 |
| ARCH-A04 / 后续 | **本机契约完成**：独立 workflow-manager 提供 all/settled、父子身份/预算、并发/排他与取消；legacy analyze 仍串行 | 主 Agent/专家的职责、独立父子 run、上下文/结果映射、继承预算、最大深度/并发、父取消传播与部分失败策略 | ANR/Crash 专家可受控并行或顺序执行；无循环失控、越权或预算升级，单个专家失败有确定处理结果 |
| ARCH-A05 / 后续 | **本机契约完成**：纯数据 Definition、宿主 Adapter 与 Skill 分离；generic adapter 需显式 Profile，只读 gateway-only；未支持的外部后端拒绝 | 分离 AgentDefinition、外部 Agent Runtime Adapter 和 Skill Package；定义导入校验、版本、协议/能力声明及执行信任边界 | 非法定义和不支持后端可解释拒绝；外部执行代码不因导入即获得宿主权限；可独立替换后端并验证取消/事件能力 |
| ARCH-A06 / 优先 | **本地支持范围已实现并验证**：公共能力/回执、Skill 链与未知写屏障；四类 TaskEffects 的精确 consumed Gate 关联，全部轮次/历史/无 Agent 任务与独立 Jira journal 只读查询；历史证明不伪造 | 把模型“请求调用”和能力“批准并执行”固定为共同协议，保留原执行器/Gate/账本权威；真实账号/平台证据归 A08 | Skill manifest、模型文本和子 Agent 不能提升权限；Jira/Git 写前重新核验精确授权，未知写不自动重发 |
| ARCH-A07 / 后续 | **本机契约完成**：独立 AgentRun 事件/游标、产物权限/到期/脱敏及三入口查询；不转移 Task/Skill/SDK 状态权威 | 明确业务、Agent、工具、SDK 会话各自状态所有权；持久事件/游标、ArtifactRef、结果保留及脱敏 | GUI/CLI/MCP 观察同一运行的状态与结果一致；事件重放不触发执行，不泄露凭证、任意路径或模型内部推理 |
| ARCH-A08 / 全程 | **部分验收**：本机契约/进程/编译 Electron/CLI/MCP 已覆盖；真实模型/Jira/容器、目标平台与发布证据未补齐 | 增加业务-通用 AgentPort、父子执行、等待输入/审批、取消竞争、重启/未知写和后端替换的契约矩阵 | 从工单证据到 ANR 专家/Skill/结果/业务决定的同一场景跨入口验证；fixture、真实 SDK/账号、平台与发布证据分开记录 |

建议先固定 ARCH-A01-A03 的协作协议，并保持 ARCH-A06 的执行安全边界；以兼容适配器逐步迁移现有 TaskRunner/AgentService，再完善父子协作与外部适配。不是先替换整个持久引擎，也不是先拆微服务。完成标准是职责和测试边界稳定，而非目录或服务数量增加。

现有代码依据：[AgentExecutionInput/Service](../../packages/app-main/src/agent-service.ts)、[TaskRunner](../../packages/app-main/src/task-runner.ts)、[AgentDescriptor](../../packages/agent-runtime/src/types.ts)、[Runtime 能力](../../packages/agent-runtime/src/runtime.ts)、[Skill Runner](../../packages/app-main/src/application-skill-tool-runner.ts)。当前增量的命令和证据见[修复验收](../quality/agent-architecture-repair-validation.md)，不把本机契约认定为外部账号/目标平台/发布验收。

## 9. 架构验收

| 变更 / 场景 | 允许变更范围 | 必须证明 |
| --- | --- | --- |
| 替换日志 parser | Log Analysis 实现和注册，保持公开契约 | 获取、源码、修复和三入口不改 |
| 新增安全扫描 | 新模块/节点注册、新流程定义 | 旧节点代码不变；三入口通用呈现可处理 |
| 替换 Jira/Git/Runtime | 对应 adapter 与能力配置 | 契约与恢复测试通过，不兼容能力明确拒绝 |
| 新增/重排流程步骤 | 新版定义及兼容计划 | 旧 run 固定版本，不以新 nodeIndex 解释旧检查点 |
| 新扫描要求返工 | 引擎依赖失效与节点复用策略 | 新补丁不能复用旧验证或混合迭代合流；模块不清理他方状态，历史效果不被重发 |
| 无日志/获取失败/无权限 | `logs.unavailable` 的不同原因和合法出口 | 能补充/受控导入；只有获准才无日志降级，报告披露缺口，不假装获取成功 |
| 缺输入与方案修订 | 版本化 Interaction / InputRevision / PlanRevision | 三入口可回应，旧响应/旧批准拒绝；受影响后继失效，预算耗尽有明确出口 |
| 本地/发布后验证失败 | 分类后的修订、检查重试或失败分支 | 新补丁重验；前置检查失败不推送；发布后失败保留已交付事实 |
| 部分成功 | 每项交付结果与未完成待办 | 只恢复未完成安全部分，不重复已成功效果；结束仍为 partial，不标全部成功 |
| 未知写与对账故障 | 原 effect 的独立对账分支 | 完成/未生效/仍未知分开；断线、重启、重新批准和新 attempt 都不能触发普通写重试 |
| 失败/终止/报告生成失败 | 持久结果与独立报告义务 | 所有已接纳运行有可恢复报告；主结果不被覆盖，阶段报告不伪装终态成功 |
| 全流程及换入口 | 同一业务命令/交互与授权条件 | GUI、CLI、MCP 的成功、失败、待办、取消、产物与恢复等价 |
| 两客户端竞争决定 | 同一 Interaction revision | 一次消费，旧 revision 明确拒绝，审计可追溯 |
| 接纳/发送各崩溃点 | 命令回执、检查点、effect journal | 相同键可查，未知外部结果不重发，失联执行不重叠 |
| 删除/归档会话或工单缓存 | 所属模块生命周期 | 不因跨模块 FK 阻塞，也不撤销在途流程；保留受控快照/引用 |
| 导入与依赖边界检查 | 模块公开 contracts/ports | 禁跨模块私表/DAO、业务层 Electron/MCP DTO 依赖 |

测试按契约、模块、引擎故障注入、三入口同场景和真实服务分层。文档/SQL/类型检查不能替代实现、GUI、真实模型/Jira/Git、设备或安装签名验收。当前本文描述的引擎、契约和模块提取仍未交付；验收证据逐项记录，不能以文档状态替代运行事实。
