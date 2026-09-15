# Jira 故障自愈 Agent 客户端 — 文档总览与开发依赖

> 本目录同时保存架构设计、接口契约、实施计划和治理记录。仓库已按 S0~~S22 建立首轮代码基线，但这不表示各步骤或 M1~~M5 的全部验收项已经完成。文档中的“目标设计”不自动代表对应能力已经实现或通过外部环境验证。本 README 是文档枢纽、事实源索引与实现状态入口。

### 状态约定

| 状态               | 含义                                                                         |
| ------------------ | ---------------------------------------------------------------------------- |
| 已实现并验证       | 已有对应代码，并至少通过仓库内自动化测试；外部系统兼容性仍以专项验证记录为准 |
| 部分实现           | 核心路径已有代码，文档仍包含 planned 能力或尚未闭合的验收项                  |
| 设计完成 / planned | 设计已形成，但未发现完整实现或验证证据，不得作为已上线能力引用               |
| 持续维护           | ADR、规范、backlog 等治理文档，需随实现变化同步更新                          |

---

## 1. 文档体系

| 文档                                                                                 | 定位                                   | 核心内容                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------ | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [jira-agent-client-design.md](./jira-agent-client-design.md)                         | **主设计（总纲）**                     | 需求与设计原则、关键决策 D1~~D13、五层架构、任务状态机、主流程 N0~~N18 及节点细节、MCP/Agent 概要、源码仓库配置（本地/在线/多仓库）、提交与走单、Skill 动态配置、报告导出、重复问题检测、安全门禁与审计、里程碑 |
| [mcp-multi-server-design.md](./mcp-multi-server-design.md)                           | **MCP 分册**（主设计 §9 展开）         | 多服务器、stdio/基础 HTTP/基础 SSE 当前适配与完整 Streamable HTTP 目标、配置、连接状态机、工具命名空间、路由降级、安全审计                                                                                      |
| [agent-routing-orchestration-design.md](./agent-routing-orchestration-design.md)     | **Agent 分册**（主设计 §10 展开）      | 主流多智能体方案调研、Agent SPI 与三种扩展方式、两级路由、四种编排模式（Pipeline/并行仲裁/Handoff/迭代）、黑板上下文、长期记忆                                                                                  |
| [application-skill-runtime-design.md](./application-skill-runtime-design.md)         | **Application Skill Runtime 分册**     | 用户配置 Skill Root、Agent Skills 标准兼容、渐进式加载、不可变 Snapshot、Trust Grant、Python Tool Runtime、LLM Tool Loop、恢复和分阶段实施计划                                                                  |
| [application-skill-runtime-validation.md](./application-skill-runtime-validation.md) | **Application Skill Runtime 验证记录** | Application Skill 的边界、测试证据与未完成验收项                                                                                                                                                                |
| [ui-design.md](./ui-design.md)                                                       | **UI 分册**                            | 信息架构与布局、双域搜索、工单列表/详情、流程可视化、多条件筛选与增量拉取、重复问题查找与 Jira 克隆、审批弹窗、状态同步与追溯、Skill 管理页、报告导出                                                           |
| [client-logging-tracing-design.md](./client-logging-tracing-design.md)               | **日志分册**（主设计 §14.3 展开）      | pino 结构化日志、trace/span 全链路追踪、跨进程关联、崩溃捕获与诊断包、脱敏                                                                                                                                      |
| [development-plan.md](./development-plan.md)                                         | **开发分步实施方案**                   | 11 个编号阶段（阶段 0~~10）、23 步（S0~~S22）：每步的目标/包含内容/依赖/验收标准/关联文档，与里程碑对齐                                                                                                         |
| [implementation-todo.md](./implementation-todo.md)                                   | **代码实现 TODO（持续）**              | 根据当前代码审计整理的未完成实现、阻断缺陷、验收条件与推荐执行顺序；复选框仅表示代码和验证完成                                                                                                                  |
| [ipc-protocol-spec.md](./ipc-protocol-spec.md)                                       | **IPC 契约（P0）**                     | main↔renderer channel 全集、req/res/evt 统一信封、事件主题、错误码、长任务与审批门禁链路、双形态传输                                                                                                            |
| [toolbox-tools-spec.md](./toolbox-tools-spec.md)                                     | **Toolbox 工具契约（P0）**             | 16 个只读工具（jira/source/logs/git/memory）参数 Schema 与返回结构、默认权限矩阵、截断与错误约定                                                                                                                |
| [config-schema-spec.md](./config-schema-spec.md)                                     | **配置 Schema 契约（P0）**             | 5 个 Schema 面的字段索引、事实源路径、语义校验与迁移边界；可执行 Schema 以源码文件为准                                                                                                                          |
| [skill-variable-catalog.md](./skill-variable-catalog.md)                             | **Skill 变量目录（P0）**               | 9 组 60 个模板变量（类型/示例/可用节点）、渲染规则（缺失/未知/数组 join）、走单评论渲染示例                                                                                                                     |
| [rest-api-endpoints.md](./rest-api-endpoints.md)                                     | **REST 端点契约（P0）**                | 当前 Jira REST 基线与 planned GitLab/GitHub/Gerrit 目标端点、认证与分页、写操作门禁与幂等、Jira 字段映射、错误重试策略                                                                                          |
| [task-queue-concurrency.md](./task-queue-concurrency.md)                             | **任务队列与并发（P1）**               | 队列模型（QUEUED/RUNNING/WAITING_LOCK）、并发上限 3、FIFO+手动置顶、仓库互斥锁、LLM 信号量、调度器规则                                                                                                          |
| [task-pause-abort-resume.md](./task-pause-abort-resume.md)                           | **暂停/中止/恢复（P1）**               | 节点可暂停性分类、暂停/中止/恢复精确语义、中止清理清单（保留现场）、状态机补充 PAUSED/ABORTED                                                                                                                   |
| [analysis-flow-state-diagram.md](./analysis-flow-state-diagram.md)                   | **分析流程状态图（v1）**               | N0~N16 完整节点流程、日志/源码/审批分支、暂停恢复中止、失败重试、断点恢复与记录流持久化                                                                                                                         |
| [task-scheduler-design.md](./task-scheduler-design.md)                               | **定时任务调度（P1）**                 | 统一 Scheduler 框架、9 个定时任务清单与周期、不重叠/重试/catch-up、降级策略、睡眠唤醒补偿                                                                                                                       |
| [resource-budgets.md](./resource-budgets.md)                                         | **资源预算（P1）**                     | 软限/硬限两级预算：日志附件/源码索引/LLM 上下文/磁盘内存网络，超限统一行为，config budgets 段                                                                                                                   |
| [builtin-agents-prompts.md](./builtin-agents-prompts.md)                             | **内置 Agent Prompt（P2）**            | 7 Agent 的 match 规则/tools.allow/handoff/System Prompt 正文/领域知识注入、通用输出契约与证据溯源约束                                                                                                           |
| [evaluation-benchmark.md](./evaluation-benchmark.md)                                 | **评测集与评测方法（P2）**             | 三大指标定义（路由/幻觉/仲裁）、三层评测集、四个套件执行流程、CI 门禁阈值、数据治理                                                                                                                             |
| [case-library-governance.md](./case-library-governance.md)                           | **案例库治理（P2）**                   | 冷启动（种子案例/空库降级）、质量评分入库、检索注入规则、过期与污染清理、可观测备份                                                                                                                             |
| [test-case-catalog.md](./test-case-catalog.md)                                       | **测试用例清单（P3）**                 | 目标测试目录：单元 24 条、集成 11 条、E2E 8 条；与当前 Vitest 测试基线分开记录                                                                                                                                  |
| [performance-compatibility.md](./performance-compatibility.md)                       | **性能预算与兼容矩阵（P3）**           | OS/运行时/git/Jira/MCP 协议/LLM 支持矩阵、交互与处理性能预算、基准测试 CI 门禁                                                                                                                                  |
| [error-code-spec.md](./error-code-spec.md)                                           | **错误码规范（P3）**                   | 16 个 IPC 错误码全表；UserError/errId/causeChain 为上层展示模型，当前属于部分实现                                                                                                                               |
| [upgrade-migration.md](./upgrade-migration.md)                                       | **升级与迁移（P3）**                   | 版本对象清单、客户端升级与快照回滚、SQLite 只增不改迁移、配置 migrate 函数表、工作区兼容                                                                                                                        |
| [threat-model.md](./threat-model.md)                                                 | **威胁模型（P3）**                     | 六资产 STRIDE 分析、威胁-缓解-缺口映射、风险优先级、6 项缺口待办                                                                                                                                                |
| [data-lifecycle.md](./data-lifecycle.md)                                             | **数据生命周期（P3，planned）**        | 10 类数据对象目标保留期、自动/手动清理、抹除所有数据；统一 dataLifecycle 配置尚未实现                                                                                                                           |
| [adr-decisions.md](./adr-decisions.md) / [adr/](./adr/)                              | **ADR 决策日志（持续）**               | ADR-001~015 历史归档、ADR-016 起的独立记录、全部文档待评审项汇总和决策回写流程                                                                                                                                  |
| [coding-conventions.md](./coding-conventions.md)                                     | **编码规范（持续）**                   | 命名/错误处理分层、异步追踪、契约同步、日志审计、提交规范；区分当前手写类型与目标生成链路                                                                                                                       |
| [refinement-backlog.md](./refinement-backlog.md)                                     | **细化与缺口清单（持续）**             | 区分“文档产出”“代码实现”“验证完成”，跟踪安全缺口与文档漂移                                                                                                                                                      |

