import { describe, expect, it } from "vitest";
import { MCP_JSON_EXAMPLE, parseMcpJson } from "../src/mcp-json";

describe("MCP JSON 配置", () => {
  it("支持通用 mcpServers 对象并推断 transport", () => {
    const config = parseMcpJson(`{
      "mcpServers": {
        "filesystem": { "command": "npx", "args": ["-y", "server"] },
        "gateway": { "url": "https://mcp.example.com/rpc", "disabled": true }
      }
    }`);

    expect(config).toEqual({
      version: 1,
      servers: [
        expect.objectContaining({
          id: "filesystem",
          enabled: true,
          transport: "stdio",
          command: "npx",
        }),
        expect.objectContaining({
          id: "gateway",
          enabled: false,
          transport: "http",
          url: "https://mcp.example.com/rpc",
        }),
      ],
    });
    expect(Object.hasOwn(config.servers[1], "command")).toBe(false);
  });

  it("支持以服务器名称为顶层 key 的 Jira MCP 配置", () => {
    const config = parseMcpJson(`{
      "mcp-jira": {
        "url": "https://mcp.example.com/jira/mcp",
        "disabled": false,
        "headers": {
          "X-JIRA-URL": "https://jira.example.com",
          "X-JIRA-TOKEN": "test-token"
        }
      }
    }`);

    expect(config).toEqual({
      version: 1,
      servers: [
        expect.objectContaining({
          id: "mcp-jira",
          enabled: true,
          transport: "http",
          status: "inspect",
          url: "https://mcp.example.com/jira/mcp",
          headers: {
            "X-JIRA-URL": "https://jira.example.com",
            "X-JIRA-TOKEN": "test-token",
          },
        }),
      ],
    });
  });

  it("支持仓库规范 version/servers 和单服务器对象", () => {
    const canonical = parseMcpJson(
      `{"version":1,"defaults":{"retry":{"max":2}},"servers":[{"id":"jira","enabled":true,"transport":"sse","url":"https://mcp.example.com/sse"}]}`,
    );
    expect(canonical.servers[0]).toMatchObject({
      id: "jira",
      transport: "sse",
      status: "inspect",
    });
    expect(canonical.defaults).toEqual({ retry: { max: 2 } });

    expect(
      parseMcpJson(`{"id":"local","command":"node","args":["server.js"]}`).servers[0],
    ).toMatchObject({ id: "local", transport: "stdio", enabled: true });
  });

  it("拒绝语法错误、重复 id 和不完整服务器", () => {
    expect(() => parseMcpJson("{")).toThrow(/JSON 语法错误/);
    expect(() => parseMcpJson(`[{"id":"same","command":"a"},{"id":"same","command":"b"}]`)).toThrow(
      /id 重复/,
    );
    expect(() => parseMcpJson(`{"mcpServers":{"broken":{}}}`)).toThrow(/无法推断 transport/);
  });

  it("内置示例默认禁用，避免占位路径导入后直接进入 FAILED", () => {
    const example = parseMcpJson(MCP_JSON_EXAMPLE);

    expect(example.servers.length).toBeGreaterThan(0);
    expect(example.servers.every((server) => server.enabled === false)).toBe(true);
  });
});
