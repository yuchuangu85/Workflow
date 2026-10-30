# GUI/业务/Agent 架构修复验收（2026-10-30）

范围：`implementation-todo.md` §6 的 2026-10-29 审查项。保留原有业务门禁、TaskRunner 和 Skill 执行器，采用 [AgentPort v1](../contracts/agent-port-spec.md) 兼容演进；未提交/发布。

## 1. 已修复的具体反例

- F01：checkpoint 按 task、专家/定义、Provider/Profile、代次、输入和调用身份保存；新 run 不再继承其他专家 thread/终态，SDK 事件/结果也必须匹配身份。普通 retry 清理恢复材料；A/B、handoff、漂移、SQLite 重启、无 thread 崩溃及取消均有回归。
- F02（部分修复，未关闭）：POSIX 拥有进程的持续身份观察、TERM 宽限/KILL/结算上限；Windows taskkill 进程树契约；容器独立 name/label/CID 核对和 workload 强制移除控制。无法确认返回 TERMINATION_UNCONFIRMED，Skill 和 Tool Loop 保留 interrupted，不能继续模型或盲目重放。真实 macOS 忽略信号/孙进程/已观测 detached 测试同时断言无关进程存活，detached 即使已清理也保持 unknown。瞬时未采样 double-fork 可能漏检，Darwin 秒级 birth identity 和 POSIX check→signal 非原子窗口尚未消除；Windows/容器仅有 fixture，不是完整进程树强隔离证明。
- F03：修复 anr→crash、perf→memory/network；8 条内置 emits 边实际经过 AgentService，双向声明、循环、链长限制不放宽。
- F04：Python 解释器路径、内容、稳定文件身份与 Prepared Environment 绑定；同路径替换、symlink、准备与执行间漂移使旧授权失效；不自动续权。
- D01：导入提示不再声称 Only Python，明确 Python/Node/Shell、依赖、Windows、容器与 trusted-local 的实际限制。

## 2. 通用协议回归

测试文件：agent-run-service、agent-run-adversarial、agent-run-ipc、legacy-agent-port、legacy-effect-receipts、generic-runtime-agent-adapter、production-agent-adapters、agent-capability-journal、agent-collaboration-e2e、production-tool-agent。

覆盖命令去重、版本和 Profile 绑定、主体隔离、持久事件/游标、回应 Schema/期限/一次消费、原生确认、人类来源不伪造、权限等待期间撤销、manager 不同委派输入、并行/排他调度、父取消、兄弟失败、祖先预算、未知写跨 run 屏障、崩溃后不重放、产物权限/脱敏/期限及关闭竞争。

本轮对抗测试先复现再修复：重复 queued Flight 覆盖 controller、并行 child 重复释放父槽、父恢复抢占已满/排他槽、子树预算绕过、all 失败不取消兄弟、权限等待时 Profile 漂移、晚完成覆盖终态，以及新 command/run 绕过未知写保护。没有删除失败断言来取得通过。

跨入口 ANR 场景使用生产 Handler/Registry、真实本机 Node Skill、持久 Capability receipt 与生产 TaskRunner；Agent 完成后仍需 G1/G2/G3/VERIFY/G4，fixture Jira transition 只在 G4 后发生。Agent 决策、Jira/Git 和验证命令仍是 fixture，不是账号验收。

独立审查还发现旧业务回执曾用任一通用安全字段推断完成；已先加入失败反例，再按四类真实 production 结果分别校验完整 patch/Git 摘要、push 时间与 Jira applied。错误 kind、不完整结果和 stdout 不能产生 completed；`applied:false` 明确保留为未成功应用的确定调用结果，不把 receipt completed 视为工单成功。

## 3. 前一轮本机验证命令与结果

环境：macOS arm64，Node v24.19.0，pnpm 11.17.0 workspace；日期 2026-10-30。

