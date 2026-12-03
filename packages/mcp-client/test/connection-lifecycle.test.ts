import { describe, expect, it, vi } from "vitest";
import { McpConnection, PROTOCOL_VERSION } from "../src/connection";
import type { Transport } from "../src/transport/transport";
import type { JsonRpcMessage, McpServerConfig } from "../src/types";
const config: McpServerConfig = {
  id: "test",
  enabled: true,
  transport: "http",
  url: "https://mcp.example",
  timeout: { requestMs: 100, connectMs: 200 },
  retry: { max: 0 },
};
function fixture(
  options: {
    version?: string;
    notificationFailure?: boolean;
    catalog?: (params: unknown) => unknown;
  } = {},
) {
  let message!: (message: JsonRpcMessage) => void;
  let close!: (error?: Error) => void;
  const sent: JsonRpcMessage[] = [];
  const transport: Transport = {
    start: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    send: vi.fn(async (request) => {
      sent.push(request);
      if (!("method" in request)) return;
      if (!("id" in request)) {
        if (options.notificationFailure) throw new Error("initialized send failed");
        return;
      }
      if (request.method === "initialize")
        message({
          jsonrpc: "2.0",
          id: request.id,
          result: {
            protocolVersion: options.version ?? PROTOCOL_VERSION,
            capabilities: { tools: {} },
          },
        });
      if (request.method === "tools/list")
        message({
          jsonrpc: "2.0",
          id: request.id,
          result: options.catalog?.(request.params) ?? {
            tools: [{ name: "read", inputSchema: { type: "object" } }],
          },
        });
      if (request.method === "ping") message({ jsonrpc: "2.0", id: request.id, result: {} });
    }),
    onMessage: (handler) => {
      message = handler;
    },
    onClose: (handler) => {
      close = handler;
    },
  };
  return {
    transport,
    sent,
    deliver: (value: JsonRpcMessage) => message(value),
    disconnect: () => close(new Error("disconnected")),
  };
}
describe("MCP connection generation and request contract", () => {
  it("coalesces concurrent initialize and awaits initialized notification", async () => {
    const f = fixture();
    const factory = vi.fn(() => f.transport);
    const connection = new McpConnection(config, factory);
    await Promise.all([connection.connect(), connection.connect()]);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(
      f.sent.filter((m) => "method" in m).map((m) => (m as { method: string }).method),
    ).toEqual(["initialize", "notifications/initialized", "tools/list"]);
    await connection.ping();
    await connection.close();
  });
  it("concurrent close and reconnect wait for the previous transport to exit", async () => {
    const f = fixture();
    let release!: () => void;
    const stopped = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.transport.close = vi.fn(() => stopped);
    const factory = vi.fn(() => f.transport);
    const connection = new McpConnection(config, factory);
    await connection.connect();
    const first = connection.close();
    let secondClosed = false;
    const second = connection.close().then(() => {
      secondClosed = true;
    });
    const reconnect = connection.connect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(secondClosed).toBe(false);
    expect(factory).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second, reconnect]);
    expect(factory).toHaveBeenCalledTimes(2);
    await connection.close();
  });
  it("notification send failure prevents READY and tools/list", async () => {
    const f = fixture({ notificationFailure: true });
    const connection = new McpConnection(config, () => f.transport);
    await expect(connection.connect()).rejects.toThrow("initialized send failed");
    expect(connection.currentState).toBe("FAILED");
    expect(f.sent.some((m) => "method" in m && m.method === "tools/list")).toBe(false);
    expect(f.transport.close).toHaveBeenCalled();
  });
  it("rejects unsupported protocol generations explicitly", async () => {
    const f = fixture({ version: "2026-07-28" });
    const connection = new McpConnection(config, () => f.transport);
    await expect(connection.connect()).rejects.toMatchObject({ code: "E_SERVER" });
    expect(connection.currentState).toBe("FAILED");
  });
  it("close during unresolved credential preparation cannot resurrect a transport", async () => {
    let resolve!: (value: McpServerConfig) => void;
    const prepared = new Promise<McpServerConfig>((done) => {
      resolve = done;
    });
    const f = fixture();
    const factory = vi.fn(() => f.transport);
    const connection = new McpConnection(config, factory, () => prepared);
    const result = connection.connect();
    const rejection = expect(result).rejects.toMatchObject({ code: "E_ABORTED" });
    await connection.close();
    resolve(config);
    await rejection;
    expect(factory).not.toHaveBeenCalled();
    expect(connection.currentState).toBe("DISABLED");
  });
  it("times out a credential resolver that ignores cancellation", async () => {
    const connection = new McpConnection(
      { ...config, timeout: { connectMs: 20 } },
      () => fixture().transport,
      () => new Promise(() => undefined),
    );
    await expect(connection.connect()).rejects.toMatchObject({ code: "E_TIMEOUT" });
    expect(connection.currentState).toBe("FAILED");
  });
  it("server requests with colliding IDs cannot resolve client pending calls", async () => {
    const f = fixture();
    const connection = new McpConnection(config, () => f.transport);
    await connection.connect();
    const result = connection.callTool("read", {}, { timeoutMs: 20 });
    await Promise.resolve();
    const call = f.sent.find((m) => "method" in m && m.method === "tools/call")!;
    f.deliver({ jsonrpc: "2.0", id: (call as { id: number }).id, method: "ping" });
    await expect(result).rejects.toMatchObject({ code: "E_TIMEOUT" });
    await connection.close();
  });
  it("collects paginated tools and rejects cursor loops", async () => {
    const f = fixture({
      catalog: (params) =>
        (params as { cursor?: string }).cursor
          ? { tools: [{ name: "second", inputSchema: { type: "object" } }] }
          : { tools: [{ name: "first", inputSchema: { type: "object" } }], nextCursor: "next" },
    });
    const connection = new McpConnection(config, () => f.transport);
    await connection.connect();
    expect(connection.toolList.map((tool) => tool.name)).toEqual(["first", "second"]);
    await connection.close();
    const repeated = fixture({ catalog: () => ({ tools: [], nextCursor: "same" }) });
    await expect(
      new McpConnection(config, () => repeated.transport).connect(),
    ).rejects.toMatchObject({ code: "E_SERVER" });
  });
  it("rejects active tool calls promptly on close and ignores old responses", async () => {
    const f = fixture();
    const connection = new McpConnection(config, () => f.transport);
    await connection.connect();
    const call = connection.callTool("read");
    const rejected = expect(call).rejects.toMatchObject({ code: "E_ABORTED" });
    await connection.close();
    await rejected;
    f.deliver({ jsonrpc: "2.0", id: 3, result: { content: [{ type: "text", text: "stale" }] } });
    expect(connection.currentState).toBe("DISABLED");
  });
  it("preserves the redacted tool failure reason without replaying the call", async () => {
    const f = fixture();
    const connection = new McpConnection(config, () => f.transport);
    await connection.connect();
    try {
      let failure: Error | undefined;
      const result = connection.callTool("read", { jql: "invalid" }).catch((error: Error) => {
        failure = error;
        throw error;
      });
      const rejected = expect(result).rejects.toMatchObject({
        code: "E_SERVER",
        message: expect.stringContaining("Invalid JQL: unknown priority"),
      });
      await Promise.resolve();
      const calls = f.sent.filter((m) => "method" in m && m.method === "tools/call");
      f.deliver({ jsonrpc: "2.0", id: (calls[0] as { id: number }).id, result: {
        isError: true,
        content: [{ type: "text", text: "Invalid JQL: unknown priority; Bearer sensitive-token-123456" }],
      } });
      await rejected;
      expect(failure?.message).toContain("[REDACTED]");
      expect(failure?.message).not.toContain("sensitive-token");
      expect(f.sent.filter((m) => "method" in m && m.method === "tools/call")).toHaveLength(1);
      expect(connection.currentState).toBe("READY");
    } finally {
      await connection.close();
    }
  });

  it.each([
    { result: { isError: true, content: [{ type: "text", text: '{"message":"Jira returned 404","token":"plain-secret-value","url":"https://jira.example/rest/api/2/search?token=private"}' }] }, detail: "Jira returned 404" },
    { result: { isError: true, content: [{ type: "text", text: "Invalid request; token=plain-secret-value; https://jira.example/private" }] }, detail: "Invalid request" },
    { result: { isError: true, content: [{ type: "text", text: 'Denied; Authorization: Basic plain-secret-value; error {"token":"plain-secret-value"}' }] }, detail: "Denied" },
    { result: { isError: true, content: [{ type: "image", data: "plain-secret-value", mimeType: "image/png" }] }, detail: "MCP 工具返回错误（不自动重放）" },
  ])("keeps tool-error diagnostics bounded and redacted: $detail", async ({ result, detail }) => {
    const f = fixture();
    const connection = new McpConnection(config, () => f.transport);
    await connection.connect();
    try {
      const outcome = connection.callTool("read").catch((error: unknown) => error);
      await Promise.resolve();
      const call = f.sent.find((m) => "method" in m && m.method === "tools/call")!;
      f.deliver({ jsonrpc: "2.0", id: (call as { id: number }).id, result });
      const error = await outcome;
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain(detail);
      expect(message).not.toContain("plain-secret-value");
      expect(message).not.toContain("https://");
      expect(message.length).toBeLessThan(1100);
    } finally {
      await connection.close();
    }
  });

});
