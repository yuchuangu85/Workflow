import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { McpConnection } from "../src/connection";
import type { McpServerConfig } from "../src/types";

let server: http.Server;
let url = "";
const requests: Array<{
  method: string;
  sessionId?: string;
  protocolVersion?: string;
}> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString()));
    req.on("end", () => {
      const msg = JSON.parse(body) as { id?: number; method: string };
      requests.push({
        method: msg.method,
        sessionId: req.headers["mcp-session-id"] as string | undefined,
        protocolVersion: req.headers["mcp-protocol-version"] as string | undefined,
      });
      let result: unknown = {};
      if (msg.method === "initialize") {
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "http-mock" },
        };
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "session-test",
        });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        return;
      }
      if (
        req.headers["mcp-session-id"] !== "session-test" ||
        req.headers["mcp-protocol-version"] !== "2024-11-05"
      ) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("missing MCP session headers");
        return;
      }
      if (msg.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      } else if (msg.method === "tools/list") {
        result = { tools: [{ name: "search", description: "http 工具" }] };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/mcp";
});

afterAll(() => {
  server.close();
});

describe("HTTP 传输（S4）", () => {
  it("streamable http initialize + list_tools", async () => {
    const config: McpServerConfig = { id: "http-mock", enabled: true, transport: "http", url };
    const conn = new McpConnection(config);
    await conn.connect();
    expect(conn.currentState).toBe("READY");
    expect(conn.toolList.map((t) => t.name)).toContain("search");
    expect(requests).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: "initialize", sessionId: undefined }),
        expect.objectContaining({
          method: "notifications/initialized",
          sessionId: "session-test",
          protocolVersion: "2024-11-05",
        }),
        expect.objectContaining({
          method: "tools/list",
          sessionId: "session-test",
          protocolVersion: "2024-11-05",
        }),
      ]),
    );
    await conn.close();
  });
});
