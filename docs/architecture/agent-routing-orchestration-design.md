# Agent 路由与多智能体编排 — 详细设计方案

> 主设计文档《Jira 故障自愈 Agent 客户端》§10「Agent 路由与多智能体设计」的展开方案。目标：① 完整支持已内置的 7 个 Agent（Crash / ANR / Memory / Network / Perf / Business / General）；② 以**稳定接口 + 注册表 + 三种扩展方式**保证后续可无限新增 Agent；③ 参考主流多智能体设计（LangGraph / OpenAI Swarm / CrewAI / AutoGen / Microsoft 多智能体模式）形成适合「故障诊断 + 人在环上」场景的编排范式。
>
> 版本：v1.0（设计基线）　状态：部分实现；案例库、完整编排与逐嫌疑点引用仍为 planned
>
> 实现校准：当前 `AgentResult` 已包含报告级 `evidenceRefs`，`Hypothesis` 包含逐假设引用；`Suspect` 当前仅有 `evidence: string`，没有 `evidenceRefs`。本文其余更完整的上下文、案例库 RAG、仲裁和恢复能力属于目标设计，不能据此推断已落地。
>
> **平台边界（2026-10-28）**：[Workflow 全流程平台架构](workflow-platform-architecture.md)定义外层持久流程与 GUI/CLI/MCP 应用契约。本文 Supervisor/Orchestrator 只组织定位/诊断能力内部的专家协作，作为一个节点或受控子流程返回类型化结果；不再拥有外层任务相位、执行游标、批准或 Git/Jira 写入。Conversation 是可选入口，不是 Supervisor 或外层引擎。新模块不能通过扩展本文黑板/全局 switch 修改其他业务模块。
>
> **业务-Agent 协作补充（2026-10-29）**：采用 GUI/业务/Agent 三大职责与共享能力边界，详见[平台 §2.1](workflow-platform-architecture.md#21-三大职责与横切能力目标)。通用 AgentPort/AgentRun、持久输入请求及父子运行是**待补充目标**，不是当前全部具备的接口；草案和差距分别见平台 §4.5、§8.3，本文 §19 补充 Agent 扩展对象的区别。

---

## 目录

1. [目标与非目标](#1-目标与非目标)
2. [主流多智能体方案调研与选型](#2-主流多智能体方案调研与选型)
3. [总体架构](#3-总体架构)
4. [Agent 统一接口与扩展机制](#4-agent-统一接口与扩展机制)
5. [路由设计（Router）](#5-路由设计router)
6. [多智能体协作编排](#6-多智能体协作编排)
7. [上下文与记忆](#7-上下文与记忆)
8. [编排状态机](#8-编排状态机分析阶段细化)
9. [安全与约束](#9-安全与约束)
10. [可观测与审计](#10-可观测与审计)
11. [目录结构](#11-目录结构)
12. [节点细节描述](#12-节点细节描述)
13. [与主流框架映射对照](#13-与主流框架映射对照)
14. [实施里程碑](#14-实施里程碑)

---

## 1. 目标与非目标

### 1.1 目标

| 编号 | 目标             | 说明                                                                                         |
| ---- | ---------------- | -------------------------------------------------------------------------------------------- |
| G1   | 覆盖内置 7 Agent | Crash / ANR / Memory / Network / Perf / Business / General 全部接入统一运行时                |
| G2   | 无限扩展         | 稳定 SPI（服务提供接口）+ 注册表 + 三种扩展方式（内置 / 插件 / 声明式），新增 Agent 不改内核 |
| G3   | 路由准确可解释   | 两级路由（规则 + LLM），决策带证据与理由，可人工改派                                         |
| G4   | 多模式协作       | Pipeline / 并行仲裁 / Handoff 移交 / 迭代回环 四种编排模式                                   |
| G5   | 人在环上         | 方案门禁 G1 沿用；路由改派、仲裁结果均人工可见可干预                                         |
| G6   | 可审计可溯源     | 每个结论带 agentId + 证据引用；全事件入审计                                                  |
| G7   | 记忆进化         | 案例库 RAG + 路由偏好记忆，越用越准                                                          |

### 1.2 非目标

- 不实现通用 Agent 框架（不重复造 LangGraph 全部能力，只取本场景需要的子集）。
- 不自研/不自训 LLM，全部经 LLM Client 调外部模型（本地 CLI 调起 / 打包 SDK 配 key / 网关，见主设计 §10.4）。
- 不提供跨进程、跨机器的 Agent 互操作（A2A 仅预留接口，见 §2）。

---

## 2. 主流多智能体方案调研与选型

### 2.1 主流编排模式

| 模式                 | 描述                                      | 代表框架 / 出处                              | 本设计采用                         |
| -------------------- | ----------------------------------------- | -------------------------------------------- | ---------------------------------- |
| Supervisor（监督者） | 中心监督者分发任务给专家 Agent 并汇总结果 | Microsoft 多智能体模式、LangGraph supervisor | **采用（主编排模式）**             |
| Orchestrator-Worker  | 编排器拆解任务、Worker 执行、结果聚合     | Microsoft 模式、CrewAI sequential            | **采用（Pipeline 节点）**          |
| Handoff（交接）      | Agent 之间转移控制权与上下文（routines）  | OpenAI Swarm                                 | **采用（跨域根因移交）**           |
| Group Chat / 辩论    | 多 Agent 自由对话或辩论收敛共识           | AutoGen、LangGraph                           | 仅仲裁环节有限使用                 |
| Hierarchical（层级） | 规划者 → 执行者分层                       | CrewAI hierarchical、AWS Bedrock             | 不采用（诊断流程固定，无需规划层） |
| Parallel + Voting    | 并行多专家 + 投票/仲裁                    | LangGraph、AWS Bedrock collaboration         | **采用（低置信分类时）**           |
| A2A / MCP 互操作     | 跨系统 Agent 协议互通                     | Google A2A、MCP Agent Registry               | 预留接口（插件可声明外部委托）     |

参考：[Microsoft Learn 多智能体架构模式](https://learn.microsoft.com/zh-cn/agents/architecture/multi-agent-patterns)、[LangGraph Multi-Agent Patterns](https://github.com/SpillwaveSolutions/mastering-langgraph-agent-skill/blob/main/references/multi-agent-patterns.md)、[Multi-Agent Orchestration 设计指南](https://github.com/ombharatiya/ai-system-design-guide/blob/main/07-agentic-systems/04-multi-agent-orchestration.md)、[Orchestration Patterns Quick Reference](https://github.com/prefrontal-systems/cortexgraph/blob/ac1e1d1e2a05547c05ff87a5f6656c0a4f777973/orchestration-patterns-quick-reference.md#1)。

### 2.2 框架对照与借鉴点

| 框架         | 核心抽象                              | 借鉴                                     | 未整体采用的原因                                |
| ------------ | ------------------------------------- | ---------------------------------------- | ----------------------------------------------- |
| LangGraph    | StateGraph 节点/边 + checkpointer     | **状态持久化、断点恢复、HITL interrupt** | 通用图框架过重；本场景 DAG 固定，只需轻量状态机 |
| OpenAI Swarm | Agent + handoff + routines，无状态    | **handoff 语义：轻量交接、上下文随行**   | 完全无状态不满足审计与断点续跑                  |
| CrewAI       | Crew + role + process                 | **角色化 Agent 清单（manifest 化）**     | 对话式工作流，工程可控性与确定性弱              |
| AutoGen      | ConversableAgent + GroupChat          | 群聊辩论（仲裁环节借鉴）                 | 自由对话难以审计、成本高                        |
| AWS Bedrock  | supervisor + specialist collaboration | 专家分工与协作信号                       | 云平台绑定，不适合本地客户端                    |
| MCP + A2A    | Agent 即服务、工具即协议              | Agent 插件可声明对外委托（预留）         | 生态早期，先留 SPI 不实现                       |

### 2.3 选型结论

> **「监督者 + 专家池 + Handoff + 仲裁」组合范式**，自研轻量运行时（AgentRuntime），采纳四件事：LangGraph 的**状态持久化与人工中断**、Swarm 的 **handoff**、CrewAI 的 **manifest 化角色清单**、Bedrock 的 **专家分工**。理由：故障诊断是「确定性强流程 + 局部需要多专家并行」的场景，需要全程审计、断点续跑、人在环上，通用框架的对话式自由度和重依赖反而增加不可控性。

---

## 3. 总体架构

```mermaid
flowchart TB
    subgraph EXT["外部"]
        X1["Pipeline 主流程<br/>（N6/N7/N8 节点调用）"]
        X2["Gate 门禁 / UI 人工改派"]
        X3["MCPBridge / Source Index / Log Analyzer"]
    end

    subgraph AR["Agent 子系统（AgentRuntime）"]
        R1["AgentRegistry<br/>注册表 / 发现 / 生命周期"]
        R2["Router<br/>L1 规则引擎 + L2 LLM 分类"]
        R3["Orchestrator<br/>Supervisor：DAG 编排 / 门禁衔接"]
        R4["HandoffController<br/>交接协议与合法性校验"]
        R5["Arbitrator<br/>并行结果仲裁"]
        R6["Blackboard<br/>共享黑板（分区读写）"]
        R7["ContextManager<br/>上下文装配 / token 预算"]
        R8["Memory<br/>案例库 RAG / 路由偏好"]
        R9["AgentBus<br/>事件流（审计 + 指标）"]
    end

    subgraph POOL["Agent 专家池"]
        A1["CrashAgent"]
        A2["ANRAgent"]
        A3["MemoryAgent"]
        A4["NetworkAgent"]
        A5["PerfAgent"]
        A6["BusinessAgent"]
        A7["GeneralAgent"]
        A8["…插件/声明式 Agent（未来）"]
    end

    X1 --> R3
    X2 -. 改派/门禁 .-> R3
    X3 --> R7
    R1 --> R2
    R2 --> R3
    R3 --> R4
    R3 --> R5
    R3 --> R6
    R7 --> R6
    R8 --> R2
    R8 --> R7
    R1 --> POOL
    R3 --> POOL
    R9 -. 全事件 .-> X2
```

| 模块              | 职责                                                            | 关键约束                             |
| ----------------- | --------------------------------------------------------------- | ------------------------------------ |
| AgentRegistry     | Agent 注册/发现/生命周期钩子；三种扩展方式的统一入口            | 内核只依赖 SPI，不认识任何具体 Agent |
| Router            | L1 规则打分 + L2 LLM 分类融合，产出 RouteDecision               | 输出必须可解释、可改派               |
| Orchestrator      | 分析能力内部按 RouteDecision 组织专家协作（顺序/并行/移交/回环） | 外层引擎拥有执行身份、等待与恢复；无第二任务权威 |
| HandoffController | 校验交接合法性（accepts/emits 声明）、传递黑板引用              | 交接不改任务状态，只换执行者         |
| Arbitrator        | 并行结果仲裁：择优/融合，落选存档                               | 仲裁标准显式化（§6.3）               |
| Blackboard        | 单次分析能力内部的 evidence/suspects/hypotheses/plan/decision 工作内存 | 不作跨业务模块共享 output；边界只输出公开产物 |
| ContextManager    | 证据裁剪、上下文装配、token 预算分配                            | 证据快照不可变                       |
| Memory            | 案例库向量检索 + 路由偏好记忆                                   | 只增不改，可清理                     |
| AgentBus          | 事件流：route/agent/handoff/arbitration 全事件                  | 单向发布，订阅方审计与 UI            |

---

## 4. Agent 统一接口与扩展机制

### 4.1 核心接口（SPI，内核与 Agent 之间的唯一契约）

```ts
// ---------- 上下文（不可变快照 + 黑板引用） ----------
interface AgentContext {
  taskId: string;
  ticket: Ticket; // 工单（§5 数据模型）
  evidence: EvidenceBundle; // LogAnalyzer 结构化结论（不可变）
  blackboard: BlackboardRef; // 黑板：只写自己的分区
  sourceIndex: SourceIndexHandle; // 源码索引只读句柄
  project: ProjectConfig; // 项目配置（commit 模板等）
  history: ReviewNote[]; // 人工驳回意见等历史
  budget: TokenBudget; // 剩余 token 预算
  tools: ToolboxRead; // 只读工具面（MCP/源码/日志）
}

// ---------- 产出（统一返回结构，强制证据溯源） ----------
interface AgentResult {
  agentId: string;
  hypotheses: Hypothesis[]; // 根因假设（证据链 + 置信度）
  suspects: Suspect[]; // 源码嫌疑点（§11 定位）
  planDraft?: FixPlanDraft; // 修复方案草稿（可选）
  handoffRequest?: HandoffRequest; // 请求移交控制权（可选）
  confidence: number; // 0~1
  evidenceRefs: EvidenceRef[]; // 报告级证据引用聚合（必填）
}

interface HandoffRequest {
  toAgentId: string;
  reason: string;
  payload: JsonValue; // 交接载荷：已发现证据的摘要
}

// ---------- Agent 元数据（注册清单 Manifest） ----------
interface AgentDescriptor {
  id: string; // 全局唯一：crash / anr / memory / network / perf / business / general / 自定义
  name: string;
  version: string; // 语义化版本
  category: string[]; // 故障域分类（多值）
  description: string; // 供 Router L2 与 UI 展示
  match: MatchRule; // L1 规则路由条件
  tools: ToolPolicy; // allow / deny / requiresApproval
  model: { temperature?: number; maxTokens?: number; provider?: string };
  parallelizable: boolean; // 是否允许并行执行
  handoff: { accepts: string[]; emits: string[] }; // 交接能力声明
  manifestVersion: number; // 清单 schema 版本（当前 1）
}

// ---------- Agent 实现接口 ----------
interface Agent {
  readonly descriptor: AgentDescriptor;
  activate?(runtime: AgentRuntimeContext): Promise<void>; // 注册后加载资源
  analyze(ctx: AgentContext): Promise<AgentResult>; // 核心：一次分析任务
  deactivate?(): Promise<void>; // 卸载/停用清理
}

// ---------- L1 规则 DSL（声明式，无代码） ----------
type MatchRule = { allOf?: RuleClause[]; anyOf?: RuleClause[] };
type RuleClause =
  | { field: "exceptionType"; in: string[] }
  | { field: "keyword"; in: string[] } // 日志关键字
  | { field: "errorCode"; in: string[] } // 错误码
  | { field: "stackPattern"; in: string[] } // 堆栈模式，支持 * 通配
  | { field: "source"; in: string[] }; // logcat / tombstone / xlog / crashlytics
```

```ts
// ---------- 注册表 API（内核唯一入口） ----------
interface AgentRegistry {
  register(agent: Agent): void; // 内置 / 插件注册
  unregister(agentId: string): void;
  get(agentId: string): Agent | undefined;
  list(filter?: { category?; enabled? }): AgentDescriptor[];
  resolve(ids: string[]): Agent[]; // id 数组解析（缺省抛错）
  match(evidence: EvidenceBundle): MatchScore[]; // L1 打分：descriptor.match 评估
  onRegister(cb: (d: AgentDescriptor) => void): Unsubscribe; // 热加载通知
}

interface MatchScore {
  agentId: string;
  score: number; // 命中子句加权得分
  hits: string[]; // 命中的具体子句（可解释）
}
```

### 4.2 三种扩展方式（新增 Agent 不改内核）

| 方式       | 载体                                                                     | 适用场景                               | 能力边界                                          |
| ---------- | ------------------------------------------------------------------------ | -------------------------------------- | ------------------------------------------------- |
| A 内置实现 | src/agents/builtin/ 下 TS 类，编译期注册                                 | 官方 7 个 Agent 及后续官方 Agent       | 完整：任意代码 + 全量只读工具                     |
| B 代码插件 | ~/.mx-jira-agent/agents/<id>/（manifest.json + index.js）运行时 ESM 加载 | 团队定制、领域专家贡献                 | 完整：任意代码，但需权限声明 + 默认禁用           |
| C 声明式   | 纯 JSON manifest + prompt 文件，无代码                                   | 快速新增「某个错误域的提示词型 Agent」 | 受限：仅 prompt + 规则 + 工具集组合，无自定义逻辑 |

三者共用同一 SPI：加载器把 B/C 统一适配为 Agent 接口后注册，**内核无法区分来源**。

声明式 Agent 示例（manifest）：

```json
{
  "agentManifest": 1,
  "id": "battery",
  "name": "耗电分析 Agent",
  "version": "1.0.0",
  "category": ["perf", "power"],
  "description": "分析功耗异常：唤醒锁、后台任务、传感器持锁、dumpsys batterystats",
  "match": {
    "anyOf": [
      { "field": "keyword", "in": ["wakelock", "wake_lock", "BatteryStats", "batterystats"] }
    ]
  },
  "tools": { "allow": ["source.locate", "source.readFile", "logs.query"] },
  "parallelizable": true,
  "handoff": { "accepts": ["network"], "emits": [] },
  "prompt": "battery-system.md",
  "model": { "temperature": 0.1 }
}
```

### 4.3 新增一个 Agent 的完整流程（示例：BatteryAgent）

```mermaid
flowchart TD
    S1["① 编写 manifest：id / category / match 规则 / 工具集 / handoff 声明"] --> S2["② 编写主体：内置 TS 类 / 插件 index.js / 纯 prompt 文件"]
    S2 --> S3["③ 放置：builtin 目录 / 插件目录 / agents 清单目录"]
    S3 --> S4["④ 注册表加载：校验 manifest schema → 适配为 Agent 接口 → 注册"]
    S4 --> S5["⑤ 冒烟自检：用样例证据跑一次 analyze，校验 AgentResult schema"]
    S5 --> S6["⑥ 生效：Router L1 参与打分、L2 目录可见、UI 工具浏览可见；默认 inspect（工具逐个启用）"]
```

- 全程**不修改** Router / Orchestrator / Blackboard 任何内核代码。
- 失败隔离：某插件加载失败 → 该 Agent 单独 FAILED 并标注错误，不影响其余 Agent（与 MCP 服务器同策略）。

---

## 5. 路由设计（Router）

### 5.1 两级路由

| 级  | 引擎           | 输入                                                 | 特点                                            |
| --- | -------------- | ---------------------------------------------------- | ----------------------------------------------- |
| L1  | 确定性规则引擎 | EvidenceBundle（结构化字段）+ 全部 descriptor.match  | 毫秒级、可解释、零成本；命中即给出理由          |
| L2  | LLM 分类器     | Agent 目录（id+name+description+category）+ 证据摘要 | 语义兜底；严格 JSON Schema 输出；支持低置信并行 |

### 5.2 路由决策流程

```mermaid
flowchart TD
    A["EvidenceBundle（日志结构化结论）"] --> B["L1 规则引擎<br/>逐 Agent 评估 MatchRule 打分"]
    B --> C{"L1 唯一强命中?<br/>（得分差 ≥ 阈值）"}
    C -->|是| D["直接路由（高置信）"]
    C -->|否| E["L2 LLM 分类器<br/>输入：Agent 目录 + 证据摘要 + 历史偏好"]
    E --> F["严格 JSON 输出<br/>{primary, parallel, confidence, reason}"]
    F --> G{"置信度 ≥ 阈值?"}
    G -->|是| H["主 Agent + 可选并行 Agent"]
    G -->|否| I["低置信：并行 2~3 个候选 Agent + 仲裁"]
    D & H & I --> J["RouteDecision 入审计<br/>UI 展示，支持人工改派"]
```

```ts
interface RouteDecision {
  primary: string[]; // 顺序执行的主 Agent
  parallel?: string[]; // 与主 Agent 并行的候选（低置信时）
  confidence: number;
  reason: string; // 引用命中规则或分类理由
  source: "l1" | "l2" | "override";
  evidenceRefs: EvidenceRef[];
}
```

### 5.3 人工改派与偏好记忆

- N4 自动 RouteDecision 会持久化为 `ROUTE_CONFIRM` 检查点；UI 展示目标与理由，用户可确认或改派（如「这不是崩溃，是网络问题」→ 改派 NetworkAgent），随后才进入 N5 Agent 分析。
- 改派即时作用于当前任务并以 generation 绑定；任务重试会重新路由，不复用旧一轮的人工选择。只有改派任务完成验证、commit/push 与 Jira 走单并已持久化 `DONE` 后，宿主才把证据关键字映射为目标 primary agent 的持久偏好，供后续 L1 路由优先应用。
- 改派不能中断已开始的 Agent 分析；执行中、恢复阻断、终态或 N5 后的改派请求均 fail closed。

---

## 6. 多智能体协作编排

### 6.1 四种编排模式

| 模式                    | 触发条件                                                    | 流程                                | 收敛方式                |
| ----------------------- | ----------------------------------------------------------- | ----------------------------------- | ----------------------- |
| P1 Pipeline 顺序        | 单 Agent 高置信路由                                         | analyze → 定位 → 方案 → G1 门禁     | 单报告直通              |
| P2 Parallel + Arbitrate | 低置信 / 多类别并存                                         | 2~3 个 Agent 并行 → Arbitrator 仲裁 | 择优或融合成一份主报告  |
| P3 Handoff 移交         | Agent 声明 handoffRequest（如 CrashAgent 发现根因在网络层） | 控制权移交，黑板保留                | 新 Agent 从当前证据继续 |
| P4 Iteration 迭代回环   | 方案被驳回 / 预检失败                                       | 意见注入 → 重新 analyze（≤ N 轮）   | 轮次上限后转人工        |

### 6.2 并行分析与仲裁时序

```mermaid
sequenceDiagram
    participant OR as Orchestrator
    participant CM as ContextManager
    participant BB as Blackboard
    participant A1 as CrashAgent
    participant A2 as NetworkAgent
    participant AR as Arbitrator
    participant G as Gate/UI
    OR->>CM: 装配上下文（同一证据快照 × 2）
    par 并行执行
        CM->>A1: analyze(ctx) → 写 suspects/hypotheses 分区
        CM->>A2: analyze(ctx) → 写 suspects/hypotheses 分区
    end
    A1-->>OR: AgentResult（报告 1）
    A2-->>OR: AgentResult（报告 2）
    OR->>AR: 仲裁（两份报告 + 黑板 + 案例库相似案例）
    AR-->>OR: 主报告 + 仲裁理由 + 落选存档
    OR->>G: 主报告进入方案阶段 / G1 门禁（落选报告可人工查看）
```

### 6.3 仲裁标准（显式化）

| 维度       | 权重 | 说明                                                |
| ---------- | ---- | --------------------------------------------------- |
| 证据强度   | 40%  | evidenceRefs 数量与覆盖率，引用是否真实（回查验证） |
| 方案自洽性 | 25%  | 根因 → 嫌疑点 → 方案 链条是否完整无跳跃             |
| 影响面最小 | 15%  | 改动文件数、风险等级                                |
| 可测试性   | 10%  | 是否附带可执行的验证方式                            |
| 案例相似度 | 10%  | 与历史已解决案例的匹配度（Memory RAG）              |

- 仲裁器可「择优」或「融合」（取 A 的根因 + B 的方案），输出必须附仲裁理由；落选报告存档供人工查看。

### 6.4 Handoff 协议

```mermaid
sequenceDiagram
    participant A as CrashAgent
    participant OR as Orchestrator
    participant HC as HandoffController
    participant B as NetworkAgent
    participant BB as Blackboard
    A->>OR: AgentResult.handoffRequest{toAgentId: network, reason, payload}
    OR->>HC: 校验（B 存在 / B.handoff.accepts 含 crash / 循环检测）
    HC-->>OR: 合法
    OR->>BB: 保留 evidence + A 的 suspects/hypotheses（标记来源 agentId）
    OR->>B: analyze(ctx + handoff payload)
    B-->>OR: AgentResult（在 A 的发现之上继续）
    OR->>BB: 记录 handoff 链：crash → network（审计）
```

- **循环检测**：handoff 链最长 3 跳（可配置），超限停止并转人工，防止 Agent 互踢皮球。
- **保留与标记**：移交不丢上下文；黑板上的旧产出全部保留并标注来源，新 Agent 只追加。

---

## 7. 上下文与记忆

### 7.1 AgentContext 装配

- 证据快照不可变：同一任务内所有 Agent（含并行与移交）看到同一份 evidence，保证结论可比较。
- token 预算：任务级预算按 Agent 数量与阶段分配（如并行 3 个则各得 1/3）；超预算时 ContextManager 做证据裁剪（优先级：堆栈 > 错误码 > 时间线摘要 > 原始行），裁剪动作记审计。

### 7.2 共享黑板（Blackboard 模式）

| 分区       | 写入者（唯一）             | 内容                       | 读取者        |
| ---------- | -------------------------- | -------------------------- | ------------- |
| evidence   | LogAnalyzer（只增）        | 结构化证据                 | 全部          |
| suspects   | 当前分析 Agent（各自子区） | 源码嫌疑点                 | 全部          |
| hypotheses | 当前分析 Agent（各自子区） | 根因假设                   | 全部          |
| plan       | 方案 Agent / Arbitrator    | 修复方案草稿               | 编排层 + 人工 |
| decision   | 编排层 + 人工              | 门禁结果、改派、handoff 链 | 全部（只读）  |

- 每个 Agent 只能写自己的子区（写权限由 HandoffController/Orchestrator 在分区锁中授予），避免互相覆盖；全部写入事件化落审计（可回放「这个结论是谁、基于什么写的」）。

### 7.3 长期记忆

| 记忆              | 内容                                                           | 写入时机                                 | 使用                                                             |
| ----------------- | -------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------- |
| 案例库（planned） | 已解决任务蒸馏：{证据签名, 路由决策, 最终根因, 方案摘要, 结果} | 目标：任务 DONE 时自动蒸馏入库（向量化） | 目标：路由时召回 Top-K 相似案例注入 few-shot；仲裁时做相似度维度 |
| 路由偏好          | 已验证人工改派 {证据关键字 → primary Agent}                    | 改派任务完成验证、commit/push、Jira 走单并持久化 `DONE` 后 | L1 引擎优先应用                                                  |
| 项目知识          | 项目配置注入的业务规则/规范                                    | 配置导入                                 | BusinessAgent 等领域知识                                         |

- 存储：SQLite（结构化）+ 本地向量索引（复用 Source Index 的 embedding 设施），全部本地、可导出、可清理。

---

## 8. 编排状态机（分析阶段细化）

```mermaid
stateDiagram-v2
    [*] --> ROUTING : 证据就绪
    ROUTING --> DISPATCHED : RouteDecision 生成（L1/L2）
    DISPATCHED --> ANALYZING : ROUTE_CONFIRM 确认或改派后执行（可并行）
    ANALYZING --> ARBITRATING : 并行结果待仲裁
    ANALYZING --> LOCATING : 单 Agent 完成，进入定位
    ARBITRATING --> LOCATING : 仲裁选出主报告
    LOCATING --> PLAN_DRAFTING : 嫌疑点确定
    PLAN_DRAFTING --> PLAN_READY : 方案 + diff 生成
    PLAN_READY --> [*] : 交主流程 G1 门禁（N9）
    ANALYZING --> HANDOFF : Agent 请求移交
    HANDOFF --> ANALYZING : 新 Agent 接续（黑板保留）
    PLAN_DRAFTING --> ANALYZING : 驳回 / 预检失败（≤ N 轮）
    ROUTING --> [*] : 无法路由 → 转人工分析
```

- 状态全部持久化（借鉴 LangGraph checkpointer 思路）：客户端重启后从 ROUTING/ANALYZING/LOCATING 断点续跑，已产生的黑板内容与审计不丢。

---

## 9. 安全与约束

| 层面                | 措施                                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| 工具权限            | Agent 只读（ToolboxRead）；descriptor.tools.allow 再收窄；requiresApproval 工具走 Gate                                             |
| 输出校验            | 当前运行时校验结构与基本字段；目标门禁为：hypothesis/报告级 evidenceRefs 为空或引用不存在时判报告无效。逐 suspect 引用需先扩展类型 |
| 幻觉防护（planned） | 证据引用回查：Arbitrator/编排层抽查 evidenceRefs 指向的证据是否真实存在于日志摘录                                                  |
| 插件安全            | 代码插件默认禁用 + 权限声明（读哪些工具）+ 可选签名校验；加载用受限运行环境（无网络、无 fs 写）                                    |
| 提示注入            | 工单描述中的「用户指令」用分隔标记包裹并系统提示隔离，禁止其覆盖任务指令                                                           |
| 预算与超时          | 每 Agent token 预算 + 单次 analyze 超时（默认 180s）+ 重试 1 次（退避）                                                            |
| 轮次上限            | 迭代回环 ≤ N 轮、handoff 链 ≤ 3 跳，超限转人工                                                                                     |

---

## 10. 可观测与审计

### 10.1 指标

| 指标                            | 维度                  | 用途         |
| ------------------------------- | --------------------- | ------------ |
| 成功率 / 耗时 P50/P95 / token   | 每 Agent              | 性能与成本   |
| 改派率                          | 每 Agent / 每证据模式 | 路由准确度   |
| 仲裁选择分布                    | 每类冲突              | 仲裁器效果   |
| handoff 次数与链长              | 每任务                | 跨域根因占比 |
| 无效报告率（evidenceRefs 缺失） | 每 Agent              | 输出质量     |

### 10.2 审计事件

| 事件                                    | 载荷                                        |
| --------------------------------------- | ------------------------------------------- |
| route.decision                          | RouteDecision 全文 + 来源（l1/l2/override） |
| route.override                          | 人工改派记录                                |
| agent.start / finish / error            | agentId、阶段、耗时、token、产出摘要        |
| handoff.requested / accepted / rejected | 移交链与理由                                |
| arbitration.result                      | 主报告选择 + 仲裁理由 + 落选存档            |
| memory.case_saved / preference_updated  | 记忆变更                                    |

### 10.3 结论溯源

- 当前报告通过顶层 `agentId`、报告级 `evidenceRefs` 与 hypothesis 级 `evidenceRefs` 溯源；suspect 使用 `evidence` 摘要。逐嫌疑点/方案的可点击 `evidenceRefs` 是 planned，需类型、校验器与 UI 同步扩展后启用。

---

## 11. 目录结构

```text
src/agents/
├── types.ts                 # SPI：AgentDescriptor / Agent / AgentContext / AgentResult / MatchRule
├── runtime/
│   ├── orchestrator.ts      # Supervisor：DAG 编排（P1~P4）
│   ├── blackboard.ts        # 分区黑板 + 写权限控制
│   ├── context-manager.ts   # 上下文装配 / token 预算 / 证据裁剪
│   ├── handoff-controller.ts# 交接合法性 / 循环检测
│   └── arbitrator.ts        # 并行仲裁（§6.3 标准）
├── router/
│   ├── rule-engine.ts       # L1 MatchRule 评估
│   ├── llm-classifier.ts    # L2 分类（严格 JSON Schema）
│   └── index.ts             # 融合与 RouteDecision
├── registry/
│   ├── registry.ts          # AgentRegistry（SPI 实现）
│   ├── builtin-loader.ts    # 方式 A：内置编译期注册
│   ├── plugin-loader.ts     # 方式 B：插件 ESM 动态加载（受限环境）
│   └── declarative-loader.ts# 方式 C：manifest + prompt 适配
├── memory/
│   ├── case-store.ts        # 案例库蒸馏 + 向量检索
│   └── preference-store.ts  # 路由偏好记忆
├── bus.ts                   # AgentBus 事件流
└── builtin/                 # 官方 Agent（方式 A）
    ├── crash/  anr/  memory/  network/  perf/  business/  general/
    └── index.ts             # 编译期批量注册

~/.mx-jira-agent/agents/     # 插件目录（方式 B / C，用户级）
└── battery/
    ├── manifest.json
    ├── index.js             # 方式 B 可选
    └── battery-system.md    # 方式 C prompt

<workspace>/.mx-jira-agent/agents/  # 项目级插件（团队共享，随仓库版本化）
```

---

## 12. 节点细节描述

### N1 注册表加载与发现

| 项   | 内容                                                                                                 |
| ---- | ---------------------------------------------------------------------------------------------------- |
| 输入 | builtin 目录（编译期）+ 用户级/项目级插件目录（运行时）                                              |
| 处理 | 三加载器扫描 → manifest schema 校验（manifestVersion 匹配）→ 适配为 Agent 接口 → register → 激活钩子 |
| 输出 | Agent 目录（descriptor 列表），广播给 Router / UI / 提示词生成器                                     |
| 异常 | 单插件失败 → 该 Agent 单独 FAILED 并标注，其余正常；id 冲突 → 拒绝后者并提示                         |

### N2 上下文装配

| 项   | 内容                                                                                                                          |
| ---- | ----------------------------------------------------------------------------------------------------------------------------- |
| 输入 | EvidenceBundle + Ticket + 案例库召回结果 + 项目配置                                                                           |
| 处理 | 证据快照冻结 → token 预算分配（并行时均分）→ 超预算裁剪（优先级：堆栈 > 错误码 > 时间线摘要 > 原始行）→ 注入相似案例 few-shot |
| 输出 | AgentContext（不可变）                                                                                                        |
| 异常 | 裁剪动作入审计；证据为空 → 降级「仅凭描述」模式并标注                                                                         |

### N3 L1 规则路由

| 项   | 内容                                                                                   |
| ---- | -------------------------------------------------------------------------------------- |
| 输入 | EvidenceBundle + 全部 descriptor.match + 路由偏好记忆                                  |
| 处理 | 逐 Agent 评估 MatchRule（allOf/anyOf 子句打分，命中记录具体子句）→ 偏好记忆加权 → 排序 |
| 输出 | MatchScore[]                                                                           |
| 异常 | 规则语法错误（插件引入）→ 该 Agent 规则忽略并告警                                      |

### N4 L2 LLM 分类与融合

| 项   | 内容                                                                                                                                                        |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | Agent 目录（id/name/description/category）+ 证据摘要 + L1 结果                                                                                              |
| 处理 | LLM 输出严格 JSON {primary, parallel, confidence, reason} → Schema 校验（id 必须在目录内）→ 与 L1 融合：L1 唯一强命中则 L1 优先，否则以 L2 为准并附两者理由 |
| 输出 | RouteDecision                                                                                                                                               |
| 异常 | LLM 输出非法 → 重试 1 次；仍失败 → 回退 L1 最高分或 GeneralAgent                                                                                            |

### N5 人工改派与偏好记忆

| 项   | 内容                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------ |
| 输入 | RouteDecision 展示 + 用户选择                                                                          |
| 处理 | N4 产出自动 RouteDecision → `ROUTE_CONFIRM` 展示与确认；改派会持久化当前 generation 的 override 并在 N5 使用。仅在最终 `DONE` 已持久化后，宿主写入偏好记忆 |
| 输出 | 新 RouteDecision（source=override）                                                                    |
| 异常 | 改派目标不存在 → 提示并阻止                                                                            |

### N6 单 Agent 执行

| 项   | 内容                                                                                                            |
| ---- | --------------------------------------------------------------------------------------------------------------- |
| 输入 | AgentContext + 黑板分区写权限                                                                                   |
| 处理 | activate 已就绪 → analyze（LLM 多轮 + 只读工具调用）→ AgentResult Schema 校验 → 黑板写 suspects/hypotheses 子区 |
| 输出 | AgentResult + 黑板增量                                                                                          |
| 异常 | 超时/重试 1 次仍失败 → 该 Agent 失败，触发 P2 补位或转人工；evidenceRefs 无效 → 报告打回                        |

### N7 并行分析与仲裁

| 项   | 内容                                                            |
| ---- | --------------------------------------------------------------- |
| 输入 | 2~3 个 AgentResult + 黑板 + 案例库                              |
| 处理 | 按 §6.3 五维加权打分 → 择优/融合 → 主报告 + 仲裁理由 → 落选存档 |
| 输出 | 主报告进入定位/方案阶段                                         |
| 异常 | 仲裁结果置信度仍低 → 全部报告交人工选择                         |

### N8 Handoff 移交

| 项   | 内容                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------- |
| 输入 | AgentResult.handoffRequest                                                                              |
| 处理 | 合法性校验（目标存在 / accepts 声明 / 链长 ≤ 3）→ 黑板保留并标记来源 → 新 Agent 以 handoff payload 接续 |
| 输出 | handoff 链记录 + 新 Agent 产出                                                                          |
| 异常 | 非法移交 → 拒绝并回主 Agent 重试；链超限 → 转人工                                                       |

### N9 迭代回环（驳回 / 预检失败）

| 项   | 内容                                                                  |
| ---- | --------------------------------------------------------------------- |
| 输入 | 人工驳回意见 / 预检失败输出                                           |
| 处理 | 意见注入 history → 重新 analyze（已发现证据保留，仅增量补充）→ ≤ N 轮 |
| 输出 | 新一轮 AgentResult                                                    |
| 异常 | 超 N 轮 → 转人工分析，任务挂起                                        |

### N10 结论溯源校验

| 项   | 内容                                                                        |
| ---- | --------------------------------------------------------------------------- |
| 输入 | AgentResult（进入方案阶段前）                                               |
| 处理 | 抽查 evidenceRefs：引用必须存在于日志摘录/源码行；缺失或虚构 → 整份报告无效 |
| 输出 | 通过 / 打回                                                                 |
| 异常 | 打回附带原因，Agent 修正 1 次；再失败转人工                                 |

### N11 案例库沉淀（planned）

| 项   | 内容                                                                    |
| ---- | ----------------------------------------------------------------------- |
| 输入 | 任务 DONE 的完整记录                                                    |
| 处理 | 蒸馏案例 {证据签名, 路由决策, 最终根因, 方案摘要, 结果} → 向量化 → 入库 |
| 输出 | 可召回案例                                                              |
| 异常 | 蒸馏失败不阻塞任务完成                                                  |

### N12 插件加载与隔离

| 项   | 内容                                                                                                                             |
| ---- | -------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 插件目录 manifest + 代码                                                                                                         |
| 处理 | schema 校验 → 权限声明核对（tools.allow 必须 ⊆ 插件声明）→ 受限环境 ESM 加载（无网络、无 fs 写）→ 冒烟自检（样例证据跑 analyze） |
| 输出 | 注册 + 默认禁用（inspect）                                                                                                       |
| 异常 | 冒烟失败 → 不注册并给出日志                                                                                                      |

Application Skill 不通过本节点加载为 Agent 插件。它在 Agent Run 中通过候选发现、不可变 Skill Activation 和 Tool Runtime 渐进使用；详细边界见 [`application-skill-runtime-design.md`](./application-skill-runtime-design.md)。

---

## 13. 与主流框架映射对照

| 本设计概念        | LangGraph              | OpenAI Swarm                  | CrewAI               | 说明                                              |
| ----------------- | ---------------------- | ----------------------------- | -------------------- | ------------------------------------------------- |
| Orchestrator      | graph nodes/edges      | —                             | Crew.process         | 我们的 DAG 固定，不需通用图                       |
| AgentDescriptor   | —                      | Agent(instructions+functions) | Agent(role/goal)     | 我们的 manifest 更结构化、可校验                  |
| Router L1/L2      | —                      | —                             | —                    | Swarm 靠 LLM 自由路由；我们两级保证确定性与解释性 |
| HandoffController | —                      | handoff()                     | —                    | 直接借鉴 Swarm，加合法性校验与循环检测            |
| Arbitrator        | multi-agent supervisor | —                             | hierarchical manager | 我们显式化仲裁标准                                |
| Blackboard        | shared state           | context_variables             | —                    | 借鉴 Swarm 上下文随行 + 分区写权限                |
| 状态持久化        | checkpointer           | 无（无状态）                  | 无                   | 借鉴 LangGraph，支撑断点续跑与审计                |
| 案例库 RAG        | long-term memory       | —                             | memory               | 本地向量化，服务路由与仲裁                        |

---

## 14. 实施里程碑

| 阶段 | 范围                                              | 验收标准                                  |
| ---- | ------------------------------------------------- | ----------------------------------------- |
| M1   | SPI + Registry + 内置 7 Agent 接入 + L1 规则路由  | 按日志类型正确命中 7 类 Agent             |
| M2   | L2 LLM 分类 + 改派与偏好记忆 + 状态持久化断点续跑 | 冷门日志也能路由；重启后续跑              |
| M3   | P2 并行仲裁 + P3 Handoff + 循环检测               | 跨域根因（崩溃→网络）自动移交成功         |
| M4   | 案例库 RAG + 声明式 Agent（方式 C）+ 冒烟自检     | 用 manifest 新增 1 个耗电 Agent，不改内核 |
| M5   | 代码插件（方式 B）+ 审计看板 + 记忆治理           | 团队贡献插件接入；全部指标可视化          |

---

_文档结束。待评审项：L1 阈值与 L2 置信度阈值默认值、并行 Agent 数量上限（默认 3）、handoff 链长上限（默认 3）、仲裁五维权重是否按项目可配置。_

## 15. P1-01 生产接线与安全边界（2026-09-11）

本节记录当前实现；前文里程碑中案例库、审计看板和并行性能目标不因本节而宣告完成。

- `registerIpcHandlers` 将配置的 `LlmClient` 经 `createConfiguredAgentToolLoop` 交给 `AgentService`。Service 注册内置与已启用声明式 Agent，L1 弱命中才调用同一配置的 L2 分类器。缺少 Analyzer/Runtime 配置时拒绝执行，不制造本地“分析结果”。
- manifest 的 `prompt` 保留到 descriptor，进入 LLM system prompt、Tool Loop 或 SDK Runtime prompt。显式 `model.provider` 必须存在；固定 Tool Loop 与 manifest provider 不一致时拒绝执行，不静默忽略。
- Service 串行执行去重后的候选，每次 analyze 内同一 Agent 只执行一次；Handoff 同时要求来源 `emits` 和目标 `accepts`，空列表不代表接受所有来源。拒绝不存在目标、循环与超过 3 个 Agent 的链；目标收到包含 payload 的历史快照。
- TaskRunner N5 与 G1 人工反馈重分析共用严格结果接收边界：校验结构、证据与真实仓库文件，再调用五维 `Arbitrator`，保存 scores/reason/winner。不是按 confidence 最大值选胜者。中间 Handoff 输出不能直接进入修复方案。
- LLM、Tool Loop、SDK、插件与注入 Analyzer 的原始结果均在补充宿主回执之前校验预期 agentId 与实际输入 refs；不接受任意 `runtime:*` / `tool-loop:*` / `skill:*` 前缀，也不接受模型自报 runtime 元数据。宿主回执以任务为单位记录，后续严格方案校验只使用宿主已确认的 refs。
- Registry descriptor 与 Context 使用独立深冻结快照；Blackboard 每个分区的 writer 首次领取后不可替换，读出的 entry/快照也不可修改。Context 仅接受可安全快照的数据，不支持携带任意宿主对象或函数。

### 权限矩阵

| 路径 | 工具 | 文件与网络 |
| --- | --- | --- |
| 声明式 LLM Analyzer | 无直接工具执行能力 | 仅发送宿主组装的 Context；传输权限由 LlmClient 管理 |
| Tool Loop | 宿主 executor ∩ Agent allow；deny 优先；requiresApproval 无审批回执时拒绝 | Application Skill 的 Trust/Task Gate/运行时隔离继续独立生效 |
| SDK Runtime Gateway | 宿主 Gateway allow ∩ Agent allow ∩ 已有任务 Profile mcpTools；空交集不提供 Gateway | 由对应 SDK sandbox 实施；不能以 prompt 代替权限检查 |
| 代码插件 | 子进程 RPC 到宿主 broker；宿主 allow ∩ descriptor allow，deny/审批限制优先 | OS 沙箱；不可用时拒绝加载，不回退到主进程 import 或仅 VM 隔离 |

插件不是 Application Skill。只有 trusted host 可以显式调用 `AgentService.registerPlugin(file, options)`，绑定 `expectedAgentId` 与宿主工具权限；成功加载后进入同一 Registry/Router/Handoff/校验链。没有 renderer 安装/执行入口，不扫描相邻 JS，也不自动加载第三方目录。`unregisterPlugin` 释放插件快照；加载冲突同样清理已创建快照。平台支持与真实隔离证据以 `agent-runtime/test/loaders.test.ts` 为准。

### Node Skill 修正

Node Skill 状态使用 `level:id`，默认项记录精确 `{id, level}`，UI/IPC 行操作传递 scope；同 ID 的用户/项目/内置项不会相互覆盖。生产 Store 与测试渲染入口校验注册 provider，rules 校验渲染后的 output/subject/body，非法正则在执行前拒绝。它与 Application Skill Root、激活快照和脚本运行权限仍是不同契约。

### 验收定位

- `app-main/test/agent-runtime-p1.test.ts`：L2、prompt、失败关闭、工具矩阵、Handoff 与宿主显式插件接线。
- `app-main/test/task-runner-agent-p1.test.ts`：真实 TaskRunner + AgentService 的选择/执行/仲裁及反馈路径拒绝无效结果。
- `agent-runtime/test/{analyzer,router,blackboard,loaders}.test.ts` 与其他 validation 测试：输出、冻结和真实插件 OS 沙箱。
- LLM/Jira/SDK 的真实远端服务及桌面安装包不是上述本地自动测试的验收证据；不得将 fixture 通过等同真实服务认证完成。

## 16. P1-02 Model Transport 接线（2026-09-11）

`registerIpcHandlers` → `createConfiguredAgentToolLoopFromFile` → `LlmClient` 是生产装配链，而非测试专用实例。Router 的普通 chat 和 Agent 的 Tool Loop 共用该实例的 provider、外发策略、显式 fallback 和审计。

- CLI 普通 chat 默认将完整角色消息发送到 stdin；可选 `cliInputFormat: messages-json` 保留消息结构，`cliPromptArgument: true` 将整个 prompt 作为一个 argv 元素传递。不会拼接 shell 字符串。argv 模式可能被 OS 进程列表看到，敏感输入优先使用默认 stdin。
- `cliOutputFormat` 支持 `auto`、`text`、`json`、`claude-json`、`codex-jsonl`。指定结构化格式时，格式错误和原生失败事件均拒绝，不冒充成功文本。Tool Loop 仍要求最终解析出 `mx.tool-loop.v1` 信封；原生 CLI 的文本结果不会被猜测成可执行工具调用。
- HTTP 和 CLI 共用 `LlmClient` 的 dispatch 前权限检查。未知 HTTP 公网端点默认拒绝；私有 IP/loopback 可作为内网模型网关。CLI 要同时提供绝对路径 `allowedCliCommands` 和 `allowExternalApi: true`，并记录 `unknown-cli` 外发类别。**命令信任不是 OS 网络沙箱**，不能证明 CLI 的实际目的地；配置了 origin 限制时 CLI 因无法证明满足该限制而拒绝执行。
- HTTP 禁止自动重定向，避免私有网关跳转到未授权地址或转发认证信息。错误只包含安全错误码/HTTP status，不包含远端响应正文。
- `AbortSignal` 贯穿 Provider 请求、重试等待和 Agent Tool Loop；取消后不会重试、fallback 或执行后续工具。HTTP 超时终止 fetch；POSIX CLI 在自身进程组内 TERM→KILL，并等待退出。Windows 只保证直接子进程终止，不宣称未经平台验收的后代树隔离。
- HTTP 429/5xx、传输失败与超时允许有界重试，支持 Retry-After；取消、权限、鉴权、结构错误不重试或跨 Provider 降级。CLI 的未知失败默认不盲重试。fallback 只使用配置中明确批准的 Provider IDs。
- 审计记录 `llm.egress/started/completed/failed/retry/fallback`，含 requestId、Provider ID、attempt、目标类别、耗时和用量；`llm.usage` 记录成功调用的用量/成本。记录不携带 prompt、模型正文、工具参数、argv、env、密钥或原始错误体；usage 事件中的 model 仅取宿主配置，不信任 Provider 的同名元数据。完成后审计失败不会触发模型请求重放。
- 未返回 token usage 时记录 `usageKnown: false`，零值仅为兼容字段占位，不代表免费。`reportedCostUsd` 是 CLI 报告值；`estimatedCostUsd` 只根据配置的每百万 token 单价及已知 usage 计算，不内置可能过期的商业价目表，也不冒充服务端账单。响应丢失的远端计费无法回推，失败事件不伪造用量。

验收使用真实本地 HTTP 服务与 Node 子进程，不向真实模型供应商发送数据。对应测试位于 `llm-client/test/cli-contract.test.ts`、`lifecycle-policy.test.ts` 和 `app-main/test/configured-llm-p2.test.ts`、`agent-provider-cancel-p1.test.ts`。

## 17. N2 日志下载 Agent（2026-10-28）

`TaskRunner` N2 完成当前工单附件发现、下载许可和大附件二次确认后，调用 `AgentService.acquireLogs`。此任务角色为 `log-download-agent`，独立于后续七类领域分析 Agent；它不需要伪造源码嫌疑点或修复方案来满足 `AgentResult`。N3 的确定性日志解析和 N4 之后的领域分析链保持原职责。

- 模型工具仅有 `jira.listLogAttachments({})` 与 `jira.downloadLogs({attachmentIds})`。宿主返回授权快照中的逻辑 ID、文件名和大小；模型可选择相关子集，不能指定 URL、目录、凭据、工单号或额外下载参数。
- 列表和下载均在任务/run 范围内。下载前再次读取当前 Jira 清单、检查原始许可/有效期、附件身份和预算；变化须重新确认。自动模式的下载许可同样绑定本任务自动授权 ID，接管后不得继续使用。
- Model Transport 复用现有 `LlmClient` 与 `runToolLoop`，最多五轮，每个工具最多两次调用，每轮下载执行器只准一次下载工具执行；底层幂等 GET 保留受限重试，权限/取消失败不重试。SDK Runtime 在隔离的空 Git 工作目录、read-only sandbox 和任务 Gateway 内调用同一宿主执行器；普通分析 Gateway 没有 N2 下载端口，不会因工具名存在而获得下载能力。
- 下载器在每次请求/重试、流读取和限速等待边界检查取消与授权；取消/权限失败不重试，失败只清理确切私有 staging。Jira 读取可以物化私有任务 artifact，但不代表获得任意网络地址或工作区写权限。
- 模型声明、SDK final prose 或不完整 Tool Loop 不构成成功；必须有宿主下载工具回执，并由 TaskRunner 核对私有 artifact 指纹。没有配置模型时转人工，不伪造 Agent 或绕过它恢复固定下载路径。
- 中断后已有下载产物须人工确认使用；未确认的下载轮次不静默重放。显式“重试日志 Agent”回到新的下载确认，既有大附件门禁继续生效。压缩包和外链仍按原流程转人工；独立附件下载和已有 Application Skill 原生下载接口未被替换。

- 暂停导致 N2 Agent 或下载工具中断时，按人工接管处理；恢复后需重新确认或使用已保留产物，不把未完成的 Agent 轮次当作可自动恢复的成功记录。
- GUI 保留 `N2 下载日志` 节点标识以兼容历史时间线，增加日志 Agent 状态、附件数量和转人工原因。工具/运行时事件及下载回执进入任务审计，不将原始日志、宿主路径或凭据作为工具结果交给模型。

证据分层：`log-acquisition-agent.test.ts` 验证工具与回执边界，`agent-service-log-acquisition.test.ts` 验证 Model Transport/SDK 宿主装配，`task-runner-log-agent.test.ts` 验证 N2 到 N3/N4 的授权、真实私有文件和恢复路径，`task-core/test/log-download.test.ts` 验证流取消/限速/大小/清理。上述测试不替代真实模型、Jira 和 SDK 的联调验收。

## 18. 独立 Application Skill 调用（2026-10-29）

`AgentService.invokeApplicationSkill()` 是请求级 Skill 执行路径，不是工单 Router 选专家的另一种名字，也不创建 N1-N16 任务或修改持久 Agent binding。当前功能顺序见[项目功能流程](project-functional-flows.md)，完整执行契约见[统一 Application Skills](unified-application-skills.md)。

- `applicationSkill.invoke` 接收 Skill ID、JSON 输入、commandId 和可选 Profile ID，由宿主持久接纳并创建独立 run；完成响应为文本与宿主确认的工具回执，不要求伪造工单 `AgentResult`。
- 普通 Model Transport 使用已配置 Tool Loop；SDK Profile 请求通过宿主 factory 解析应用 Vault、模型和应用配置目录。不依赖个人 Codex/Claude Skill 目录；此装配范围不能无条件推广到所有遗留工单 Runtime。
- 本次调用固定选中 Skill 的不可变 Activation；Tool Loop/Gateway 按宿主候选和 Profile 范围过滤，脚本仍须通过内容绑定 Trust、环境准备与能力交集检查。
- `applicationSkill.runTool` 直接使用同一 Runner，不经过 Router 或模型。Python/Node/Shell 的进程启动、输入输出和产物边界由宿主执行，不从 Markdown 推断命令。
- 内置 Jira Skill 的 SDK 原生下载只向有效的规范内置快照提供受控路由，不因同名导入包或任意 activation 而授权。它与 §17 的 N2 任务级日志获取 Agent 是独立入口。
- 真实 Script Tool 回执先由宿主 checkpoint，再交给模型；模型后续失败不抹去已完成工具和产物。断开 CLI/MCP 只结束连接，业务取消使用 run ID；重启只标记 interrupted，不自动执行未完成 Skill。
- 严格 conversation runtime 仍仅允许其只读 Gateway，不因为任务 Skill 支持脚本而放开 Bash、Skill 或写工具。

实现来源：[独立执行服务](../../packages/app-main/src/application-skill-execution.ts)、[AgentService](../../packages/app-main/src/agent-service.ts)、[Profile factory](../../packages/app-main/src/application-skill-provider.ts)、[Workflow Gateway](../../packages/app-main/src/workflow-gateway-runtime.ts)。真实账号与平台验收仍按[验证基线](../quality/application-skill-runtime-validation.md)单独记录。

## 19. 通用 Agent 协作与扩展对象（需要补充）

**本节是目标设计，不修改现有 Agent/Skill manifest，也不新增可运行的 IPC/CLI 操作。** 当前业务专用 `AgentExecutionService` 可继续使用；其通用化应通过适配器保留旧 TaskRunner 的事件、结果校验和权限行为，不能将“支持 Agent Registry”当作已经具备通用 AgentRun。

### 19.1 Agent、Skill 与 Runtime 分开管理

| 对象 | 职责与来源 | 当前基础 | 需要补充 |
| --- | --- | --- | --- |
| AgentDefinition / 专家 Agent | 定义目标、指令、输入输出、模型和允许能力，可内置或导入；运行时有自己的任务上下文和结果 | 已有 AgentDescriptor、声明式导入、Registry/Router 与受信宿主插件入口 | 通用输入输出 Schema/version、可选能力契约、父子 run 关联及定义升级/在途运行兼容规则 |
| 外部 Agent Runtime Adapter | 把外部 CLI、SDK、MCP 或远程 Agent 的实际协议适配为受控执行；接入方式本身不证明具备独立 Agent 能力 | 已有 Codex/Claude Runtime 与可选能力字段 | 外部实现的协议版本、事件/输入/取消/恢复能力核实、失败语义、进程/网络/文件隔离和专项验收 |
| Skill Package | SKILL.md、资料和可选声明脚本，是 Agent 可用的能力资源，不是自动拥有自主控制权的子 Agent | 已有完整导入、快照、Trust、环境和 Runner；内置与导入包共享执行契约 | 继续按支持矩阵扩展，不把未支持脚本/依赖静默转换为 shell 命令，也不将包声明当作运行授权 |
| Model / Tool Adapter | Model 提供推理或后端执行；Tool 提供被授权的可调用能力，可能由本地或远端服务实际执行 | 已有 Model Transport/SDK 分离与 Workflow Gateway | 在通用 AgentRun 中稳定映射能力、限制、回执和外部副作用，不让 SDK 会话状态取代业务状态 |

来源统一是指通过同一注册、发现与受控调用边界使用，不表示内置和外部包自动获得相同信任，也不表示导入任意代码即可在宿主执行。`registerPlugin()` 当前是 trusted-host 入口，不是 renderer 任意安装插件的许可。

### 19.2 调度、双向通信与返回条件

主 Agent 优先采用 manager 方式调用 ANR/Crash 等专家并汇总；handoff 仅在明确需要转移一次智能任务的控制权时使用，不能转移 Jira 流程或审批所有权。父子上下文、允许工具与预算应继承后收窄；最大深度/并发、循环检测、部分失败和父取消传播需要统一 AgentRun 级契约与测试，不能只依赖提示词约定。

业务可以在不同步骤多次调用 Agent，也可回应其 needs_input/needs_permission；必须用 commandId、agentRunId、输入请求 ID 和 revision 关联，而不是修改模型正在读取的共享对象。start/get/events/provideInput/cancel 的目标协议见[平台 §4.5](workflow-platform-architecture.md#45-业务与-agent-的通信待补充契约草案)。

后端不能 steer/resume 时，明确返回能力不支持或约定安全边界，不伪造即时打断、实时进度或继续成功。当前 Codex Runtime 的 `steer: false`、独立 Skill run 无 resume 都属于实际限制；将来引入可选能力不能默认改写旧运行语义。

Agent 交回结构化结论、证据、产物、限制和已确认工具回执；业务决定验证、审批、下一步骤和交付完成。子 Agent 的成功、模型 final prose 或工具已完成都不直接意味着工单完成。各项待补充范围、优先顺序和验收条件以[平台 §8.3](workflow-platform-architecture.md#83-三层协作需要补充的内容)为准。
