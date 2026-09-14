# @jira/llm-client

- 职责：LLM Model Transport（主设计 §10.4）：`api`（OpenAI-compatible / Anthropic HTTP 协议）和 `cli`（headless CLI）；负责有界重试、超时/取消、token 用量与可配置成本估算、显式降级链和统一外发许可。
- 依赖：@jira/core-config、@jira/shared-ipc、@jira/shared-telemetry
- 对外契约：主设计 §10.4 / D4、config-schema Schema 2
- 测试：`pnpm --filter @jira/llm-client test`
- 说明：Codex SDK、Claude Agent SDK 和 in-process Agent 属于独立的 `agent-runtime`，不作为 `llm-client` 的万能 `sdk` Provider；Provider/Profile 的安全元数据由 `@jira/core-config` 管理。

- CLI：完整消息走 stdin，支持显式单 argv prompt、messages-json、Claude JSON/Codex JSONL；Tool Loop 保持严格 `mx.tool-loop.v1` 协议。
- 安全：CLI 需要独立命令信任和外发批准；不是网络沙箱。HTTP 不跟随重定向；鉴权、权限、结构错误和取消不重试/fallback。
- 审计：`onAudit`/`onUsage` 仅发送元数据，不发送模型内容或凭证。未知 usage 标记 `usageKnown: false`；报价由 Host 配置，不内置商业价格。
- CLI 子进程测试与本地 HTTP 对抗测试不等价于真实云端认证/账单或 Windows 后代进程树验收。
