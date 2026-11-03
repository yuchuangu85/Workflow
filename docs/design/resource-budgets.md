# 大文件与资源预算（P1-9）

> 量化目标资源边界：日志/附件、源码索引、LLM 上下文、磁盘、内存、网络。分**硬限**（拒绝）与**软限**（告警/降级）两级。
>
> 文档类型：目标设计与实现边界并列说明。
> 实现状态（2026-09-16）：根级 `budgets` Schema、类型与安全默认值已存在；主进程提供配置解析与预算评估，LLM dispatch 已强制执行模型上下文预算。N2 自动 Jira 附件下载已在流式传输时遵从 `attachmentBytesPerSecond`，并使用主进程生成的 canonical attachment inventory：单附件超过 100 MiB 显示警告，超过 500 MiB 需要对同一清单二次确认；确认前会重新读取 Jira 元数据，任意已选附件的 identity、filename、size、mimeType 或 created 发生变化都会重新请求首次确认。下载的网络与解压都先落到私有 staging；自动路径只将有界分析结果持久化，原始 artifact 不会再提交到可手动替换的 ticket 目录。每个成功 N2 artifact 会立即记录 canonical directory 与每个文件的 `dev`/`ino`/size/SHA-256 快照；N3 和恢复在同一可信读取边界重新核验目录、完整清单、文件 identity 与内容 hash。skip、abort、retry、终态失败和恢复阻断都会按该精确 identity 清理私有 staging；identity 漂移时不递归删除替换后的目录。N5 自动和手动路径都会解析运行时 `logBytes` / `logLines`：普通与 gzip 输入逐块扫描，soft limit 转为分段/首尾采样，配置的硬限拒绝；**Agent-visible** evidence 与可持久化 evidence 都只从默认总上限 256 KiB / 20,000 行（分段/采样标记计入上限）的 host-owned 保留表示重建，绝不重新读取原始日志。主/渲染进程 RSS watchdog 已接入：30 秒采样，soft/hard 变化生成调度告警，main soft/hard 首次进入时写本地 Node diagnostic report，main hard 水位阻断新的 queue.tick 准入，并向所有非终态 TaskRunner 发出节点边界 pause；运行中节点不会被强杀或提前释放并发槽，完成当前节点后持久化暂停。`attachmentBytesPerSecond` 已统一接入 TaskRunner 自动下载、ticket 直接下载的 aria2/内置流式路径和 JiraLogDownloader；Renderer 已订阅结构化 memory watermark，在主进程 hard 或 Renderer soft/hard 水位下将工单表和日志树 DOM 限制为前 100 行，并在 `ok` 恢复事件后自动恢复完整渲染；其他非附件网络请求仍未完成。
> 保存行为更新（2026-10-31）：上述 2026-09-16 状态中的“只持久化有界分析结果”已扩展为在最新配置的日志下载目录保留用户副本。自动分析继续只信任独立的私有 artifact；用户副本的保存、位置展示和保留边界见下文 N2 说明。
> 验证依据：`packages/core-config/schema/config.schema.json`、`packages/app-main/src/data-lifecycle-runtime.ts` 与 `packages/llm-client/src/context-budget.ts`。
> 关联：主设计 N3/N4/N5、toolbox 契约 §1 截断、Agent 分册 §7.1、P1-6 §5、日志分册 §7

---

## 1. 预算分级

| 级           | 行为                     | 示例                                   |
| ------------ | ------------------------ | -------------------------------------- |
| 软限（soft） | 告警 + 引导/降级，不阻断 | 附件 >100MB 提示；索引 >10min 后台继续 |
| 硬限（hard） | 拒绝执行并给出原因       | 附件 >2GB；解压展开 >2GB；单消息 >1MB  |

---

## 2. 日志与附件

| 项           | 阈值                | 级  | 行为                                                                                                           |
| ------------ | ------------------- | --- | -------------------------------------------------------------------------------------------------------------- |
| 附件大小提示 | >100MB              | 软  | 下载前提示（主设计 N3）                                                                                        |
| 附件二次确认 | >500MB              | 软  | 弹确认框                                                                                                       |
| 附件上限     | >2GB                | 硬  | 拒绝下载，建议离线获取                                                                                         |
| 解压展开     | >2GB 或 >10000 文件 | 硬  | staging 流程中按累计字节/文件数拒绝并清理（zip-slip 之外的炸弹防护，主设计 N4）                                |
| 累计日志解析 | >200MB              | 软  | N5 从 host runtime 读取 `logBytes`；逐块扫描，Agent-visible evidence 与持久化均来自总计 256 KiB 的首尾分段表示 |
| 日志行数     | >500 万行           | 软  | N5 从 host runtime 读取 `logLines`；仍流式提取 evidence，持久化采样为总计 20,000 行的首尾窗口                  |

