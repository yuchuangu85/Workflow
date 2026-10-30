# AgentPort v1：当前实现与安全边界

状态：2026-10-30 本地实现与验收；不是全平台或真实外部账号发布认证。

## 1. 模块与所有权

- 传输无关协议：`packages/shared-ipc/src/agent-run.ts`。不引用 Electron、Jira 工单 DTO 或 TaskPhase。
- `AgentRunService` 是通用运行、命令接纳、事件、交互和产物的唯一执行权威，存储在私有 `agent-runs.sqlite`。
- `legacy-agent-port.ts` 是 Jira TaskRunner 兼容适配器，继续委托现有 AgentService/Runtime/Gateway。每个显式选择的专家有独立运行；兼容路径内部 handoff 仍由原 AgentService 管理，不伪造子运行。
- `production-agent-adapters.ts` 注册 `generic-<agentId>@<manifestHash>`：显式 Profile、结构化 evidence 输入、只读 Gateway、版本化结构化输出。配置/定义变化在启动、Provider 准备后和 Gateway 准备后复核。
- `workflow-manager@1` 接受明确的子请求列表与 `all`/`settled` 策略，子运行拥有独立身份；深度、祖先调用数、并发、超时和权限只能收窄。`parallelizable:false` 的宿主定义排他执行，父等待时释放且恢复前重新取得调度槽。
- `workflow-skill-tool@1` 仅执行精确 Bundle 和 Tool Entrypoint，委托已有 Skill Runner，不重建执行器。Trust/Prepared Environment 和人类专属权限交互分别检查。
- Agent 完成不改变工单阶段；验证、G1/G2/G3/VERIFY/G4、Git/Jira 写和业务最终完成仍由原有 TaskRunner/业务服务决定。

`AgentDefinition` 是纯数据，Runtime Adapter 是宿主注册的执行代码，Skill Package 是显式声明入口的资源包；导入前者或后者不注册任意 Runtime，不自动授予工具或宿主权限。

## 2. 统一操作

GUI 安全 IPC、CLI `call` 与 MCP 工具目录使用同一组 handler 和完整输入 Schema：

- `agentRun.catalog`、`agentRun.list`、`agentRun.get`、`agentRun.events`、`agentRun.interactions`、`agentRun.readArtifact`：`read`。
- `agentRun.start`、`agentRun.cancel`、`agentRun.provideInput`：`control`。
- `agentRun.respondPermission`：独立 `approve`，并复核交互所需的人类证明。

CLI 示例：`jira-agent call agentRun.get --params '{"agentRunId":"agent-run-..."}'`。MCP 通过同名 tool 调用；GUI Agent 管理页提供运行/待办、JSON 请求、事件游标、产物及能力回执。默认外部身份只有 read；来源不是人类证明，payload 的 actor/human/grants/approval 等额外字段会被拒绝。

`start` 请求包含 schemaVersion、commandId、goal、definition(id/version)、profile(id/revision/configHash)、inputSchemaVersion、outputSchemaVersion、input、budget，可附不透明业务关联与授权引用。接收方计算规范化载荷摘要。去重绑定宿主主体和 commandId：同载荷返回同一 agentRunId，不同载荷冲突；接纳持久提交后才启动 Runtime。SDK threadId 和 Tool invocationId 均不是业务 agentRunId。

当前 budget：maxCalls 1–128、maxDepth 0–8、maxParallel 1–8、timeoutMs 1–3600000。子调用还受每个祖先的预算、精确 Profile 和权限交集限制。权限不是由这些预算数字授予。

状态为 queued/running/needs_input/needs_permission/cancelling，以及 completed/failed/cancelled/interrupted。终态可查询；取消等待有上限，未能确认终止保留 interrupted 和诊断，不伪报 cancelled。新旧入口没有第二套执行状态。

## 3. 持久交互

Interaction 绑定 run、requestId、revision、响应 Schema、intentHash、期限和一次消费；回应有自己的 commandId，重复同一回应返回原回执，旧 revision、过期、未知字段和再次消费被拒绝。

普通输入没有 approve 权限；权限回应需要独立入口和宿主授权，释放 Runtime callback 前再次复核当前 Profile 与能力。humanOnly 不因为 GUI/CLI/MCP 来源而满足：需要宿主原生确认。无原生 callback 的 headless 会保留可查询的权限待办，可以取消，但不会假批准。MCP 上游工具确认也先创建持久权限交互，原生对话框只是该交互的一个决定路径，不是第二审批权威。

当前 SDK 适配器不支持通用双向输入、steer 或 AgentPort resume；声明均为 false，不能用重发提示词冒充继续。交互能力由宿主 Adapter 明确声明并测试。独立 Skill run 重启仍为 interrupted，不新增 Skill resume。

## 4. 能力与未知副作用

`CapabilityIntent` 和 `ExecutionReceipt` 绑定 run、command、invocation、请求/精确 scope 摘要、宿主 effect 分类和审批 reference。只有宿主注册的 Handler 定义 read/write、Schema、是否需审批及可否安全重试；manifest、模型或子 Agent 都不能提供执行授权。

执行前两次复核宿主根授权；人类批准也不能扩张根权限。声明 Skill Tool 在执行前再次验证当前 Bundle、Trust Grant 与 Prepared Environment，脚本按可能写操作保守记账。

write 异常、执行中取消或崩溃为 outcome_unknown，不因 Agent 失败/取消而抹除。未知写的 requestHash 屏障和回执同事务持久化；换 command、run、tool invocation 或重新授权不能重发同一 capability/scope/input。没有自动清除或假核销接口。只读显式重试必须由宿主声明 safeRetry，并使用新 command 和 retryOfReceiptId。

