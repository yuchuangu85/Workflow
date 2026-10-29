# 开发依赖图与验收索引

> 保留原开发计划的 S0~S22 依赖图、步骤编号和里程碑映射，供查阅历史设计引用；不再维护第二份实现进度。
>
> 当前产品范围以[项目说明](../../README.md)为准，实现与验收缺口以[实现 TODO](../planning/implementation-todo.md)和[细化 Backlog](../planning/refinement-backlog.md)为准。历史步骤覆盖独立 Web 等旧目标，不代表这些目标仍属于 v1。

## 1. 开发依赖图

```mermaid
flowchart TD
    S0["S0 工程脚手架"] --> S1["S1 配置与凭证"]
    S0 --> S2["S2 数据层与审计"]
    S0 --> S3["S3 日志追踪框架"]
    S1 & S2 & S3 --> S4["S4 MCP 核心连接"]
    S4 --> S5["S5 工具注册表与路由"]
    S5 --> S6["S6 MCP 管理页"]
    S1 & S3 --> S7["S7 仓库配置与同步"]
    S7 --> S8["S8 三层源码索引"]
    S1 & S3 --> S9["S9 Agent SPI 与注册表"]
    S9 --> S10["S10 LLM Client 多 Provider"]
    S9 & S10 --> S11["S11 Router 与内置 7 Agent"]
    S2 & S5 & S8 & S11 --> S12["S12 任务状态机与流程引擎"]
    S5 & S12 --> S13["S13 能力实现（日志/沙箱/git/预检）"]
    S12 & S13 --> S14["S14 Jira 业务闭环（查询/走单/克隆）"]
    S0 & S1 & S2 --> S15["S15 UI 壳：布局与双域搜索"]
    S15 --> S16["S16 工单列表/详情与多条件筛选"]
    S12 & S15 --> S17["S17 流程可视化与审批门禁"]
    S12 & S14 --> S18["S18 Skill 机制与管理页"]
    S17 --> S19["S19 报告导出"]
    S8 & S10 & S16 --> S20["S20 重复问题查找与 Jira 克隆"]
    S14 & S17 & S18 --> S21["S21 测试与质量"]
    S21 --> S22["S22 打包与发布"]
```

原计划的可并行组为：A = S1/S2/S3；B = S4~S6 与 S7/S8；C = S9~S11 与 S15/S16（先冻结契约）；D = S19 与 S20。组内模块分别通过验收，组间交接需双方契约测试全绿。原图保持不变，图中未表达的步骤依赖见下文历史对照。

## 2. 步骤与设计、验收依据

下表保留步骤的目标与验收入口，不作完成声明。具体参数、模块边界和失败语义由对应设计与契约维护，避免在历史计划中重复定义。

