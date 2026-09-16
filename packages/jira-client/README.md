# @jira/jira-client

- 职责：Jira REST 兜底客户端（P0-4 端点清单落地）；S14 补走单门禁与评论回写
- 依赖：@jira/shared-ipc、@jira/shared-telemetry
- 对外契约：docs/contracts/rest-api-endpoints.md §2、主设计 §9.2
- 测试：pnpm --filter @jira/jira-client test
- 说明：token 经 vault 解析后由 tokenProvider 注入；写操作 Gate/approvalId 校验由上层任务服务负责，REST client 不充当审批边界

## Cloud v3 契约（P1-04）

- 评论、description/environment 和显式 textareaFields 使用 ADF；读取同时保留原始 ADF 和可读文本。
- transition 只 POST 一次，必须轮询到精确目标 status.id 才成功；响应丢失/轮询耗尽保持未确认。
- GET 有界重试，写请求不自动重试；显式 idempotencyKey + idempotencyDir 提供本地持久化去重，pending 回执禁止重放，不代表 Jira 服务端 exactly-once。
- request 默认 60s、附件流默认 180s/2 GiB；缓冲附件接口最多 64 MiB。
- Basic Cloud API-token：传 `auth: { type: "basic", email }`；Bearer 需调用方明确提供适用 token。
- 真实 Cloud 测试默认跳过，配置和授权要求见 `CLOUD-CONTRACT.md`。本地测试通过不等于 Cloud 或 Server/DC 实测通过。

## Jira Server 读取兼容（2026-09-11）

- `JiraRestOptions.deployment` 支持 `cloud`、`server`、`auto`。独立包默认 `cloud` 保持既有契约；主进程的显式 Jira 和 MCP 派生 REST 默认 `auto`，主配置可用 `jira.deployment` 显式覆盖。
- `auto` 先以受限只读请求读取 `/rest/api/2/serverInfo`，根据明确的 deploymentType 选择接口；不根据自定义域名猜测类型，不把错误响应解释为 Cloud，也不通过跟随登录重定向回退。
- Server 读取使用 v2：工单、评论、附件元数据、transitions、项目、状态和用户；搜索使用 `/search` 的 startAt/maxResults。附件先读取 `/attachment/{id}`，再校验同源、实例路径及附件 id 绑定的 content URL，不能将 Token 发往任意 URL。
- Server 写操作和未验收的创建元数据接口明确拒绝，不能把 Cloud ADF 或现代元数据接口盲目替换成 v2。完整 Server/DC 写入兼容仍需目标版本沙箱验收。
- REST 3xx 不自动跟随，错误包含 HTTP 状态码和认证/API 版本/代理排查提示，不回显响应正文、Location 或凭证。
