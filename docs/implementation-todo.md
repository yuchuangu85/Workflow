# 代码实现 TODO 清单

> 状态：持续维护　基线日期：2026-08-24
>
> 本清单根据当前文档、生产代码调用关系和仓库内验证结果整理，只跟踪“代码实现与验收是否完成”。`[x]` 必须同时满足实现、自动化测试和对应验收证据，不得仅因设计文档已经产出而勾选。

## 最近完成

- [x] 新增应用级简体中文 / English 切换与本地持久化；已切换至 `i18next` + `react-i18next` 独立 JSON 资源，主要导航、设置和核心业务页面可即时切换语言，并以资源键一致性测试防止语言缺项。
- [x] Jira 状态筛选预置 14 个工作流状态，使用复选下拉支持单条件多选、全选、清除和已选数量提示，并可重复添加独立状态条件。
- [x] 工单查询与增量拉取界面将“项目名称 / 项目 Key”统一改为“模块名称”，内部 Jira 项目范围参数保持兼容。
- [x] 收藏筛选器保存增加处理中、成功和失败反馈；成功后清空名称，失败时保留输入以便重试。
- [x] 修复工单详情误用 React 保留 `key` 导致 IPC 缺少工单号，并在详情返回时保留列表查询状态。
- [x] MCP 管理列表为 `FAILED` 服务器提供手动重连，重连时清理失败连接并重新协商工具清单。
- [x] 工单增量拉取支持安全停止；已返回分页与游标逐页持久化，后续拉取从已保存进度继续。
- [x] MCP 管理页改为从本地选择 JSON 文件并只读预览后导入；表单配置使用“保存并添加”，成功后清空输入。
- [x] 工单中心使用独立、必填的 Jira MCP 配置；搜索、拉取、导入和状态刷新不再通过 Jira REST 读取。
- [x] MCP 管理页新增 Jira MCP 配置，仅选择服务器即可；搜索/单条读取能力与参数由 `list_tools`、`inputSchema` 自动识别，并可测试连接。
- [x] 工单列表查询和增量拉取强制输入模块名称，渲染层与主进程双重校验并将其作为 Jira 项目标识固定写入 JQL。

## 1. 完成判定规则

- [ ] 功能路径不再包含 `dev`、固定成功结果、伪 commit 或空实现。
- [ ] 生产装配实际调用对应模块，而不只是存在孤立的库代码或单元测试。
- [ ] 失败路径、安全边界、并发与重启恢复均有自动化回归测试。
- [ ] 外部集成通过契约测试；发布目标还需通过真实环境或等价沙箱验收。
- [ ] 文档状态、IPC/配置契约、测试目录和实现保持同步。
- [ ] `docs:check`、lint、typecheck、test、coverage、build 和目标 E2E 全部通过。

---

## 2. P0：阻断真实闭环和生产试用

### TODO-P0-01 完成真实自动修复主链

- [ ] 用 Agent Router 替换 `task-runner` 的占位路由。
- [ ] 接入真实工单上下文、日志分析和源码定位结果。
- [ ] 生成包含证据引用的根因假设和修复方案，并执行结果 Schema 校验。
- [ ] 在隔离工作区生成真实 patch，并输出真实 diff/stat。
- [ ] 执行配置的验证命令，保存命令、退出码、摘要和完整日志引用。
- [ ] 执行真实 commit；仅在 G3 批准后 push，禁止生成 `dev-*` 伪提交。
- [ ] 只有真实验证通过且 G4 与当前任务绑定时，才能执行 Jira transition。

**完成条件：** 从真实或等价隔离的 Jira 工单开始，经日志、源码、LLM、Git 到 Jira 回写的闭环 E2E 通过；失败节点不得继续走单。

**关联：** `jira-agent-client-design.md`、`development-plan.md`、`agent-routing-orchestration-design.md`

### TODO-P0-02 修复审批门禁和写操作授权

- [ ] G4 审批绑定 `kind/taskId/ticketKey/transitionId/payloadHash`。
- [ ] 审批凭证单次原子消费，禁止跨任务、跨工单、跨 transition 重放。
- [ ] 禁止 IPC 调用绕过 TaskRunner 直接执行未授权 transition。
- [ ] G1~G4 的创建、批准、拒绝、过期、消费和失败均写入审计。
- [ ] 增加错误审批类型、跨任务重放、并发消费和超时回查测试。