| 步骤 | 目标与验收要点 | 设计或验收依据 |
| --- | --- | --- |
| S0 工程脚手架 | workspace、Electron/CLI 入口、IPC 与测试基线；发布形态遵循当前范围 | [项目说明](../../README.md)、[IPC](../contracts/ipc-protocol-spec.md) |
| S1 配置与凭证 | 配置合并、校验、热加载、Vault 与工作区；验证持久化与凭证引用 | [配置 Schema](../contracts/config-schema-spec.md) |
| S2 数据与审计 | SQLite、迁移、DAO、FTS、任务恢复与审计；验证重启数据一致性 | [主设计](jira-agent-client-design.md)、[生命周期](../design/data-lifecycle.md) |
| S3 日志追踪 | logger、trace/span、脱敏、轮转与诊断包；验证跨异步追踪和敏感信息清理 | [日志与追踪](../design/client-logging-tracing-design.md) |
| S4 MCP 连接 | stdio、HTTP、协议协商、重连与健康检查；验证真实目标协议 | [MCP 设计](mcp-multi-server-design.md)、[兼容矩阵](../quality/performance-compatibility.md) |
| S5 工具与路由 | 工具发现、命名空间、Schema、权限和冲突路由；验证拒绝越权 | [MCP 设计](mcp-multi-server-design.md)、[Toolbox](../contracts/toolbox-tools-spec.md) |
| S6 MCP 管理页 | 配置、测试连接、状态与重连；验证 UI/配置同源 | [UI 设计](../design/ui-design.md)、[MCP 设计](mcp-multi-server-design.md) |
| S7 仓库同步 | 本地/cache/shallow 仓库、同步策略与工作区；验证真实 Git 操作 | [主设计](jira-agent-client-design.md)、[源码索引模块](../../packages/source-index/README.md) |
| S8 源码索引 | 符号/向量/正文定位与增量更新；验证一致性和资源预算 | [源码索引模块](../../packages/source-index/README.md)、[资源预算](../design/resource-budgets.md) |
| S9 Agent SPI | 注册、插件、权限与统一结果；验证 Agent 生命周期 | [Agent 路由](agent-routing-orchestration-design.md) |
| S10 LLM Client | 多 Provider、外发许可、超时、取消与审计；验证真实传输 | [Agent 路由](agent-routing-orchestration-design.md)、[LLM 模块](../../packages/llm-client/README.md) |
| S11 Router 与 Agent | 分域路由、并行、仲裁与 handoff；验证准确率与证据真实性 | [Agent 路由](agent-routing-orchestration-design.md)、[评测基准](../quality/evaluation-benchmark.md) |
| S12 任务状态机 | 流程、人工门禁、暂停/中止、队列锁与重启恢复；验证全状态和副作用边界 | [流程状态图](analysis-flow-state-diagram.md)、[暂停与恢复](../design/task-pause-abort-resume.md)、[队列](../design/task-queue-concurrency.md) |
| S13 节点能力 | 日志、附件、隔离修复、Git 与 argv 预检；验证路径边界和失败阻断 | [主设计](jira-agent-client-design.md)、[资源预算](../design/resource-budgets.md)、[威胁模型](../security/threat-model.md) |
| S14 Jira 闭环 | 查询、评论、走单、克隆与回查；验证真实目标工作流 | [REST 端点](../contracts/rest-api-endpoints.md)、[Cloud 验收](../../packages/jira-client/CLOUD-CONTRACT.md) |
| S15 UI 壳 | 导航、搜索、本地与 Jira 数据展示；验证数据合并与操作入口 | [UI 设计](../design/ui-design.md) |
| S16 工单列表/详情 | 多条件筛选、增量游标、批量与附件；验证查询和断点拉取 | [UI 设计](../design/ui-design.md) |
| S17 流程与审批 | 节点、记录流、详情、G1~G4 和状态同步；验证人工操作全链路 | [UI 设计](../design/ui-design.md)、[流程状态图](analysis-flow-state-diagram.md)、[IPC](../contracts/ipc-protocol-spec.md) |
| S18 Node Skill | 节点模板、渲染、校验和管理；与 Application Skill 保持独立 | [变量目录](../contracts/skill-variable-catalog.md)、[领域术语](../../CONTEXT.md) |
| S19 报告导出 | Markdown/HTML 报告、证据与导出冲突；验证产物完整性 | [主设计](jira-agent-client-design.md)、[UI 设计](../design/ui-design.md) |
| S20 重复问题 | 检索、重复判定与克隆；验证正确分组和 Jira 结果 | [主设计](jira-agent-client-design.md)、[UI 设计](../design/ui-design.md) |
| S21 测试与质量 | 单元、集成、安全、性能、Electron 和真实依赖 E2E；核心覆盖率目标 ≥80% | [测试目录](../quality/test-case-catalog.md)、[评测](../quality/evaluation-benchmark.md)、[威胁模型](../security/threat-model.md) |
| S22 打包与发布 | 安装包、CLI 分发、诊断与升级；验证干净目标环境及里程碑 | [兼容矩阵](../quality/performance-compatibility.md)、[升级迁移](../design/upgrade-migration.md)、[项目说明](../../README.md) |

## 3. 历史依赖与验收对照

保留原计划的逐步依赖与验收要求，便于追溯。**本节不是现行契约或完成清单**：S0 的独立 Web 形态、S5 的自动 REST 回切和 S10 的隐式 Provider/SDK 切换等旧目标，须服从当前发布范围、显式配置和安全契约，不得据此恢复自动降级或扩大权限。

