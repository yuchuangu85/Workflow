# @jira/agent-runtime

- 职责：Agent SPI 与注册表（Agent 分册 §4）：类型契约、L1 规则引擎、Registry、三种 loader、冒烟自检
- 依赖：@jira/shared-ipc、@jira/shared-telemetry
- 对外契约：docs/architecture/agent-routing-orchestration-design.md §4、builtin-agents-prompts.md 输出契约
- 测试：pnpm --filter @jira/agent-runtime test
- 说明：声明式 Agent 保留 prompt 并通过配置的 LlmAnalyzer 执行；输出严格校验 identity/结构/宿主证据。Context 与 Registry descriptor 使用深冻结快照。
- 代码插件：`loadPluginFile(file, { expectedAgentId, ...hostPolicy })` 仅供 trusted host 显式调用；导入和执行在 OS 沙箱子进程中进行，不在主进程 import。沙箱不可用则拒绝执行；完成后调用 `deactivate()` 清理快照。
- 生产接线和权限矩阵：`docs/architecture/agent-routing-orchestration-design.md` §15。Application Skill 与代码插件是不同执行契约。

## 严格对话入口

新的对话调用必须使用 `AgentRuntimeRegistry.executeConversation(providerId, input)`。
该入口强制 `purpose: "conversation"`，不信任请求中自报的用途或能力；SDK Provider 的直接入口也检查该策略。
`capabilities(providerId)` 返回冻结的真实适配能力快照，未知声明默认为拒绝，不根据 Provider 名称推断能力。

- 仅允许宿主当前 run 的只读 Gateway：`source.read/search/list`、`jira.getIssue/search/getAttachment`。
- 不提供 `task.approve`、shell、补丁应用、Python 执行或日志下载权限。任务委托和审批仍由可信调用者进入现有 TaskRunner/GateManager/TaskEffects。
- Codex 当前使用 `thread.run`，能力为最终结果和 thread 恢复；无法证明原生读取被限制到 Gateway，因此严格对话在 CLI 探测和 SDK 启动前拒绝。原有 task 调用保持兼容，不被标记为严格对话。
- Claude 严格对话关闭全部内置工具、项目设置和宿主扩展，仅配置受限 MCP；强制 PreToolUse 检查与宿主权限回调共同拒绝未列入许可的工具，取消后不放行新的工具调用。
- 独立 HOME 只隔离配置，不是敌对同 UID 进程的 OS 沙箱。上述边界依赖受信 SDK/CLI 遵守工具协议；需要更强隔离时必须另行验证操作系统、网络和密钥边界。

输入中的工具列表、环境、源码/Profile 与输出 schema 在 SDK 启动前复制/冻结，能力快照进入 Runtime metadata。
流式粒度、plan、steer 和权限交互只按实际能力声明展示，不把最终回答拆成伪造的 token 流。
相关设计与未实现的会话存储/UI 边界见 [对话架构 v0.2](../../docs/architecture/conversation-agent-architecture.md)。