**完成条件：** 任意不匹配或已消费的审批都无法触发 Jira/Git 写操作。

**关联：** `ipc-protocol-spec.md`、`threat-model.md`、`task-pause-abort-resume.md`

### TODO-P0-03 收紧文件、源码与工作区边界

- [ ] FileSandbox 使用规范化相对路径判定，修复同前缀目录和符号链接逃逸。
- [ ] SourceIndex 读取拒绝绝对路径、`..` 和符号链接越界。
- [ ] 写文件时处理目录创建和最终落盘之间的 TOCTOU 风险。
- [ ] 报告导出目录使用允许根目录或显式受信文件选择结果，禁止任意路径覆盖。
- [ ] 附件和 gzip 同时限制压缩前、解压后大小，并改为流式处理。

**完成条件：** 路径穿越、同前缀目录、符号链接、压缩炸弹和任意导出路径用例全部被拒绝。

**关联：** `threat-model.md`、`resource-budgets.md`、`toolbox-tools-spec.md`

### TODO-P0-04 完成 IPC/Electron 安全边界

- [ ] preload 只允许 `CHANNELS`/`TOPICS` 白名单，不接受任意字符串。
- [ ] 所有 handler 校验 sender/origin 和 payload Schema。
- [ ] 对 MCP stdio 启动、外部 URL 和其他高风险操作增加策略与明确授权。
- [ ] 增加 CSP，禁止非预期导航和 `window.open`。
- [ ] 限制消息大小、订阅数量和事件速率。
- [ ] 补齐当前缺失的 handler/topic，移除或纳入契约的额外 handler。
- [ ] 请求、响应、错误和事件真正使用统一 envelope，而不是 UI 本地包装原始返回值。

**完成条件：** IPC 契约测试覆盖白名单、来源、Schema、大小限制、错误码和订阅清理；Renderer 无法调用未声明能力。

**关联：** `ipc-protocol-spec.md`、`error-code-spec.md`、`threat-model.md`

### TODO-P0-05 消除任务并发重入和重复副作用

- [ ] `start/resume/retry` 共用 single-flight 互斥保护。
- [ ] 暂停正在执行的节点时建立明确的取消、等待或完成语义。
- [ ] Jira transition、commit、push 等非幂等节点禁用通用盲重试。
- [ ] 通过持久化幂等键和服务端结果回查处理“远端成功、响应丢失”。
- [ ] DONE/FAILED/ABORTED 等终态禁止产生矛盾的暂停或恢复状态。

**完成条件：** 并发 pause/resume、超时重试和进程重启测试证明每个外部副作用至多执行一次。

**关联：** `task-pause-abort-resume.md`、`task-queue-concurrency.md`

---

## 3. P1：补齐核心产品能力

### TODO-P1-01 接入完整 Agent Runtime

- [ ] 在主流程装配 AgentRegistry、两级 Router、内置 Agent、LlmAnalyzer、Arbitrator 和 Handoff。
- [ ] 保留并使用声明式 Agent manifest 中的 prompt。
- [ ] `validateResult` 接入所有 Agent 输出路径，校验 agentId、证据引用和结构。
- [ ] Blackboard writer 不可被未授权替换；Context 生成深度不可变快照。
- [ ] 插件在受限进程/沙箱运行，落实工具、网络和文件权限矩阵。
- [ ] 修复 Skill scope、provider 语义校验及 rules 校验对象错误。

**完成条件：** 生产主链能够选择、执行、仲裁和切换 Agent；越权工具调用与无效输出被拒绝。

### TODO-P1-02 完成 LLM Provider 链路

- [ ] CLI Provider 通过参数或 stdin 传递真实 prompt，并适配各 CLI 输出格式。
- [ ] HTTP/CLI Provider 统一执行外发许可策略；默认拒绝未知公网端点。
- [ ] 实现超时、取消、重试、降级、token/成本记录和敏感内容审计。
- [ ] 在 app-main 中装配 LlmClient，而不是只保留独立包和测试。
- [ ] 增加真实 CLI 契约测试，断言子进程确实收到完整消息。

**关联：** `jira-agent-client-design.md`、`agent-routing-orchestration-design.md`、`threat-model.md`

### TODO-P1-03 修复并完成源码索引