| 步骤 | 原计划依赖 | 原计划验收要求 |
| --- | --- | --- |
| S0 | 无 | npm run dev 三形态均可启动；单元测试跑通；lint 通过 |
| S1 | S0 | 非法配置拒绝生效并定位；vault 条目读写与脱敏注入正确 |
| S2 | S0 | 全表 CRUD 通过；审计只增与脱敏验证通过 |
| S3 | S0 | 彩色控制台与文件日志可用；一次模拟任务能还原 span 树 |
| S4 | S1、S3 | 手动配置 jira-mcp-server 成功 list_tools；崩溃自动重启恢复 |
| S5 | S4 | 3 个异构服务器并存无冲突；断网自动降级 REST、恢复自动回切 |
| S6 | S5、S15 | 全流程 UI 添加服务器成功，状态灯实时 |
| S7 | S1、S3 | 本地目录直读；在线仓库 none 模式按需只读拉取、shallow 模式克隆并可修复 |
| S8 | S7 | 堆栈符号精确命中；语义检索 Top-K 返回 |
| S9 | S1、S3 | 用声明式 manifest 新增 1 个耗电 Agent 不改内核 |
| S10 | S9 | 6 类 provider 配置均可跑通一次 chat；CLI 不可用自动切 SDK/网关 |
| S11 | S9、S10 | 样例日志正确路由到对应 Agent 并产出带证据的 AgentResult |
| S12 | S2、S5、S8、S11 | 模拟任务走完 QUERYING→DONE 全状态；中途重启后断点续跑 |
| S13 | S5、S12 | 样例日志产出结构化证据；沙箱拒绝越界写入 |
| S14 | S12、S13 | 真实 Jira 上走通：查单→评论→走单→回查状态一致 |
| S15 | S0、S1、S2 | 双域搜索分别出结果且同 key 合并 |
| S16 | S15、S14 | 3 条件 AND 过滤正确；二次拉取接上次游标 |
| S17 | S12、S15 | 一单从开始到走单全流程可视化，每步可回溯 |
| S18 | S12、S14 | 切换 commit skill 后提交格式变化；内置 skill 删除后一键恢复 |
| S19 | S17 | 一键导出 md 与 html 各一份，文件名正确 |
| S20 | S8、S10、S16 | 相似 bug 正确分组并支持克隆 |
| S21 | S14、S17、S18 | 核心路径覆盖率 ≥ 80%；安全清单逐项通过 |
| S22 | S21 | 干净机器上 npm i -g 后跑通 M1~M5 验收项 |

## 4. 历史里程碑映射

| 里程碑 | 步骤 | 目标 |
| --- | --- | --- |
| M1 地基 | S0~S6 | 查单、附件、MCP 管理与审计日志 |
| M2 分析 | S7~S11 | 从工单得到分析报告与源码嫌疑点 |
| M3 修复闭环 | S12~S17 | 人工确认后修复并交付到远端 |
| M4 走单闭环 | S14（走单）、S18、S21（部分） | 真实工单端到端走通 |
| M5 规模化 | S19~S22 | 报告、重复治理与团队发布使用 |

阶段名和步骤编号不等于验收通过。当前全流程演进以[平台架构](workflow-platform-architecture.md)为准；不要用历史依赖图推导现有模块的真实依赖关系。

## 5. 模块与阶段门禁

- 模块组织、单向分层、README 和契约变更规则统一见[编码规范](../quality/coding-conventions.md)；实际依赖以各 package 的 `package.json` 为准，不再保留第二份过时依赖表。
- 每步完成前核对七项 DoD：目标实现覆盖、对应单元测试、冻结契约测试、lint/typecheck、审计与日志、关联文档同步、提交规范。另须逐条核对该步验收要求与安全边界；不通过则回到本阶段修复，不进入下一阶段，未通过项留在 TODO。
- M1~M5 还需核对相应集成/E2E、评测与性能门禁。handler/mock 集成、本机 Git、真实 Provider、安装包与三平台证据分别记录，不互相替代。
- 未完成需求统一维护在[实现 TODO](../planning/implementation-todo.md)；跨平台与延期安全项见[细化 Backlog](../planning/refinement-backlog.md)。