---

## 2. 文档关联图

```mermaid
flowchart LR
    MAIN["主设计<br/>jira-agent-client-design.md<br/>（总纲：决策/架构/流程/节点）"]
    MCP["MCP 分册<br/>mcp-multi-server-design.md<br/>（§9 展开）"]
    AGENT["Agent 分册<br/>agent-routing-orchestration-design.md<br/>（§10 展开）"]
    UI["UI 分册<br/>ui-design.md<br/>（界面与交互）"]
    LOG["日志分册<br/>client-logging-tracing-design.md<br/>（§14.3 展开）"]
    MAIN --> MCP
    MAIN --> AGENT
    MAIN --> UI
    MAIN --> LOG
    MCP -. "引用主设计 §9.2/§14.3" .-> MAIN
    AGENT -. "引用主设计 §10.4/§12.4" .-> MAIN
    UI -. "引用主设计 §5~§14 各节点" .-> MAIN
    LOG -. "引用主设计 §14.3" .-> MAIN
    UI --- MCP
    UI --- AGENT
    LOG --- MCP
    LOG --- AGENT
```

### 2.1 当前实现状态摘要

> 文档基线：2026-09-15，提交 `e0593d8`（workflow runtime foundations）。以下状态区分“源码/仓库内测试已具备”和“真实外部环境已验收”，两者不可互相替代。