- `pnpm test`：最新全 workspace **3137 passed、15 skipped**；app-main **121 文件、1840 passed/1 skipped**，app-ui **36 文件、289 passed**，0 个 React act 警告。skip 属 opt-in/已声明环境边界，不记为通过。
- `pnpm -r --workspace-concurrency=1 --if-present test:coverage`：最新全量通过，app-main statements/lines **89.51%**、branches **80.41%**、functions **91.25%**；不用覆盖率替代普通 test。
- `pnpm lint`、`pnpm typecheck`、`pnpm -r --workspace-concurrency=1 --if-present build`：最新收口全部通过；build 存在 renderer chunk 超过 500KiB 提示，不是发布性能认证。
- `pnpm docs:check`、`pnpm scripts:check`、`pnpm egress:check`：通过；docs 检查识别实际注册的 AgentRun Handler，而不是将通道当成未实现。
- `pnpm performance`：5 个本机 workload 通过，不是 hosted 性能证据。
- `pnpm --filter @jira/app-main test:external-smoke`：编译 `dist/cli.js` 的真实 CLI/MCP owner、权限、JSONRPC/UTF-8、审计、drain 与安全释放通过。
- `pnpm --filter @jira/app-main test:skill-smoke`：真实编译 Electron/CLI/MCP、已有真实 Python fixture 与本地模型协议 fixture 通过。新增 AgentRun 场景验证同一 pending permission/receipt 三入口可见、无证明回应被拒绝且不消费、未执行未批准 Tool、MCP 取消与同命令不重放。不是批准后通用 Agent 真模型执行。
- `pnpm --filter @jira/app-main test:electron-smoke`：在最新源码 build 后通过，覆盖生产 renderer、原生日志 Agent GUI、配置/Skill/报告及重启查询；不代表安装包/签名/公证验收。
- `git diff --check`：通过；本轮未提交、未推送，保留原工作树已有的任务自动化 UI/文档整理等修改。

最终 Skill smoke 证据目录：`/var/folders/zy/n6p6rygx2hzdwhgfqcj5n9jm0000gn/T/workflow-skill-evidence-XgIYgo`，包含 acceptance.json、agent-run-acceptance.json、1440/820 截图与日志。已将最终 gate 日志与截图保存在本地忽略目录 `.omx/verification/agent-architecture-2026-10-30/`；不是发布或仓库可移植测试产物，可用上述命令重现。

截图审阅还修复长权限摘要在 820px 下横向溢出，以及逻辑 Skill ID 的 slash 被误当宿主路径脱敏；未重新设计页面。

## 4. 状态、关联与未完成边界