### N5 流式日志解析（2026-09-16）

`@jira/task-core` 的 `analyzeLogs()` 以 `createReadStream()` 管道逐块扫描普通 `.log` / `.txt` 和 `.gz` 输入；UTF-8 解码只保留 4 KiB 跨块边界窗口。每个文件只有成功读完才进入保留集合，避免被拒的 gzip 部分内容污染结果。扫描覆盖全部输入以执行大小/行数预算，但不能在有界表示中定位的中段信号不会进入 Agent-visible evidence 或 durable evidence；这避免 Agent 引用无法再次读取或持久化的内容。

结构化调用会执行 aggregate `logBytes` / `logLines`：soft breach 不会跳过大文件或 gzip，而是继续扫描并将总保留表示收紧到 soft limit 与默认 cap 中更小者，生成首尾分段/采样。默认总上限为 256 KiB / 20,000 行，且分段/采样 marker 计入最终字节和行数；一旦读取阶段的预分配已丢弃字节，即使最终加权配额更大也必须保留 segmentation marker。UTF-8 在 code-point 边界截断，CR、LF 与跨块 CRLF 采用同一逻辑行计数。配置 `logBytes.hardLimit` / `logLines.hardLimit` 时会以 `E_PAYLOAD_TOO_LARGE` 拒绝 aggregate 输入；未配置 `logBytes.hardLimit` 时，2 GiB 安全拒绝仅适用于单个 gzip 的解压输出，不对普通日志引入未声明的默认硬限。

`TaskRunner` 的自动与手动路径使用同一个 host-owned resolver；N2 手动路径仅检查非符号链接的支持文件存在，N3 在用户明确选择分析后才调用一次 `analyzeLogs()`。分析器在列举和每次打开文件前都重验 task-root/文件的 canonical containment，拒绝符号链接根、符号链接文件和分析期间根目录替换。`persistLogAnalysis()` 只写 `AnalyzeResult.retained`，不再 `readFileSync` 或 `gunzipSync` 原始路径；分析器对 retained 文本使用与 extraction 相同的规则生成真实文件/逻辑行的 evidence locations，TaskRunner 不会用子串搜索猜测来源。

N2 以重新验证的 canonical Jira 附件 filename 只保留 `.log`、`.txt` 或非归档 `.gz` 扩展名（落盘名称仍以 attachment ID 为主），因此自动下载结果可由 N3 发现而不允许显示名影响目录或覆盖。网络流和解压输出均先写入权限为 0600/0700 的私有 staging；自动 N3 只信任该目录、持久化有界表示后清理，不将用户可修改的下载目录作为自动分析来源。N2 另在保存前读取最新下载设置，按流式、有界内存和内容校验将用户副本写入配置根目录的隐藏 staging，再发布到工单下的唯一 `logs-` 目录；目录替换、符号链接、取消、授权失效或保存失败不会静默转用其他根目录。用户副本不随 N3 分析或任务中止清理，继续受设置页既有保留策略及显式删除管理。除可信桌面 `task.get` 的独立位置展示外，公共 output、gate、CLI/MCP 和 Agent 只接收 attachment-ID 相对名称，不接收原始 artifact 或主机绝对路径；live、归档和报告中的 task error 会将 POSIX、Windows drive 和 UNC 主机路径替换为 `[REDACTED_PATH]`。若 canonical `.log` / `.txt` 的内容实际为 gzip，staging 解压成功后才作为私有 artifact 交给 N3，避免替换失败清理唯一压缩源。回归覆盖 aggregate bytes、多文件、普通/gzip 分段、预分配截断 marker、独立 soft byte/line 降级、UTF-8 final-cap、CR/LF/CRLF hard-line、task-directory async symlink swap 无越界写入、marker-inclusive final cap、损坏 gzip fail-closed、精确 evidence provenance、自动/手动 N3 parity、私有 artifact 目录替换/清单注入/同 inode 内容篡改 fail-closed、skip/abort/recovery cleanup 与 200 MiB 常规流式读取。它不替代主/渲染 RSS watchdog、统一网络执行策略或真实生产峰值验收。

### N2 自动附件流限速（2026-09-16）