`agentRun.get` 返回持久 receipts，终态没有 artifact 时仍能查询未知写。事件/回执/产物回放不执行模型或脚本。Jira 兼容适配器在执行前通过宿主私有 API 持久绑定 task/TaskEffects attempt；仅有请求 correlation 不会获得业务回执。get 从该精确轮次的原账本只读投影 repair-patch、commit、push、jira-transition，owner=workflow；pending 为 outcome_unknown，对账后沿用同一回执 ID 更新。Gate/TaskEffects 保留原审批、发送与对账权威，公共回执不是可执行凭证。

业务副作用不要求先有 Agent：`BusinessCapabilityIntent` 使用真实 businessRunId，可选 agentRunId，绝不伪造 AgentRun。GUI 流程页、CLI `call task.receipts` 与同名 MCP 工具使用相同只读查询；参数仅 taskId、cursor、limit（默认 50，最多 100），按原账本 rowid 分页，包含全部修复轮次、历史和从未调用 Agent 的任务。只读 `read` 权限不能消费 Gate、对账、发送或重发。分页游标用于读取新增记录；旧记录结果变化需从 cursor=0 刷新，不是变更订阅游标。

新 TaskEffects 行在发送许可、审批关联和完成时记录真实 UTC 时间。G1–G4 在原 Gate 精确消费后、写调用前同步保存不可替换的 `WorkflowEffectApproval`：approvalRef、businessRunId、attempt、gate、payloadHash、effectRequestHash、consumedAt，以及可用的 authorizationId/proposalRef。同一审批不能关联第二任务、轮次或副作用；持久化失败不执行 sender，保留 pending 未知屏障。G1 绑定仓库/文件/patch 摘要，手动与自动 G2 均复核批准的 diff，G3/G4 保留精确写意图与撤销复核。模型 proposalRef 只是来源引用，不是授权。

历史行的新增列保持 NULL，不回填审批或伪造执行时间。公共投影标记 `approvalStatus:legacy_unavailable`、`timestamps:projection`（默认 epoch）；有证明但格式、绑定或账本时间区间无效时标记 invalid 并隐藏 approvalRef。新行仅在精确请求绑定与时间区间均可核对时标记 verified。审批是否有效与写结果是否确定分别呈现，已消费审批也可能对应 outcome_unknown。

独立 Jira 评论、编辑、创建/克隆、链接和走单的原 mutation journal 通过 `ticket.receipt({idempotencyKey})` 精确查询；按 Jira namespace/key 隔离，不枚举、不访问网络或凭证、不公开原始意图/返回正文/宿主路径。新增元数据仅含宿主动作 allowlist、摘要与时间；旧 v1 journal 仍可读并明确标记未知元数据。`approvalAuthority:host-operation` 不伪装成 Gate 证明，`approvalStatus:legacy_unavailable` 表示该 journal 未保存可核验的公共审批关联，不推断审批。此接口只投影已有持久许可，无 journal/记录返回 null 不代表允许重发。它不是所有应用命令的通用 CommandReceipt，也不将本地记录当成 Jira 远端因果凭证。

trusted-local 是受信本机代码执行，不是 OS 文件/网络隔离沙箱；工具 allowlist 不是强隔离证明。

业务回执按 kind 校验结构化证据：patch 需要完整 diff SHA-256，commit 需要完整 Git object ID，push 需要完整 commitHash 和有效 UTC 时间，Jira 需要 status/previousStatus/applied。`completed` 表示原账本存在确定的调用结果，不代表业务成功；Jira 的 `applied:false` 会原样保留，不能据此宣称走单成功。只有 stdout、错误类型或不完整结果时保守投影 unknown。

本机脚本终止为有界、尽力的拥有进程观察与 TERM/KILL；观测到逃逸、身份不确定或未结算时保留 interrupted。持续采样不能保证发现瞬时 double-fork；Darwin birth identity 为秒级，POSIX 身份检查与信号非原子，因此不承诺完整 OS containment 或绝不发生 PID 复用竞争（TODO-ARCH-F02 未关闭）。

## 5. 事件、产物、恢复与扩展限制

事件按每个 run 的持久 sequence 有序，每页最多 100 条，返回 nextCursor。查询/重连只读，不重发执行。ArtifactRef 绑定生产 run、摘要、大小和分类；读校验主体/run，产物正文不超过 64KiB，逻辑有效期为 30 天。公开投影剔除凭证、任意宿主绝对路径与内部推理全文。

宿主重启把未终态通用运行标为 interrupted，交互失效，绝不隐式重放。TaskRunner 原有精确绑定的 SDK checkpoint 恢复与通用 AgentPort resume 是不同能力。持久原始输入只存在私有库，API 不公开原始 prompt/凭证。当前没有把 `agent-runs.sqlite` 加入旧版完整备份/恢复或自动物理清理，不能把 Artifact 到期读取拒绝说成数据库内容已物理删除。

当前新通用 SDK 适配器要求 gateway-only 工具强制约束。Claude 注入 SDK client 与两个可替换 Provider 的契约通过；Codex 当前 runtime-native 声明不能满足此严格适配器，明确拒绝并保留原 legacy Codex 路径。外部 CLI/MCP/远端 Adapter 必须由宿主显式注册并提供可证明能力；未实现或不兼容的 Adapter 被拒绝，不承诺任意外部 Agent/Skill 零配置运行。

## 6. 验收证据

详见 [2026-10-30 架构修复验收](../quality/agent-architecture-repair-validation.md)。fixture、真实本机进程、真实 Electron/CLI/MCP、真实 SDK 账号/Jira、目标平台与发布证据分别记录。当前没有真实模型/Jira、真实 Docker/Podman、Windows/Linux 包、签名公证或 hosted 发布验收。