- 本轮完成 F01/F03/F04/D01，以及 A01–A05/A07 的本地通用契约；F02 的逃逸/身份与平台边界仍未关闭。业务仍由原执行器推进，不把通用图引擎迁移作为前置。
- A06 在前一轮仅有四类 TaskEffects 与兼容 Agent 的 task/attempt 关联；后续增量已补齐原 Gate 证明、历史与无 Agent 路径，最新支持范围和证据见 §5。原 TaskEffects/Gate 仍是执行/审批权威。
- A08 的本地契约、进程和三入口验证已落地；真实模型账号/Jira、目标 Windows/Linux/容器、安装/签名/公证、hosted 和发布证据没有补齐，保持未完成，不由 fixture 替代。
- 通用 SDK adapter 不宣称 Codex runtime-native 满足 gateway-only；支持边界可发现并明确拒绝，不强行放宽隔离。
- 旧设置页案例库失败已复现修复：mock 按 IPC channel 路由；真实 transport rejection 结束 loading、显示错误可重试；迟到请求不覆盖新状态。全 UI 普通测试通过，0 act 警告。
- GitHub 现有 [#9](https://github.com/yuchuangu85/Workflow/issues/9)（中断恢复）和 [#12](https://github.com/yuchuangu85/Workflow/issues/12)（跨平台验收）是相关范围，不因本次本机证据自动关闭；TODO-ARCH 本地 ID 未冒充已创建的新 Issue。

## 5. A06 增量收口（2026-10-30）

本轮在同一 macOS arm64/Node v24.19.0/pnpm 11.17.0 环境实现并验证，不新增依赖或第二执行器；未提交、未推送。

- SQLite v13 为原 task_effect 加入可空审批/时间列和 approvalRef 唯一索引。新许可和结果记录实际时间，历史保持 NULL。已消费证明绑定 task/attempt/kind/精确请求，不能替换或复用；存储失败在写调用前停止，保留未知屏障。
- G1 绑定真实仓库/文件/patch，G2 手动与自动均复核批准的 diff，G3/G4 保留原精确写意图和撤销守卫。四种生产业务 Gate 在调用 sender 前记录 proof；authorizationId/proposalRef 仅作可用来源关联，不成为授权。
- BusinessCapabilityIntent 不要求合成 AgentRun。`task.receipts` 查询全部轮次、历史和无 Agent 任务；独立评论、编辑、创建/克隆、链接、走单的原 Jira mutation journal 可通过 `ticket.receipt` 精确本地读取。GUI/CLI/MCP 共享 read Schema 与权限，不做隐式对账或重发，不暴露原始意图、正文或宿主路径。
- 补充反例先复现了“审批 JSON 合法但账本时间缺失/损坏仍显示 verified”的缺口，4 个失败反例保留并修复；只有匹配请求与合法账本时间区间才能显示 verified。原来的合法审批 fixture 同步明确提供真实记录时间，不删除请求绑定和未知结果断言。
- `task-effect-approval`、`task-receipts-query`、`legacy-effect-receipts` 共 **112 passed**；另有存储迁移/唯一性/跨连接/205 行分页、G1 漂移、手动 G2、撤销、未知写和真实 Jira 客户端 journal 回归。跨入口 ANR 业务场景的四类回执均核对 consumed Gate；模型/Jira/Git 决策仍为 fixture，不升级为账号证据。
- 最新全仓普通测试 **3248 passed / 15 skipped**；app-main **123 文件、1915 passed / 1 skipped**，app-ui **37 文件、292 passed**，core-storage **64 passed**，jira-client **122 passed / 2 skipped**。skip 不计为通过。全仓 coverage 通过；app-main statements/lines **89.55%**、branches **80.66%**、functions **91.28%**。
- 编译 `dist/cli.js` external smoke 查询 terminal/no-Agent 任务的真实 SQLite 历史和两轮回执；CLI/MCP 首尾分页一致，伪 approvalRef 被拒绝，读完原 pending 未变化、无新增 live-task 许可，owner/drain 正常释放。
- 最新编译 Electron smoke 通过实际 file:// renderer 查询历史 unavailable、已核对 Gate 和 unknown 回执，GUI/CLI 结果相同，同 HOME 重启后回执完全一致、unknown 仍 pending。1280/820px 截图和 DOM 宽度检查通过，回执面板只有查询/刷新，不加入审批/重试动作；fixture Gate 与账本只用于只读展示验收，不是实际 Git/Jira 写入验收。
- 两路独立只读审查分别覆盖 Gate/TaskEffects/存储以及 Jira journal/查询/脱敏，未报告确定性阻塞；审查未独立重跑全套测试，测试执行证据来自主流程。
- 最终 build、typecheck、lint（0 warning）、docs/scripts/egress、5 个本机性能 workload 和编译 external/Skill/Electron smoke 均通过；普通测试串行执行 `pnpm -r --workspace-concurrency=1 --no-bail test`。renderer 仍有大于 500KiB 的 chunk 提示，不把本机 workload 或 smoke 当成发布性能认证。

A06 在上述已声明支持范围内关闭；**F02、A08 继续未完成**。历史证明无法恢复、Jira 本地 journal 不是远端因果凭证、trusted-local 不是 OS 强隔离、目标 CommandReceipt 服务尚未替代兼容协议，均不因回执统一而变更。真实模型/Jira 账号、Windows/Linux/容器、安装/签名/公证、hosted 与发布资格没有新增证据。

本轮原始 gate 日志与最终截图保存于本机忽略目录 `.omx/verification/a06-2026-10-30/`；可用 §3 的命令重跑。该目录是本地证据，不是发布产物。
