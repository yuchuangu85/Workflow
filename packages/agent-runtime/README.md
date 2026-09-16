# @jira/agent-runtime

- 职责：Agent SPI 与注册表（Agent 分册 §4）：类型契约、L1 规则引擎、Registry、三种 loader、冒烟自检
- 依赖：@jira/shared-ipc、@jira/shared-telemetry
- 对外契约：docs/architecture/agent-routing-orchestration-design.md §4、builtin-agents-prompts.md 输出契约
- 测试：pnpm --filter @jira/agent-runtime test
- 说明：声明式 Agent 保留 prompt 并通过配置的 LlmAnalyzer 执行；输出严格校验 identity/结构/宿主证据。Context 与 Registry descriptor 使用深冻结快照。
- 代码插件：`loadPluginFile(file, { expectedAgentId, ...hostPolicy })` 仅供 trusted host 显式调用；导入和执行在 OS 沙箱子进程中进行，不在主进程 import。沙箱不可用则拒绝执行；完成后调用 `deactivate()` 清理快照。
- 生产接线和权限矩阵：`docs/architecture/agent-routing-orchestration-design.md` §15。Application Skill 与代码插件是不同执行契约。
