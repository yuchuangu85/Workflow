# Jira 故障自愈 Agent 客户端 — 设计方案

> 一个通过桌面安装包或 CLI bundle 分发的本地客户端：从 Jira 工单出发，查询工单 → 获取日志 → 分析证据 → 路由与源码定位 → 方案/授权 → 隔离修复 → 提交/推送 → 验证 → Jira 回写 → 报告归档；也可独立调用应用 Skill，不创建工单任务。推送前本地检查在当前自动模式已接入，所有模式统一的前置检查仍是平台演进目标。
>
> 版本：v1.1　作者：MX / Workflow　同步：2026-10-29　状态：产品基线与当前落地边界
>
> **架构演进（2026-10-28）**：[Workflow 全流程平台架构](workflow-platform-architecture.md)与 [ADR-020](../adr/0020-modular-workflow-platform.md)定义已选择的目标：GUI/CLI/MCP 共用独立应用契约，持久引擎/流程定义/能力模块分离，会话可选。本文 §3-8 的固定节点/业务相位和旧编排层是既有基线/兼容说明，不再作为新增模块方式；目标执行顺序采用所有模式统一的推送前本地检查，推送后验收独立。代码尚未迁移时以源码行为为准，不由本次修订推导新引擎或 API 已交付。
>
> **当前实现状态（2026-10-29）**：`51400f7` 已提交共享 owner host、GUI/CLI/MCP 适配器、统一 Application Skill、声明式 Python/Node/Shell 执行、应用 SDK Profile/Vault、运行回执和产物读取。现有工单执行仍使用固定 `TaskRunner` + FSM/Pipeline，并有队列、仓库锁、Scheduler 与副作用门禁。MCP Client 支持 stdio、Streamable HTTP 和 legacy SSE，协议范围见模块契约；这些不再统一标为“尚未实现”。工作区另有未提交的任务自动化界面扩展。真实外部账号、完整三平台安装/容器与签名验收仍独立，不由本机测试或文档状态推定通过。
>
> **阅读路线**：[项目功能流程](project-functional-flows.md)说明当前操作顺序；[分析状态图](analysis-flow-state-diagram.md)解释旧节点/相位；[统一 Application Skills](unified-application-skills.md)定义已实现的 Skill 契约；[平台架构](workflow-platform-architecture.md)区分当前宿主与未来通用引擎。
>
> **三层职责与补充项**：GUI 负责呈现和交互；业务层负责 Jira 领域规则、流程、审批与交付；Agent 层负责一次智能任务、专家协作和模型调用。通过统一应用接口与受控能力服务协作，不按目录/进程数量判定分层完成。通用 AgentPort/AgentRun 与双向输入协议仍需补充，详见[平台职责图](workflow-platform-architecture.md#21-三大职责与横切能力目标)、[通信草案](workflow-platform-architecture.md#45-业务与-agent-的通信待补充契约草案)及[差距清单](workflow-platform-architecture.md#83-三层协作需要补充的内容)。

---

## 目录

1. [需求概述与设计目标](#1-需求概述与设计目标)
2. [关键设计决策与假设](#2-关键设计决策与假设)
3. [总体架构](#3-总体架构)
4. [模块职责划分](#4-模块职责划分)
5. [数据模型](#5-数据模型)
6. [任务状态机](#6-任务状态机)
7. [主流程图](#7-主流程图)
8. [每个节点的细节描述](#8-每个节点的细节描述)
9. [MCP 集成设计](#9-mcp-集成设计)
10. [Agent 路由与多智能体设计](#10-agent-路由与多智能体设计)
11. [源码定位方案](#11-源码定位方案)
12. [修复、提交与推送](#12-修复提交与推送)
13. [Jira 状态同步与走单](#13-jira-状态同步与走单)
14. [安全、门禁与审计](#14-安全门禁与审计)
15. [异常处理与回滚](#15-异常处理与回滚)
16. [npm 包结构与安装形态](#16-npm-包结构与安装形态)
17. [实施里程碑](#17-实施里程碑)

---

## 1. 需求概述与设计目标

### 1.1 需求一句话

> 开发者安装桌面应用或 CLI bundle，通过 GUI、CLI 或 MCP 接入同一宿主；可以查询工单并在人工门禁或受限自动授权下完成分析与交付，也可以独立使用内置或导入的 Application Skill。两类执行都由宿主掌握凭证、脚本能力与结果，不由模型自行授予权限。

### 1.2 设计目标

| 目标                              | 说明                                                                                   |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| **人在环上（Human-in-the-Loop）** | 高风险动作须精确授权；默认人工，有效显式委托可由受限自动策略回应；人类专属决定不可代批，模型不自授权 |
| **可审计**                        | 每一次 AI 动作、工具调用、人工确认全部落本地审计日志，可回放                           |
| **可恢复**                        | 隔离工作副本、持久检查点、命令回执与副作用对账；不可逆/未知写不自动回滚或盲目重发      |
| **本地优先**                      | 源码、日志和凭证以本机存储为主；模型调用按显式 Provider 和数据边界外发，本地存储不等于没有网络外发 |
| **可搬运分发**                    | 桌面安装包或独立 CLI bundle；内置 Skill 随包发布，外部 MCP、解释器和依赖需显式配置      |
| **MCP 标准接入**                  | Jira 查询走 MCP 协议，附件下载/走单走 REST 兜底（见 §9）                               |

> 客户端界面设计（工单列表/详情、流程可视化、双域搜索、状态同步与追溯）见 **docs/design/ui-design.md**。

---

## 2. 关键设计决策与假设

| #   | 决策点        | 方案                                                                                                                                                                                                                                                                       | 备选 / 说明                                                                                              |
| --- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| D1  | 客户端形态    | **Electron 桌面客户端（TypeScript + React）**，内置 Node 运行时可直接承载 MCP client 与 git 操作；同时提供 **CLI**。v1 的 Vite renderer 仅作 Electron 热更新资源，不发布本地 Web UI。                                                                                      | Tauri（包更小，但 Rust 维护成本高）；纯 Web（无法本地跑 MCP stdio 与 git，且不在 v1 范围）               |
| D2  | 分发方式      | electron-builder 桌面安装包，以及 `scripts/pack-cli.sh` 生成的自包含 `@jira/app-main` bundle | 工作区 private 包不等于已经发布 npm Registry；CLI 安装/npx 示例见 §16。 |
| D3  | Jira 查询通道 | 工单中心远程读取必须绑定 Jira MCP。MCP Client 支持 stdio、Streamable HTTP 和 legacy SSE；任务读取/附件下载可按显式配置使用 Jira REST。 | 工单中心不自动改走 REST；传输重连不重放结果未知的工具调用，具体范围见 `mcp-client` 契约。 |
| D4  | LLM 接入      | Model Transport（HTTP/OpenAI-compatible、Anthropic、受信 CLI）与 Agent Runtime（Codex SDK、Claude Agent SDK）分离。Skill 指令调用可显式选择应用 Profile；直接脚本执行不需要模型。 | 凭证使用 Vault 引用，SDK 配置目录归应用所有；请求受数据外发边界与能力范围约束，不隐式复用个人 CLI OAuth。 |
| D5  | Agent 框架    | **自研轻量编排**：Router(分类器) + AgentRegistry + 专用 Agent，基于统一 AgentContext 与工具总线                                                                                                                                                                            | LangGraph 可替代编排层；MVP 阶段自研更可控                                                               |
| D6  | 源码定位      | 源码配置支持**本地目录 / 在线仓库双端**与**多仓库**（项目 ↔ 仓库多对多映射）；每仓库建立索引：**AST 符号索引 + 向量检索 + git blame** 三层，跨仓库联合检索                                                                                                                 | ctags/LSIF 可作 AST 索引替代；在线仓库默认不 clone（按需只读拉取），可选浅克隆（§11.1）                  |
| D7  | 修复执行      | Agent 产出 patch 建议，由宿主在隔离 Git worktree 与授权文件范围内校验和应用，再经 diff/commit/push 门禁。 | 路径校验和 worktree 隔离不是敌对进程 OS 沙箱；不授予模型任意写入能力。 |
| D8  | 凭证          | 应用密钥存 FileVault，配置仅保留 `vault://` 引用；Electron 使用 OS safeStorage 保护主密钥。 | headless 默认不能解锁 GUI 保护的 Vault；显式文件密钥后端不是系统钥匙串，也不得降级既有 Vault。 |
| D9  | Commit 格式   | 用户配置模板，默认 fix(JIRA-KEY): subject + body + Closes JIRA-KEY                                                                                                                                                                                                         | 模板可含变量：{key} {type} {scope} {subject} {body} {coauthor}；已由 Skill 机制统一承载（见 D11）        |
| D10 | 走单          | 客户端「已验证」后人工点击，调 Jira REST POST /rest/api/3/issue/{key}/transitions，附 resolution/fixVersion/评论                                                                                                                                                           | transition 名可配置（Resolve/Done/自定义）                                                               |
| D11 | Skill 机制    | Node Skill 为固定节点的模板/变量/规则，保持三级覆盖；Application Skill 为应用托管的完整包、资源与声明 Tool，支持独立 invoke/runTool。 | 两者持久化与权限分开；§12.4 描述 Node Skill，独立脚本执行以统一 Skill 契约为准。 |
| D12 | 报告导出      | 分析报告支持 **Markdown / HTML** 双格式导出并保存到本地；文件名**默认使用 Jira 单号**（如 MX-1234-analysis-report.md），可手动输入修改                                                                                                                                     | 默认保存到 ~/.mx-jira-agent/reports/<key>/，可另存为（见 §8 N18）                                        |
| D13 | 重复问题检测  | **一键获取重复问题 / 按单号查找重复**；跨项目、跨版本；AI 语义分析以**标题 + 中间描述 + 修复时添加的问题原因（或解决步骤）**为依据（向量召回 + LLM 逐对判定 + 人工确认）；支持 **Jira 克隆整理**（创建副本单 + 可选关联链接）                                              | 搜索范围复用 §5.1 全部筛选条件，默认不选 = 全库（UI 分册 §5.3）                                          |

---

## 3. 总体架构

**当前实现先读**：[平台架构 §1.4](workflow-platform-architecture.md#14-当前已落地的宿主与-skill-架构)。GUI、CLI、stdio MCP 复用同一 owner host；`ApplicationSkillExecutionService` 与 `TaskRegistry` 是独立执行入口。下图保留旧工单业务的逻辑分层，不代表已经实现目标中的通用图引擎或所有能力模块隔离。

```mermaid
flowchart TB
    subgraph UI["表现层 · Electron Renderer（Vite 仅作开发资源）"]
        P1["任务面板 / 工单列表"]
        P2["工单详情 + 日志分析报告"]
        P3["Diff 审查 + 修复方案"]
        P4["审批对话框（方案/提交/推送/走单）"]
        P5["验证清单 + 走单按钮"]
    end

    subgraph ORCH["编排层 · 主进程 (Node)"]
        O1["任务状态机 FSM"]
        O2["流程引擎 Pipeline"]
        O3["审批门禁 Gate"]
        O4["事件总线 EventBus"]
        O5["审计日志 Audit"]
    end

    subgraph AGENT["智能层 · Agent 子系统"]
        G1["Router / 分类器"]
        G2["Agent Registry（注册表）"]
        G3["CrashAgent 崩溃"]
        G4["ANRAgent 卡顿"]
        G5["MemoryAgent OOM"]
        G6["NetworkAgent 网络"]
        G7["PerfAgent 性能"]
        G8["BusinessAgent 业务逻辑"]
        G9["GeneralAgent 兜底"]
        G10["LLM Client（Provider 注册表：CLI / SDK / 网关）"]
        G11["Prompt 模板库"]
    end

    subgraph CAP["能力层 · 工具总线 Toolbox"]
        C1["MCP Client（stdio / Streamable HTTP / legacy SSE）"]
        C2["Jira REST Client（附件下载 / 走单）"]
        C3["Git Service（clone / branch / commit / push）"]
        C4["Source Index Service（AST + 向量 + blame）"]
        C5["Log Analyzer（解析 / 解压 / 时间线）"]
        C6["File Sandbox（工作副本写保护）"]
        C7["Build/Test Runner（编译 / 单测 / lint）"]
    end

    subgraph INFRA["基础设施层"]
        I1["SQLite 本地库（任务/报告/审计）"]
        I2["配置管理 Config（项目/模板/路由规则）"]
        I3["凭证保管 Vault（系统钥匙串）"]
        I4["工作区 Workspace（工单工作目录 / 源码副本）"]
    end

    subgraph EXT["外部系统"]
        E1["Jira（MCP Server / REST API）"]
        E2["LLM 网关 / 本地模型"]
        E3["Git 远端（平台无关的普通分支推送）"]
    end

    UI --> ORCH
    ORCH --> AGENT
    ORCH --> CAP
    AGENT --> CAP
    CAP --> INFRA
    CAP --> E1
    AGENT --> E2
    CAP --> E3
```

**分层说明**

| 层         | 职责                                  | 关键约束                                                     |
| ---------- | ------------------------------------- | ------------------------------------------------------------ |
| 表现层     | 任务、报告、diff、审批交互            | 只读状态渲染 + 显式确认动作，不直接触达文件系统              |
| 编排层     | 旧基线中的状态流转、串联、门禁        | 目标拆为引擎/定义/模块；每类状态一个权威，受保护写经策略/效果边界 |
| 智能层     | 分类、分析、定位、方案生成            | 无文件写权限；只能产出「方案」与「patch 建议」，由编排层落盘 |
| 能力层     | MCP/REST/git/索引/日志/构建等原子能力 | 每个能力 = 一个可审计的工具调用                              |
| 基础设施层 | 持久化、配置、凭证、工作区            | 凭证只进钥匙串；源码副本隔离在 Workspace                     |

---

## 4. 模块职责划分

| 模块              | 归属   | 职责                                                                                                                              | 关键接口                                    |
| ----------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| TaskFSM           | 编排层 | 任务生命周期状态机（§6），事件驱动流转                                                                                            | transition(taskId, event)                   |
| Pipeline          | 编排层 | 按节点串接能力与 Agent，支持断点续跑                                                                                              | run(taskId, fromNode)                       |
| Gate              | 编排层 | 四道人工门禁（方案/提交/推送/走单）                                                                                               | requestApproval(kind, payload)              |
| Audit             | 编排层 | 全量事件落库，可回放                                                                                                              | record(event)                               |
| Router            | 智能层 | 依据日志分析结论做原因分类，选出目标 Agent                                                                                        | route(analysis) → agentId[]                 |
| AgentRegistry     | 智能层 | 注册/发现 Agent，管理 Agent 能力描述与适用条件                                                                                    | resolve(category)                           |
| 各专用 Agent      | 智能层 | 针对特定故障域的分析/定位/方案生成                                                                                                | analyze(ctx) → AnalysisReport               |
| LLM Client        | 智能层 | Model Transport、Tool Call/Result 归一化、超时/用量及受配置的降级；不负责 Script Tool 的执行或授权                                 | chat / tool turn                           |
| Agent Runtime     | 智能层 | Codex/Claude SDK 适配、会话取消与受控 Workflow Gateway；不拥有应用 Skill 目录和 Trust Grant                                       | execute / resume / cancel                  |
| MCP Client        | 能力层 | initialize、工具目录/调用、stdio、Streamable HTTP 和 legacy SSE；连接代次及请求恢复按当前传输契约执行                              | McpManager / call                          |
| Skill Execution   | 能力层 | 完整包导入、invoke/runTool 接收回执、事件、取消与宿主确认产物；与工单 TaskRunner 分开                                               | applicationSkill.*                         |
| Skill Runtime     | 能力层 | Catalog、不可变 Activation、内容绑定 Trust、显式环境准备和声明脚本执行；本机 Runner 不宣称 OS 沙箱                                 | load / preparedExecution / start           |
| Jira REST Client  | 能力层 | 附件下载、transition、comment、fields 更新                                                                                        | downloadAttachment(id), transition(key, id) |
| Git Service       | 能力层 | 分支、diff、commit、push，全部可审计                                                                                              | commit(msg), push(remote, branch)           |
| Source Index      | 能力层 | 源码索引构建与语义/符号检索                                                                                                       | locate(symbols, stacktrace)                 |
| Log Analyzer      | 能力层 | 日志解压、结构化、堆栈提取、错误聚类                                                                                              | analyzeLogs(paths)                          |
| File Sandbox      | 能力层 | 限定写入范围 = 当前工单工作副本目录                                                                                               | write(relPath, content)                     |
| Build/Test Runner | 能力层 | 修复后编译/单测/lint 预检                                                                                                         | precheck(branch)                            |

---

## 5. 数据模型

> S16 补充：除任务域 ER 外，客户端 UI 状态另有两张轻量表（migration v2，不参与任务域关系）：`pull_state`（条件指纹→拉取游标/进度，UI §5.2）与 `filter_preset`（收藏筛选器，UI §5.1）。

```mermaid
erDiagram
    TICKET ||--o| TASK_SESSION : "对应"
    TASK_SESSION ||--o{ ANALYSIS_REPORT : "产生"
    ANALYSIS_REPORT ||--o{ FIX_PLAN : "给出"
    FIX_PLAN ||--o| PATCH_SET : "包含"
    TASK_SESSION ||--o{ COMMIT_RECORD : "产生"
    TASK_SESSION ||--o| VERIFICATION : "进入"
    TASK_SESSION ||--o{ AUDIT_EVENT : "记录"
    TASK_SESSION ||--o| APPROVAL : "等待"

    TICKET {
        string key "JIRA-1234"
        string title
        string type "Bug"
        string status "Open"
        string assignee
        string description
        json attachments "附件元数据列表"
    }
    TASK_SESSION {
        string id
        string ticketKey
        string phase "状态机当前相位"
        string workspace "工单工作目录"
        json sourceRepos "关联仓库列表（本地/在线双端，多仓库）"
        string branch "修复分支"
    }
    ANALYSIS_REPORT {
        string id
        string category "crash/anr/oom/network/perf/business"
        json hypotheses "根因假设列表(含证据/置信度)"
        string evidence "日志摘录引用"
    }
    FIX_PLAN {
        string id
        string strategy "方案A/B"
        json fileChanges "文件级修改清单"
        string risk "影响面评估"
        string testPlan "测试建议"
        string status "draft/reviewed/applied/rejected"
    }
    PATCH_SET {
        string id
        string diffText "完整 unified diff"
        string baseSha
    }
    COMMIT_RECORD {
        string id
        string hash
        string message
        string branch
        boolean pushed
        string pushRemote
    }
    VERIFICATION {
        string id
        json checklist "构建/测试/diff复核/回归"
        string status "pending/passed/failed"
    }
    APPROVAL {
        string id
        string kind "fixplan/commit/push/transition"
        string status "pending/approved/rejected"
        string approverNote
    }
    AUDIT_EVENT {
        string id
        string taskId
        string actor "ai:crash-agent / human"
        string action "tool_call/mcp_call/gate_approve"
        json payload
        string ts
    }
```

---

## 6. 任务状态机

```mermaid
stateDiagram-v2
    [*] --> QUERYING : 通过 MCP 拉取 Jira 工单列表
    QUERYING --> FETCHED : 工单信息拉取成功
    QUERYING --> FAILED : 单号不存在/无权限
    FETCHED --> LOGS_DOWNLOADED : 附件日志下载/解压完成
    FETCHED --> ANALYZING : 无日志附件（仅靠描述/复现步骤）
    LOGS_DOWNLOADED --> ANALYZING : 开始日志分析
    ANALYZING --> ROUTING : 分析完成、原因分类
    ROUTING --> LOCATING : 路由到目标 Agent，开始源码定位
    LOCATING --> PLAN_READY : 生成根因报告+修复方案
    PLAN_READY --> REVIEWING : 进入人工方案审查
    REVIEWING --> PLAN_READY : 驳回，重新分析
    REVIEWING --> FIXING : 人工批准方案
    FIXING --> FIXED : patch 应用+预检(编译/单测/lint)通过
    FIXING --> PLAN_READY : 预检失败，回退重出方案
    FIXED --> COMMITTED : commit 确认通过
    COMMITTED --> PUSHED : push 确认通过
    PUSHED --> RESOLVED_LOCAL : 客户端本地标记「已解决(待验证)」
    RESOLVED_LOCAL --> VERIFYING : 人工开始验证
    VERIFYING --> RESOLVED_LOCAL : 验证不通过，重新修复
    VERIFYING --> VERIFIED : 验证清单全部通过
    VERIFIED --> TRANSITIONING : 人工点击「走单」
    TRANSITIONING --> DONE : Jira transition 成功
    TRANSITIONING --> VERIFIED : 走单失败，可重试
    FAILED --> [*] : 任务中止/归档
    DONE --> [*]
```

**门禁（Gate）标注**：REVIEWING→FIXING（G1 方案确认）、FIXED→COMMITTED（G2 提交确认）、COMMITTED→PUSHED（G3 推送确认）、VERIFIED→TRANSITIONING（G4 走单确认）。

> 相位图描述的是 `TaskPhase`；人工控制另由 `TaskStatus = RUNNING | PAUSED | ABORTED` 表示。`ABORTED` 为终态且不可恢复，`resume` 仅适用于 `PAUSED`。`FAILED` 是可重试相位，不等同于 `ABORTED`。

---

## 7. 主流程图

下图和 §8 保留早期产品设计的业务节点编号，不等于当前 `TaskRunner` 的 `nodeIndex` 或真实副作用发生点。当前 N1-N16、日志 Agent、自动/人工分支与恢复行为以[分析流程状态图](analysis-flow-state-diagram.md)为准；独立 Skill 调用见[项目功能流程](project-functional-flows.md)。

```mermaid
flowchart TD
    N0(["启动客户端<br/>加载配置/项目映射/凭证"]) --> N1
    N1["N1 经 MCP 拉取工单列表并选定<br/>(search_issues 待办 → get_issue)"] --> N2
    N2["N2 获取工单详情<br/>标题/描述/状态/组件/附件"] --> N3
    N3{"N3 存在日志附件?"} -->|是| N4
    N3 -->|否| N5
    N4["N4 下载并解压日志<br/>(REST 兜底下载附件)"] --> N5
    N5["N5 日志分析<br/>Log Analyzer 结构化+堆栈提取"] --> N6
    N6["N6 原因分类 + Agent 路由<br/>Router 选出目标 Agent"] --> N7
    N7["N7 源码定位<br/>Agent + 源码索引定位嫌疑点"] --> N8
    N8["N8 生成根因报告 + 修复方案<br/>(含 diff 预览与影响面)"] --> N9
    N9{"N9 人工确认方案?"} -->|驳回| N6
    N9 -->|批准| N10
    N10["N10 应用修复<br/>(Sandbox 写工作副本)"] --> N11
    N11{"N11 预检<br/>编译/单测/lint?"} -->|失败| N6
    N11 -->|通过| N12
    N12["N12 commit skill 渲染并本地提交<br/>(人工确认 commit message)"] --> N13
    N13["N13 Push 到远端<br/>(人工确认远端/分支)"] --> N14
    N14["N14 客户端标记已解决<br/>本地状态=待验证, 回写 Jira 评论"] --> N15
    N15{"N15 人工验证<br/>构建/测试/diff复核?"} -->|不通过| N6
    N15 -->|通过| N16
    N16["N16 人工点击走单<br/>弹出走单确认(目标状态/评论/修复版本)"] --> N17
    N17["N17 同步 Jira 走单<br/>REST transition + 评论 + resolution"] --> N18
    N18(["完成 / 归档<br/>全量审计落库"])
```

> 图注：菱形为**人工决策/门禁节点**；N6/N7/N8 由 Agent 子系统执行；N10/N12/N13/N17 为写操作节点，全部经过 Gate。

---

## 8. 每个节点的细节描述

### N0 启动与初始化

| 项       | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入     | 用户启动命令（GUI 或 jira-agent CLI）                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 处理     | ① 读取全局配置 ~/.mx-jira-agent/config.json（Jira 实例地址、MCP 服务器定义、LLM 端点、commit 模板）；② 从系统钥匙串读取 Jira PAT 与 Git 凭证；③ 检查/拉起 MCP 服务器子进程（stdio）或拨测 MCP HTTP 端点；④ 加载「项目 → 源码仓库」映射表（多对多：工单所属项目可映射多个仓库，仓库支持本地目录或在线 URL 双端，§11.1）；⑤ 校验仓库可用性：本地目录存在性检查；在线仓库按 clone 配置处理——默认不 clone（按需只读拉取建索引），浅克隆模式同步到工作区后建索引（§11.2） |
| 输出     | 就绪态；仪表盘通过 MCP 自动拉取并显示「我的待办」列表                                                                                                                                                                                                                                                                                                                                                                                                                |
| 异常     | MCP 服务器启动失败 → 提示检查 npx jira-mcp-server 安装与配置；凭证缺失 → 引导 PAT 配置向导                                                                                                                                                                                                                                                                                                                                                                           |
| 人机交互 | 首次安装的配置向导（实例地址 / PAT / LLM 接入（Provider 注册表：本地 CLI / 打包 SDK + key / 网关） / 源码仓库配置：本地目录 + 在线仓库 + 多仓库映射）                                                                                                                                                                                                                                                                                                                |

### N1 查询 Jira 工单

| 项   | 内容                                                                                                                                                                                                                                                                   |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 必须输入模块名称（内部映射为 Jira 项目标识）；应用将项目范围固定写入 JQL。关键字、时间段、人名、邮箱、多状态等为可选附加条件；空附加条件表示全量拉取该模块；增量拉取接着上次游标继续（UI 分册 §5.1/§5.2）                                                              |
| 处理 | ① MCP Client 从所选服务器的 `list_tools` 自动识别 JQL 搜索能力，并按 `inputSchema` 组装 JQL 与分页参数；② 用户在列表中选定目标工单；③ 自动识别单条读取能力并按 Schema 传入工单键；若没有单条读取能力，则用精确 key JQL 查询；记录 MCP 调用审计事件（工具名/入参/耗时） |
| 输出 | 工单核心字段：key、标题、类型（Bug/Task/Story）、状态、优先级、指派人、组件、标签                                                                                                                                                                                      |
| 异常 | 服务器未 READY 或未暴露可识别搜索能力 → 提示检查 MCP 状态与工具清单；选中工单不存在（已被他人修改）→ 刷新列表重选；401/403 → 提示 MCP 服务器授权失效                                                                                                                   |
| 备注 | Jira MCP 配置只保存服务器 id，不要求用户填写任何工具名；工单读取不自动降级 Jira REST                                                                                                                                                                                   |

### N2 获取工单详情

| 项   | 内容                                                                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 输入 | N1 返回的工单 key                                                                                                                                            |
| 处理 | 拉全量：描述（Jira 富文本 → Markdown）、附件列表（文件名/大小/MIME/上传时间）、关联的 commit/PR、评论（可选）、修复版本/环境字段（影响版本、设备型号、分支） |
| 输出 | 本地 TICKET 记录；附件元数据列表；结构化上下文注入 Agent 上下文                                                                                              |
| 异常 | 富文本转换失败 → 保留原文降级；超大描述截断并标注                                                                                                            |
| 备注 | 环境类字段对 Agent 分类非常关键（如「Android 14 折叠屏」），需保留原始字段 ID 供分类器使用                                                                   |
| 关联 | 重复问题查找（一键获取 / 按单号，跨项目跨版本；依据标题/中间描述/问题原因/解决步骤 AI 分析）与 Jira 克隆见 D13 与 UI 分册 §5.3                               |

### N3 日志附件判断

| 项       | 内容                                                                                                                                                                           |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 输入     | 附件元数据列表                                                                                                                                                                 |
| 处理     | 规则匹配：扩展名 .log/.txt/.gz/.zip/.trace/.dmp/.xlog，或文件名含 log/crash/trace/dump；大小阈值（如 >100MB 提示用户确认）；识别「主日志 + 配套文件」（如 tombstone + logcat） |
| 输出     | 待下载清单 / 空                                                                                                                                                                |
| 异常     | 无附件但有堆栈粘贴在描述/评论中 → 走「描述内堆栈」路径直接进 N5                                                                                                                |
| 人机交互 | 超大附件（如 >500MB）弹确认，避免误占磁盘                                                                                                                                      |

### N4 下载并解压日志

| 项   | 内容                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 待下载附件清单                                                                                                                                                                                                                                                                                                                                                                                       |
| 处理 | ① 优先尝试 MCP 附件工具（如 download_attachment），不存在则 **REST 兜底** GET /rest/api/3/attachment/content/{id}（带 PAT）；② 下载到**日志下载目录 <downloadRoot>/<ticketKey>/**——downloadRoot **默认系统 Download 文件夹**（~/Downloads），以 Jira 单号为子目录命名，可在**设置界面指定路径**（config workspace.downloads.root）；③ 按扩展名解压（gz/zip/tar），统一为可读文本；④ 校验大小与校验和 |
| 输出 | 本地日志文件集合 + 元数据（来源附件、原始名）；下载路径 <downloadRoot>/<ticketKey>/                                                                                                                                                                                                                                                                                                                  |
| 异常 | 下载失败重试 3 次后标记失败；解压炸弹防护（限制展开大小）；二进制非文本文件转 hexdump 头部分析                                                                                                                                                                                                                                                                                                       |
| 安全 | 解压使用受限目录，防路径穿越（zip-slip 防护）                                                                                                                                                                                                                                                                                                                                                        |

### N5 日志分析（Log Analyzer）

| 项   | 内容                                                                                                                                                                                                                                                                                                                     |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 输入 | 本地日志文件集合 + 工单描述上下文                                                                                                                                                                                                                                                                                        |
| 处理 | ① 结构化：识别日志框架格式（logcat、tombstone、Crashlytics、xlog、普通文本）并归一化为时间线；② **提取关键证据**：崩溃堆栈、ANR trace（main 线程）、OOM 信息（OutOfMemoryError / GC 频次 / 内存水位）、网络错误码、FATAL 关键字；③ 时间窗口裁剪：聚焦异常前后 N 秒；④ 对超长日志分段送入 LLM（map-reduce），输出证据摘要 |
| 输出 | 结构化分析结果：{ 异常类型候选, 堆栈, 关键帧, 错误码, 相关线程, 时间线摘要, 置信度 }                                                                                                                                                                                                                                     |
| 异常 | 日志不可解析 → 交给 GeneralAgent 只凭描述分析，并标注「无有效日志证据」                                                                                                                                                                                                                                                  |
| 备注 | 本节点由「确定性解析器」与 LLM 混合完成：解析器做结构，LLM 做语义归纳，二者结果合并，避免 LLM 幻觉覆盖硬证据                                                                                                                                                                                                             |

### N6 原因分类 + Agent 路由

| 项   | 内容                                                                              |
| ---- | --------------------------------------------------------------------------------- |
| 输入 | N5 结构化分析结果                                                                 |
| 处理 | **Router**（LLM 分类器，函数调用输出严格枚举）：按 crash                          | anr | oom | network | perf | business | unknown 分类，输出分类 + 理由 + 置信度；置信度低于阈值或候选多类时输出「多 Agent 并行分析」指令；Agent Registry 按分类解析出目标 Agent（§10） |
| 输出 | 目标 Agent（一个或多个）及传入上下文                                              |
| 异常 | 分类 unknown → GeneralAgent 兜底                                                  |
| 备注 | Router 输出走 JSON Schema 校验，防枚举外值；分类结果写入 ANALYSIS_REPORT.category |

### N7 源码定位

| 项   | 内容                                                                                                                                                                                                                        |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 分类结果、堆栈/关键帧、源码索引（§11）                                                                                                                                                                                      |
| 处理 | 目标 Agent 执行定位：① 符号级：堆栈中的类/方法名 → AST 索引直接命中文件与行号；② 语义级：异常描述 → 向量检索相关模块；③ 证据关联：git blame 找出最近改动与关联 commit/Jira 单；④ Agent 读取嫌疑文件上下文（按行窗）理解逻辑 |
| 输出 | 嫌疑点列表 { 仓库(repoId), 文件, 行号, 函数, 命中方式(符号/语义/blame), 置信度, 理由 }                                                                                                                                      |
| 异常 | 符号未命中（混淆/脱糖）→ 用映射文件（mapping）还原；仓库未配置或不可用 → 提示用户在「源码仓库配置」中添加本地目录或在线仓库后重试                                                                                           |
| 备注 | 定位结果必须带「证据溯源」，供 N9 人工审查与审计                                                                                                                                                                            |

### N8 生成根因报告 + 修复方案

| 项   | 内容                                                                                                                                                                          |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 嫌疑点列表、日志证据、工单上下文                                                                                                                                              |
| 处理 | Agent 产出：① **根因假设**（1~3 条，含证据链、置信度、排除项）；② **修复方案**（每方案给出：改哪些文件、diff 预览、影响面、风险、建议测试）；③ 方案对比（推荐其一并说明理由） |
| 输出 | ANALYSIS_REPORT + FIX_PLAN（status=draft）+ PATCH_SET（diff 文本）；报告可随时导出为 Markdown / HTML 存本地（§8 N18）                                                         |
| 异常 | Agent 无法给出可信方案 → 降级为「人工分析报告」并中止流程（进入 FAILED，供人工处理）                                                                                          |
| 备注 | 方案必须引用源码行号与日志证据行，便于人工核对                                                                                                                                |

### N9 人工确认方案（门禁 G1）

| 项   | 内容                                                                                                                                                               |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 输入 | 报告 + diff 预览                                                                                                                                                   |
| 处理 | UI 双栏展示：左 = 根因与证据；右 = diff（语法高亮、逐文件折叠）；用户可选：**批准**（选方案 A/B）/ **驳回**（附意见，如「怀疑证据不足」）/ **编辑**（人工改 diff） |
| 输出 | APPROVAL(kind=fixplan) 记录 + 批准的 FIX_PLAN                                                                                                                      |
| 异常 | 驳回 → 意见注入 Agent 上下文，回 N6 重新分析（保留已发现证据，避免重复劳动）                                                                                       |
| 备注 | 这是全流程最重要的门禁；diff 展示须完整（不截断），并提供「仅看变更摘要」模式                                                                                      |

### N10 应用修复

| 项   | 内容                                                                                                                                                       |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 批准的 FIX_PLAN / PATCH_SET                                                                                                                                |
| 处理 | 在工单专属分支上应用 patch（git apply / 文件写），**所有写入经 File Sandbox 限制在工作副本目录**；写前自动保存 baseSha；若人工编辑过 diff 则以人工版本为准 |
| 输出 | 工作副本变更 + 变更文件清单                                                                                                                                |
| 异常 | patch 无法应用（上下文漂移）→ 转 Agent 重新生成并回 N9                                                                                                     |
| 安全 | 禁止 Agent 执行任意命令；所有写文件路径白名单校验（必须在工作副本内，且不在 .git 下）                                                                      |
| 备注 | 在线仓库 clone: none 时，先经人工确认自动浅克隆到工作区（§11.1）再应用修复                                                                                 |

### N11 预检（编译 / 单测 / lint）

| 项   | 内容                                                                                                      |
| ---- | --------------------------------------------------------------------------------------------------------- |
| 输入 | 变更后的工作副本                                                                                          |
| 处理 | Build/Test Runner 执行最小预检集：① 编译（增量编译受影响模块）；② 相关单测；③ lint/格式化；结果结构化返回 |
| 输出 | 预检报告（通过 / 失败项明细）                                                                             |
| 异常 | 失败 → 失败信息反馈给 Agent 迭代修复（最多 N 轮，N 可配置），仍失败则回 N6                                |
| 备注 | 预检命令由项目配置提供（每项目可配 precheck.command），客户端只做编排不内置构建系统                       |

### N12 生成 commit 并本地提交（门禁 G2）

| 项       | 内容                                                                                                                                                                                                                                                                               |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入     | 变更文件 + 预检通过报告                                                                                                                                                                                                                                                            |
| 处理     | ① 按 commit skill（§12.4，默认 commit.conventional，运行期可切换）渲染 commit message：变量注入 → prompt 渲染 → 规则校验（失败重试 1 次），body 含根因与证据摘要，自动附 Closes MX-1234 或按项目规范；② 展示 message 预览 + 变更统计，人工确认/修改（G2）；③ git commit 落本地分支 |
| 输出     | COMMIT_RECORD（hash/message/branch）                                                                                                                                                                                                                                               |
| 异常     | commit 失败（hook 拒绝等）→ 展示 hook 输出，供人工处理                                                                                                                                                                                                                             |
| 人机交互 | G2：commit message 可编辑确认                                                                                                                                                                                                                                                      |

### N13 Push 到远端（门禁 G3）

| 项   | 内容                                                                                                             |
| ---- | ---------------------------------------------------------------------------------------------------------------- |
| 输入 | 本地 commit                                                                                                      |
| 处理 | 确认对话框展示：远端、分支名、将推送的 commit 列表、diff stat；确认后 git push；推送成功后记录 pushRemote 与结果 |
| 输出 | COMMIT_RECORD.pushed=true                                                                                        |
| 异常 | 远端已存在分支/冲突 → 提示拉取并 rebase（rebase 冲突转人工处理，AI 不自动解冲突）；权限不足 → 提示换凭据         |
| 备注 | v1 只推送普通 `refs/heads/*` 分支并回读 commit；不调用 GitLab/GitHub API，也不支持 Gerrit 评审提交（ADR-018）    |

### N14 客户端标记已解决（本地）

| 项   | 内容                                                                                                                                                                                                          |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 推送成功结果                                                                                                                                                                                                  |
| 处理 | ① 本地任务状态 → RESOLVED_LOCAL（仅在客户端，**不动 Jira**）；② 可选：回写 Jira 评论「已提交修复 commit <hash>，待验证」（该评论为只增操作，走确认）；③ 生成验证清单：构建通过、单测通过、diff 复核、回归建议 |
| 输出 | VERIFICATION(pending) + 本地「待验证」徽标                                                                                                                                                                    |
| 异常 | 评论回写失败不影响主流程（提示重试）                                                                                                                                                                          |
| 备注 | 「本地已解决」与「Jira 已解决」严格分离，避免 AI 未经验证改单                                                                                                                                                 |

### N15 人工验证（门禁内嵌）

| 项   | 内容                                                                                  |
| ---- | ------------------------------------------------------------------------------------- |
| 输入 | 验证清单                                                                              |
| 处理 | 用户在客户端逐项勾选/或本地跑验证脚本自动填表；客户端可一键展示「最终 diff 复核」视图 |
| 输出 | VERIFICATION.status = passed / failed                                                 |
| 异常 | 不通过 → 意见回注 Agent，回 N6（新分支或当前分支继续迭代）                            |
| 备注 | 验证必须由人完成；客户端只提供证据聚合与便利，不自动判定「通过」                      |

### N16 人工点击走单（门禁 G4）

| 项   | 内容                                                                                                                                                                                                                                                  |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 验证通过状态                                                                                                                                                                                                                                          |
| 处理 | 由走单 skill（§13.2，动态可配置）预填 G4 弹窗：目标 Jira 状态（如 Resolved / 自定义）、resolution 字段（Fixed/Done）、修复版本（可选）、追加评论（默认含 commit hash 与验证结论）、是否同时修改指派人（可选）；人工可修改本次参数（不改 skill）后确认 |
| 输出 | APPROVAL(kind=transition) 记录                                                                                                                                                                                                                        |
| 异常 | 用户取消 → 停留在 VERIFIED，可稍后再走                                                                                                                                                                                                                |
| 备注 | transition 目标状态从 Jira 工作流 API 动态拉取（见 §13），展示**当前状态可达**的合法流转，防误走                                                                                                                                                      |

### N17 同步 Jira 走单

| 项   | 内容                                                                                                                                                                                                      |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 走单确认参数                                                                                                                                                                                              |
| 处理 | ① 执行走单 skill 规则校验；② 拉取可用 transition 列表校验目标合法；③ 调 POST /rest/api/3/issue/{key}/transitions（带 fields：resolution、comment、fixVersion）；④ 轮询确认状态已变更；⑤ 全量记录 API 响应 |
| 输出 | 工单新状态 + 客户端状态 DONE                                                                                                                                                                              |
| 异常 | transition 失败（无权限/校验不通过）→ 展示服务端错误，状态回 VERIFIED 可重试；乐观锁冲突 → 重新拉取工作流                                                                                                 |
| 备注 | 优先尝试 MCP transition_issue 工具（若服务器暴露），失败降级 REST；二者结果一致性以 REST 回查为准                                                                                                         |

### N18 完成与归档

| 项   | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 输入 | 走单成功                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 处理 | 任务置 DONE；自动生成分析报告并支持导出：**Markdown / HTML 双格式**，文件名**默认 <JIRA-KEY>**（如 MX-1234-analysis-report.md），可手动输入修改；默认保存到 ~/.mx-jira-agent/reports/<key>/，可另存为任意目录；报告内容含：工单信息、证据、根因假设、嫌疑点、修复方案、diff 摘要、验证结论、commit、走单结果、审计摘要；产出总结页：时间线（每节点耗时）、Agent 消耗、最终 commit、Jira 新状态；审计日志封存；工作区可选清理（保留日志副本 N 天可配置） |
| 输出 | 归档任务 + 全量审计                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 备注 | 总结页支持「一键复制复盘报告」用于周报/复盘；CLI：jira-agent report export --format md                                                                                                                                                                                                                                                                                                                                                                  | html --task <KEY> --name <文件名>；导出动作入审计 |

---

## 9. MCP 集成设计

> 多 MCP 服务器接入、三种传输、手动配置（UI/CLI/JSON）、路由与降级链的完整方案见 **docs/architecture/mcp-multi-server-design.md**，本节为概要。

### 9.1 拓扑

```mermaid
flowchart LR
    C["客户端 (Node 主进程)<br/>自研基础 MCP Client"]
    S1["jira-mcp-server<br/>(stdio 子进程)"]
    S2["公司 MCP 网关<br/>(Streamable HTTP / legacy SSE)"]
    J["Jira 实例"]
    R["Jira REST API<br/>(PAT, 兜底)"]
    C -->|stdio| S1 --> J
    C -->|HTTP| S2 --> J
    C -->|"REST (附件下载/transition/comment)"| R
```

### 9.2 能力矩阵（MCP 工具 vs REST 兜底）

| 能力          | MCP 工具（示例命名）                     | REST 兜底端点                           | 说明                                                                                                                          |
| ------------- | ---------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 查工单        | get_issue, search_issues, jira_get_issue | GET /rest/api/3/issue/{key}             | MCP 为主                                                                                                                      |
| 查附件元数据  | 随 issue 返回                            | GET .../issue/{key}?fields=attachment   | —                                                                                                                             |
| 下载附件      | 多数 Server 未暴露                       | GET /rest/api/3/attachment/content/{id} | **必须 REST**                                                                                                                 |
| 添加评论      | add_comment                              | POST .../issue/{key}/comment            | 双通道                                                                                                                        |
| 走单          | transition_issue（部分 Server 有）       | POST .../issue/{key}/transitions        | 双通道，REST 为准                                                                                                             |
| 查工作流      | —                                        | GET .../issue/{key}/transitions         | **必须 REST**                                                                                                                 |
| 批量查询      | search_issues (JQL)                      | GET /rest/api/3/search?jql=             | 用于待办列表；JQL 由多条件筛选面板生成（时间段/人名/邮箱/多状态等，AND 组合，UI 分册 §5.1）；startAt 游标支持增量拉取（§5.2） |
| 创建/克隆工单 | 部分 Server 暴露 create_issue            | POST /rest/api/3/issue                  | 重复问题克隆整理（UI 分册 §5.3）                                                                                              |

### 9.3 设计要点

1. **MCP 生命周期管理**：客户端内置 MCPConnection 管理器，负责 initialize → capability 协商 → list_tools → call_tool；stdio 模式由主进程 spawn 子进程并保活（崩溃自动重启，重启期间降级 REST）。
2. **统一工具抽象**：对上层 Agent 暴露 tools.jira.getIssue() 等统一接口，内部按能力矩阵自动选择 MCP 或 REST，上层无感知；所有调用（无论通道）统一记审计。
3. **版本协商**：MCP 协议版本不匹配时提示升级 jira-mcp-server 或网关。
4. **敏感数据**：Jira PAT 只保存在系统钥匙串，MCP 服务器通过环境变量注入，不写入配置文件。

---

## 10. Agent 路由与多智能体设计

> 详细方案（SPI 接口、三种扩展方式、两级路由、四种编排模式、Handoff/仲裁/记忆）见 **docs/architecture/agent-routing-orchestration-design.md**，本节为概要。

### 10.1 路由架构

```mermaid
flowchart TB
    A["N5 日志分析结果"] --> R["Router 分类器<br/>(LLM + JSON Schema 枚举输出)"]
    R -->|crash| C["CrashAgent"]
    R -->|anr| D["ANRAgent"]
    R -->|oom| E["MemoryAgent"]
    R -->|network| F["NetworkAgent"]
    R -->|perf| G["PerfAgent"]
    R -->|business| H["BusinessAgent"]
    R -->|unknown / 低置信| I["GeneralAgent（兜底）"]
    R -. "多类并存 → 并行分析 → 结果仲裁" .-> PAR["并行执行 2~3 个 Agent<br/>再由仲裁器汇总"]
    C & D & E & F & G & H & I --> OUT["统一输出: 根因假设 + 嫌疑点 + 修复方案"]
```

### 10.2 Agent 定义

每个 Agent 统一实现接口 analyze(AgentContext) → AnalysisReport，差异化部分为 **System Prompt、可用工具集、领域知识注入**。

| Agent         | 适用故障            | 领域知识注入                           | 特权工具             |
| ------------- | ------------------- | -------------------------------------- | -------------------- |
| CrashAgent    | 崩溃/闪退/tombstone | 堆栈符号化规则、native/java 崩溃模式库 | 符号还原（mapping）  |
| ANRAgent      | 卡顿/ANR/主线程阻塞 | 主线程耗时规范、trace 读法             | 线程状态解析器       |
| MemoryAgent   | OOM/内存泄漏/GC     | 内存水位基线、泄漏模式库               | 内存图表解析（可选） |
| NetworkAgent  | 请求失败/超时/弱网  | 错误码语义表、重试策略规范             | 抓包摘要解析         |
| PerfAgent     | 启动慢/掉帧/耗电    | 性能基线、Profile 规则                 | 采样数据解析         |
| BusinessAgent | 逻辑错误/状态错误   | 业务领域知识（项目配置注入）           | 业务日志解析         |
| GeneralAgent  | 兜底                | 通用排障方法论                         | 全量只读工具         |

### 10.3 协作与仲裁

- **上下文**：AgentContext = { ticket, evidence(日志摘要/堆栈), sourceIndex, projectConfig, history(驳回意见) }，通过共享结构传递，Agent 间不共享对话。
- **并行仲裁**：Router 输出多类时并行跑多个 Agent，各自产出报告；仲裁器（LLM）按「证据强度 + 方案自洽性 + 影响面」选主报告，落选报告存档供人工参考。
- **工具白名单**：所有 Agent 只能调 Toolbox 的**只读工具**（查工单、读源码、检索、读日志）；写操作（写文件、git commit/push、走单）由编排层代执行，Agent 无权直调。

### 10.4 LLM 接入形态（本地 CLI 调起 / 打包 SDK / 多 Provider 可选）

| 形态              | 载体                       | 支持                                                                                                                             | key / 凭证                                                                               | 说明                                                                                     |
| ----------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| 本地 CLI 调起     | 子进程托管（同 MCP stdio） | **claude**（claude -p --output-format json）、**codex**（codex exec --json）、**codebuddy**（codebuddy -p --output-format json） | 环境变量注入（vault:// 引用）：ANTHROPIC_API_KEY / OPENAI_API_KEY / CodeBuddy 本地登录态 | CLI 自带工具循环，审计降级为进程级；受限环境运行                                         |
| 打包 SDK + 配 key | 客户端内置依赖             | **@anthropic-ai/sdk**（Claude Messages）、**@openai/codex**（Codex SDK）、openai SDK（任意 OpenAI 兼容端点）                     | apiKey: vault://<条目>；baseUrl 可指向官方或内网网关                                     | 请求级可控、审计完整；codex SDK 支持自定义 provider，可指向本地 Ollama/vLLM 实现完全离线 |
| 网关 / 本地推理   | HTTP 协议                  | 内网 LLM 网关、vLLM、Ollama                                                                                                      | 同上                                                                                     | 默认主通道，数据不出内网                                                                 |

- **Model Transport 与 Agent Runtime 分离**：`llm.providers` 只声明 HTTP/OpenAI-compatible、Anthropic 和 CLI Transport；Codex SDK、Claude Agent SDK、in-process Agent 由 `AgentRuntimeRegistry` 独立注册。Workflow 不再使用含义不清的 `kind: sdk`。
- **Provider/Profile**：Workflow 自有 Profile 记录 `native-config`、`imported-profile`、`local-proxy` 来源、版本、revision、配置 Hash 和有效期。外部工具只通过 Local Proxy、官方导出或公开接口接入，不读写 CC Switch 私有 SQLite；凭证只保留 Vault 引用。
- **显式降级**：默认只调用 `llm.default` 一个 Provider；跨厂商 fallback 必须在 `llm.fallback.providerIds` 中显式声明，并在任务快照中冻结。

```json
{
  "llm": {
    "default": "gw-internal",
    "providers": [
      {
        "id": "gw-internal",
        "kind": "api",
        "protocol": "openai-compatible",
        "baseUrl": "https://llm-gw.example.com/v1",
        "apiKey": "vault://gw-key",
        "model": "reasoning-model"
      },
      {
        "id": "cli-claude",
        "kind": "cli",
        "command": "claude",
        "args": ["-p", "--output-format", "json"]
      }
    ],
    "fallback": {
      "enabled": false,
      "providerIds": [],
      "requireExplicitApproval": true
    }
  }
}
```

Codex SDK 与 Claude Agent SDK 不写入上述 `llm.providers`，而是分别使用 `AgentRuntimeRegistry` 的 `codex-local` 与 `claude-agent-sdk` runtime provider；任务启动时将所选 Profile、Runtime、版本、权限、MCP/Skill 清单和外发边界冻结为不可变快照。

- **CLI 形态约束**：① 工具循环在 CLI 进程内部，审计粒度降级为进程级（命令、耗时、stdout 流摘要），逐步解析输出流还原步骤；② 受限环境运行（仅工作副本只读 + 无网络写入），危险写操作仍受编排层 Gate 管控；③ 仅在用户显式选择该 provider 时启用。
- **合规开关（沿用 D4）**：官方 API 直连（含 CLI 默认连官方账号体系）默认关闭，需用户显式同意外发；内网网关 / 本地推理 / codex 指向本地模型无外发风险，默认可用。

---

## 11. 源码定位方案

### 11.1 源码仓库配置（本地 / 在线双端 + 多仓库）

| 端   | 配置                                                                                                                             | 说明                                                                                                                                                                                                            |
| ---- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本地 | kind: local, path: /Users/me/dev/main-app                                                                                        | 直接使用本机源码目录，实时反映工作区改动（含未提交修改），适合日常开发                                                                                                                                          |
| 在线 | kind: remote, url: git@git.example.com:mx/main-app.git, branch: develop, auth: vault://git-cred, **clone: none(默认) / shallow** | **默认不 clone**（clone: none，索引与定位按需只读拉取）；可选**浅克隆**（clone: shallow，--depth 1 --single-branch 到工作区 ~/.mx-jira-agent/repos/<id>/，支持修复提交）；凭证走 vault，支持 HTTPS+token 或 SSH |

- **多仓库**：项目 ↔ 仓库为**多对多映射**；工单所属项目可挂多个仓库（如主工程 + 组件库 + 协议仓库），定位阶段跨仓库联合检索（§11.3）。
- 配置模型（config.json 的 repositories 段，与 projectRepoMapping 配套）：

```json
{
  "repositories": [
    {
      "id": "main-app",
      "name": "主工程",
      "kind": "local",
      "path": "/Users/me/dev/main-app",
      "projects": ["MX"]
    },
    {
      "id": "net-sdk",
      "name": "网络 SDK",
      "kind": "remote",
      "url": "git@git.example.com:mx/net-sdk.git",
      "branch": "develop",
      "auth": "vault://git-cred",
      "clone": "none",
      "sync": "on-task",
      "projects": ["MX", "NET"]
    }
  ],
  "projectRepoMapping": { "MX": ["main-app", "net-sdk"] }
}
```

- **clone 设置（在线仓库）**：默认 **none（不 clone）**——不建立工作副本，索引与定位按需只读拉取（fetch 指定 commit/文件或远端 API），磁盘占用最小；可选 **shallow（浅克隆）**——git clone --depth 1 --single-branch 到工作区，可定位、修复与提交。切换由用户在仓库配置中显式选择，默认不 clone。
- 同步策略：clone: none → 每次定位按需拉取最新快照；clone: shallow → on-task（任务开始时 fetch 并检测落后）/ manual（手动按钮）/ schedule（定时，默认 30min）；同步只更新工作副本，**不自动修改任何源码**。
- 修复触发：clone: none 的仓库在方案批准（G1）后需要落地修复时，提示「该仓库为在线只读模式」，经人工确认后自动浅克隆到工作区再应用修复（§8 N10）。
- 离线降级：clone: none 且离线 → 无本地副本，定位暂停并提示联网或切换 shallow；clone: shallow 离线 → 使用本地副本继续定位，报告中标注「基于旧快照，落后 N 个提交」。
- 修复执行仍发生在仓库工作副本（shallow 副本或本地目录），提交推送遵循 §12；任务分支与主分支隔离，避免污染在线仓库默认分支。

### 11.2 索引构建（仓库导入时）

```mermaid
flowchart LR
    S["仓库（本地目录 / 在线 clone 副本）"] --> A["AST 符号索引<br/>(类/方法/文件:行号)"]
    S --> V["向量索引<br/>(函数级代码切片 embedding)"]
    S --> B["git 元数据<br/>(blame / 近期提交 / 关联单号)"]
    A & V & B --> IDX["Source Index Service<br/>本地持久化, 增量更新"]
```

| 索引         | 用途                                 | 更新策略                            |
| ------------ | ------------------------------------ | ----------------------------------- |
| AST 符号索引 | 堆栈类名/方法名 → 文件:行号 精确命中 | git hook 或定时增量；改动文件重解析 |
| 向量索引     | 语义检索「鉴权失败逻辑在哪」         | 文件哈希变化时增量 embed            |
| git blame    | 找出最近改动、关联提交、可疑回归点   | 按需实时计算（缓存）                |

> 每个仓库独立建立上述三层索引；多仓库场景由 Source Index Service 维护「仓库前缀」命名空间（repoId:file:line），跨仓库联合检索按项目映射展开候选集。

### 11.3 定位流程（跨仓库）

1. **精确命中**：堆栈符号 → AST 索引（O(1) 查找）；多仓库时按项目映射在全部关联仓库的索引中查找，命中结果带仓库前缀（repoId）。
2. **语义召回**：错误描述/日志关键词 → 跨仓库向量检索 Top-K 候选（默认 20，按项目映射限定仓库范围），Agent 逐个读上下文筛选。
3. **回归关联**：git blame 命中嫌疑文件最近 N 次提交，若提交 message 关联其他 Jira 单 → 交叉引用，提示「可能是 XX 引入的回归」。
4. **证据固化**：每一条嫌疑点必须带命中方式与证据引用，写入报告。

---

## 12. 修复、提交与推送

### 12.1 分支策略（默认）

```mermaid
flowchart LR
    MAIN["目标分支(develop/main)"] --> BR["工作分支 fix/MX-1234-<slug>"]
    BR --> C1["AI patch + 人工修正"]
    C1 --> C2["预检通过"]
    C2 --> C3["commit(模板渲染)"]
    C3 --> C4["push"]
    C4 --> C5["回读远端分支 commit"]
```

- 分支名默认 fix/{KEY}-{short-slug}，项目配置可改；v1 目标必须是普通远端分支。
- 一个工单一个工作副本，隔离互不干扰。

### 12.2 Commit 模板（Skill 驱动，动态可配置）

默认模板（可在项目配置覆盖）：

```text
{type}({scope|key}): {subject}

{body}

{footer}
```

- 变量：{key} {type} {scope} {subject} {body} {footer} {coauthor}
- 默认渲染示例：

```text
fix(MX-1234): 修复启动时偶发 NullPointerException

根因：LaunchTask 在配置未就绪时被并发回调触发。
证据：logcat 08:12:33 FATAL ... LaunchTask.run(LaunchTask.kt:87)
验证：本地编译通过，相关单测 12/12 通过。

Closes MX-1234
```

- 渲染后人工可编辑（G2 门禁），长度/格式可配 lint（如 commitlint 规则）。
- **动态配置 Skill**：模板、变量与校验规则由 commit skill 承载（§12.4 通用机制），支持多套并存、运行期切换；内置默认 skill commit.conventional（即上例风格）。项目级覆盖示例（<workspace>/.mx-jira-agent/skills/commit-conventional.json）：

```json
{
  "skillManifest": 1,
  "id": "commit.conventional",
  "name": "团队提交规范",
  "bindTo": "n12.commit",
  "prompt": "commit-system.md",
  "variables": { "key": "$ticket.key", "summary": "$plan.summary", "hash": "$commit.hash" },
  "rules": [
    {
      "field": "subject",
      "pattern": "^fix\\([A-Z]+-\\d+\\)",
      "required": true,
      "error": "标题缺少单号前缀"
    },
    { "field": "body", "required": true, "error": "正文必须包含根因与证据" }
  ],
  "model": { "temperature": 0.1 },
  "requiresApproval": true
}
```

### 12.3 推送与远端集成

- v1 的 push 走 G3 门禁，只执行平台无关的 `git push <remote> HEAD:refs/heads/<branch>`，随后用远端分支回读确认目标 commit；远端服务品牌不进入产品能力判断。
- v1 不调用 GitLab/GitHub REST，不自动创建或查询 MR/PR，也不执行 Gerrit `refs/for/*` 推送或 Change-Id 管理。源码审计与范围决策见 [REST 端点清单 §3](../contracts/rest-api-endpoints.md#3-v1-不包含代码托管平台-api) 和 [ADR-018](../adr/0018-v1-code-hosting-integration-scope.md)。
- 未来重新引入任一平台时，必须先完成最小权限认证、完整分页、写操作幂等/未知结果对账和真实平台沙箱测试；在这些门槛通过前，不增加配置开关、空适配器或模拟成功路径。

### 12.4 Skill 动态配置机制（通用）

| 项       | 设计                                                                                                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 概念     | Skill = 绑定到特定节点的「Prompt 模板 + 变量注入 + 确定性校验规则 + 模型参数」，是节点行为（提交 / 走单，未来可扩展到方案生成、评论回写）的动态配置单元                                              |
| 三级覆盖 | 内置默认 < 用户级 ~/.mx-jira-agent/skills/ < 项目级 <workspace>/.mx-jira-agent/skills/；合并规则 project > user > builtin（与 MCP 配置同策略），同 id 深度合并                                       |
| 绑定     | bindTo 节点标识（n12.commit、n16.transition）；同一节点可注册多套 skill，运行期在 UI 切换                                                                                                            |
| 运行时   | 加载 → 注入任务上下文变量（$ticket.key / $plan.summary / $commit.hash / $verify.verifier 等）→ 渲染 prompt → LLM 生成 → rules 确定性校验（失败自动重试 1 次，仍失败交人工）→ 人工门禁（G2/G4）→ 执行 |
| 热加载   | 保存即生效；切换只影响后续任务，不改变进行中任务                                                                                                                                                     |
| 版本     | skillManifest 版本化；校验失败逐字段定位（同配置校验）                                                                                                                                               |

> 可视化管理（列表 / 创建 / 导入导出 / 删除恢复 / 设默认）见 UI 分册 **docs/design/ui-design.md §10**。
>
> 本节定义的是固定流水线节点使用的 **Node Skill**。已实现的 **Application Skill** 使用完整 `SKILL.md` 包、资源与显式工具声明，支持 GUI/CLI/MCP 的 Agent 指令调用及直接脚本执行，见[统一 Skill 契约](unified-application-skills.md)和[运行时设计](application-skill-runtime-design.md)。两者不共享 Manifest 或持久化模型；旧 Node Skill 的“文件夹导入并保留脚本正文”不等于安装了可执行工具。

---

## 13. Jira 状态同步与走单

### 13.1 客户端 ↔ Jira 状态映射

| 客户端本地状态           | Jira 状态（示例）                           | 动作                                            |
| ------------------------ | ------------------------------------------- | ----------------------------------------------- |
| 开始处理                 | In Progress                                 | （可选）接单时自动 transition（需配置，默认关） |
| RESOLVED_LOCAL（待验证） | In Progress + 评论「已提交修复 commit xxx」 | 只评论不改状态                                  |
| VERIFIED（已验证）       | 等待人工走单                                | 无自动动作                                      |
| 走单                     | → Resolved/Done（按工作流可达状态）         | transition + resolution + comment + fixVersion  |

> 设计原则：**客户端状态是 Jira 状态的子集投影，除「接单」与「走单」两个显式动作外，客户端绝不自动改 Jira 状态**，保证工单流转全程有人的决策痕迹。

### 13.2 走单实现

```mermaid
sequenceDiagram
    participant U as 用户
    participant C as 客户端
    participant J as Jira REST
    U->>C: 点击「走单」
    C->>J: GET /issue/{key}/transitions
    J-->>C: 可达 transition 列表(含字段要求)
    C->>U: 展示走单确认表单(默认选 Resolve, 要求 resolution)
    U->>C: 确认参数
    C->>J: POST /issue/{key}/transitions {transition.id, fields:{resolution, comment, fixVersions}}
    J-->>C: 204 + 新状态
    C->>J: GET /issue/{key} 回查校验
    J-->>C: 状态确认
    C->>U: 完成, 生成复盘总结
```

- **走单 skill（动态可配置，§12.4）**：G4 弹窗默认值由走单 skill 预填（目标状态、resolution、fixVersion、评论模板），人工可修改本次参数而不改 skill。内置默认 skill transition.default：

```json
{
  "skillManifest": 1,
  "id": "transition.default",
  "name": "默认走单规范",
  "bindTo": "n16.transition",
  "variables": {
    "key": "$ticket.key",
    "hash": "$commit.hash",
    "branch": "$commit.branch",
    "verifier": "$verify.verifier"
  },
  "defaults": { "targetStatus": "Resolved", "resolution": "Fixed", "fixVersionSource": "ticket" },
  "commentTemplate": "已修复并验证：commit {{hash}}（分支 {{branch}}）。验证人：{{verifier}}",
  "rules": [
    { "field": "resolution", "required": true, "error": "必须选择解决结果" },
    { "field": "targetStatus", "in": "$transitions.available", "error": "目标状态不在可达列表" }
  ],
  "requiresApproval": true
}
```

- 校验链路：skill rules → Jira transitions API 可达性校验 → POST transition → 回查；任一环节失败不脏状态（保持 VERIFIED 可重试）。
- 走单失败不脏状态：客户端保持 VERIFIED，展示服务端原始错误，允许重试。
- 所有 transition 请求与响应入审计。

---

## 14. 安全、门禁与审计

### 14.1 四道人工门禁

| 门禁    | 时机 | 确认内容                  | 默认策略           |
| ------- | ---- | ------------------------- | ------------------ |
| G1 方案 | N9   | 根因 + diff 预览          | 必须批准，支持编辑 |
| G2 提交 | N12  | commit message + 变更清单 | 必须确认           |
| G3 推送 | N13  | 远端/分支/commit 列表     | 必须确认           |
| G4 走单 | N16  | 目标状态/resolution/评论  | 必须确认           |

### 14.2 权限与沙箱

- Agent 全程**只读**；文件写入仅通过 File Sandbox，且路径强制限制在工单工作副本目录内（拒绝 .git 内部写入、拒绝符号链接逃逸）。
- git 写操作（commit/push）仅由 Git Service 在 Gate 通过后执行；Git Service 不做 --force、不删分支、不 reset 远端。
- 凭证：Jira PAT / Git token 只存系统钥匙串；日志中脱敏（PAT、token、手机号等正则过滤后再入审计）。
- LLM 出口：源码片段与日志只在「内网网关/本地模型」上分析；发送前按配置做敏感信息脱敏与文件头裁剪（默认每次 ≤ 上下文窗口，逐段发送）。

### 14.3 审计

> 客户端自身开发日志与全链路追踪方案（结构化日志、trace/span、跨进程关联、崩溃诊断包）见 **docs/design/client-logging-tracing-design.md**。与业务审计互补：审计回答「做了什么」，开发日志回答「哪里出错、为什么慢」，两者共享 traceId 可互跳。

- 事件流：{ts, actor(human|ai:agentId|system), action, payload, result} 全量落 SQLite；工具调用记录入参与出参（脱敏版）。
- 支持按任务回放时间线；审计库只增不改，提供导出。

---

## 15. 异常处理与回滚

| 场景                                 | 处理                                                                                                                                                                                    |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP 服务器不可用                     | 自动降级 REST；全部降级后仍失败 → 任务暂停提示                                                                                                                                          |
| LLM 超时/限流                        | 指数退避重试（3 次），失败保留中间产物，可断点续跑                                                                                                                                      |
| 日志解析失败                         | 转 GeneralAgent + 人工补充说明                                                                                                                                                          |
| 方案被驳回                           | 驳回意见注入上下文重新分析，已发现证据保留                                                                                                                                              |
| patch 应用失败                       | 回到方案态重新生成，工作副本可一键还原到 baseSha                                                                                                                                        |
| 预检失败                             | Agent 迭代修复 ≤ N 轮；超限转人工                                                                                                                                                       |
| push 被拒                            | 提示 rebase，冲突转人工；AI 不自动解决冲突                                                                                                                                              |
| 走单失败                             | 保持 VERIFIED 可重试；展示服务端原始错误                                                                                                                                                |
| 用户任意时刻中止（ADR-011/012 修订） | 工作副本保留，任务进入 **ABORTED 终态且不可恢复**；继续处理须创建新任务。原子写操作已发出时等待结果并记录，不做远端回滚                                                                 |
| 整体回滚                             | 对未中止任务可在显式确认后执行本地 git reset --hard baseSha（仅工作副本）并回退业务相位；Jira 侧评论保留并可追加「方案已撤回」说明。ABORTED 任务不因清理或 reset 恢复，继续须创建新任务 |

---

## 16. npm 包结构与安装形态

> 下列单包目录树是早期逻辑视图。当前 as-built 结构为 `packages/*`，主要包包括 `app-main`、`app-ui`、`task-core`、`mcp-client`、`jira-client`、`agent-runtime`、`source-index`、`skill-engine`、`report-engine` 等；实际路径以 workspace 为准。

```text
@jira/jira-agent-client/
├── package.json                # bin: jira-agent; electron 入口
├── src/
│   ├── main/                   # 主进程/CLI：编排层 + 能力层宿主
│   │   ├── fsm/                # 任务状态机
│   │   ├── pipeline/           # 流程引擎
│   │   ├── gate/               # 审批门禁
│   │   ├── audit/              # 审计
│   │   └── services/           # mcp-client / jira-rest / git / sandbox / report（md/html 导出）
│   ├── agents/                 # 智能层
│   │   ├── router/             # 分类器
│   │   ├── registry/           # 注册表
│   │   ├── builtin/            # Crash/ANR/Memory/Network/Perf/Business/General
│   │   └── llm/                # LLM Client（Provider 注册表：CLI/SDK/网关）+ Prompt 模板
│   ├── indexer/                # 源码索引（AST/向量/blame，多仓库/本地在线双端）
│   ├── analyzer/               # 日志分析器
│   ├── shared/                 # 类型、IPC 协议、配置 schema
│   └── renderer/               # React UI（Electron 形态）
├── config/                     # 默认配置与内置 skill
│   ├── default-config.json
│   └── skills/
│       ├── commit-conventional.json
│       └── transition-default.json
└── docs/
```

### 安装形态

| 形态       | 命令                                          | 适用                           |
| ---------- | --------------------------------------------- | ------------------------------ |
| 全局 CLI   | `npm install -g ./dist-packages/jira-app-main-0.1.0.tgz` | 安装已构建的自包含 bundle，生成 `jira-agent`；不启动 Web UI |
| npx 执行   | `npx --package ./dist-packages/jira-app-main-0.1.0.tgz -- jira-agent --help` | 使用本地分发包执行；不代表已发布 npm Registry 包 |
| 桌面安装包 | electron-builder 产出 macOS 应用/DMG、Windows NSIS、Linux AppImage | 与 CLI 共用应用能力；其他平台、签名和公证需各自验收 |

- `scripts/pack-cli.sh` 构建可搬运 bundle，并验证搬迁后的断网空缓存安装/npx、内置 Skill 资源与只读默认权限。工作区包为 private，不承诺 Registry 上存在可安装的发布版本。
- 内置 Skill 随桌面与 CLI 产物提供；外部 MCP 服务、解释器和依赖不在 Agent Run 中自动安装。先启动 GUI 或 `jira-agent host start`，再由 CLI/MCP 调用同一宿主。
- 本机 macOS arm64 未签名应用已有统一 Skill 验收；通知/托盘、跨平台升级和完整兼容矩阵不得据此一并宣称完成。

---

## 17. 实施里程碑

本节保留产品里程碑范围，不再维护第二份完成状态表；当前代码、延期能力及发布门禁以[实现 TODO](../planning/implementation-todo.md)、[细化 Backlog](../planning/refinement-backlog.md)和[验证基线](../quality/application-skill-runtime-validation.md)为准。历史 S0-S22 依赖见[开发依赖图](development-dependency-diagram.md)。

| 阶段 | 范围 | 目标验收标准 |
| --- | --- | --- |
| M1 地基 | 安装包、配置、Vault、工作区、MCP/Jira Client、审计 | 能查单、下载并追溯授权与结果 |
| M2 分析 | 日志 Agent、解析、Router、源码检索、Application Skill | 工单或 Skill 输入到可核验结果 |
| M3 修复闭环 | 方案、G1-G3、隔离 patch、本地检查、commit/push | 明确授权与验证版本的代码交付 |
| M4 走单闭环 | VERIFY/G4、Jira 回写、报告与复盘 | 真实环境端到端验收，不由 mock 替代 |
| M5 规模化 | 多 Agent、批量队列、长期运行和平台兼容 | 团队规模、平台与外部依赖矩阵验收 |

---

## 附：关键接口清单（示意）

```ts
// Toolbox 统一抽象（Agent 可见的只读面）
interface ToolboxRead {
  jira: { getIssue(key): Promise<Ticket>; search(jql): Promise<Ticket[]> };
  source: { locate(query, kind): Promise<Suspect[]>; readFile(path, from, to): Promise<string> };
  logs: { query(evidenceQuery): Promise<LogEvidence[]> };
  git: { diff(): Promise<string>; blame(path, line): Promise<BlameLine> };
}
// 编排层独占写面
interface OrchestratorWrite {
  applyPatch(patch: PatchSet): Promise<void>;
  commit(message: string): Promise<CommitRecord>;
  push(remote, branch): Promise<void>;
  transitionJira(params: TransitionRequest): Promise<void>;
}
// Agent 接口
interface Agent {
  readonly id: string;
  readonly capabilities: string[];
  analyze(ctx: AgentContext): Promise<AnalysisReport>;
}
```

---

_文档结束。已决策：D1 客户端形态（ADR-010）、官方 API 外发默认关闭（ADR-008）、报告默认按 Jira key 命名且可修改（ADR-009）。待评审/补审计项：D4 默认 Provider、commit 模板细节、transition 目标状态与字段要求、同名报告重复导出策略。_
