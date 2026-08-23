# @mx/mcp-client

- 职责：MCP 客户端（配置/三传输/连接状态机/initialize 协商/testConnection），S5 补注册表与路由
- 依赖：@mx/core-config、@mx/shared-ipc、@mx/shared-telemetry
- 对外契约：docs/mcp-multi-server-design.md §3~§4、config-schema-spec Schema 4
- 测试：pnpm --filter @mx/mcp-client test
- 说明：sse 传输为基础实现（事件流解析），完整 legacy SSE 握手在 S5 补齐