| 类别                                    | 当前结论                                                                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| IPC / 错误码 / Skill 变量               | 代码已有事实源；文档通过 `pnpm docs:check` 校验枚举与数量                                                                         |
| 主流程 / UI / MCP / Agent / 日志        | 基础模块与 handler 路径已实现；`task-runner` 的路由、定位、方案、隔离 patch、commit、push 已接入真实边界，分册也包含 planned 能力 |
| 主路径测试                              | `e2e-main-path.test.ts` 是真实 handler 装配 + mock IPC/Jira HTTP 的集成测试，不是 Electron UI、真实 LLM/仓库/Jira 的外部 E2E      |
| 队列锁 / Scheduler / 案例治理 / AI 评测 | 设计完成但尚未发现完整实现，统一按 planned 处理                                                                                   |
| 性能兼容 / 升级回滚 / 外部 REST 全矩阵  | 部分实现或尚未完成真实环境验证，不应据此承诺生产兼容性                                                                            |

---

## 3. 交叉引用清单（维护时需同步更新的位置）

| 主文档章节                       | 分册                           | 分册位置                                     |
| -------------------------------- | ------------------------------ | -------------------------------------------- |
| §9 MCP 集成设计（概要）          | MCP 分册                       | 全文                                         |
| §10 Agent 路由与多智能体（概要） | Agent 分册                     | 全文                                         |
| §10.4 LLM 接入形态               | Agent 分册 §1.2 / 日志分册 §4  | 非目标与 LLM Client 标注                     |
| §10 Agent Runtime / §12.4 Skill  | Application Skill Runtime 分册 | 外部 Skill Root、Tool Loop 与 Python Runtime |
| §12.4 Skill 动态配置             | UI 分册                        | §10 Skill 管理页                             |
| §14.3 审计                       | 日志分册                       | 全文                                         |
| §8 N1 查询工单 / §9.2 批量查询   | UI 分册                        | §5.1 多条件筛选、§5.2 增量拉取               |
| D13 重复问题检测 / §8 N2         | UI 分册                        | §5.3 重复问题查找与 Jira 克隆                |
| §8 N18 完成归档 / D12 报告导出   | UI 分册                        | §7.5 报告导出                                |

