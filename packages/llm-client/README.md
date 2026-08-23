# @mx/llm-client

- 职责：LLM 多 Provider（主设计 §10.4）：api（OpenAI 兼容/Anthropic 协议）、sdk（HTTP 语义等价实现，官方 SDK 包可选安装）、cli（claude/codex/codebuddy headless）；重试/超时/token 预算/降级链/合规开关
- 依赖：@mx/core-config、@mx/shared-ipc、@mx/shared-telemetry
- 对外契约：主设计 §10.4 / D4、config-schema Schema 2
- 测试：pnpm --filter @mx/llm-client test
- 说明：SDK 形态 v1 以协议级 HTTP 适配实现（与官方 SDK 语义一致）；@anthropic-ai/sdk/@openai/codex 真依赖在用户环境可选安装后替换 provider
