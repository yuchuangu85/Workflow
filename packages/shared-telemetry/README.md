# @jira/shared-telemetry

- 职责：统一日志与追踪（logger 工厂 / Redactor / Formatter / FileSink 轮转 / TraceContext / 渲染日志转发占位）
- 依赖：pino
- 对外契约：docs/design/client-logging-tracing-design.md §4~§7
- 测试：pnpm --filter @jira/shared-telemetry test
- 用法：
  - 级别：MX_AGENT_LOG_LEVEL=debug（会话调级）；默认 info
  - 彩色控制台：开发期将控制台输出管道到 pino-pretty（jira-agent logs tail | pino-pretty）
  - 文件：<工作区>/logs 下按模块分文件（main/agents/mcp/llm/renderer/ext.<id>/spans），按日 + 20MB 轮转，7 天 / 500MB 清理