- [ ] 本地仓库读取真实 HEAD commit SHA。
- [ ] 重建时原子替换旧 symbol/vector 数据，清理删除或重命名文件。
- [ ] 统一存储仓库相对路径，确保语义索引包含源码正文而非仅签名。
- [ ] 远程 clone 失败仅在存在可读旧快照时降级，并展示 stale 原因与时间。
- [ ] Vector 持久化记录模型、版本和维度，损坏或不兼容时自动安全重建。
- [ ] 完成多仓库定位、blame、增量索引和资源预算验收。

### TODO-P1-04 完成 Jira REST 契约

- [ ] 使用 Jira Cloud REST v3 ADF 读写评论和多行字段。
- [ ] transition 轮询耗尽时返回未确认/失败，不得报告假成功。
- [ ] 实现统一 AbortSignal 超时、429 `Retry-After`、可重试错误分类和幂等去重。
- [ ] 附件改为有大小上限的流式下载。
- [ ] 实现 `/project`、`/status`、`/user/search`。
- [ ] 增加真实 Jira Cloud 契约测试；Server/DC 支持按目标版本单独验收。

**关联：** `rest-api-endpoints.md`、`performance-compatibility.md`

### TODO-P1-05 完成 MCP 传输和运行时管理

- [ ] Transport `send()` 统一为可 await 的 Promise，发送失败立即结束对应请求。
- [ ] 实现完整 Streamable HTTP 会话、session ID、增量流式、恢复和 legacy SSE 协商。
- [ ] 同 ID 配置变化时比较配置并安全重建连接。
- [ ] 在生产装配中启动健康检查、配置监听和真实 REST fallback。
- [ ] 非 localhost 明文 HTTP 作为阻断错误，而不是可继续连接的 warning。
- [ ] 非法工具 inputSchema 默认拒绝，落实 `requiresApproval`、配额和 Vault 注入。
- [ ] HALF_OPEN 熔断只允许受控探针。

**关联：** `mcp-multi-server-design.md`、`config-schema-spec.md`

### TODO-P1-06 实现任务队列、锁和并发调度

- [ ] 完成 QUEUED/RUNNING/WAITING_LOCK 全量持久化与 RUNNING 断点续跑（当前已持久化 QUEUED/RUNNING/PAUSED_BY_USER，并恢复排队任务与人工检查点）。
- [ ] 完成全局并发槽、FIFO、手动置顶、移除和暂停队列操作（当前已落地并发槽、FIFO、暂停/恢复/中止释放槽位与终态自动补位）。
- [ ] 实现仓库写锁和 LLM/MCP Provider 信号量。
- [x] 暂停、中止、恢复时正确释放或重新申请全局并发槽。
- [ ] 批量开始返回逐项成功/失败，禁止 broad catch 静默跳过。

**完成条件：** 并发上限、队列顺序、同仓库互斥、公平性和故障恢复压力测试通过。

**关联：** `task-queue-concurrency.md`

### TODO-P1-07 实现任务持久化和进程重启恢复

- [ ] 持久化 nodeIndex、节点输出、工作区、仓库、分支、审批和副作用幂等状态。
- [ ] 应用启动时从数据库恢复 TaskRegistry、队列和未完成任务。
- [ ] 恢复前校验工作区、锁所有权、远端 commit/push 和 Jira 当前状态。
- [ ] 对不可安全恢复的节点进入人工处理态，不得自动重复执行。

**完成条件：** 在每个可恢复节点强制结束进程后，重启可以继续且不重复远端写操作。

### TODO-P1-08 实现统一 Scheduler

- [ ] 实现 Scheduler 和 JobRegistry。
- [ ] 纳入 Jira 增量拉取、MCP 健康检查、索引更新、日志/案例清理等任务。
- [ ] 实现任务不重叠、重试、catch-up、睡眠唤醒补偿和连续失败告警。
- [ ] 调度状态、上次运行结果和下次运行时间可观测。

**关联：** `task-scheduler-design.md`

### TODO-P1-09 补齐核心 UI 和 Web 形态

