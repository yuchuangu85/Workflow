# @mx/llm-client

- 职责：LLM Model Transport（主设计 §10.4）：`api`（OpenAI-compatible / Anthropic HTTP 协议）和 `cli`（headless CLI）；负责重试、超时、token 预算、显式降级链和外发合规开关。
- 依赖：@mx/core-config、@mx/shared-ipc、@mx/shared-telemetry
- 对外契约：主设计 §10.4 / D4、config-schema Schema 2
- 测试：`pnpm --filter @mx/llm-client test`
- 说明：Codex SDK、Claude Agent SDK 和 in-process Agent 属于独立的 `agent-runtime`，不作为 `llm-client` 的万能 `sdk` Provider；Provider/Profile 的安全元数据由 `@mx/core-config` 管理。