`TaskRunner` 的自动 Jira 附件路径会通过 `dataLifecycle` 读取解析后的 `attachmentBytesPerSecond` 软阈值，并传给 `@jira/task-core` 的 `downloadLogs()`。当 Jira 客户端提供 `downloadAttachmentStream()` 时，每个 N2 下载运行共用一个累计字节节流器，在写入临时文件前按配置速率等待；无效的速率配置会以 `E_VALIDATION` 拒绝。

自动准入只处理直接日志附件 `.log`、`.txt` 和非归档 `.gz`；`.tar.gz`、`.tgz` 和其他归档保持人工下载/解压路径。主进程拒绝空/重复/非法 attachment ID，以及缺失、负数、非整数或不安全的 Jira size；它按单附件执行 `attachmentBytes` 软/硬限，软限会显示精确 inventory 和总量，`attachmentConfirmationBytes` 的软限会创建 `LOG_DOWNLOAD_CONFIRMATION`，hard limit 则直接拒绝。Renderer 只能选择下载或跳过，不能提交或修改 inventory；二次确认前会重新拉取并比较 canonical inventory，任何漂移都会回到首次确认而不下载。

该实现只证明 N2 的直接日志附件流式传输受到限速和大小准入保护。N5 的 `logBytes` / `logLines` 已在**分析时**执行 soft/hard 限制；尚未实现的是独立的下载前 UI admission，而不是已接入的流式分析限制。`ticket.attachment.download` 的 aria2 不可用分支现已要求 `downloadAttachmentStream()`，以 0600 job staging、2 GiB 独立上限、符号链接/根身份复验和原子发布完成下载，绝不回退 `downloadAttachment()` Buffer API；独立的 `JiraLogDownloader` 与 task-core 兼容 Buffer API 仍未接入同一策略。压缩包仍要求人工下载/解压；RSS watchdog 和端到端网络预算验收仍待完成。

---

## 3. 源码索引

| 项           | 阈值                                | 级  | 行为                                                             |
| ------------ | ----------------------------------- | --- | ---------------------------------------------------------------- |
| 单仓库规模   | >20 万文件                          | 软  | 提示「超大仓」，默认仅建符号索引（当前正则扫描），向量索引需确认 |
| 构建时长     | >10min                              | 软  | 告警转后台，检索先用旧索引                                       |
| 构建内存     | >1GB                                | 硬  | 停止构建并释放（分批重试）                                       |
| 索引磁盘占比 | > 源码体积 30%                      | 软  | 告警，提示清理/缩范围                                            |
| locate 延迟  | symbol ≤50ms；semantic Top20 ≤500ms | 软  | 超限告警 + 降级为符号检索                                        |

---

### 源码索引已落实的运行时边界（2026-09-11）

`SourceIndexServiceOptions.budgets` 使用 Host 注入选项，不新增 config.json 字段。默认单文件 2 MiB、源码累计 256 MiB、文件数 100 万、符号 50 万、vector docs 10 万、向量正文累计 64 MiB、持久化 256 MiB、embedding batch 64。达到硬限拒绝发布并保留旧 symbol/vector 同一代，不静默丢弃超额文档。

构建定期采样进程 RSS（1 GiB），按异步文件扫描/批量 embedding 检查；不是 OS 级硬隔离，第三方 embedding 的瞬时分配仍由 provider 承担。10 分钟/磁盘占比告警会保存在 index status，设置页显示；semantic 500 ms 超时传递 AbortSignal 并返回符号兜底；同一 provider 最多一个在途 query embedding。忽略取消的 provider 会继续占用槽位至实际结束，后续查询明确拒绝，不无限增加后台负载。

实际规模回归 `WORKFLOW_SOURCE_INDEX_SCALE=1 ... vitest run test/resource-acceptance.test.ts`：200,001 个真实源码路径，默认向量调用 0，构建约 32.0 s、符号查询约 0.14 ms、结束 RSS 431,243,264 bytes。多数 fixture 是空文件 hardlink；此证据不代表 20 万大型正文或生产 embedding 的性能。另有缩小阈值的确定性测试覆盖拒绝、显式向量确认、超时兜底、失败保留旧代。

---

## 4. LLM 上下文

