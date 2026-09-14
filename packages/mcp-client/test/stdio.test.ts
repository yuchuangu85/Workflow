import { describe, expect, it } from "vitest";
import { StdioTransport } from "../src/transport/stdio";
import type { JsonRpcMessage } from "../src/types";

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition timeout");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("StdioTransport", () => {
  it("awaits the stdin write callback and receives newline-delimited JSON", async () => {
    const script = [
      'const readline = require("node:readline");',
      "const rl = readline.createInterface({ input: process.stdin });",
      'rl.on("line", line => { const msg = JSON.parse(line); process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\\n"); });',
    ].join("");
    const transport = new StdioTransport({ command: process.execPath, args: ["-e", script] });
    const messages: JsonRpcMessage[] = [];
    transport.onMessage((message) => messages.push(message));
    await transport.start();
    await transport.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    await waitFor(() => messages.length === 1);
    expect(messages[0]).toMatchObject({ id: 1, result: { ok: true } });
    await transport.close();
    await expect(transport.send({ jsonrpc: "2.0", id: 2, method: "ping" })).rejects.toThrow(
      "已关闭",
    );
  });

  it("does not inherit parent secrets and still passes explicit configured env", async () => {
    const previous = process.env.WORKFLOW_PARENT_SECRET;
    process.env.WORKFLOW_PARENT_SECRET = "must-not-leak";
    const script =
      'process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "env", params: { parent: process.env.WORKFLOW_PARENT_SECRET ?? null, explicit: process.env.EXPLICIT_CHILD_ENV ?? null, path: typeof process.env.PATH === "string" } }) + "\\n"); setInterval(() => {}, 1000);';
    const transport = new StdioTransport({
      command: process.execPath,
      args: ["-e", script],
      env: { EXPLICIT_CHILD_ENV: "available" },
    });
    const messages: JsonRpcMessage[] = [];
    transport.onMessage((message) => messages.push(message));
    try {
      await transport.start();
      await waitFor(() => messages.length === 1);
      expect(messages[0]).toMatchObject({
        method: "env",
        params: { parent: null, explicit: "available", path: true },
      });
    } finally {
      await transport.close();
      if (previous === undefined) delete process.env.WORKFLOW_PARENT_SECRET;
      else process.env.WORKFLOW_PARENT_SECRET = previous;
    }
  });

  it("shares concurrent close and waits through SIGTERM escalation until a stubborn child exits", async () => {
    const script =
      'process.on("SIGTERM", () => {}); process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "ready" }) + "\\n"); setInterval(() => {}, 1000);';
    const transport = new StdioTransport({
      command: process.execPath,
      args: ["-e", script],
      terminateTimeoutMs: 50,
      killTimeoutMs: 500,
    });
    let ready = false;
    transport.onMessage((message) => {
      if ("method" in message && message.method === "ready") ready = true;
    });
    await transport.start();
    await waitFor(() => ready);
    const started = Date.now();
    const firstClose = transport.close();
    const secondClose = transport.close();
    expect(firstClose).toBe(secondClose);
    await firstClose;
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow(
      "已关闭",
    );
  });

  it("treats malformed or oversized stdout lines as fatal protocol errors", async () => {
    const malformed = new StdioTransport({
      command: process.execPath,
      args: ["-e", 'process.stdout.write("{bad}\\n"); setInterval(() => {}, 1000);'],
      terminateTimeoutMs: 50,
    });
    const malformedError = new Promise<Error | undefined>((resolve) => malformed.onClose(resolve));
    await malformed.start();
    expect((await malformedError)?.message).toContain("无效 JSON-RPC");
    await malformed.close();

    const oversized = new StdioTransport({
      command: process.execPath,
      args: ["-e", 'process.stdout.write("x".repeat(128)); setInterval(() => {}, 1000);'],
      maxStdoutLineBytes: 32,
      terminateTimeoutMs: 50,
    });
    const oversizedError = new Promise<Error | undefined>((resolve) => oversized.onClose(resolve));
    await oversized.start();
    expect((await oversizedError)?.message).toContain("超过大小限制");
    await oversized.close();
  });

  it("fails fast when the child has already exited", async () => {
    const transport = new StdioTransport({
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
    });
    const closed = new Promise<void>((resolve) => transport.onClose(() => resolve()));
    await transport.start();
    await closed;
    await expect(transport.send({ jsonrpc: "2.0", id: 1, method: "ping" })).rejects.toThrow(
      /未就绪.*已关闭|写入失败/,
    );
    await transport.close();
  });
});
