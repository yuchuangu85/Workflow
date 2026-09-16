# @jira/mcp-client

- 职责：MCP 配置、stdio / Streamable HTTP / legacy SSE 传输、连接代次、工具注册与路由、熔断、健康检查和 `McpManager` 统一入口。
- 依赖：`@jira/core-config`、`@jira/shared-ipc`、`@jira/shared-telemetry`。
- 对外契约：`docs/architecture/mcp-multi-server-design.md` §3～§9、`docs/contracts/config-schema-spec.md` Schema 4；Jira REST 只读降级由 `@jira/app-main` 动态注册。
- 验证：`pnpm --filter @jira/mcp-client test`。

## P1-05 已实现边界（2026-09-11）

- 连接层提供 `2025-11-25`，并接受 session-family 服务器协商到 `2024-11-05`、`2025-03-26`、`2025-06-18` 或 `2025-11-25`。**不支持** `2026-07-28` stateless/MRTR 生命周期。
- `initialize`、`notifications/initialized` 和 transport `send()` 都纳入 Promise 失败链；`notifications/initialized` 发送完成前不会进入 `tools/list` 或 `READY`。
- Streamable HTTP 按请求流增量消费 SSE。流中断时使用该流自己的 `Last-Event-ID` 发起 GET resume，不重新 POST，因此不会重放结果未知的工具调用。session 404 会撤销当前会话并触发连接代次重建，也不会重放请求。
- 首次 Streamable HTTP `initialize` 遇到 400/404/405 时只协商一次 legacy SSE：等待同源 `endpoint` 事件后，将原始 `initialize` POST 到该 endpoint。
- 同 id 配置发生 transport、URL、header、env、策略等有效变更时，`McpManager` 先同步撤销旧工具与连接映射，关闭旧连接后再建立替代连接；旧注册不能在审批或配额等待后继续派发。
- 工具 `inputSchema` 缺失、非法、包含任意 `$ref`、`pattern` 或 `patternProperties`，或无法编译时默认禁用并以 `E_INVALID_SCHEMA` 失败。`requiresApproval` 由主进程原生确认与绑定的 Gate 审批执行；QPS/并发在进程内限制，`dailyLimit` 使用 SQLite 原子计数，持久化存储缺失或失败时关闭调用。
- `headers` / `env` 中名称看起来像凭证的字段必须保存精确 `vault://` 引用，`auth` 始终必须是 Vault 引用；普通非敏感字段可保留字面量。引用在建连前解析，`auth` 注入 Bearer header。普通 load/watch 对旧明文凭证严格 fail-closed。启动时仅对原始 user 文件中的内置服务器声明 header 执行受控迁移：先用凭证占位清洗后验证旧结构，只允许现有凭证字面量替换为 Vault 引用，完整校验结果，并在提交前比对原始字节后原子 rename。project overlay 被拒绝，自定义 `env` / `auth` 需要显式迁移；这不是通用自动迁移。`envFile` 不受支持。公网明文 HTTP 被阻断，仅允许 HTTPS 或严格回环 HTTP。
- `mcp.test` 在草稿引用 Vault 时只解析已保存且 binding 完全相同的快照（transport、URL、command、args、env、headers、auth）；不能把既有 Vault 能力重绑定到新 endpoint 或命令。
- 桌面装配已启动配置 watch 与 health timer，并在关闭时统一清理。主进程向 manager 动态注册带 Schema 的 Jira REST **只读**能力；`JiraMcpTicketSource` 仍要求用户绑定的 Jira MCP 服务器提供可识别的工具目录。

以上是源码与本地自动化测试覆盖的实现状态，不代表任何真实远端 MCP 服务已完成兼容性验收。完整管理 UI、P50/P95/错误率等指标面和远端认证矩阵仍是独立的 planned/验收边界。