| 项                | 预算                                 | 说明                                                             |
| ----------------- | ------------------------------------ | ---------------------------------------------------------------- |
| 单次 chat 输入    | ≤ 模型窗口 80%                       | 已在每个 provider/fallback dispatch 强制预算；无法安全裁剪时拒绝 |
| 工具结果          | ≤2000 tokens / 次（toolbox 契约 §1） | 超限 truncated + nextCursor                                      |
| 任务级 token 预算 | 200k / 任务（默认，可配）            | Agent 分册 §7.1：并行均分、按阶段分配                            |
| 裁剪优先级        | 堆栈 > 错误码 > 时间线摘要 > 原始行  | ContextManager 执行，裁剪动作入审计                              |
| 案例注入          | Top-K ≤3 条                          | 防上下文膨胀                                                     |
| 源码上下文        | 每文件 ≤200 行窗口                   | toolbox source.readFile 默认                                     |

### LLM 已落实边界（2026-09-16）

LLM Client 默认按 128k 模型窗口的 80% 限制输入，并可按 provider/model 覆盖窗口值。预算使用 JSON envelope 的 UTF-8 字节保守上界并计入消息、请求与 tool framing，避免 CJK、emoji 与工具 Schema 被低估。超限时优先裁剪旧 assistant/tool 历史，再裁剪旧 user 内容；system、最新 user 和完整 tool suffix 必须保留。每个 fallback provider 都会重新预算；没有可安全解析的窗口或无法安全裁剪时 fail closed，并写入脱敏的 `llm.context.trimmed` / `llm.context.rejected` 审计事件。

---

## 5. 磁盘 / 内存 / 网络

| 项           | 预算                         | 级  | 行为                                      |
| ------------ | ---------------------------- | --- | ----------------------------------------- |
| 工作区总目录 | 10GB（默认）                 | 软  | 超限提示清理（repos/logs 分别有下限保护） |
| 日志目录     | 500MB / 7 天（日志分册 §7）  | 硬  | 轮转自动清理                              |
| 磁盘水位     | 剩余 <1GB                    | 硬  | 停新任务入队 + 告警（P1-6）               |
| 主进程内存   | 常态 ≤512MB；分析峰值 ≤1.5GB | 软  | 超限 watchdog 转储 + 流式降级             |
| 渲染进程内存 | ≤512MB                       | 软  | 列表/记录流虚拟滚动（UI §10）             |
| 附件下载速率 | ≤10MB/s（可配）              | 软  | 限速，避免占满带宽                        |
| 增量拉取     | 每轮 ≤50 页（P0-4 分页）     | 硬  | 游标续拉                                  |

---

## 6. 超限统一行为

| 场景          | 用户可见行为                                 | 日志/审计            |
| ------------- | -------------------------------------------- | -------------------- |
| 软限触发      | toast + 详情面板说明与建议                   | warn 日志 + 指标计数 |
| 硬限触发      | 操作被拒 + 原因 + 替代方案（如附件离线获取） | error 日志 + 审计    |
| 连续软限 3 次 | 提升为硬限一次并提示调整配置                 | 审计                 |

---

## 7. 验收标准

- [x] 2GB 附件与解压炸弹被硬拒绝且提示清晰；附件网络读取和 gzip 解压使用流式处理
- [x] gzip 解压输出受上限约束并在失败时清理临时文件；普通日志仍按单文件输入上限读取
- [x] 200MB 日志全量流式解析，内存峰值 ≤512MB（`log-analyzer.test.ts` 实测 retained ≤256 KiB、RSS 增量 <160 MiB）
- [x] 超大仓默认仅建符号索引；构建 RSS 检查超限停止发布并释放候选代（非 OS 级 provider 内存隔离）
- [x] LLM 输入超 80% 窗口自动裁剪或 fail closed，裁剪/拒绝写入脱敏审计
- [x] 磁盘 <1GB 停入队；日志目录 500MB 自动清理（`disk.watermark` 会阻断 `queue.tick`，日志 lifecycle 由 `maxDirMb`/retention policy 执行）

---

## 8. 配置归属

- **当前事实**：根级 config Schema 已包含 `budgets`，类型和安全默认值随配置加载；未知预算名、危险形状、缺少必要行为以及不合法阈值会被拒绝。
- **当前运行时**：app-main 解析预算并对已接入的 lifecycle/free-disk 与 LLM context 执行相应逻辑；源码索引保留其显式 Host 注入预算。
- **尚未统一接入**：更完整的可滚动虚拟化、非附件网络速率与所有磁盘对象的软硬限仍需要具体执行端口、用户提示和端到端验证；已存在 Schema 不是这些能力已完成的证据。

---

_契约 v1。本文由 P1-9 任务产出，结论回填 refinement-backlog。_
