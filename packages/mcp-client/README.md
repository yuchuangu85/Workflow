# @mx/mcp-client

- 职责：MCP 客户端全量能力：配置（schema/三渠道/热加载）、三传输、连接状态机、工具注册表与路由（含熔断/降级链）、HealthMonitor、MCPBridge 面（McpManager）
- 依赖：@mx/core-config、@mx/shared-ipc、@mx/shared-telemetry
- 对外契约：docs/mcp-multi-server-design.md §3~§6/§9、config-schema-spec Schema 4、P0-4 rest-api（Jira 兜底在 @mx/jira-client）
- 测试：pnpm --filter @mx/mcp-client test
- 说明：sse 传输为基础版（事件流解析），完整 legacy SSE 握手待补；requiresApproval 与配额在 PolicyEngine 扩展时接入