- [ ] 修复 TicketList、TicketDetail、Flow、Skill 页面 effect 自激循环。
- [x] 实现任务中心页面（分组标签 / 双徽标 / 暂停·恢复·中止·重试 / 审批直达流程页 / 归档任务只读）。
- [ ] 实现历史归档、设置等当前空壳页面（设置已实现，历史归档仍为空壳）。
- [x] 队列角标接入真实计数（`queue.changed` + `task.queueCounts`，显示等待人工任务数）。
- [ ] 实现真实 MCP 状态灯和全局应用状态。
- [ ] 工单列表返回 localStatus，完成分组、双徽标和批量队列交互。
- [ ] 任务详情首次加载持久化 timeline，再按游标订阅补发事件。
- [ ] 审批、部分失败和 stale 数据向用户展示明确错误，不静默吞掉。
- [ ] 实现可用的 Web transport，或在发布范围中明确移除 Web 目标。

**关联：** `ui-design.md`、`ipc-protocol-spec.md`

---

## 4. P2：规模化、治理和可观测性

### TODO-P2-01 实现 Toolbox 统一工具层

- [ ] 实现并注册文档定义的 16 个只读工具。
- [ ] 落实参数/结果 Schema、统一 ToolResult、截断、超时和错误映射。
- [ ] 落实 Agent 工具权限矩阵、调用审计和大结果引用机制。

**关联：** `toolbox-tools-spec.md`

### TODO-P2-02 实现案例库和长期记忆治理

- [ ] 建立种子案例、任务完成蒸馏、质量评分和向量检索。
- [ ] 实现过期、污染、降权、清理、备份和恢复任务。
- [ ] 案例召回进入 Router/Arbitrator，并记录命中和影响证据。

**关联：** `case-library-governance.md`

### TODO-P2-03 实现 AI 评测体系

- [ ] 建立 L1/L2/L3 数据集及版本治理。
- [ ] 实现 route、hallucination、arbitration、e2e eval CLI。
- [ ] 生成 JSON/HTML 报告、失败样本和趋势记录。
- [ ] 将路由准确率、证据真实性和仲裁一致性门禁接入 CI。

**关联：** `evaluation-benchmark.md`

### TODO-P2-04 完成日志、追踪和诊断能力

- [ ] 修复 Error 凭证脱敏、嵌套 Error 丢失、8KB 截断和 FileSink 级别过滤。
- [ ] 在 app-main 接入文件日志、trace/span 和跨进程关联。
- [ ] 实现日志查看器、过滤、span 树和审计跳转。
- [ ] 注册诊断包 IPC/UI/CLI，生成脱敏 zip 和缺项清单。
- [ ] 接入 crashReporter、watchdog；远程 OTLP/上传保持显式 opt-in。

**关联：** `client-logging-tracing-design.md`

### TODO-P2-05 完成数据生命周期和资源预算

- [ ] 将 `dataLifecycle` 和 `budgets` 加入 Schema、类型、迁移和运行时逻辑。
- [ ] 实现日志、附件、索引、报告、案例和审计数据的保留与删除任务。
- [ ] 实现“抹除全部数据”、预览、审计和失败恢复。
- [ ] 对磁盘、内存、网络、LLM 上下文落实软限/硬限行为。

**关联：** `data-lifecycle.md`、`resource-budgets.md`

---

## 5. P3：质量、迁移和发布验收

### TODO-P3-01 修复存储与配置可靠性

- [ ] 为 ticket FTS 增加 UPDATE 同步，覆盖标题、描述和标签更新。
- [ ] 未知更高 SQLite `user_version` 必须拒绝启动。
- [ ] JSON 读取/解析失败进入 last-good fail-safe，写配置采用原子替换。
- [ ] 语义安全错误阻止配置生效；修复 MCP 标量深合并。
- [ ] Electron 主进程统一使用 ConfigStore，禁止直接 `JSON.parse` 绕过校验。
- [ ] 使用系统钥匙串或 Electron safeStorage 保护主密钥。

### TODO-P3-02 完成升级和迁移闭环

- [ ] 升级前快照并保留最近版本备份。
- [ ] 实现迁移 dry-run、逐版本 rollback、迁移后校验和审计。
- [ ] 实现配置文件版本迁移和失败回退。
- [ ] 实现安装包更新失败回滚和队列/任务恢复验证。

**关联：** `upgrade-migration.md`

### TODO-P3-03 补齐自动化测试和 CI 门禁

