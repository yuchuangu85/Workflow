import { afterEach, describe, expect, it } from "vitest";
import { createMcpStdioFixture, type McpStdioFixture } from "../../../test-fixtures/mcp";
import { McpConnection } from "../src/connection";
import { StdioTransport } from "../src/transport/stdio";
import type { JsonRpcMessage, McpServerConfig } from "../src/types";

const fixtures: McpStdioFixture[] = [];

function fixtureConfig(fixture: McpStdioFixture, retryMax = 0): McpServerConfig {
  return {
    id: "local-mcp-fixture",
    enabled: true,
    transport: "stdio",
    command: fixture.command,
    args: fixture.args,
    env: fixture.env,
    retry: { max: retryMax, backoffMs: 10 },
    timeout: { connectMs: 2_000, requestMs: 2_000 },
  };
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error("fixture condition timeout");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

describe("local MCP fixture", () => {
  it("serves a configurable protocol and tool catalog", async () => {
    const fixture = createMcpStdioFixture({
      protocolVersion: "2025-11-25",
      tools: [{ name: "fixture_search", description: "deterministic fixture tool" }],
    });
    fixtures.push(fixture);
    const connection = new McpConnection(fixtureConfig(fixture));

    await connection.connect();

    expect(connection.initialized?.protocolVersion).toBe("2025-11-25");
    expect(connection.toolList).toEqual([
      expect.objectContaining({ name: "fixture_search", description: "deterministic fixture tool" }),
    ]);
    expect(fixture.state().methods).toMatchObject({ initialize: 1, "tools/list": 1 });
    await connection.close();
  });

  it("can emit malformed and partial protocol responses", async () => {
    const malformedFixture = createMcpStdioFixture({ behaviors: { ping: { kind: "malformed" } } });
    fixtures.push(malformedFixture);
    const malformed = new StdioTransport({ command: malformedFixture.command, args: malformedFixture.args });
    const closed = new Promise<Error | undefined>((resolve) => malformed.onClose(resolve));
    await malformed.start();
    await malformed.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    await expect(closed).resolves.toMatchObject({ message: expect.stringContaining("无效 JSON-RPC") });
    await malformed.close();

    const partialFixture = createMcpStdioFixture({
      behaviors: { ping: { kind: "partial", splitAt: 8, delayMs: 20 } },
    });
    fixtures.push(partialFixture);
    const partial = new StdioTransport({ command: partialFixture.command, args: partialFixture.args });
    const messages: JsonRpcMessage[] = [];
    partial.onMessage((message) => messages.push(message));
    await partial.start();
    await partial.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    await waitFor(() => messages.length === 1);
    expect(messages[0]).toMatchObject({ id: 2, result: {} });
    await partial.close();
  });

  it("emits a configurable 429 JSON-RPC error", async () => {
    const fixture = createMcpStdioFixture({
      behaviors: { "tools/call": { kind: "rate-limit", retryAfterMs: 250, message: "slow down" } },
    });
    fixtures.push(fixture);
    const transport = new StdioTransport({ command: fixture.command, args: fixture.args });
    const messages: JsonRpcMessage[] = [];
    transport.onMessage((message) => messages.push(message));
    await transport.start();
    await transport.send({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "limited" } });
    await waitFor(() => messages.length === 1);
    expect(messages[0]).toMatchObject({
      id: 9,
      error: { code: 429, message: "slow down", data: { retryAfterMs: 250 } },
    });
    await transport.close();
  });

  it("atomically replaces persisted state while direct readers race a large write workload", async () => {
    const fixture = createMcpStdioFixture();
    fixtures.push(fixture);
    const transport = new StdioTransport({ command: fixture.command, args: fixture.args });
    const messages: JsonRpcMessage[] = [];
    const method = `state_stress_${"x".repeat(128 * 1024)}`;
    const writes = 48;
    transport.onMessage((message) => messages.push(message));
    await transport.start();

    try {
      await Promise.all(
        Array.from({ length: writes }, (_value, index) =>
          transport.send({ jsonrpc: "2.0", id: index, method }),
        ),
      );
      const deadline = Date.now() + 10_000;
      let reads = 0;
      while (messages.length < writes) {
        fixture.state();
        reads += 1;
        if (Date.now() >= deadline) throw new Error("fixture stress response timeout");
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      expect(reads).toBeGreaterThan(0);
      expect(fixture.state().methods[method]).toBe(writes);
    } finally {
      await transport.close();
    }
  }, 15_000);

  it("persists launch state while the client restarts a crashed stub", async () => {
    const fixture = createMcpStdioFixture({
      tools: [{ name: "survives_restart" }],
      exitAfterRequests: { count: 3, launches: 1, delayMs: 20 },
    });
    fixtures.push(fixture);
    const connection = new McpConnection(fixtureConfig(fixture, 3));
    const states: string[] = [];
    connection.on("stateChange", (_from: string, to: string) => states.push(to));

    await connection.connect();
    await waitFor(() => fixture.state().launches >= 2 && connection.currentState === "READY", 5_000);

    expect(states).toContain("RECONNECTING");
    expect(fixture.state()).toMatchObject({ launches: 2 });
    expect(fixture.state().methods.initialize).toBeGreaterThanOrEqual(2);
    await connection.close();
  }, 10_000);
});
