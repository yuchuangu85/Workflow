import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { HttpTransport } from "../src/transport/http";
import { assertMcpUrl } from "../src/transport/security";
import type { JsonRpcMessage } from "../src/types";

const servers: http.Server[] = [];

async function listen(
  handler: http.RequestListener,
): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
});

function readJson(req: http.IncomingMessage): Promise<JsonRpcMessage> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(body) as JsonRpcMessage);
      } catch (error) {
        reject(error);
      }
    });
  });
}

const initialize = (id = 1): JsonRpcMessage => ({
  jsonrpc: "2.0",
  id,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
});

async function waitFor(check: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("HttpTransport", () => {
  it("emits a matching multiline CRLF SSE response before stream EOF and captures only its version", async () => {
    let laterHeaders: http.IncomingHttpHeaders | undefined;
    const { url } = await listen(async (req, res) => {
      if (req.method === "DELETE") {
        res.writeHead(204).end();
        return;
      }
      const msg = await readJson(req);
      if ("method" in msg && msg.method === "initialize") {
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "session-a" });
        res.write(
          'event: message\r\ndata: {"jsonrpc":"2.0","id":999,"result":{"protocolVersion":"wrong"}}\r\n\r\n',
        );
        res.write('id: init-1\r\ndata: {"jsonrpc":"2.0",\r\n');
        res.write(
          'data: "id":1,"result":{"protocolVersion":"2025-11-25","capabilities":{}}}\r\n\r\n',
        );
        return;
      }
      laterHeaders = req.headers;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: "id" in msg ? msg.id : 0, result: {} }));
    });
    const transport = new HttpTransport({ url, notificationStream: false });
    const messages: JsonRpcMessage[] = [];
    transport.onMessage((message) => messages.push(message));
    await transport.start();
    await transport.send(initialize());
    expect(messages).toHaveLength(2);
    await transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(laterHeaders?.["mcp-session-id"]).toBe("session-a");
    expect(laterHeaders?.["mcp-protocol-version"]).toBe("2025-11-25");
    await transport.close();
  });

  it("resumes a broken POST SSE stream with GET and never repeats the POST", async () => {
    let postCount = 0;
    let resumeLastEventId: string | undefined;
    const { url } = await listen(async (req, res) => {
      if (req.method === "DELETE") {
        res.writeHead(204).end();
        return;
      }
      if (req.method === "GET") {
        resumeLastEventId = req.headers["last-event-id"] as string | undefined;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end('id: request-done\ndata: {"jsonrpc":"2.0","id":7,"result":{"tools":[]}}\n\n');
        return;
      }
      const msg = await readJson(req);
      postCount += 1;
      if ("method" in msg && msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "session-b" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-11-25", capabilities: {} },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'id: request-pending\nevent: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n',
      );
    });
    const transport = new HttpTransport({
      url,
      notificationStream: false,
      maxReconnectAttempts: 1,
      reconnectDeadlineMs: 1_000,
    });
    const messages: JsonRpcMessage[] = [];
    transport.onMessage((message) => messages.push(message));
    await transport.send(initialize());
    await transport.send({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} });
    expect(postCount).toBe(2);
    expect(resumeLastEventId).toBe("request-pending");
    expect(messages.some((message) => "id" in message && message.id === 7)).toBe(true);
    await transport.close();
  });

  it("filters request responses from the independent GET notification stream", async () => {
    const delivered: JsonRpcMessage[] = [];
    const { url } = await listen(async (req, res) => {
      if (req.method === "DELETE") {
        res.writeHead(204).end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('id: n1\ndata: {"jsonrpc":"2.0","id":44,"result":{"wrongStream":true}}\n\n');
        res.write(
          'id: n2\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n',
        );
        return;
      }
      const msg = await readJson(req);
      if ("method" in msg && msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "session-c" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-11-25", capabilities: {} },
          }),
        );
      } else {
        res.writeHead(202).end();
      }
    });
    const transport = new HttpTransport({ url, maxReconnectAttempts: 0, reconnectDeadlineMs: 100 });
    transport.onMessage((message) => delivered.push(message));
    await transport.send(initialize());
    await transport.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await waitFor(() =>
      delivered.some(
        (message) => "method" in message && message.method === "notifications/tools/list_changed",
      ),
    );
    expect(delivered.some((message) => "id" in message && message.id === 44)).toBe(false);
    await transport.close();
  });

  it("resets and closes on a session 404 without replay or legacy fallback", async () => {
    let posts = 0;
    let gets = 0;
    const { url } = await listen(async (req, res) => {
      if (req.method === "DELETE") {
        res.writeHead(204).end();
        return;
      }
      if (req.method === "GET") {
        gets += 1;
        res.writeHead(500).end();
        return;
      }
      const msg = await readJson(req);
      posts += 1;
      if (posts === 1 && "id" in msg) {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "expired" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-11-25", capabilities: {} },
          }),
        );
      } else if (posts === 2) {
        res.writeHead(404).end("expired");
      } else if ("id" in msg) {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fresh" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-11-25", capabilities: {} },
          }),
        );
      }
    });
    const transport = new HttpTransport({ url, notificationStream: false });
    const closed: Error[] = [];
    transport.onClose((error) => error && closed.push(error));
    await transport.send(initialize());
    await expect(transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list" })).rejects.toThrow(
      "session 已失效",
    );
    expect(closed).toHaveLength(1);
    await transport.send(initialize(3));
    expect(posts).toBe(3);
    expect(gets).toBe(0);
    await transport.close();
  });

  it("keeps POST recovery cursors isolated across concurrent streams", async () => {
    const resumeCursors: string[] = [];
    let postCount = 0;
    const { url } = await listen(async (req, res) => {
      if (req.method === "DELETE") {
        res.writeHead(204).end();
        return;
      }
      if (req.method === "GET") {
        const cursor = req.headers["last-event-id"] as string;
        resumeCursors.push(cursor);
        const id = Number(cursor.slice("cursor-".length));
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          `id: done-${id}\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { id } })}\n\n`,
        );
        return;
      }
      const msg = await readJson(req);
      postCount += 1;
      if ("method" in msg && msg.method === "initialize") {
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "session-cursors",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-11-25", capabilities: {} },
          }),
        );
        return;
      }
      const id = "id" in msg ? msg.id : "missing";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `id: cursor-${id}\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress" })}\n\n`,
      );
    });
    const transport = new HttpTransport({
      url,
      notificationStream: false,
      maxReconnectAttempts: 1,
      reconnectDeadlineMs: 1_000,
    });
    await transport.send(initialize());
    await Promise.all([
      transport.send({ jsonrpc: "2.0", id: 7, method: "tools/list" }),
      transport.send({ jsonrpc: "2.0", id: 8, method: "tools/list" }),
    ]);
    expect(postCount).toBe(3);
    expect(resumeCursors.sort()).toEqual(["cursor-7", "cursor-8"]);
    await transport.close();
  });

  it("fails closed when server retry exceeds the POST recovery deadline without issuing GET", async () => {
    let getCount = 0;
    const { url } = await listen(async (req, res) => {
      if (req.method === "DELETE") {
        res.writeHead(204).end();
        return;
      }
      if (req.method === "GET") {
        getCount += 1;
        res.writeHead(500).end();
        return;
      }
      const msg = await readJson(req);
      if ("method" in msg && msg.method === "initialize") {
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "session-retry",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-11-25", capabilities: {} },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'retry: 5000\nid: retry-cursor\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n',
      );
    });
    const transport = new HttpTransport({
      url,
      notificationStream: false,
      maxReconnectAttempts: 1,
      reconnectDeadlineMs: 100,
      timeoutMs: 1_000,
    });
    await transport.send(initialize());
    await expect(transport.send({ jsonrpc: "2.0", id: 9, method: "tools/list" })).rejects.toThrow(
      "retry 超出 deadline",
    );
    expect(getCount).toBe(0);
    await transport.close();
  });

  it("rejects malformed JSON and fatal UTF-8 in SSE responses", async () => {
    let requestCount = 0;
    const { url } = await listen(async (req, res) => {
      if (req.method === "DELETE") {
        res.writeHead(204).end();
        return;
      }
      await readJson(req);
      requestCount += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (requestCount === 1) {
        res.end("data: {not-json}\n\n");
      } else {
        res.end(Buffer.from([0x64, 0x61, 0x74, 0x61, 0x3a, 0x20, 0xff, 0x0a, 0x0a]));
      }
    });
    const malformed = new HttpTransport({ url, notificationStream: false });
    await expect(malformed.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow(
      "无效 JSON",
    );
    await malformed.close();
    const invalidUtf8 = new HttpTransport({ url, notificationStream: false });
    await expect(invalidUtf8.send({ jsonrpc: "2.0", id: 2, method: "ping" })).rejects.toThrow(
      /utf-8|encoded data/i,
    );
    await invalidUtf8.close();
  });

  it("cancels malformed and oversized response bodies before releasing their readers", async () => {
    let requestCount = 0;
    const closedResponses = new Set<number>();
    const { url } = await listen(async (req, res) => {
      await readJson(req);
      requestCount += 1;
      const current = requestCount;
      res.on("close", () => closedResponses.add(current));
      if (current === 1) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: {not-json}\n\n");
        return;
      }
      if (current === 2) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${"x".repeat(128)}`);
        return;
      }
      res.writeHead(500, { "content-type": "text/plain" });
      res.write("e".repeat(128));
    });

    const malformed = new HttpTransport({ url, notificationStream: false });
    await expect(malformed.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow(
      "无效 JSON",
    );
    await waitFor(() => closedResponses.has(1));
    await malformed.close();

    const oversizedEvent = new HttpTransport({
      url,
      notificationStream: false,
      maxEventBytes: 32,
    });
    await expect(oversizedEvent.send({ jsonrpc: "2.0", id: 2, method: "ping" })).rejects.toThrow(
      "SSE 事件超过大小限制",
    );
    await waitFor(() => closedResponses.has(2));
    await oversizedEvent.close();

    const oversizedError = new HttpTransport({
      url,
      notificationStream: false,
      maxErrorBytes: 32,
    });
    await expect(oversizedError.send({ jsonrpc: "2.0", id: 3, method: "ping" })).rejects.toThrow(
      "HTTP 响应超过大小限制",
    );
    await waitFor(() => closedResponses.has(3));
    await oversizedError.close();
  });

  it("prevents case-insensitive user overrides of reserved HTTP headers", async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const { url } = await listen(async (req, res) => {
      if (req.method === "DELETE") {
        seen.push(req.headers);
        res.writeHead(204).end();
        return;
      }
      seen.push(req.headers);
      const msg = await readJson(req);
      if ("method" in msg && msg.method === "initialize") {
        res.writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": "session-headers",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-11-25", capabilities: {} },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: "id" in msg ? msg.id : 0, result: {} }));
    });
    const transport = new HttpTransport({
      url,
      notificationStream: false,
      headers: {
        Accept: "text/plain",
        "Content-Type": "text/plain",
        "Mcp-Session-Id": "attacker-session",
        "Mcp-Protocol-Version": "attacker-version",
        "Last-Event-Id": "attacker-cursor",
      },
    });
    await transport.send(initialize());
    await transport.send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await transport.close();
    expect(seen[0]?.accept).toBe("application/json, text/event-stream");
    expect(seen[0]?.["content-type"]).toBe("application/json");
    expect(seen[0]?.["mcp-session-id"]).toBeUndefined();
    expect(seen[0]?.["mcp-protocol-version"]).toBeUndefined();
    expect(seen[0]?.["last-event-id"]).toBeUndefined();
    expect(seen[1]?.["mcp-session-id"]).toBe("session-headers");
    expect(seen[1]?.["mcp-protocol-version"]).toBe("2025-11-25");
    expect(seen[2]?.["mcp-session-id"]).toBe("session-headers");
    expect(seen[2]?.["mcp-protocol-version"]).toBe("2025-11-25");
    expect(seen[2]?.["last-event-id"]).toBeUndefined();
  });

  it("falls back once from the first initialize to legacy SSE and posts to the advertised endpoint", async () => {
    let stream: http.ServerResponse | undefined;
    const postedPaths: string[] = [];
    const { url } = await listen(async (req, res) => {
      if (req.method === "GET") {
        stream = res;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("event: endpoint\ndata: /messages?token=exact\n\n");
        return;
      }
      postedPaths.push(req.url ?? "");
      const msg = await readJson(req);
      if (req.url === "/mcp") {
        res.writeHead(405).end();
        return;
      }
      res.writeHead(202).end();
      if ("id" in msg)
        stream?.write(
          `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: {} } })}\n\n`,
        );
    });
    const transport = new HttpTransport({ url, timeoutMs: 1_000 });
    const messages: JsonRpcMessage[] = [];
    transport.onMessage((message) => messages.push(message));
    await transport.send(initialize());
    await waitFor(() => messages.some((message) => "id" in message && message.id === 1));
    expect(postedPaths).toEqual(["/mcp", "/messages?token=exact"]);
    await transport.close();
  });

  it("refuses redirects without forwarding authorization", async () => {
    let redirectedAuthorization: string | undefined;
    const target = await listen((req, res) => {
      redirectedAuthorization = req.headers.authorization;
      res.writeHead(200).end();
    });
    const source = await listen((_req, res) => {
      res.writeHead(307, { location: target.url }).end();
    });
    const transport = new HttpTransport({
      url: source.url,
      headers: { authorization: "Bearer secret" },
    });
    await expect(transport.send(initialize())).rejects.toThrow("不允许重定向");
    expect(redirectedAuthorization).toBeUndefined();
    await transport.close();
  });
});

describe("assertMcpUrl", () => {
  it("allows HTTPS and strict loopback HTTP while rejecting unsafe URL forms", () => {
    expect(assertMcpUrl("https://example.com/mcp").href).toBe("https://example.com/mcp");
    expect(assertMcpUrl("http://127.12.34.56:3000/mcp").hostname).toBe("127.12.34.56");
    expect(assertMcpUrl("http://[::1]:3000/mcp").hostname).toBe("[::1]");
    expect(() => assertMcpUrl("http://localhost.example/mcp")).toThrow("HTTPS");
    expect(() => assertMcpUrl("https://user:pass@example.com/mcp")).toThrow("凭证");
    expect(() => assertMcpUrl("https://example.com/mcp#fragment")).toThrow("片段");
  });
});
