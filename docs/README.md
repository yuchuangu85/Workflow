# Workflow 文档索引

> 统一索引设计文档、架构与流程图、未完成需求，以及仍被实现和验收使用的契约、质量、安全与协作规范。文档中的“已实现”仅表示有对应仓库内证据；真实 Electron、Jira、MCP、LLM、远程 Git、三平台安装包和外部兼容性验收以专项记录为准。

## 使用方式

- **从主设计开始**：产品范围与既有基线读 [主设计总纲](architecture/jira-agent-client-design.md)；全流程、模块演进与 GUI/CLI/MCP 目标架构读 [Workflow 平台总纲](architecture/workflow-platform-architecture.md)，再进入子系统设计与契约。目标设计不代表代码已迁移。
- **了解当前操作流程**：读[项目功能流程](architecture/project-functional-flows.md)，区分工单 TaskRunner 与独立 Skill run；旧节点/相位、门禁及重启行为见[分析流程状态图](architecture/analysis-flow-state-diagram.md)。
- **查看未完成需求**：以[实现 TODO](planning/implementation-todo.md)为实现与验收主清单；[细化 Backlog](planning/refinement-backlog.md)只维护补充治理与外部验收，不重复累计数量。
- **实现或排障**：先查 [测试目录](quality/test-case-catalog.md) 和对应契约；历史 S0~S22 步骤见[开发依赖图与验收索引](architecture/development-dependency-diagram.md)。
- **修改协议或配置**：必须同步更新 `contracts/` 中的规范，并运行 `pnpm docs:check`。
- **做架构决策**：先查 [ADR 索引](adr/README.md) 与对应独立 ADR；涉及领域术语时以根目录 [CONTEXT.md](../CONTEXT.md) 为准。

## 保留与维护规则

- 设计、架构图、流程图、未完成需求统计必须保留；旧文件需要合并或移动时，先迁移其中的图、独有约束和未完成项，再修复引用。
- 接口契约、质量与安全规范、ADR、领域术语、协作说明及模块 README 仍承担实现或验收职责，继续保留。运行时 `SKILL.md`、模板与资源不是可清理的普通文档。
- 删除已被取代的历史实施计划和重复完成流水账；不再新增平行的完成状态表。文档整理不构成功能验收，也不能将未完成项改为已完成。
- 修改后运行 `pnpm docs:check`；涉及校验脚本时同时运行 `pnpm scripts:check`。

## 架构与流程图

| 文档                                                                          | 内容                                                                    |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| [主设计总纲](architecture/jira-agent-client-design.md)                        | 产品边界、分层架构、任务状态机、主流程与安全门禁。                      |
| [Workflow 全流程平台](architecture/workflow-platform-architecture.md)       | 当前宿主/Skill、GUI-业务-Agent 职责、待补充 AgentPort/AgentRun 与通用引擎目标。 |
| [项目功能流程](architecture/project-functional-flows.md)                    | 当前启动/配置、工单主流程、内置/导入 Skill、跨入口控制和结果读取。       |
| [Agent 路由与编排](architecture/agent-routing-orchestration-design.md)        | Agent SPI、路由、专家/Skill/Runtime 区别及待补充的业务双向通信。           |
| [MCP 多服务器设计](architecture/mcp-multi-server-design.md)                   | 传输、连接状态机、工具命名空间、路由与审计。                            |
| [Application Skill Runtime](architecture/application-skill-runtime-design.md) | Skill Root、Activation、Trust Grant、显式脚本 Runtime 与 Tool Loop 的基线和扩展边界。 |
| [统一 Application Skills](architecture/unified-application-skills.md) | 三入口、完整包导入、多脚本运行时、SDK Profile、持久执行与产物读取契约。 |
| [内置 Agent Prompt](architecture/builtin-agents-prompts.md)                   | 内置 Agent 的 Prompt 模板与工具集声明。                                 |
| [分析流程状态图](architecture/analysis-flow-state-diagram.md)                 | 当前 N1-N16、日志 Agent、人工/自动门禁及暂停/接管/恢复语义。             |
| [开发依赖图与验收索引](architecture/development-dependency-diagram.md)         | 原 S0~S22 依赖图、步骤验收、里程碑映射与阶段门禁；不另维护实现状态。    |
| [对话式工单 Agent](architecture/conversation-agent-architecture.md)           | 可选会话入口、回合/引用/只读 Runtime、自有数据与公开交互投影。           |
| [jira-agent 内核的 GUI / CLI 方案](architecture/jira-agent-gui-cli-design.md) | M1/M2 只读分析与接续，M3 [宿主受控写](contracts/jira-fix-controlled-writes.md)（默认关闭），M4 [持久只读会话](contracts/jira-fix-conversations.md)。 |

## 设计

| 文档                                                  | 内容                                       |
| ----------------------------------------------------- | ------------------------------------------ |
| [界面设计约定](../DESIGN.md)                           | 产品受众、视觉系统、交互状态与跨平台待定项。 |
| [UI 设计](design/ui-design.md)                        | 信息架构、工单与流程界面、审批和状态同步。 |
| [日志与追踪](design/client-logging-tracing-design.md) | 结构化日志、trace/span、脱敏、诊断包。     |
| [数据生命周期](design/data-lifecycle.md)              | 保留、清理与抹除数据的目标策略。           |
| [资源预算](design/resource-budgets.md)                | 日志、附件、索引、上下文、磁盘与网络预算。 |
| [暂停/中止/恢复](design/task-pause-abort-resume.md)   | 人工干预语义、清理与恢复规则。             |
| [队列与并发](design/task-queue-concurrency.md)        | FIFO、并发上限、任务与仓库资源锁。         |
| [统一调度](design/task-scheduler-design.md)           | 周期任务、重试、错峰和唤醒补偿。           |
| [升级与迁移](design/upgrade-migration.md)             | 备份、迁移、回滚与兼容策略。               |