---

## 4. 阅读指引（按角色）

| 角色            | 建议顺序                                                            |
| --------------- | ------------------------------------------------------------------- |
| 需求 / 产品     | 主设计 §1~§2 → §6 状态机 → §7~§8 流程节点 → UI 分册 §4~§9           |
| 后端 / 编排开发 | 主设计 §3~§6 → MCP 分册全文 → Agent 分册全文 → 日志分册全文         |
| 前端开发        | UI 分册全文 → 主设计 §6/§8 → 日志分册 §8 开发期体验                 |
| 安全评审        | 主设计 §14 → MCP 分册 §7 → Agent 分册 §9 → 日志分册 §10             |
| 测试 / QA       | 主设计 §6/§8（节点输入输出）→ UI 分册 §8 追溯 → 主设计 §15 异常回滚 |

---

## 5. 实施依赖与维护参考

> 完整的开发分步步骤（S0~S22，共 23 步）见 **development-plan.md**；该计划现作为历史实施基线与后续补齐依赖参考。模块划分与阶段门禁见 **development-plan.md §13** 与 **coding-conventions.md §8**。

### 5.1 模块依赖顺序（开发顺序自上而下）

```mermaid
flowchart TD
    F1["① 基础设施：配置 / 凭证 vault / 工作区 / 审计库<br/>主设计 §2 §5 §14，日志分册 §7"] --> F2
    F2["② 日志追踪：pino + trace/span + 脱敏<br/>日志分册全文"] --> F3
    F3["③ MCP 子系统：多服务器 / 三传输 / 路由降级<br/>MCP 分册全文"] --> F4
    F4["④ 源码索引：仓库配置（本地/在线/多仓库）/ AST+向量+blame<br/>主设计 §11"] --> F5
    F5["⑤ Agent 运行时：SPI + 注册表 + 内置 7 Agent + Router<br/>Agent 分册 §3~§5"] --> F6
    F6["⑥ 编排层：FSM / Pipeline / Gate 门禁<br/>主设计 §6 §8 §14.1"] --> F7
    F7["⑦ UI 壳：布局 / 双域搜索 / 列表 / 详情 / 多条件筛选<br/>UI 分册 §2~§6"] --> F8
    F8["⑧ 流程可视化 + 审批弹窗 + 状态追溯<br/>UI 分册 §7~§9"] --> F9
    F9["⑨ 提交 / 走单 + Skill 动态配置<br/>主设计 §12 §13，UI 分册 §10"] --> F10
    F10["⑩ 报告导出 / 重复问题 / Jira 克隆<br/>主设计 D12 D13，UI 分册 §5.3 §7.5"]
```

### 5.2 里程碑 → 依赖文档映射

