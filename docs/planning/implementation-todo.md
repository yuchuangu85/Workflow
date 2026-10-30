# 代码实现 TODO 清单

> 状态：持续维护　验收基线日期：2026-09-18　文档整理：2026-10-29
>
> 本清单根据当前文档、生产代码调用关系和仓库内验证结果整理，只跟踪“代码实现与验收是否完成”。`[x]` 必须同时满足实现、自动化测试和对应验收证据，不得仅因设计文档已经产出而勾选。
>
> 2026-10-29 补入 GUI/业务/Agent 架构审查发现的缺陷、安全加固与目标契约缺口，见 §6；历史验证记录保留，不因文档更新而重新认定功能完成。各项证据的有效范围和日期以条目正文为准。

## 未完成需求统计

- 按本文现存复选框统计，共 **24 条未勾选项**：原 v1 功能/验收 10 条、P3-06 延期能力 6 条、本轮架构审查 2 条、最终收口规则 6 条。统计日期为 2026-10-30；已声明支持范围的本机证据与真实外部验收分别记录。
- v1 的 10 条按章节分布：P1-04 Jira 真实契约 1 条；P1-10 Application Skill 验收 1 条；P1-11 Agent SDK 真实 Tool/MCP 1 条；P2-02 生产备份恢复 1 条；P2-05 生命周期与资源预算 1 条；P3-03 自动化测试/CI 2 条；P3-04 分发、兼容和性能 3 条。
- 本轮新增 13 条：F01/F03/F04/D01 与 A01~A07 共 11 条按本机实现/契约范围关闭；F02 脱离进程树的终止边界与 A08 外部专项验收 2 条仍未完成。所有支持限制详见 §6.6，不将拒绝不支持能力当成真实后端验收通过。
- P3-06 的 6 条不纳入 v1 验收；6 条最终收口规则不重复计入功能需求数量。
- [细化 Backlog](refinement-backlog.md)另保留 2 条未完成治理/验收项：S-6 签名校验和外部验证矩阵。其中外部矩阵与本文部分重叠，不能将两份清单直接相加。
- 以上只是复选框数量，不是独立功能数或完成率；`A08` 引用的外部验收仍由原条目维护，不重复宣称通过。P3-06 的非 Python Runtime 条目已收窄到未交付范围，不能据旧描述认定 Node/Shell 尚未实现。
- 设计文档中的目标、待评审决定和专项验收仍保留在[文档总索引](../README.md)对应条目；§6 对应[平台架构 §8.3](../architecture/workflow-platform-architecture.md#83-三层协作需要补充的内容)，但不宣称覆盖所有未来架构目标。

保留下方按需求分组的实现与验收记录，不再单独维护“最近完成”流水账。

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

- [x] 用 Agent Router 替换 `task-runner` 的占位路由；缺少 Router 时 fail-closed。
- [x] 接入真实工单上下文、日志分析和源码定位结果。
- [x] 生成包含证据引用的根因假设和修复方案，并执行严格 `AgentResult` Schema 校验。
- [x] 在隔离 Git worktree 生成真实 patch，并输出真实 diff/stat/hash。
- [x] 执行配置的 argv 验证命令，保存命令、退出码、摘要和完整日志引用。
- [x] 执行真实 commit；仅在 G3 批准后 push，禁止生成 `dev-*` 伪提交。
- [x] 只有真实验证通过、commit/push 成功且 G4 绑定当前任务时，才能执行 Jira transition。

**完成条件：** 已通过等价隔离的 Jira/Agent/Git/Jira 回写闭环 E2E，以及真实本地 Git worktree/argv 验证契约测试；失败节点不得继续走单。生产试用仍需配置真实 Agent Provider、源码仓库、验证命令和 Git remote。

**关联：** [主设计](../architecture/jira-agent-client-design.md)、[开发依赖与验收](../architecture/development-dependency-diagram.md)、[Agent 路由](../architecture/agent-routing-orchestration-design.md)

### TODO-P0-02 修复审批门禁和写操作授权

- [x] G4 审批绑定 `kind/taskId/ticketKey/transitionId/payloadHash`；最终 transition 载荷使用稳定 SHA-256 哈希。
- [x] 审批凭证在写操作前单次原子消费，禁止跨任务、跨工单、跨 transition 和跨载荷重放；SQLite 使用条件 UPDATE。
- [x] `ticket.transition` IPC 仅保留兼容 channel 并 fail-closed，真实走单只能由 TaskRunner N16 调用。
- [x] G1~G4 的创建、批准、拒绝、过期、消费和失败写入脱敏审计；审批状态与绑定持久化到 approval 表。
- [x] 增加错误审批类型、跨任务重放、并发消费、过期回查和真实 P0 G4 闭环测试。

**完成条件：** 已验证任意不匹配或已消费的审批都无法触发 Jira transition；TaskRunner 之外的 IPC transition 调用不会触发 Jira 写操作。

**关联：** `ipc-protocol-spec.md`、`threat-model.md`、`task-pause-abort-resume.md`

### TODO-P0-03 收紧文件、源码与工作区边界

- [x] FileSandbox 使用规范化相对路径判定，修复同前缀目录和符号链接逃逸。
- [x] SourceIndex 读取拒绝绝对路径、`..` 和符号链接越界。
- [x] 写文件时处理目录创建和最终落盘之间的 TOCTOU 风险。
- [x] 报告导出目录使用允许根目录或显式受信文件选择结果，禁止任意路径覆盖。
- [x] 附件和 gzip 同时限制压缩前、解压后大小，并改为流式处理。

**完成条件：** 路径穿越、同前缀目录、符号链接、压缩炸弹和任意导出路径用例全部被拒绝。

**验证记录（2026-09-11）：**

- `@jira/task-core`：50 tests passed；覆盖 FileSandbox 路径穿越/同前缀目录/文件符号链接、gzip 解压后超限及临时文件清理。
- `@jira/source-index`：12 tests passed；覆盖绝对路径、`..`、符号链接源码读取拒绝。
- `@jira/app-main` 定向：`handlers-report.test.ts` 7 tests、`jira-log-downloader.test.ts` 8 tests passed；覆盖报告目录越界/符号链接、归档路径穿越/归档符号链接/解压后累计大小。
- 关键实现：原子临时文件 + `O_NOFOLLOW`、目录 realpath 复核、归档 staging 目录和 lstat 检查。

**关联：** `threat-model.md`、`resource-budgets.md`、`toolbox-tools-spec.md`

### TODO-P0-04 完成 IPC/Electron 安全边界

- [x] preload 只允许 `CHANNELS`/`TOPICS` 白名单，不接受任意字符串。
- [x] 生产 handler 统一校验 sender/frame origin、JSON payload 大小和对象 Schema；业务 handler 继续执行字段级校验。
- [x] MCP stdio 默认关闭，仅在 `security.mcp.allowStdio=true` 的任务主机配置下启动；外部 URL 仅允许系统浏览器打开。
- [x] BrowserWindow 显式启用 `sandbox`/`webSecurity`，注入 CSP，禁止非预期导航和 `window.open`。
- [x] 限制消息大小、单 Renderer 订阅数量和事件速率。
- [x] 将已落地的 `mcp.callTool`/`mcp.messages`、`skillRoot.catalog` 及历史扩展 channel 纳入契约，并移除契约漂移。
- [x] 请求、响应、错误和事件统一使用 `req/res/err/evt` envelope；Renderer bridge 仅解包主进程响应。

**完成条件：** IPC 契约测试覆盖白名单、来源、Schema、大小限制、错误码和订阅清理；Renderer 无法调用未声明能力。

**验证记录（2026-09-11）：**

- `@jira/shared-ipc`：3 tests passed；覆盖 envelope、错误码和 channel/topic 命名。
- `@jira/app-main` IPC 定向：20 tests passed；覆盖 sender/frame origin、未知 channel/topic、payload Schema/大小、统一错误 envelope、广播大小/速率、订阅上限/清理和 CSP/导航装配。
- `@jira/mcp-client`：36 tests passed；桌面主机默认拒绝 stdio 子进程，显式授权策略单测通过。
- `@jira/app-ui` typecheck、`@jira/core-config` typecheck/test、`git diff --check` 通过。
- `@jira/app-main` 全量测试仍有 5 项既有基线失败（Agent Skill catalog、packaging 版本断言），不属于本轮 IPC 改动。

**关联：** `ipc-protocol-spec.md`、`error-code-spec.md`、`threat-model.md`

### TODO-P0-05 消除任务并发重入和重复副作用

- [x] `start/resume/retry` 共用 single-flight 互斥保护。
- [x] 暂停正在执行的节点时建立明确的取消、等待或完成语义。
- [x] Jira transition、commit、push 等非幂等节点禁用通用盲重试。
- [x] 通过持久化幂等键和服务端结果回查处理“远端成功、响应丢失”。
- [x] DONE/FAILED/ABORTED 等终态禁止产生矛盾的暂停或恢复状态。

**完成条件：** 并发 pause/resume、超时重试和进程重启测试证明每个外部副作用至多执行一次。

**关联：** `task-pause-abort-resume.md`、`task-queue-concurrency.md`

**实现边界（2026-09-11）：** SQLite 原子 write-ahead claim（task + 修复轮次 + 节点）+ 单任务 single-flight；commit/push 支持只读结果恢复，Jira 无操作级因果回执时仅诊断回查并阻止重发。不是 exactly-once/自动最终成功承诺。覆盖并发控制、响应丢失、独立发送进程退出后的恢复；未对真实 Jira 服务执行写入验收。详见关联文档 P0-05 协议。

---

## 3. P1：补齐核心产品能力

### TODO-P1-01 接入完整 Agent Runtime

- [x] 在主流程装配 AgentRegistry、两级 Router、内置 Agent、LlmAnalyzer、Arbitrator 和 Handoff。
- [x] 保留并使用声明式 Agent manifest 中的 prompt。
- [x] `validateResult` 接入所有 Agent 输出路径，校验 agentId、证据引用和结构。
- [x] Blackboard writer 不可被未授权替换；Context 生成深度不可变快照。
- [x] 插件在受限进程/沙箱运行，落实工具、网络和文件权限矩阵。验证（2026-09-16，macOS arm64 / Node 22.23.2）：`WORKFLOW_PLUGIN_SANDBOX_TESTS=1 pnpm --filter @jira/agent-runtime exec vitest run test/loaders.test.ts --reporter=verbose`，12 项通过，覆盖真实 Seatbelt 执行、只读快照、文件/网络/子进程拒绝、工具 allow-list 与 SIGABRT fail-closed。
- [x] 修复 Skill scope、provider 语义校验及 rules 校验对象错误。

**完成条件：** 生产主链能够选择、执行、仲裁和切换 Agent；越权工具调用与无效输出被拒绝。

### TODO-P1-02 完成 LLM Provider 链路

- [x] CLI Provider 通过参数或 stdin 传递真实 prompt，并适配各 CLI 输出格式。
- [x] HTTP/CLI Provider 统一执行外发许可策略；默认拒绝未知公网端点。
- [x] 实现超时、取消、重试、降级、token/成本记录和敏感内容审计。
- [x] 在 app-main 中装配 LlmClient，而不是只保留独立包和测试。
- [x] 增加真实 CLI 契约测试，断言子进程确实收到完整消息。

**关联：** `jira-agent-client-design.md`、`agent-routing-orchestration-design.md`、`threat-model.md`

**验收记录（2026-09-11）：** CLI 消息经真实子进程 stdin/单 argv 传递，支持 Claude JSON/Codex JSONL 适配；API/CLI 共用 dispatch 前外发许可。取消贯穿 L2 Router、Analyzer、Tool Loop、HTTP/CLI 与重试等待；权限/鉴权/结构错误不盲重试或 fallback。生产 Main 持久化白名单审计与用量（model 仅取 Host 配置），成本区分报告值/配置估算/未知。详见 Agent 分册 §16；本地 HTTP/Node 契约测试不是云端认证、真实计费或 Windows 后代进程树验收。P1-01 的 Darwin 插件 SIGABRT 与旧 packaging 版本断言仍是独立未完成项，不计入本项完成声明。

### TODO-P1-03 修复并完成源码索引

- [x] 本地仓库读取真实 HEAD commit SHA。
- [x] 重建时原子替换旧 symbol/vector 数据，清理删除或重命名文件。
- [x] 统一存储仓库相对路径，确保语义索引包含源码正文而非仅签名。
- [x] 远程 clone 失败仅在存在可读旧快照时降级，并展示 stale 原因与时间。
- [x] Vector 持久化记录模型、版本和维度，损坏或不兼容时自动安全重建。
- [x] 完成多仓库定位、blame、增量索引和资源预算验收。

**验收记录（2026-09-11）：** 本地真实 HEAD + 工作树内容指纹；cache/shallow 固定 commit 的正文索引与 blame。symbol/vector/文件指纹同代原子发布，跨仓模型迁移全部成功才提交；失败或构建期变更保留旧文件，配置移除后持久清理。持久化校验模型/版本/维度；损坏/不兼容在首次 locate 安全重建。超时传递取消，同 provider 查询有界，不响应取消者占用槽位直至实际结束。

**验证：** source-index 86 项普通回归通过，规模测试另行执行通过；真实 200,001 源码路径（多数为空文件 hardlink）默认 symbol-only、embedding 调用 0，含发布前二次校验的构建约 32.0 s，符号查询约 0.14 ms，结束 RSS 431,243,264 bytes。app-main 8 项源码索引集成测试、Settings 9 项测试通过；相关 TypeScript/ESLint、UI build、文档校验通过。规模数据不是 20 万大型真实文件或生产 embedding 语义质量证明。

**复审：** 原始四项与后续三项边界问题均已补回归并修复，独立复审 APPROVE，无本项范围内剩余 HIGH/CRITICAL。

**边界：** 符号扫描仍是正则，默认 HashEmbedding 是测试/降级实现；本项接通生产 repo/index IPC 与 Settings，不替换任务 N5 的 Agent 定位策略。RSS 采样不是 OS 级 provider 内存沙箱。全量 Main 的 Darwin 插件 SIGABRT/旧 electron-builder 断言，以及 UI FlowPage 旧 Skill 状态断言仍未解决，属于本项之外的已有失败。

### TODO-P1-04 完成 Jira REST 契约

- [x] 使用 Jira Cloud REST v3 ADF 读写评论和多行字段。
- [x] transition 轮询耗尽时返回未确认/失败，不得报告假成功。
- [x] 实现统一 AbortSignal 超时、429 `Retry-After`、可重试错误分类和幂等去重。
- [x] 附件改为有大小上限的流式下载。
- [x] 实现 `/project`、`/status`、`/user/search`。
- [ ] 增加真实 Jira Cloud 契约测试；Server/DC 支持按目标版本单独验收。

**本地验证：** ADF/现代分页端点、目标状态确认、超时/取消、GET-only Retry-After、附件实际字节上限及幂等回执已实现；实际子进程重启测试验证完成回执复用、未知结果禁止重放。两种 app-main REST 构造持久化到 `jira-effects`；Cloud Basic email 配置已接入。

**远端验收缺口：** 已增加默认跳过的 `cloud-live.test.ts` 和 `CLOUD-CONTRACT.md`。当前没有 Jira Cloud 凭据/授权沙箱，真实 Cloud 测试未运行；Server/DC 未按目标版本验收，因此最后一项保持未完成。

**关联：** `rest-api-endpoints.md`、`performance-compatibility.md`

### TODO-P1-05 完成 MCP 传输和运行时管理

- [x] Transport `send()` 统一为可 await 的 Promise，发送失败立即结束对应请求；通知发送失败不会进入 READY。
- [x] 实现 session-family Streamable HTTP 会话、session ID、增量 SSE、逐流游标恢复和 legacy SSE 协商；断流与 session 404 不重新 POST 未知结果的工具调用。
- [x] 同 ID 有效配置变化同步撤销旧工具，等待旧连接关闭后重建；旧进程终止失败阻止替换，异步审批/配额/探针后的过期调用拒绝派发。
- [x] 生产装配启动健康检查、配置监听、退出清理，并注册实际 Jira REST 只读 fallback；失败事件可观测。
- [x] 非回环明文 HTTP 为阻断错误，Vault 解析前检查 URL；legacy endpoint 必须同源。
- [x] 非法或缺失 inputSchema 默认拒绝；受限 Schema 子集拒绝 `$ref`/`pattern`/`patternProperties`。原生 `MCP_TOOL` 审批、QPS/并发与持久化每日配额、Vault header/env/auth 注入均接入；明文凭证配置禁止保存，旧内置 header 使用受控原子迁移。
- [x] HALF_OPEN 只准入单个受控健康探针，不用普通工具调用试探恢复。

**本地验收（2026-09-11）：** MCP 包 121 项、主进程相关 67 项、存储 17 项、task-core 78 项通过；相关类型检查、ESLint、UI 构建、文档校验与 diff 检查通过。覆盖发送失败、取消/关闭、增量流/会话失效/恢复、legacy 协商、配置热替换、审批竞态、配额并发及持久化、非法 Schema、Vault 与异常流清理。

**协议与验收边界：** 提供 `2025-11-25`，接受 `2024-11-05` / `2025-03-26` / `2025-06-18` / `2025-11-25`；不支持 `2026-07-28` stateless/MRTR 生命周期。REST fallback 位于 manager 路由层，不能绕过审批、配额、Schema 或已派发调用错误；`JiraMcpTicketSource` 仍要求有效 MCP 工具目录。真实远端 MCP 服务兼容性未验收，完整管理 UI/指标面仍另列计划；不宣称整个工作区测试通过。

**关联：** `mcp-multi-server-design.md`、`config-schema-spec.md`

### TODO-P1-06 实现任务队列、锁和并发调度

- [x] 完成 QUEUED/RUNNING/WAITING_LOCK 全量持久化与 RUNNING 断点续跑：v7 保存顺序、等待资源与全局暂停；扫描全部未完成任务；协议 v1 自动从检查点续跑，旧协议/未知副作用保守处理。
- [x] 完成全局并发槽、FIFO、手动置顶、移除和暂停队列操作；贯通 IPC、安全 allowlist、preload、bridge 与任务中心。
- [x] 实现仓库写锁和 LLM/MCP Provider 信号量：N8–N13 SQLite 事务锁，确认释放与重试；Provider 按 key FIFO、等待可取消，MCP 等待后重新校验权限与连接。
- [x] 暂停、中止、恢复时正确释放或重新申请全局并发槽；运行节点 settle 前不提前释放。写区间 pending 恢复使用只申请锁、不重跑门禁的路径。
- [x] 批量开始返回逐项成功/失败，禁止 broad catch 静默跳过；保留输入顺序、重复项与具体错误。

**验收（2026-09-14）：** 205 条任务全量恢复与置顶顺序、40 任务并发峰值/FIFO/故障补位、同仓库互斥与不同仓库补位、实际 SIGKILL 后 N9 检查点恢复、跨进程同时陈旧锁接管、释放 busy 重试、pending 锁恢复均已通过回归。主进程定向 9 文件 82 测试通过，UI 定向 3 文件 32 测试通过；相关 8 包 build/typecheck/lint 通过（app-main 有 1 条既有 lint warning）。

**范围边界：** 任务槽/FIFO 与 Provider semaphore 为单主进程范围；仓库锁跨进程共享同一数据库，但不承诺跨进程 FIFO，不支持和旧目录锁版本混跑。PID 复用、异机或损坏 owner 不自动抢占。未扩展到磁盘水位/附件下载/索引预算。扩展全包测试仍有其他路径失败（插件沙箱 SIGABRT、duplicate 写操作旧 fixture 缺幂等键、packaging 旧版本断言、FlowPage Tool Loop UI 断言），不宣称全仓通过。

**关联：** `task-queue-concurrency.md`

### TODO-P1-07 实现任务持久化和进程重启恢复

- [x] 持久化 `nodeIndex`、节点输出、隔离工作区、源码仓库、分支、审批和副作用幂等状态；节点开始、完成、人工门禁与副作用 claim 都先落盘。
- [x] 应用启动时从 SQLite 恢复 `TaskRegistry`、队列、人工门禁与未完成任务；全量扫描未完成记录，不受旧的 200 条列表限制。
- [x] 恢复前只读校验工作区、仓库锁、commit/push 和 Jira 当前状态：worktree/source realpath、Git common-dir、branch、base HEAD、diff/commit SHA；未提交 patch 强制 `HEAD === baseHead`；commit trailer 和远端 branch 精确回读；push/回读均绑定 prepare 时捕获的 remote URL；Jira issue 可读。写区间仍先重新申请事务锁。
- [x] 对不可安全恢复的节点转为 FAILED/manual-review，不自动执行：未知 N8 patch、无法确认的 commit/push、没有操作级因果回执的 Jira transition 都不会重复外发；恢复核对期间禁用 resume/审批/retry/调度，manual-review 禁用通用 retry 并要求人工核对后新建任务。

**验收（2026-09-14）：** 节点开始、完成及门禁 checkpoint 回归；N9 真实子进程 `SIGKILL` 后 stale lock 回收并从原节点续跑；`TaskEffects` 对 N8/N11/N13/N16 的独立发送进程退出逐项证明没有第二次外发；真实 Git worktree/bare remote 覆盖恢复 identity、commit-reconcile-first、patch 夹带额外 commit 拒绝、remote URL 漂移拒绝与 commit/push 回读；恢复 admission 覆盖验证等待、动作绕过拒绝、workspace 漂移人工处理与 Jira 无因果回执阻断。P1-07 定向主进程 11 文件 98 测试通过，详见 `task-recovery.test.ts`、`task-recovery-crash-matrix.test.ts`、`task-scheduling-crash.test.ts`、`task-effects.test.ts`、`repair-runtime.test.ts`。

**验收边界：** 新强杀矩阵实际覆盖 N9 普通 checkpoint、N8 未知 patch 的 fail-closed，以及 N11/N13/N16 pending 外部副作用的 sender-at-most-once；尚未逐节点构建 N1–N7、N10、N12、N14、N15 的完整主链 `SIGKILL` 矩阵，也未替代真实 Jira Cloud 写入契约。因此这里不把“每个可恢复节点均经过完整进程强杀”表述为已完成。

**边界：** Jira REST 当前没有操作级回执，N16 的远端成功但响应丢失保持人工核对，不能因状态相似自动完成。N8 patch 同样没有可靠完成凭证，保持人工处理。这里保证 at-most-once 外发和 fail-closed 恢复，不宣称所有第三方系统上的 exactly-once 或自动最终成功。

**关联：** `task-pause-abort-resume.md`

### TODO-P1-08 实现统一 Scheduler

- [x] 实现主进程单例 `Scheduler` 和 `JobRegistry`：500ms 扫描、job single-flight、skip 计数、最多 3 次指数退避与可显式禁用的 blind retry。
- [x] 注册 `mcp.health`、`jira.statusRefresh`、`ticket.pullIncremental`、`repo.sync`、`index.incremental`、`logs.rotation`、`disk.watermark`、`memory.watermark`、`queue.tick`、`scheduler.watchdog`；MCP 使用单轮 health port，repo/index 仅走 `sync="schedule"` 的 service port，下载日志清理受目录边界约束。
- [x] 实现 suspend/resume catch-up（低频补跑、高频 skip）、超过 5 分钟时钟跳变重算、连续 3 次失败与 watchdog/disk alert；用户任务 busy 与满队列会 defer 索引/同步，满队列时 ticket/repo 以 2× 周期重排。
- [x] 通过 `scheduler.status` / `scheduler.setEnabled`、状态/告警 topic 与设置页展示 `lastRunAt`、`lastDurationMs`、failures、skipCount、nextRunAt；开关为会话级而非落盘。

**验收（2026-09-14）：** `scheduler.test.ts`（7）、`scheduler-runtime.test.ts`（3）、`scheduler-ipc.test.ts`（1）、`source-index-handlers.test.ts`、`log-download-handlers.test.ts`、`main-preload.test.ts`、`SettingsPage.test.tsx` 定向通过；app-main/app-ui/core-config/shared-ipc/mcp-client typecheck 通过。

**边界：** Jira 状态刷新尚无“当前打开工单 key 集合”的 service owner，注册 job 会透明记录 `no_open_ticket_keys` skip；case.distill 按设计属于任务完成事件，仓库也没有独立 case-retention 删除契约，因此不将其虚构为 Scheduler 删除 job。详细范围见 `task-scheduler-design.md`。

**关联：** `task-scheduler-design.md`

### TODO-P1-09 补齐核心 UI 和 Web 形态

- [x] 修复 TicketList、TicketDetail、Flow、Skill 页面 effect 自激循环。
- [x] 实现任务中心页面（分组标签 / 双徽标 / 暂停·恢复·中止·重试 / 审批直达流程页 / 归档任务只读）。
- [x] 实现历史归档与设置页面：归档可筛选、查看任务时间线或报告原文，并跳转关联工单；设置已实现。
- [x] 队列角标接入真实计数（`queue.changed` + `task.queueCounts`，显示等待人工任务数）。
- [x] 实现真实 MCP 状态灯和全局应用状态：顶栏聚合 `mcp.list`，并在 `mcp.status_changed` 后刷新 READY/降级/失败状态。
- [x] 工单列表返回 localStatus：本地、Jira JQL 与自然语言查询均投影 live/持久化任务的
      `phase/status/queueState`；列表按本地分组显示 Jira/本地双徽标，批量入队只即时标记成功行并保留失败项勾选。
- [x] 任务详情首次加载持久化 timeline，再按游标订阅补发事件：`task.timeline.get` 以
      `audit_event.id` 提供高水位/增量页，持久化成功后发送 `task.timeline`；Flow 先订阅、缓冲、回放并按 id 去重。
- [x] 审批、部分失败和 stale 数据向用户展示明确错误：审批过期可重试；批量排队/导入逐项回显，增量拉取中断保留已拉取结果并提示继续；详情页创建/重试失败可见，刷新 Jira 失败明确标记本地缓存可能过期。
- [x] v1 发布范围明确移除独立 Web 目标：仅发布 Electron 与 CLI；`app-ui` 的 Vite 服务
      只可通过 `MX_WEB_URL` 嵌入 Electron 进行热更新，浏览器独立运行明确拒绝 IPC，安装包不监听 HTTP/WebSocket。

**关联：** `ui-design.md`、`ipc-protocol-spec.md`

### TODO-P1-10 实现 Application Skill Runtime v1

- [x] 新增 `packages/skill-runtime` 深模块：`LocalSkillCatalog`、标准/Legacy 校验、候选解析、Bundle Hash 与原子 Snapshot 已从 `app-main` 下沉；旧入口仅保留兼容重导出。
- [x] 在 `config.json` 增加显式 `skills.roots`：`SkillRootStore` 与 `LocalSkillCatalog` 已实现 user/workspace scope、priority、冲突和 Root 不可用状态。
- [x] 保持 Application Skill 与现有 N2/N3/N8/N12/N16 Node Skill 的类型、持久化和 UI 语义分离：前者使用 `applicationSkill.*` IPC、Root/Snapshot/Trust；后者继续使用 `skill.*` 与节点绑定 Manifest。
- [x] 实现 `list_skills`、`load_skill`、`read_skill_resource`、`run_skill_script` 渐进式工具，并以 Activation Snapshot、schema 校验和 Tool Loop scope 限制执行。
- [x] 实现 `skill.json`、Trust Grant、Prepared Environment、trusted-local Python JSON Runner 和 Container Runner；Windows Container 继续 fail closed，真实 Docker/Podman 验收另行保留。
- [x] 扩展 `llm-client` 与 `agent-runtime` 的 Provider-neutral Tool Call/Tool Result、多轮限制和 Turn 持久化；默认非幂等 Tool 重启后要求人工确认。
- [x] 在生产 `AgentService` 注入配置化真实 Tool Loop；loopback OpenAI-compatible HTTP Provider 已验证 `load_skill → Python Tool → Tool Result → AgentResult`，未配置可用 LLM 时 fail closed。
- [x] 实现 Pinned Skill 与自动候选的不同失败语义、环境准备、授权失效、取消和崩溃恢复。
- [x] 扩展 Skill 管理 UI：`ApplicationSkillRoots` 管理 Sources；`ApplicationSkillCatalogPanel` 展示 Discovered Skills、Trust & Permissions 与 Runtime；`AgentPage` 维护 Pinned/automatic Agent Binding。
- [ ] 增加 Catalog/路径安全/Python Runner/Tool Loop/Electron IPC/三平台 E2E 与真实 Provider Tool Call 验证。

**完成条件：** 用户只配置自有 Skill Root 即可完成 `Task → Agent Run → Skill Activation → Python Tool Call → Tool Result → AgentResult`，全链路可审计且不依赖 Codex、Claude 或外部 MCP Loader。

**当前证据：** `configured-agent-tool-loop.test.ts` 已通过 loopback OpenAI-compatible HTTP transport
验证生产 `AgentService` 的 `load_skill → run_skill_script → Tool Result → AgentResult` 三轮闭环和真实
Python Artifact；这不替代真实外部 Provider、三平台打包 UI 或 Container 的独立发布验收。Pinned/automatic readiness 回归、真实 trusted-local Python 授权失效与进程树取消、Activation 崩溃遗留清理已于 2026-09-15 分别通过 `agent-service.test.ts`、`application-skill-runtime-e2e.test.ts`、`agent-provider-cancel-p1.test.ts` 和 `@jira/skill-runtime` 测试。

**关联：** `application-skill-runtime-design.md`、`agent-routing-orchestration-design.md`、`threat-model.md`

### TODO-P1-11 接入本地 Codex / Claude Agent SDK 与安全配置导入

目标：在保留 Workflow 自有 Agent Runtime、Skill Runtime、任务状态机、权限、审计和 G1~G4 门禁的前提下，接入本地 Codex SDK 与 Claude Agent SDK；Provider/Profile 管理采用 CC Switch 类似的可切换方式，但不直接依赖或写入 CC Switch 内部数据库。

#### 1. Codex SDK Runtime（优先实现）

- [x] 新增独立的 `codex-sdk` Agent Runtime 插件/Provider，使用官方 Codex SDK 程序化启动、继续和恢复本地 Thread。
- [x] 将 Codex Runtime 接入 `AgentRuntimeRegistry`/`AgentService`，动态 Agent 可通过配置选择 `codex-local`，而不是把 Codex 当作普通 HTTP LLM Provider。
- [x] 支持任务级 `runId`、Thread ID、取消、超时、恢复和异常终止；已记录 SDK 版本、Provider、Sandbox 和配置 Hash，并将 Runtime 事件写入任务检查点和审计。
- [x] 补齐模型、实际 Codex CLI 版本和工作区 Git HEAD 的任务级持久化。
- [x] 默认使用只读 Sandbox，并在 Host Runtime 层拒绝未授权的 `workspace-write`。
- [x] 将 `workspace-write`、命令执行、网络和其他高风险能力完整映射到 Workflow Capability、人工审批和 G1~G4 门禁。
- [x] 接入任务级 Workflow Tool/MCP Gateway 配置边界和工具 allow-list；Codex SDK 不直接读取 Workflow Vault、数据库或任意 Skill Root。
- [x] 实现独立 Gateway Server 进程及其 Jira、Skill、Python、源码工具 RPC 路由。
- [x] 增加 Codex SDK 本地契约、Provider 路由、取消、恢复、只读 Sandbox 和 Gateway 配置测试。
- [ ] 增加真实 Tool/MCP 调用和只读工作区 E2E。

> **阶段进度（2026-09-15）：** Codex SDK Runtime、Registry/AgentService 接线、runId/Thread 恢复、取消/超时、默认只读策略、任务审计、模型/实际 CLI/Git HEAD 宿主元数据和独立 Gateway Server 已完成；Gateway 真实 child MCP `source.read` 已通过。高风险路由已落实 Host capability、任务批准 capability 与 G1~G4/VERIFY gate 三层交集，Agent manifest 不能自行授予权限。真实外部 Codex/Claude Tool/MCP E2E 仍保留为后续工作。

#### 2. Claude Agent SDK Runtime

- [x] 新增独立的 `claude-agent-sdk` Agent Runtime Provider，接入 Claude Agent SDK Agent Loop、Session、MCP、权限、受控 Hook 和 Skill 选项。
- [x] 明确 Claude SDK 的 `settingSources` 策略，默认只加载项目级配置；拒绝 user/local source，并对项目 Hooks、Plugins、MCP、权限和认证辅助配置 fail-closed，不静默继承。
- [x] 支持显式 API Key、企业 Provider 环境和受控本地 Proxy；SDK 子进程使用隔离 `CLAUDE_CONFIG_DIR` 与最小环境，不复用消费者 OAuth/Session，凭证不进入事件、结果或配置 Hash。
- [x] 将 Claude Session、MCP Tool、权限请求/拒绝、取消、超时、恢复和最终 `AgentResult` 映射到 Workflow 的统一 Agent Runtime 事件、结果和审计回调。
- [x] 默认仅开放任务级只读 Gateway 工具；写文件、Bash、网络、Jira 写操作和 Python/其他外部进程工具在 Claude Provider 层拒绝，需后续单独声明、授权和验收。
- [x] 增加 Claude Agent SDK 版本、认证、Session 恢复、MCP 配置、权限拒绝、取消/超时、配置隔离和 lazy-import 适配器契约测试；真实 SDK lazy-import 调用、Agent/MCP 网络 E2E 仍未执行，SDK 安装成功不作为 E2E 证据。

> **阶段进度（2026-09-11）：** Claude Agent SDK Provider、AgentService 默认注册、项目配置隔离、显式认证边界、任务级 Gateway、只读/权限事件、Session 恢复、取消/超时和契约测试已完成；真实凭证、Claude CLI 网络调用和独立 Gateway Server E2E 保留为后续验收。

#### 3. Provider/Profile 与 CC Switch 风格接入

- [x] 将 `Model Transport` 与 `Agent Runtime` 分离：HTTP/OpenAI-compatible、Anthropic、CLI 仅由 `llm-client` 处理；Codex SDK、Claude Agent SDK 和 in-process Agent 由独立 `AgentRuntimeRegistry` 管理，`kind: sdk` 已从 LLM 配置契约移除。
- [x] 新增 Workflow 自有 `ProviderProfileStore`，支持 `native-config`、`imported-profile` 和 `local-proxy`，记录来源、版本、revision、稳定配置 Hash 和有效期；凭证只保留 `vault://` 引用。
- [x] 通过用户确认的 CC Switch loopback Local Proxy Profile 接入；安全 Profile 导入保持 Workflow 自有模型，并明确禁止直接读写 CC Switch 私有 SQLite。官方资料未提供可安全依赖的管理 API 或版本化导出 schema，因此 SQL 备份解析与未公开接口调用不纳入 v1（ADR-019；验证：`configured-agent-tool-loop.test.ts` 的 Local Proxy Profile 路径通过）。
- [x] 任务创建时冻结 Provider、模型、SDK/CLI 版本、Profile revision、权限、MCP/Skill 清单、外发边界和配置 Hash 快照；快照进入现有 `output_json` 检查点，恢复任务不重新读取当前 Profile。
- [x] Provider 默认单一且显式；跨厂商 fallback 仅在 `llm.fallback.enabled=true` 且列出 `providerIds` 时启用。任务创建广播并审计外发边界，Agent Runtime/Tool Loop 在请求前后记录 `egress.*` 事件。

> **阶段进度（2026-09-11）：** 已完成 Transport/Runtime 契约拆分、Workflow ProviderProfileStore、脱敏 Hash、Local Proxy 回环地址校验、显式 fallback、任务级快照和 egress 审计事件；CC Switch 官方导出/公开接口发现仍属于下一阶段，不读取其私有 SQLite。

#### 4. 本地 Codex / Claude 配置自动发现、解析与导入

- [x] 自动发现 PATH、Homebrew 和环境变量 `CODEX_HOME`/`CLAUDE_CONFIG_DIR` 指向的 Codex/Claude 可执行文件与配置文件。
- [x] 解析 Codex 用户/项目配置和 Claude managed/user/project/local 配置的优先级，生成脱敏的有效配置预览，不把原始配置全文注入 Agent Prompt。
- [x] 支持“引用本地配置”“导入安全字段”“创建任务级隔离快照”三种模式；默认采用“发现 + 脱敏预览 + 用户确认 + 任务快照”。
- [x] 可导入模型、Provider、Base URL、Sandbox、Approval Policy、Profile 名称及 MCP/Plugin/Skill 名称等非敏感元数据；API Key、OAuth/Session、Bearer Token、Vault 内容和明文环境变量不得复制。
- [x] Hooks、Plugins、MCP 命令、MCP 环境变量、项目 trust、危险权限和本地 `permissions.allow` 默认不导入；仅允许脱敏展示并逐项确认，且不能绕过 Workflow 权限策略。
- [x] 导入结果保存来源路径、真实路径、文件 Hash、修改时间、运行时版本、凭证状态和用户确认记录；检测符号链接、配置权限过宽、文件损坏和来源变化。
- [x] 监听或按任务启动时检查外部配置 Hash；TaskRunner 在创建和重试新任务代际前自动检查来源，运行中快照保持不变。
- [x] 增加 `local-agent.discover`、`local-agent.preview-import`、`local-agent.import`、`local-agent.refresh`、`local-agent.remove`、`local-agent.test`、`local-agent.list` 主进程 IPC，Renderer 只接收脱敏 DTO。

> **阶段进度（2026-09-15）：** 已完成本地 Codex/Claude 可执行文件与配置发现、TOML/JSON 脱敏解析、配置优先级合并、三种导入模式、来源完整性检查、独立持久化和七个类型化 IPC。TaskRunner 在任务创建及失败任务重试前重新读取路径、真实路径、Hash 和 mtime；来源变化、损坏或不可用时写入 `local-agent.source-refresh-required` 审计并 fail closed，要求用户刷新后重新确认。已创建任务继续使用不可变快照，不被后续外部变化替换。

**完成条件：** 用户可在 Workflow 中发现本机 Codex/Claude，经过脱敏预览和明确确认后引用或导入安全配置；可选择 Codex SDK 或 Claude Agent SDK 运行只读 Agent，安全调用 Workflow Skill/Python/MCP Tool，并完成任务级快照、取消、恢复、审计和权限拒绝 E2E；不复制凭证、不静默激活本地 Hook/Plugin/MCP、不继承危险权限，外部配置变化不影响进行中的任务。

**关联：** `agent-routing-orchestration-design.md`、`application-skill-runtime-design.md`、`threat-model.md`、`config-schema-spec.md`

---

## 4. P2：规模化、治理和可观测性

### TODO-P2-01 实现 Toolbox 统一工具层

- [x] 实现并注册文档定义的 16 个只读工具。
- [x] 落实参数/结果 Schema、统一 ToolResult、截断、超时和错误映射。
- [x] 落实 Agent 工具权限矩阵、调用审计和大结果引用机制。

**关联：** `toolbox-tools-spec.md`

### TODO-P2-02 实现案例库和长期记忆治理

- [x] 建立种子案例、任务完成蒸馏、质量评分和向量检索。验证（2026-09-16）：21 个内置脱敏种子案例在启动时幂等写入；TaskRunner 仅持久化经 fail-closed 脱敏的验证完成摘要；召回固定 Top-K 3 / 相似度阈值 0.6；质量、仲裁影响、拒绝归因与向量检索回归均覆盖于 `task-runner.test.ts`、`case-library.test.ts` 与 `toolbox-storage.test.ts`。
- [x] 实现过期命中、污染/矛盾、降权和待复核治理；完整数据备份已包含 `case_summary`。案例清理先创建持久化 exact inventory 计划，完成备份后才允许显式确认或取消；确认时复算 digest，`builtin` 和 active 案例不会删除。
- [ ] Settings 已完成只读 aggregate-only 案例库运营指标/管理视图；通用 `cases` lifecycle inventory adapter 已完成，使用 CaseDao 权威快照提供 opaque aggregate、稳定 generation digest、logical-byte estimate，并按既有 cleanup eligibility 保护 builtin / active / 其他不符合条件的案例。cleanup-eligible cases 已接入完整数据备份与 CaseDao exact-plan destructive bridge；protected case 分组与 generic erase-all 继续 fail closed，删除仍由 `case.cleanup` 权威实现。真实生产备份恢复演练仍未完成。`pnpm case:backup-drill` 已通过隔离本地 export/import、manifest/SHA、SQLite integrity/foreign-key、19 字段 canonical hash、metrics、重复导入幂等与负向篡改/隐私检查，并明确 `productionQualification: not_run`。
- [x] 案例召回进入 Router/Arbitrator，并记录命中和影响证据。

**本地验证（2026-09-17）：** CaseDao 指标覆盖空库、来源/状态/结果/质量聚合、命中总量和 `recentHitSince <= last_hit_at <= generatedAt` 闭区间；`case.library.metrics` handler/preload 与 Settings 案例库模块覆盖只读字段投影、隐私字段丢弃、刷新/错误/重试和迟到响应隔离。既有 cleanup/lifecycle/backup 回归保持通过。`pnpm case:backup-drill` 输出 `mx.case-library-backup-drill.v1` JSON，当前结果为 `status: passed`、`scope: local-isolated`、`productionQualification: not_run`；覆盖 13 张受支持导入表、19 个案例字段、全 manifest 文件、目标额外数据、重复导入、凭据清洗/排除，以及篡改/缺失/越界和 CLI 非零失败；证据明确命名为 `supported-import-surface`。生产 export/import 同时拒绝 raw JSON fallback、symlink/特殊文件和未检查秘密，将原始 `storage.db` 标记为敏感应用数据；导入只使用 no-follow 私有 source staging 的已验证快照，并通过 immutable rollback copy、逐项恢复 journal、fsync 和 DB commit marker 协调 filesystem/SQLite rollback 与中断恢复。以上为本地实现证据；cases inventory-only lifecycle adapter 已完成，但不替代尚未实现的通用 destructive bridge 或真实生产恢复演练。

**关联：** `case-library-governance.md`

### TODO-P2-03 实现 AI 评测体系

- [x] 建立 L1/L2/L3 数据集及版本治理。
- [x] 实现 route、hallucination、arbitration、e2e eval CLI。
- [x] 生成 JSON/HTML 报告、失败样本和趋势记录。
- [x] 将路由准确率、证据真实性和仲裁一致性门禁接入 CI。

**验证证据（2026-09-15）：** `@jira/evaluation` 的 L1 200、L2 50、L3 10 条版本化 fixture 通过 digest/双人标注治理；route、hallucination/schema、arbitration 和 L3 e2e CLI 门禁本地通过，17/17 测试通过。Hosted CI 仍属于发布验证，不改变本地实现完成状态。

**关联：** `evaluation-benchmark.md`

### TODO-P2-04 完成日志、追踪和诊断能力

- [x] 修复 Error 凭证脱敏、嵌套 Error 丢失、8KB 截断和 FileSink 级别过滤。
- [x] 在 app-main 接入文件日志、trace/span 和跨进程关联。
- [x] 实现日志查看器、过滤、span 树和审计跳转。
- [x] 注册诊断包 IPC/UI/CLI，生成脱敏 zip 和缺项清单。
- [x] 接入 crashReporter、watchdog；远程 OTLP/上传保持显式 opt-in。

**验证证据（2026-09-15）：** app-main 已用同一 `FileSink` 落盘主进程日志、Renderer IPC 边界日志和 span；preload 为每次调用生成 trace/correlation 元数据，安全 IPC 在 `AsyncLocalStorage` 中传播 trace/task，并把成功或失败、耗时和 channel 写入 `renderer.log`。`logs.query` 以 64 文件、16 MiB、500 结果硬上限查询 JSONL，拒绝符号链接和非法过滤、读取时再次脱敏；`logs.stream.*` 通过 stream ID 过滤实时 `logs.entry`，`logs.ingestRenderer` 限制模块名、级别、消息和 8 KiB 元数据且只能写 `renderer.*`。左侧“日志查看”页已支持级别/logger/trace/task/文本/类型过滤、实时流、span 父子树、属性展开和跳转现有 durable task audit。日志主进程定向 21 项与 UI 定向 17 项测试、两侧 typecheck/lint 均通过。

`diag.export` 已由 Electron IPC、设置页“高级”模块和 `jira-agent diag export` 共用；导出为权限 0600 的本地 ZIP，包含脱敏配置、数据库表计数、日志尾部、环境信息、崩溃文件清单、`manifest.json` 和机器可读缺项列表。ZIP 使用内置 ZIP32 store writer，不执行 shell、不增加依赖，路径按字典序归档并限制文件数/总大小；系统 `unzip -t` smoke 和 UI/主进程测试通过。远程上传继续永久关闭。

**关联：** `client-logging-tracing-design.md`

### TODO-P2-05 完成数据生命周期和资源预算

- [x] 将 `dataLifecycle` 和 `budgets` 加入 Schema、类型、迁移和运行时逻辑。
- [x] 将 `logging.retentionDays` / `logging.maxDirMb` 接入 logs lifecycle policy；只清理日志目录直属的托管 `.log` 普通文件，拒绝目录、符号链接和非日志文件。
- [x] 实现 workspace 的 durable pending-cleanup plan，以及备份前置、exact-inventory 的案例手动清理。
- [x] 已提供 aggregate-only 存储容量视图；repository-clones / diagnostics / 默认 reports root / attachments 已有 opaque-handle、备份或 rebuildable、exact-inventory 与 generation-guard 的手动清理，外部 reports root 与用户手动下载目录不进入 inventory。source-index 作为可重建、免备份、大小未知资源接入通用 adapter，使用 expected generation CAS、durable tombstone、receipt/claim 并复用共享 `SourceIndexService.clear()`，不会删除源码、配置或 clone。cases 使用 CaseDao 权威快照与专用完整备份 → exact plan → confirm 流程，builtin / active / 其他 protected 分组和 generic erase-all 保持 fail closed。tickets / audit / preferences 使用 512 行批次或 no-follow allowlist inventory、logical/filesystem byte estimate、generation digest 与主机侧 destructive bridge；generic selected/all 对 protected 或 inventory-only owner 保持 fail closed。数据与隐私页通过统一 opaque-handle exact preview、按类别选择和确认入口覆盖这些可清理类型；运行中/排队中/暂停中的 task-referenced attachments 受保护，DONE、FAILED 或 ABORTED 的残留 artifact 可进入 orphan exact cleanup。
- [x] 对低磁盘水位、源码索引 RSS 和 LLM context 建立已接入的预算行为。
- [ ] N2 附件 admission 和 N5 `logBytes` / `logLines` 已接入 TaskRunner：自动/手动日志都从 host runtime 取得 aggregate soft/hard limits；soft breach 继续逐块扫描并写入有界首尾表示，Agent-visible/persisted evidence 仅从该可再核验表示中生成，UTF-8、marker 与逻辑行都计入默认 256 KiB / 20,000 行的严格最终 cap，配置 hard breach 在流读取时拒绝。自动/手动均仅在 N3 明确批准后分析一次；手动根、目录和文件在 discovery/读取前执行 canonical containment 复验，符号链接或根替换 fail closed。持久化不会重读原始日志，且使用分析器产出的精确 retained 文件/行位置而非子串猜测。N2 自动日志下载从重新验证的 canonical filename 取 direct-log 扩展名，网络/解压均先进入私有 staging；成功后立即记录 canonical directory 与每个 artifact 的 `dev`/`ino`/size/SHA-256，N3/恢复通过分析器的可信 FD 路径重验 root、完整文件清单、identity 与 hash。自动 N3 读取一次并持久化有界表示后清理，skip、abort、retry、终态失败和恢复阻断均只按精确 identity 清理；identity 漂移时不递归删除替换目录。不再向可手动替换的 ticket 目录作最终 path-based 提交；canonical `.log/.txt` 内容为 gzip 时也只在解压成功后作为私有 artifact 交给分析，并且 output/gate/lastError/report 不暴露主机绝对路径。主/渲染进程内存 watchdog 已接入 30 秒调度：使用 host-owned RSS、预算告警、本地诊断 report、main hard 水位阻断新队列准入，并对所有非终态任务发出节点边界 pause，当前节点完成后持久化暂停且不会强杀或提前释放槽位；`attachmentBytesPerSecond` 已统一覆盖 TaskRunner、ticket 直接下载、通用 `download.start` 的 aria2/有界内置流和 JiraLogDownloader。Renderer 已在 memory watermark 压力期将工单/日志 DOM 限制为前 100 行并在恢复事件后解除；仍需完成更完整的可滚动虚拟化、非附件网络速率、所有对象的软限/硬限执行，以及真实端到端资源验证。
- [x] 实现“抹除全部数据”、预览、审计和失败恢复。

**验证边界（2026-09-18）：** `dataLifecycle`/`budgets` 已进入 Schema、类型、安全默认值和 app-main 调度运行时；`caseInjectionCount` hard cap 已接入 TaskRunner 的案例召回，`sourceContextLines` hard cap 已接入生产 Toolbox 的源码 read/show，`toolResultTokens` hard cap 已接入生产 Toolbox 结果截断，兼容现有 v1 配置，无破坏性字段迁移。全量抹除支持预览、主进程授权、审计、持久化 journal 与失败恢复。Settings 已通过 aggregate-only IPC 展示各类受管资源容量，且不返回资源 ID 或路径；应用托管 repository-clones / diagnostics / 默认 reports root 的手动清理使用 opaque handle、绑定 generation fingerprint / root identity 的 exact inventory、备份、canonical path containment 与符号链接根/树拒绝；用户配置的外部 reports root 不会进入 inventory，默认报告候选在 Settings 仅显示受管目录树的最近更新日期和体积，并在确认时提示报告输出不是可重建缓存；Renderer 的确认请求必须由主进程基于 fresh preview 的无路径 aggregate 取得主机原生授权。source-index 通用 adapter 以 opaque handle 绑定 source identity/generation，在 `SourceIndexService` 串行临界区执行 CAS；receipt/claim 支持 clear 成功后 journal 写失败的幂等恢复。它不备份、不承诺精确释放字节，也不删除源码、配置或 clone；直接 `index.clear` 继续可用。logs、workspace、cases 和 source-index reset 有定向自动化覆盖。`task-core` 的 N5 日志分析已改为有界流式解析：普通与 gzip 输入不再整文件读入；aggregate `logBytes` / `logLines` soft limit 继续扫描并只保留首尾片段，Agent-visible/persisted evidence 仅来自该可核验 retained 表示，配置 hard limit 以 `E_PAYLOAD_TOO_LARGE` 拒绝；持久化默认总持久化表示上限 256 KiB / 20,000 行（分段/采样标记计入上限）且不会重新读取原始/gzip 路径。自动 artifact 在 N2 后持久化 `dev`/`ino`/size/SHA-256 描述符，N3/恢复 fail closed；skip、abort、retry、终态/恢复阻断用 identity-checked tombstone cleanup，目录替换不会删除新 occupant。Task view/report 的 lastError 统一脱敏 POSIX、Windows drive、UNC 路径。自动和手动下载路径使用同一个 host-owned budget resolver，200 MiB、跨块超长单行、多文件 aggregate、普通/gzip 分段、行采样、hard limit 及自动/手动 parity 均有回归。N2 自动 Jira 流式附件下载已按 `attachmentBytesPerSecond` 软阈值节流，并拒绝无效速率配置；网络和解压输出使用私有 staging，自动 N3 使用 attachment-ID 名称发现并分析后清理；重新验证的 canonical filename 会提供 direct-log 扩展名，确保 N3 能发现自动下载内容。N2 对 `.log` / `.txt` / 非归档 `.gz` 已使用主进程构造的 canonical Jira attachment inventory（`.tar.gz` / `.tgz` 仍走人工解压）：单附件超过 100 MiB 显示警告，超过 500 MiB 需要二次确认；重新拉取后 inventory 的 ID、文件名、大小、MIME 或创建时间漂移会重新请求首次确认，确认预算的 hard limit 直接拒绝。直接 `ticket.attachment.download` 和通用 `download.start` 的 aria2 不可用分支已改为 2 GiB 有界流式临时文件下载并原子发布，不再调用 Buffer API；TaskRunner、ticket、通用下载和独立 `JiraLogDownloader` 共享 `createTransferThrottle` 与 host-owned `attachmentBytesPerSecond`，仍需补齐非附件网络对象的统一预算策略。attachments / audit 归档保留策略的生产演练、内存/网络统一预算和生产环境恢复仍未完成。

**本地验证（2026-09-18）：** tickets / audit / preferences 新切片的 core-storage lifecycle 定向测试为 12 项，app-main aggregate adapter / production registration / cases / runtime 定向测试为 51 项；全量 `pnpm test` 复跑通过，其中 app-main 为 85 个文件、598 通过、1 个设计性 skip，app-ui 为 32 个文件、204 项通过。全量 coverage 通过，app-main statements/lines 86.68%、branches 75.54%、functions 91.05%。`pnpm --filter @jira/data-lifecycle test`、既有 lifecycle/manual-cleanup 与 production report-root wiring 回归继续通过；data-lifecycle 与 core-storage 的 lint/typecheck 也通过。另有 `pnpm --filter @jira/task-core test`：108 tests，覆盖 200 MiB 流式日志、gzip 上限、多文件 aggregate、独立 soft byte/line 降级、UTF-8 final cap、CR/LF/CRLF hard-line、root symlink 拒绝、marker-inclusive final cap、损坏 gzip fail-closed 和 canonical 下载扩展；`pnpm --filter @jira/app-main exec vitest run test/task-runner.test.ts test/task-runner-mcp-only.test.ts`：39 tests，通过自动/手动 N3 单次分析、hard-budget 错误保留、skip 不分析、root safety、有界持久化 parity 和真实 evidence provenance。真实磁盘、内存、网络和恢复环境仍需独立验收。

**关联：** `data-lifecycle.md`、`resource-budgets.md`

---

## 5. P3：质量、迁移和发布验收

### TODO-P3-01 修复存储与配置可靠性

- [x] 为 ticket FTS 增加 UPDATE 同步，覆盖标题、描述和标签更新。
- [x] 未知更高 SQLite `user_version` 必须拒绝启动。
- [x] JSON 读取/解析失败进入 last-good fail-safe，写配置采用原子替换。
- [x] 语义安全错误阻止配置生效；修复 MCP 标量深合并。
- [x] Electron 主进程统一使用 ConfigStore，禁止直接 `JSON.parse` 绕过校验。
- [x] 使用系统钥匙串或 Electron safeStorage 保护主密钥。

**验证证据（2026-09-15）：** 语义不安全配置现在 fail-safe，不会激活或覆盖持久化 last-good；MCP 标量覆盖保持替换语义。app-main 对应用 `config.json` 的生产读取和写入已统一经 `ConfigStore`，覆盖损坏/语义非法热更新、原子保存和 last-good 回退。Electron 主进程通过 `safeStorage` 封装 32 字节 Vault 主密钥，自动迁移并移除旧 `vault.key`；安全后端不可用、Linux `basic_text` 或解密损坏时 fail closed，CLI/非 Electron 进程不能读取受保护 Vault。Core Config 49 项、app-main 432 项测试通过。独立 MCP/Jira MCP 配置继续使用各自受控 Store。

### TODO-P3-02 完成升级和迁移闭环

- [x] 升级前快照并保留最近版本备份。
- [x] 实现迁移 dry-run、逐版本 rollback、迁移后校验和审计。
- [x] 实现配置文件版本迁移和失败回退。
- [x] 实现安装包更新失败回滚和队列/任务恢复验证。

**验证证据（2026-09-15）：** app-main 已生产装配升级主机层，升级前快照配置、SQLite/WAL/SHM、任务/队列和 host 版本并保留最近 3 份；支持 dry-run、逐版本迁移/rollback、校验、审计、journal 和启动恢复。已校验本地安装包在 activation 失败时回滚主机并恢复快照；跨平台真实安装器、签名、下载和分发仍归 P3-04 验收。Upgrade Manager 18 项及 app-main 升级集成测试通过。

**关联：** `upgrade-migration.md`

### TODO-P3-03 补齐自动化测试和 CI 门禁

- [x] 将核心包 coverage threshold 从 0 改为文档要求，并补足分支覆盖。
- [x] 修复 UI 测试中的 React `act(...)` 警告，增加首次加载调用次数断言。
- [ ] 增加安全、并发、重启、路径、网络失败和真实协议契约测试。
- [ ] 完整 Playwright Electron E2E 业务场景仍未完成。`_electron` production-renderer smoke 已从构建目录启动 `file://` Electron，验证 built renderer、`protocol.version` preload IPC、主导航、设置页、生命周期 IPC，以及临时项目配置 `workspace.root` → pending fingerprint → approve → Settings source/status 的真实 UI/IPC 闭环；同时覆盖 Skill 创建/测试渲染/删除/恢复、失败任务流程页、报告导出 UI、同一 HOME 重启后任务可见性、任务中心、历史归档、日志查看、MCP、Skill、Agent 六个主导航页面。MCP stub、Jira WireMock-equivalent 与本地 Git fixture 也已覆盖协议协商、畸形/分段响应、429、重启与 Git hook。该 smoke 不替代审批/任务主路径、安装包或三平台验收。
- [x] CI workflow 已在无 `dist` 的干净 checkout 中装配 docs、lint、typecheck、test、coverage、build 与 Linux/Xvfb Electron smoke；尚无 GitHub hosted run 证据，不能标记为 hosted CI 通过。
- [x] 禁止脚本通过 `|| true` 吞掉编译、打包或 smoke test 失败。

**验证证据（2026-09-16）：** 核心包 coverage threshold 已从 0 提升为非零基线；`task-core/src/fsm.ts`、`shared-telemetry/src/redact.ts`、`agent-runtime/src/match.ts`、`agent-runtime/src/router.ts`、`skill-engine/src/render.ts` 均达到四项 100%。`pnpm -r --if-present test:coverage` 当前工作树全量通过；app-main 为 statements/lines 86.19%、branches 73.84%、functions 90.86%，shared-telemetry 为 statements/lines 95.21%、branches 87.40%、functions 100%。

`pnpm test` 当前工作树全量通过；app-main 为 75 个测试文件、456 通过、1 个设计性 skip，app-ui 为 30 个文件、185 项通过。完整输出中的 React `act(...)` warning 已从 35 次降为 0；AgentPage 首次 `agent.list`/`applicationSkill.list`、SkillPage 首次 `skill.list`/`skillRoot.list`/`applicationSkill.list`、FlowPage 首次 task/timeline 读取均有精确调用次数断言，操作后刷新也禁止重复调用。

**关联：** `test-case-catalog.md`、`coding-conventions.md`

### TODO-P3-04 完成构建、分发和兼容矩阵

- [x] 修复 workspace `dist` 入口的干净构建顺序，禁止测试旧产物。
- [x] 补齐 electron-builder 依赖、app-ui 产物和安装包资源。
- [x] 提供可移植的开发启动脚本，移除固定 `/tmp` Electron 包路径和无条件不安全参数。
- [ ] Electron 安装包升级仍需在目标安装环境完成验证。npm/npx CLI 的本地分发验证已于 2026-09-16 通过：`scripts/pack-cli.sh` 将交付 tarball 移至无关临时目录，并在不可达 registry、独立空 cache、`--offline` 条件下完成全局安装和 `npx` smoke；它不替代 Electron installer 验收。2026-09-18 在 macOS arm64 尝试 `pnpm --filter @jira/app-main dist:mac`，workspace build 已通过，但默认 electron-builder 下载 Electron 37.10.3 时在 600 秒请求超时。随后使用已安装且版本匹配的本地 Electron dist，并通过 `MX_ELECTRON_DIST` 支持的 `scripts/dist-desktop.sh mac` 完成同配置 DMG 构建；产出 `release/Jira 故障自愈 Agent-0.1.0-arm64.dmg`，脚本检查确认 aria2 二进制入包，`hdiutil verify` 校验通过，readonly mount 检查确认 app bundle 与 built renderer 资源存在。该本地 custom-dist 包不代表标准网络下载、签名、升级回滚或目标安装环境验证。
- [ ] 完成 macOS、Windows、Linux，以及目标 Git/Jira/MCP/LLM 版本矩阵。
- [ ] 完整发版性能门禁仍未完成。Node core 性能 gate 已在当前工作树本地通过（5,000 tickets 条件筛选、5 MiB 日志分析、400 TS files/16,400 symbols 索引、1,000 候选配置校验、100-event Markdown 报告渲染），无论成功或失败都写 JSON evidence；尚无 hosted run，且未覆盖 Electron UI、安装包或三平台发布路径。

**关联：** [性能与兼容性](../quality/performance-compatibility.md)、[开发依赖与验收](../architecture/development-dependency-diagram.md)

### TODO-P3-05 完成扩展平台集成

- [x] 按明确产品范围实现或移除 GitLab REST 目标（ADR-018：从 v1 移除）。
- [x] 按明确产品范围实现或移除 GitHub REST 目标（ADR-018：从 v1 移除）。
- [x] 按明确产品范围实现或移除 Gerrit 提交链路（ADR-018：从 v1 移除）。
- [x] 扩展平台已整体移出 v1；重新引入时必须按 ADR-018 补认证、分页、错误、幂等和真实环境测试。

**关联：** `rest-api-endpoints.md`

### TODO-P3-06 Application Skill Runtime v1 延期项

以下按尚未交付的延期范围维护，不属于原 v1 验收；新增能力前必须重新评估安全、分发和兼容成本。2026-10-29 已有显式 Python/Node/Shell 适配器与本机回归，因此原“Python 之外的 Runtime 均未实现”描述不再适用；这不代表其依赖、隔离与跨平台支持全部完成。

- [ ] Skill Marketplace、Git 自动同步和远程安装。
- [ ] 完善已实现 Node/Shell 的运行时支持矩阵及仍未支持的扩展：Node 第三方依赖、Windows Shell/PowerShell、非 Python 容器、原生可执行文件等仍未交付。支持范围外明确拒绝，不将包中任意脚本推断成 shell 命令，也不静默降级为本机执行。
- [ ] 内置 Python Runtime 和完全离线的依赖分发。
- [ ] `uv.lock`、Conda 等额外 Python 环境管理器。
- [ ] Windows Container Sandbox Backend；v1 缺少强隔离 Backend 时保持 fail closed。
- [ ] 文本模型之外的图片、音频等多模态 Skill Asset 理解。

以下是持续安全边界，不是等待补齐的功能；除非由新 ADR 明确废弃，否则禁止实现：

- 隐式扫描 Codex、Claude 或插件缓存目录。
- 在 Agent Run 中自动联网安装依赖。
- 自动授予网络、Vault Secret、外部进程或任意工作区访问权限。
- 对未声明脚本进行自然语言命令推断或 shell 执行。
- 在同一 Agent Run 中读取源目录的实时变化，绕过不可变 Snapshot。
- 将全部 Skill、Python 源码或大型二进制一次性注入 LLM Prompt。

**关联：** `application-skill-runtime-design.md`、`adr/0016-native-application-skill-catalog.md`、`adr/0017-trust-tiered-python-tool-runtime.md`

---

## 6. GUI/业务/Agent 架构审查补充（2026-10-29）

**结论：方向合理，实际实现仅部分满足完整要求。** 保留 GUI/接入、Jira 业务、Agent 三大职责与共享能力的模块化单体，采用兼容适配器渐进演进；不先拆微服务，不重建第二套执行器，也不把通用图引擎迁移作为本节修复与 AgentPort 交付的前置大改。

本节是实现主清单的一部分。`TODO-ARCH-*` 仅为本地跟踪 ID，不表示已创建 GitHub Issue；实施时按[Issue 约定](../agents/issue-tracker.md)关联。历史 `[x]` 只说明原条目范围内的实现与证据，不能覆盖本次发现的反例；以下条目按 2026-10-30 实现与证据更新；未完成的公共迁移/外部验收仍保留复选框。详见[修复验收](../quality/agent-architecture-repair-validation.md)与[AgentPort 当前契约](../contracts/agent-port-spec.md)。

### 6.1 已有基础与真实限制

- **三入口基础已有：**GUI/CLI/MCP 共享 owner host 与处理器，分别校验入口权限；不是三个独立执行引擎。见 [GUI owner/附着](../../packages/app-main/src/main.ts)、[headless 装配](../../packages/app-main/src/external-runtime.ts)。
- **业务流程已有：**TaskRunner、Gate、队列/仓库锁、Git 修复/验证/交付、持久检查点和未知写保护存在；仍为固定节点/FSM，不是通用图引擎。见 [TaskRunner](../../packages/app-main/src/task-runner.ts)、[TaskEffects](../../packages/app-main/src/task-effects.ts)。
- **Agent 基础已有：**7 个内置专家、声明式定义导入、Registry/Router、Codex/Claude Runtime 与结构化结果；生产 `analyze()` 当前串行执行，`parallelizable` 声明不是 manager 并行调度已经交付的证明。见 [AgentService](../../packages/app-main/src/agent-service.ts)。
- **Skill 主链已有：**内置资源、完整目录导入、快照、Trust Grant、Python/Node/Shell、持久命令回执/事件和产物读取；脚本须显式声明入口和准备环境，不能承诺任意包零配置执行。见 [统一 Skill 契约](../architecture/unified-application-skills.md)。
- **恢复与隔离边界：**独立 Skill run 重启后为 `interrupted`，没有 resume；trusted-local 是受信本机代码执行，不是文件/网络强隔离沙箱。当前产品是 Electron 桌面客户端，不是 Android APK。

### 6.2 现有缺陷与安全加固

#### TODO-ARCH-F01 / P1：修复 Agent 恢复身份与 checkpoint 合并

- [x] 按 task、agent、provider/Profile、执行代次/调用身份保存和校验 checkpoint；新运行开始时不得继承旧 threadId 或终态，只有匹配的调用可以恢复。

**初始依据（2026-10-29）：**[TaskRunner](../../packages/app-main/src/task-runner.ts) 从单槽 `output.agentRuntime` 提取恢复材料，没有匹配专家；新事件直接合并旧对象。[AgentService](../../packages/app-main/src/agent-service.ts) 将同一 recovery 应用于选择的专家；[Codex 适配器](../../packages/agent-runtime/src/codex-sdk-runtime.ts) 直接 resumeThread。内存探针执行生产 `agentInput` 回调，复现 `new-run-A + thread-B + failed` 并再次选为可恢复材料。

**验收：**覆盖 A/B 多专家、handoff、Provider/Profile 漂移、新 run 尚未产生 thread 时退出、取消后恢复和崩溃重启；不匹配材料拒绝，不能混用专家线程。普通 retry 已清除旧 checkpoint，[Claude 适配器](../../packages/agent-runtime/src/claude-agent-sdk-runtime.ts)已有 session binding 校验，不将该问题描述为所有重试或后端必然串会话。真实账号的会话历史污染尚未验收。

#### TODO-ARCH-F02 / P1：补齐脚本超时与取消的有界终止

- [ ] 在精确拥有的进程范围内增加 TERM 宽限期、强制终止和进程树结算；Windows 提供等价进程树/Job Object 能力，不能只结束直接 child 或提前宣布取消成功。

**初始依据（2026-10-29）：**[Script Runner](../../packages/app-main/src/application-skill-tool-runner.ts) 当前仅发送 SIGTERM，结果等待 close；[Skill cancel/close](../../packages/app-main/src/application-skill-execution.ts) 等待执行结束。生产 Runner 配合测试 Runtime 装配及真实 Node 探针：400ms 超时后，1200ms 时忽略 SIGTERM 的进程仍存活、Promise 未结算；仅在清理该探针拥有的进程后返回 `E_SKILL_TOOL_TIMEOUT`。

**验收：**将忽略信号、带子孙进程、输出超限、取消/超时竞争和关闭宿主加入自动化回归；在有界时间内收敛且不误杀其他运行。容器执行需独立证明终止实际工作负载，不能只杀客户端。无法结算时保留明确状态与诊断，不删除回执或重放未知副作用。

#### TODO-ARCH-F03 / P2：修正内置 handoff 双向声明

- [x] 按产品期望修正 `anr -> crash`、`perf -> memory`、`perf -> network` 的 emits/accepts 不匹配，并对全部内置移交边建立一致性回归。

**初始依据（2026-10-29）：**生产 [BUILTIN_SPECS](../../packages/agent-runtime/src/builtin/prompts.ts) 与 [HandoffController](../../packages/task-core/src/handoff.ts) 探针检查 8 条 emits 边，上述 3 条因目标缺少 accepts 被拒绝。

**验收：**允许的边可通过实际 AgentService 执行；不允许的边移除或明确拒绝；循环和链长限制继续生效，不通过放宽控制器绕过双向授权。

#### TODO-ARCH-F04 / P2：增强 Python 解释器信任身份

- [x] 将 Python 解释器内容/稳定文件身份纳入 Trust Grant 与 Prepared Environment 绑定；解释器发生不兼容替换后，旧授权与环境明确失效。

**初始依据（2026-10-29）：**[Runtime 身份计算](../../packages/app-main/src/application-skill-runtime.ts) 的 Python interpreterHash 仅绑定配置路径；Node/Shell 额外绑定文件内容。该项来自静态检查，未做解释器替换的动态复现。

**验收：**增加同路径内容替换、路径/symlink 变化及准备与执行之间身份漂移测试；旧 Grant/环境不能继续被认定有效，错误可解释且不自动重授权。

### 6.3 目标契约与架构缺口

以下 8 项与平台架构 `ARCH-A01`~`ARCH-A08` 一一对应，不另建一套完成统计。

- [x] **TODO-ARCH-A01 / 优先：通用 AgentPort 与职责拆分。** 将 Jira 领域操作与业务编排分开，通过适配器把现有 ticket/Gate/TaskRunner DTO 转换为通用请求；保留旧调用与门禁行为。验收：Agent 契约测试不依赖 Electron/Jira DTO，替换后端不修改 Jira 规则，Agent completed 不直接把工单置为完成。
- [x] **TODO-ARCH-A02 / 优先：持久 AgentRun 与版本化输入输出。** 定义独立 agentRunId、AgentRequest/AgentResult、命令去重回执、Profile/定义版本绑定及 start/get/events/cancel；SDK thread 和工具 invocation 不充当业务 run。验收：同一步骤可多次调用不同 Agent，重复命令不重复执行，重连/崩溃后接纳与终态可查询；已有 Skill JSON run 不算通用服务完成。
- [x] **TODO-ARCH-A03 / 优先：持久双向输入与权限交互。** 实现 needs_input/needs_permission、Interaction 与 provideInput，回应绑定 run/request/revision、Schema、有效期和一次消费；将目前依赖原生确认的上游 MCP 工具审批接入同一交互。验收：同等授权下 GUI/CLI/MCP 均可查询/回应；无原生 callback 的 headless 不再只能拒绝且无待办；普通输入不授予权限，人类专属决定不因入口来源而自动获得。steer/resume 仅对能力已证明的后端开放，不伪造继续成功。
- [x] **TODO-ARCH-A04 / 后续：完整 manager/子 Agent 管理。** 建立独立父子调用身份、上下文/结果映射、有界并行、预算继承收窄、深度/并发/循环限制、父取消传播和部分失败策略；执行缓存不能仅按 agentId 混用不同委派输入。验收：ANR/Crash 可按声明串行或并行，同一专家接收不同输入不复用错误结果，预算不升级且取消确定收敛；当前串行 analyze 与 handoff 不等于已完成 manager。
- [x] **TODO-ARCH-A05 / 后续：外部扩展契约。** 分开管理 AgentDefinition、外部 CLI/SDK/MCP/远端 Agent Runtime Adapter 与 Skill Package，明确导入、版本、能力、兼容、失败和执行信任边界。验收：非法/不支持扩展可解释拒绝，导入代码不自动获得宿主权限，后端可替换并验证事件/取消/恢复能力；保留 Skill 显式脚本入口及 P3-06 支持矩阵，不承诺任意包零配置运行。
- [x] **TODO-ARCH-A06 / 优先：统一能力授权与执行回执。** 保留现有 Trust/Gateway/Gate 基础，将模型请求、业务写意图、审批、执行和回执关联为公共协议。验收：模型文本、Skill manifest、子 Agent 不能提权；Jira/Git 写前精确复核，未知写不自动重发；trusted-local 明确为受信代码，能力 allowlist 不能冒充 OS 强隔离。2026-10-30 本地支持范围已验证：四类 TaskEffects 保存精确已消费 Gate 关联，跨轮次/历史/无 Agent 任务和独立 Jira journal 可通过同一只读协议查询。历史缺失仍标记 unavailable/projection，不回填伪证；真实账号/目标平台与发布证据归 A08，不随此项关闭。
- [x] **TODO-ARCH-A07 / 后续：状态所有权、投影与产物。** 明确业务、AgentRun、工具和 SDK 会话各自拥有的状态，建立持久事件/游标、ArtifactRef、访问/保留与脱敏；兼容任务 SQLite 和 Skill run，不能把多份投影变成多个执行权威。验收：同等授权下三入口看到同一运行的状态/结果，重放不再次执行模型/脚本，不暴露凭证、任意宿主路径或内部推理全文；Skill 无 resume 等限制可发现。
- [ ] **TODO-ARCH-A08 / 全程：新协作协议的专项验收。** 增加 AgentPort、父子运行、输入/权限、取消竞争、重启/未知写和后端替换的契约矩阵，并以工单证据 -> ANR 专家 -> Skill -> 结构化结果 -> 业务验证/交付的同一场景跨入口验证。验收：分别记录 fixture、本机进程、真实 SDK/账号、GUI/安装包与目标平台证据；真实 Jira、完整 E2E、三平台安装/签名/公证、hosted 与发布验收继续引用 P1-04/P1-10/P1-11/P3-03/P3-04，不因现有 Skill 测试通过而关闭此项。

**关联：**[平台职责](../architecture/workflow-platform-architecture.md#21-三大职责与横切能力目标)、[AgentPort 草案](../architecture/workflow-platform-architecture.md#45-业务与-agent-的通信待补充契约草案)、[差距与验收](../architecture/workflow-platform-architecture.md#83-三层协作需要补充的内容)、[Agent 扩展对象](../architecture/agent-routing-orchestration-design.md#19-通用-agent-协作与扩展对象需要补充)。

### 6.4 状态与提示一致性

- [x] **TODO-ARCH-D01 / 配套修正：** 修复 [Skill 导入提示](../../packages/app-main/src/application-skill-import.ts)仍写“Only Python”的过时描述；按真实运行时、依赖、平台与隔离支持度显示限制，并检查相关文档/界面状态不再混淆“已实现适配器”“待支持范围”与“尚未验收”。

2026-10-30 已同步修正导入提示并加入回归，因此 D01 在代码/本机支持矩阵范围完成；真实跨平台验收仍单列。此项是状态一致性工作，不新增一个 Runtime 功能；不能把部分实现的 Node/Shell 整体改成全部完成。

### 6.5 初始审查证据（2026-10-29，历史）与修复边界

- 本次架构核查执行 app-main 全包：106 个文件通过，1617 passed、1 skipped；Agent Runtime 聚焦验证 2 个文件、5 passed，另外 15 项因名称过滤未执行，使用注入 SDK client/query。
- 三个独立探针分别证明：生产 TaskRunner 回调产生新旧 checkpoint 混合、生产 Script Runner 遇到忽略 SIGTERM 的真实进程不能按时结算、内置 8 条 handoff 中 3 条被控制器拒绝。它们不是完整真实账号/重启/跨平台 E2E，也尚未作为持久回归测试提交。
- 代码回归通过不能消除探针揭示的未覆盖反例。本次未重新执行全仓 lint/typecheck/build、真实 GUI/安装包 smoke、真实模型/Jira/Docker/Podman、三平台签名/公证及 hosted 发布验收；历史记录见[Skill 验收基线](../quality/application-skill-runtime-validation.md#7-unified-skill-runtime-本机验收2026-10-29)。
- 上述是 2026-10-29 初始审查记录，不覆盖 2026-10-30 已实现的修复；当前结果见下方。


### 6.6 修复与增量验收（2026-10-30）

- F01：`agent-runtime-checkpoint.test.ts`、`codex-agent-service.test.ts` 覆盖 task/专家/Provider/Profile/代次/输入绑定、多专家、handoff、取消/崩溃与新 run 清槽。旧无身份材料被拒绝。通用 AgentPort 重启只提供 interrupted 查询、不自动重放；该限制不等于原 SDK checkpoint 的身份检查被省略。
- F02：`application-skill-termination.test.ts` 覆盖真实 macOS 进程树、已观测 detached 后代与无关进程保全、TERM/KILL、超时/取消/输出竞争、宿主关闭；`application-skill-process-tree.test.ts` 覆盖 PID 复用、归属缺失、权限/快照失败、预算与轮询释放。已观测逃逸即使已清理也保留 TERMINATION_UNCONFIRMED；**瞬时未采样 double-fork 仍可能漏检，Darwin 秒级 birth identity 与 POSIX check→signal 非原子窗口未消除，F02 保持未完成**。Windows 和容器控制为 fixture，真实目标平台未验收。
- F03/F04/D01：`builtin-handoff.test.ts`、`application-skill-runtime.test.ts`、`application-skill-import.test.ts` 验证全部 8 条内置边、解释器/venv 身份替换和准备/执行漂移、真实提示矩阵；旧授权不自动迁移。
- A01/A02：共享 `agent-run.ts`、`AgentRunService`、`legacy-agent-port.ts` 和生产组合根已接通；持久命令/独立运行/事件/查询/取消，兼容路径不复制执行器、不用 Agent completed 推进工单。旧 handoff 仍在兼容服务内部，不伪造新父子身份。
- A03：持久输入/权限、Schema、revision、期限、一次消费与当前权限复核；MCP 原生确认也先登记持久交互。GUI/CLI/MCP 同等授权下可查询/回应；humanOnly 需宿主证明，无 native 的 headless 保留待办，不假批准。SDK 本身没有证明的双向输入/resume/steer 继续明确不支持。
- A04：生产 `workflow-manager`、独立子身份/上下文、all/settled、祖先预算、并发/排他、父取消均有对抗回归。定义为 false 的专家不被请求参数改成并行，同专家不同输入不复用错误结果；不宣称自动模型委派策略已经覆盖任意外部后端。
- A05：宿主注册 Adapter、纯数据 Definition 与 Skill 分离；两个可替换后端及现有 Claude 注入 SDK client 通过契约。生产 `generic-*` 明确 Profile/定义版本、只读工具与失败能力。Codex gateway-only 不满足新严格适配器时解释拒绝并保留 legacy，未支持的 CLI/MCP/remote Adapter 不因导入而执行代码。
- A06：公共 CapabilityIntent/BusinessCapabilityIntent/ExecutionReceipt、实际 Skill Tool 链与跨 run 未知写屏障保留。四类 TaskEffects 在写前保存精确 consumed Gate 的不可变关联，审批不可跨任务/轮次/种类复用，持久化失败不调用 sender；G1 绑定仓库/文件/patch，手动和自动 G2 均锁定已批准 diff。`task.receipts` 按 cursor 覆盖全部轮次、历史及无 Agent 任务，`ticket.receipt` 只读独立 Jira mutation journal；GUI/编译 CLI/MCP 共用查询，重启保持同一回执。历史审批/时间不伪造，损坏或时间区间不可核对的证明标记 invalid，pending 仍为 outcome_unknown；模型 proposalRef 不授予权限。生产 TaskEffects/Gate/原账本继续持有执行、审批和对账权威，未新建执行器或依赖。两路独立审查无确定阻塞；详见验收 §5，**本地已声明支持范围关闭**，不代表任意外部后端、真实 Jira 或发布验收。
- A07：单 owner 持久事件/游标、ArtifactRef/所有权/大小/期限/脱敏、公共 receipts、终态/重启查询，兼容 Task 和 Skill 状态而不制造第二权威；产物逻辑过期不等于数据库已物理删除，新 run 库不宣称已纳入旧完整备份。
- A08：真实本机 Node Skill + TaskRunner 业务门禁跨入口契约通过；真实编译 Electron/CLI/MCP 的权限待办、无证明拒绝、取消和去重通过。真实模型账号/Jira/Windows/Linux/容器、签名/公证/hosted/发布矩阵仍缺，**保持未完成**。

统一验收命令、环境、测试文件和结果：[2026-10-30 修复验收](../quality/agent-architecture-repair-validation.md)。复选框仅表示上述已声明支持范围的代码/本机契约，不扩大为发布认证。

---

## 7. 推荐执行顺序

本轮增量优先顺序：先完成 `TODO-ARCH-F01`~`F03`，配套 `F04`、`D01`；再固定 `A01`~`A03` 并保持 `A06` 的安全边界，逐步完成 `A04/A05/A07`，`A08` 贯穿实现。优先修现有缺陷，再演进通用能力；不先推倒 TaskRunner 或拆微服务。以下保留原 P0-P3 的依赖顺序，不表示仍需重做已完成条目：

1. `TODO-P0-02`、`TODO-P0-03`、`TODO-P0-04`：先封闭审批、文件和 IPC 安全边界。
2. `TODO-P0-05`：消除并发重入和重复副作用。
3. `TODO-P1-01`~`TODO-P1-05`、`TODO-P1-10`、`TODO-P1-11`：持续打通 Agent、LLM、Application Skill、源码、Jira、MCP；`TODO-P1-11` 已完成 Codex Runtime 第一阶段，真实 Gateway、Claude SDK 和安全配置导入仍按子项推进。
4. `TODO-P0-01`：用上述能力替换占位代码，形成真实修复闭环。
5. `TODO-P1-06`~`TODO-P1-09`：补齐队列、恢复、Scheduler 和 UI。
6. `TODO-P2-*`：完成 Toolbox、案例、评测、可观测性和治理。
7. `TODO-P3-*`：完成迁移、CI、分发、兼容性和扩展平台验收。

---

## 8. 历史验证基线与验收边界

- 2026-09-15 的提交 `4357941` 已通过 `pnpm docs:check`、`pnpm scripts:check`、`pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm -r --if-present test:coverage` 和 `pnpm -r --if-present build`；evaluation fixture、独立 typecheck、lint、17 项测试及 route/hallucination/arbitration/e2e 本地 gate 也已通过。该历史基线不替代后续工作树验证。
- 当前测试不等于真实 Electron/Jira/MCP/LLM/Git E2E；本地 evaluation 使用 builtin fixture，不替代真实 Provider 或外部服务契约。
- 核心包 coverage threshold 已为非零发布基线；2026-09-16 新增了本地 MCP stub、Jira WireMock-equivalent 与 Git fixture，但 CI 中的完整 clean-checkout E2E、Playwright Electron renderer 自动化及真实外部协议契约仍未完成。
- app-ui 的 React `act(...)` 警告已从 35 次降为 0；AgentPage、SkillPage 和 FlowPage 的首次加载调用次数已有精确回归断言。
- 尚未完成三平台安装包、真实外部服务、发布级性能矩阵、真实 Provider Tool Call 及安全渗透验证；Node core 性能基准已在当前工作树本地通过，但 hosted、Electron UI、安装包和三平台证据仍缺失。真实 Codex/Claude Provider Tool/MCP 的隔离 opt-in harness 已于 2026-09-16 建立，但未配置专用凭据时默认 skip，不能视为通过；Darwin 插件 sandbox 已于 2026-09-16 在 macOS arm64 / Node 22.23.2 的真实 `sandbox-exec` 允许/拒绝矩阵中通过。

完成本清单中的条目时，应在对应条目下追加验证命令、测试名称、环境和结果日期，再将复选框改为 `[x]`。