## 契约与参考

| 文档                                                  | 内容                                        |
| ----------------------------------------------------- | ------------------------------------------- |
| [配置 Schema](contracts/config-schema-spec.md)        | 配置层级、校验与迁移契约。                  |
| [错误码](contracts/error-code-spec.md)                | 统一错误码、展示与审计约定。                |
| [IPC 协议](contracts/ipc-protocol-spec.md)            | IPC envelope、channel、topic 与错误码映射。 |
| [外部 API 与 CLI](contracts/external-api-spec.md)     | 共享宿主、stdio MCP、CLI 全流程、权限与 Vault 边界。 |
| [REST 端点](contracts/rest-api-endpoints.md)          | Jira REST 范围、字段与错误处理。            |
| [Skill 变量目录](contracts/skill-variable-catalog.md) | Node Skill 模板变量、类型和作用域。         |
| [Toolbox 工具](contracts/toolbox-tools-spec.md)       | 只读工具的输入、输出、权限和审计契约。      |
| [Agent Provider E2E](contracts/agent-provider-e2e.md) | Codex/Claude 真实 Tool/MCP 验收的隔离与证据边界。 |

## 未完成需求

| 文档 | 内容 |
| --- | --- |
| [实现 TODO](planning/implementation-todo.md) | 代码与验收主清单；按 v1、延期能力和最终收口规则统计未完成项。 |
| [细化 Backlog](planning/refinement-backlog.md) | 未完成的签名校验与外部验证矩阵；保留原编号，不复制完成流水账。 |

## 质量与验收

| 文档                                                                  | 内容                                                 |
| --------------------------------------------------------------------- | ---------------------------------------------------- |
| [Skill Runtime 验证](quality/application-skill-runtime-validation.md) | Application Skill Runtime 的边界、证据与未完成验收。 |
| [编码规范](quality/coding-conventions.md)                             | 命名、错误处理、异步、契约和提交规范。               |
| [评测基准](quality/evaluation-benchmark.md)                           | 路由、幻觉、仲裁与端到端评测。                       |
| [性能与兼容性](quality/performance-compatibility.md)                  | 平台、依赖版本、性能预算与兼容矩阵。                 |
| [测试用例目录](quality/test-case-catalog.md)                          | 单元、集成、E2E 与评测用例。                         |

## 治理与安全

| 文档                                                | 内容                                 |
| --------------------------------------------------- | ------------------------------------ |
| [案例库治理](governance/case-library-governance.md) | 案例冷启动、质量、污染、过期与恢复。 |
| [威胁模型](security/threat-model.md)                | STRIDE 威胁、缓解措施与安全缺口。    |

## ADR 决策记录

| 文档                                                                               | 内容                                     |
| ---------------------------------------------------------------------------------- | ---------------------------------------- |
| [ADR 索引](adr/README.md)                                                          | 历史 ADR 汇总、待决事项与决策流程。      |
| [ADR-016：Application Skill Catalog](adr/0016-native-application-skill-catalog.md) | 原生本地 Skill Catalog 的边界与选择。    |
| [ADR-017：Python Tool Runtime](adr/0017-trust-tiered-python-tool-runtime.md)       | Trust Grant 与 Python 执行边界。         |
| [ADR-018：代码托管集成范围](adr/0018-v1-code-hosting-integration-scope.md)         | v1 移除平台专属代码托管 API 的范围决策。 |
| [ADR-019：CC Switch Local Proxy](adr/0019-cc-switch-local-proxy-scope.md)       | v1 的 CC Switch loopback Proxy 边界。    |
| [ADR-020：模块化全流程平台](adr/0020-modular-workflow-platform.md)             | 三入口、业务模块、工作流/会话边界与持久一致性的目标决策。 |

## Agent 协作约定

| 文档                                     | 内容                                   |
| ---------------------------------------- | -------------------------------------- |
| [仓库协作入口](../AGENTS.md)             | Issue、分诊与领域约定的项目入口。       |
| [领域术语](../CONTEXT.md)                | Application Skill、Node Skill、Trust 等统一词汇。 |
| [领域文档约定](agents/domain.md)         | 领域术语、CONTEXT 与 ADR 的使用方式。  |
| [Issue Tracker](agents/issue-tracker.md) | GitHub Issue 工作流与 Wayfinder 操作。 |
| [Triage 标签](agents/triage-labels.md)   | 标准需求分诊标签和状态含义。           |

## 项目与模块说明

- [项目运行、配置与发布](../README.md)。
- 应用入口：[app-main](../packages/app-main/README.md)、[app-ui](../packages/app-ui/README.md)。
- 公共与基础：[shared-ipc](../packages/shared-ipc/README.md)、[shared-telemetry](../packages/shared-telemetry/README.md)、[core-config](../packages/core-config/README.md)、[core-storage](../packages/core-storage/README.md)。
- 领域模块：[agent-runtime](../packages/agent-runtime/README.md)、[llm-client](../packages/llm-client/README.md)、[mcp-client](../packages/mcp-client/README.md)、[jira-client](../packages/jira-client/README.md)、[source-index](../packages/source-index/README.md)、[task-core](../packages/task-core/README.md)。
- [Jira Cloud 真实契约验收](../packages/jira-client/CLOUD-CONTRACT.md)。

## 2026-10-30 Agent 协作增量

- [AgentPort v1 当前契约](contracts/agent-port-spec.md)：实际操作、交互、manager、能力回执与限制。
- [架构修复验收](quality/agent-architecture-repair-validation.md)：本地证据、三入口 smoke 与未完成的外部验收。
