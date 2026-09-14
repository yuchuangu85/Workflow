import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { SseTransport } from "../src/transport/sse";
import type { JsonRpcMessage } from "../src/types";

const servers: http.Server[] = [];

async function listen(
  handler: http.RequestListener,
): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/sse` };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(async (server) => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }),
  );
});

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("SseTransport", () => {
  it("waits for a CRLF endpoint event, posts to it exactly, and resumes GET without repeating POST", async () => {
    let getCount = 0;
    let postCount = 0;
    let lastEventId: string | undefined;
    let initialGetHeaders: http.IncomingHttpHeaders | undefined;
    let postHeaders: http.IncomingHttpHeaders | undefined;
    let firstStream: http.ServerResponse | undefined;
    const { url } = await listen(async (req, res) => {
      if (req.method === "GET") {
        getCount += 1;
        if (getCount === 1) {
          initialGetHeaders = req.headers;
          firstStream = res;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write("event: endpoint\r");
          res.write("\ndata: /messages?session=abc\r\n\r\n");
        } else {
          lastEventId = req.headers["last-event-id"] as string | undefined;
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            'event: message\ndata: {"jsonrpc":"2.0",\ndata: "id":5,"result":{"ok":true}}\n\n',
          );
        }
        return;
      }
      postCount += 1;
      postHeaders = req.headers;
      expect(req.url).toBe("/messages?session=abc");
      res.writeHead(202).end();
      firstStream?.end(
        'id: legacy-cursor\nevent: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n',
      );
    });
    const transport = new SseTransport({
      url,
      timeoutMs: 1_000,
      maxReconnectAttempts: 2,
      reconnectDeadlineMs: 1_000,
      headers: {
        Accept: "text/plain",
        "Content-Type": "text/plain",
        "Last-Event-ID": "attacker-cursor",
        "Mcp-Session-Id": "attacker-session",
      },
    });
    const messages: JsonRpcMessage[] = [];
    transport.onMessage((message) => messages.push(message));
    await transport.start();
    await transport.send({ jsonrpc: "2.0", id: 5, method: "initialize" });
    await waitFor(() => messages.some((message) => "id" in message && message.id === 5));
    expect(postCount).toBe(1);
    expect(lastEventId).toBe("legacy-cursor");
    expect(initialGetHeaders?.accept).toBe("text/event-stream");
    expect(initialGetHeaders?.["content-type"]).toBeUndefined();
    expect(initialGetHeaders?.["last-event-id"]).toBeUndefined();
    expect(initialGetHeaders?.["mcp-session-id"]).toBeUndefined();
    expect(postHeaders?.["content-type"]).toBe("application/json");
    expect(postHeaders?.["last-event-id"]).toBeUndefined();
    expect(postHeaders?.["mcp-session-id"]).toBeUndefined();
    await transport.close();
  });

  it("does not reconnect early when server retry exceeds the legacy deadline", async () => {
    let getCount = 0;
    const { url } = await listen((_req, res) => {
      getCount += 1;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("event: endpoint\ndata: /messages\n\nretry: 5000\n\n");
    });
    const transport = new SseTransport({
      url,
      timeoutMs: 500,
      maxReconnectAttempts: 2,
      reconnectDeadlineMs: 100,
    });
    const closed = new Promise<Error | undefined>((resolve) => transport.onClose(resolve));
    await transport.start();
    const error = await closed;
    expect(error?.message).toContain("retry 超出重连 deadline");
    expect(getCount).toBe(1);
    await transport.close();
  });

  it("cancels an oversized legacy HTTP error body before releasing its reader", async () => {
    let responseClosed = false;
    const { url } = await listen((_req, res) => {
      res.on("close", () => {
        responseClosed = true;
      });
      res.writeHead(500, { "content-type": "text/plain" });
      res.write("e".repeat(128));
    });
    const transport = new SseTransport({ url, timeoutMs: 500, maxErrorBytes: 32 });
    await expect(transport.start()).rejects.toThrow("错误响应超过大小限制");
    await waitFor(() => responseClosed);
    await transport.close();
  });

  it("rejects a cross-origin advertised endpoint", async () => {
    const { url } = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end("event: endpoint\ndata: https://example.com/messages\n\n");
    });
    const transport = new SseTransport({ url, timeoutMs: 500 });
    await expect(transport.start()).rejects.toThrow("跨源 endpoint");
  });
});