- [ ] 将核心包 coverage threshold 从 0 改为文档要求，并补足分支覆盖。
- [ ] 修复 UI 测试中的 React `act(...)` 警告，增加首次加载调用次数断言。
- [ ] 增加安全、并发、重启、路径、网络失败和真实协议契约测试。
- [ ] 建立 Playwright Electron E2E、MCP stub、Jira WireMock 和本地 Git fixture。
- [ ] CI 在无 `dist` 的干净 checkout 中执行 docs、lint、typecheck、test、coverage、build、E2E。
- [ ] 禁止脚本通过 `|| true` 吞掉编译、打包或 smoke test 失败。

**关联：** `test-case-catalog.md`、`coding-conventions.md`

### TODO-P3-04 完成构建、分发和兼容矩阵

- [x] 修复 workspace `dist` 入口的干净构建顺序，禁止测试旧产物。
- [x] 补齐 electron-builder 依赖、app-ui 产物和安装包资源。
- [ ] 提供可移植的开发启动脚本，移除固定 `/tmp` Electron 包路径和无条件不安全参数。
- [ ] 验证 npm/npx CLI 分发和 Electron 安装包升级。
- [ ] 完成 macOS、Windows、Linux，以及目标 Git/Jira/MCP/LLM 版本矩阵。
- [ ] 建立性能基准并接入发版门禁。

**关联：** `performance-compatibility.md`、`development-plan.md`

### TODO-P3-05 完成扩展平台集成

- [ ] 按明确产品范围实现或移除 GitLab REST 目标。
- [ ] 按明确产品范围实现或移除 GitHub REST 目标。
- [ ] 按明确产品范围实现或移除 Gerrit 提交链路。
- [ ] 对每个平台补认证、分页、错误、幂等和真实环境测试。

**关联：** `rest-api-endpoints.md`

### TODO-P3-06 完成 Application Skill Runtime v1 跨平台发布门禁

- [x] 真实 trusted-local Python Tool 通过 Electron 主进程 IPC 覆盖 Root 发现、Activation、Trust、环境准备、Artifact、授权失效、取消与重新调用。
- [x] CI 定义 macOS、Windows、Linux 的真实 trusted-local Provider 矩阵，并在 Linux 解析 Docker RepoDigest 后验证真实 Container Tool。
- [x] Tool Call 审计关联 Task / Agent Run / Activation / Tool / Artifact，且仅持久化 opaque Artifact handle 与字节数。
- [x] 对 Root 变更、环境 Secret 不继承、输出/Artifact 约束、Container 不回退和进程取消维持回归覆盖。
- [ ] 发布前在有 Engine 的 macOS 环境保留 Docker 或 Podman 真实 Provider 成功记录；未提供该记录时不得宣称 macOS Container 已验收。
- [ ] 建立 renderer UI 自动化 harness；现有用例是 Electron 主进程 IPC 集成，不得误标为完整 GUI E2E。

**关联：** `application-skill-runtime-validation.md`、`threat-model.md`、`config-schema-spec.md`、`ipc-protocol-spec.md`

---

## 6. 推荐执行顺序

1. `TODO-P0-02`、`TODO-P0-03`、`TODO-P0-04`：先封闭审批、文件和 IPC 安全边界。
2. `TODO-P0-05`：消除并发重入和重复副作用。
3. `TODO-P1-01`~`TODO-P1-05`：打通 Agent、LLM、源码、Jira、MCP。
4. `TODO-P0-01`：用上述能力替换占位代码，形成真实修复闭环。
5. `TODO-P1-06`~`TODO-P1-09`：补齐队列、恢复、Scheduler 和 UI。
6. `TODO-P2-*`：完成 Toolbox、案例、评测、可观测性和治理。
7. `TODO-P3-*`：完成迁移、CI、分发、兼容性和扩展平台验收。

---

## 7. 当前验证基线

- 仓库内 docs 检查、lint、typecheck 和现有 Vitest 测试可以通过。
- 当前测试不等于真实 Electron/Jira/MCP/LLM/Git E2E。
- 核心包 coverage threshold 仍为 0，不能作为发布门禁。
- UI 测试仍存在异步 `act(...)` 警告。
- 尚未完成三平台安装包、真实外部服务、性能和安全渗透验证。

完成本清单中的条目时，应在对应条目下追加验证命令、测试名称、环境和结果日期，再将复选框改为 `[x]`。