| 里程碑                                  | 依赖文档章节                                         |
| --------------------------------------- | ---------------------------------------------------- |
| M1 地基（主设计 M1 / 日志 M1 / MCP M1） | 主设计 §5/§14/§16、日志分册 §5~§7、MCP 分册 §3~§4    |
| M2 分析（主设计 M2 / Agent M1~M2）      | Agent 分册 §4~§5、主设计 §11                         |
| M3 修复闭环（主设计 M3 / UI M3）        | 主设计 §8 N9~N13、UI 分册 §7 §9                      |
| M4 走单闭环（主设计 M4 / UI M4）        | 主设计 §13、UI 分册 §8                               |
| M5 规模化（各分册 M5+）                 | Agent 分册 §6~§7、MCP 分册 §6、UI 分册 §5.1~§5.3 §10 |

### 5.3 关键契约清单（开发以此为准，改动必须同步文档）

| 契约                                                                          | 定义位置                            |
| ----------------------------------------------------------------------------- | ----------------------------------- |
| IPC 协议（envelope / channel 全集 / 事件主题 / 错误码）                       | docs/ipc-protocol-spec.md           |
| Toolbox 只读工具全集（16 工具参数/返回/权限矩阵）                             | docs/toolbox-tools-spec.md          |
| 配置 Schema（5 个逻辑面；2 个 JSON Schema 文件 + 1 个内联 Skill 校验器）      | docs/config-schema-spec.md          |
| Skill 变量目录全集（9 组 60 变量 + 渲染规则）                                 | docs/skill-variable-catalog.md      |
| 外部 REST 端点清单（Jira/GitLab/GitHub/Gerrit + 字段映射）                    | docs/rest-api-endpoints.md          |
| Agent SPI（AgentDescriptor / Agent / AgentContext / AgentResult / MatchRule） | Agent 分册 §4.1                     |
| Application Skill（Skill Root / Snapshot / Trust / Script Tool）              | application-skill-runtime-design.md |
| MCP 服务器配置字段表                                                          | MCP 分册 §3.2                       |
| Skill manifest（skillManifest 字段）                                          | 主设计 §12.4、UI 分册 §10           |
| LLM Provider 注册表字段                                                       | 主设计 §10.4                        |
| 源码仓库配置（repositories / clone: none                                      | shallow）                           | 主设计 §11.1 |
| 报告导出格式与命名规则                                                        | 主设计 D12 / §8 N18、UI 分册 §7.5   |
| 日志记录字段（ts/level/logger/traceId/spanId/phase）                          | 日志分册 §5.1                       |
| 筛选条件模型与拉取游标                                                        | UI 分册 §5.1 / §5.2                 |
| 重复判定依据（标题/中间描述/问题原因或解决步骤）                              | 主设计 D13、UI 分册 §5.3            |

---

## 6. 文档维护规范

- **主设计是唯一总纲**：新决策先落 D 表（D1~D13 顺延编号）；章节编号稳定不重排；分册只做展开，不重复定义。
- **交叉引用格式**：见 **docs/<分册>.md §X**；引用方与被引用方需同步更新（对照 §3 清单）。
- **一次功能变更同步三处**：主设计（决策/节点表）、对应分册、本 README 索引（若影响契约）。
- **commit 规范**（参照主设计 §12.2 Skill）：docs: <主题>，body 逐条列变更点；单次提交聚焦一个主题。
- **状态必须显式**：每篇契约/设计应说明“设计状态、实现状态、验证状态”；验收复选框不得同时表示三种状态。
- **可枚举契约以代码为事实源**：IPC channel、错误码、Skill 变量等由 `pnpm docs:check` 校验；文档不得手工维护不同数量口径。
- **planned 不得伪装成现状**：未在代码或测试中找到证据的能力必须标注 planned/未实现，并给出依赖项。

---

_文档枢纽 v1.1。当前状态：已建立覆盖 S0~~S22 的首轮代码基线，但 M1~~M5 尚未完成全量真实环境验收；剩余 planned 能力以各篇状态说明为准。_
