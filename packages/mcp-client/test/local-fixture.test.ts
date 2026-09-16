import { afterEach, describe, expect, it } from "vitest";
import { createMcpStdioFixture, type McpStdioFixture } from "../../../test-fixtures/mcp";
import { McpConnection } from "../src/connection";
import { StdioTransport } from "../src/transport/stdio";
import type { JsonRpcMessage, McpServerConfig } from "../src/types";

type Cleanup = () => void | Promise<void>;

const cleanup: Cleanup[] = [];

async function settleCleanup(disposers: Cleanup[]): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const dispose of disposers.splice(0).reverse()) {
    try {
      await dispose();
    } catch (error) {
      errors.push(error);
    }
  }
  return errors;
}

function surfaceCleanupErrors(
  errors: unknown[],
  testFailed: boolean,
  report: (error: AggregateError) => void = (error) => console.error(error),
): void {
  if (errors.length === 0) return;
  const aggregate = new AggregateError(errors, "local MCP fixture cleanup failed");
  if (testFailed) {
    report(aggregate);
    return;
  }
  throw aggregate;
}

function trackFixture(fixture: McpStdioFixture): McpStdioFixture {
  cleanup.push(() => fixture.cleanup());
  return fixture;
}

function trackResource<T>(resource: T, dispose: (resource: T) => void | Promise<void>): T {
  cleanup.push(() => dispose(resource));
  return resource;
}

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

afterEach(async ({ task }) => {
  const errors = await settleCleanup(cleanup);
  surfaceCleanupErrors(errors, task.result?.state === "fail");
});

describe("local MCP fixture", () => {
  it("settles every cleanup attempt without replacing an existing test failure", async () => {
    const calls: string[] = [];
    const disposers: Cleanup[] = [
      () => calls.push("first"),
      () => {
        calls.push("failing");
        throw new Error("injected cleanup failure");
      },
      async () => {
        calls.push("last");
      },
    ];

    const errors = await settleCleanup(disposers);

    expect(calls).toEqual(["last", "failing", "first"]);
    expect(errors).toEqual([expect.objectContaining({ message: "injected cleanup failure" })]);
    const reported: AggregateError[] = [];
    expect(() => surfaceCleanupErrors(errors, true, (error) => reported.push(error))).not.toThrow();
    expect(reported).toHaveLength(1);
    expect(() => surfaceCleanupErrors(errors, false)).toThrow("local MCP fixture cleanup failed");
  });

  it("serves a configurable protocol and tool catalog", async () => {
    const fixture = trackFixture(
      createMcpStdioFixture({
        protocolVersion: "2025-11-25",
        tools: [{ name: "fixture_search", description: "deterministic fixture tool" }],
      }),
    );
    const connection = trackResource(new McpConnection(fixtureConfig(fixture)), (resource) =>
      resource.close(),
    );

    await connection.connect();

    expect(connection.initialized?.protocolVersion).toBe("2025-11-25");
    expect(connection.toolList).toEqual([
      expect.objectContaining({
        name: "fixture_search",
        description: "deterministic fixture tool",
      }),
    ]);
    expect(fixture.state().methods).toMatchObject({ initialize: 1, "tools/list": 1 });
  });

  it("can emit malformed and partial protocol responses", async () => {
    const malformedFixture = trackFixture(
      createMcpStdioFixture({ behaviors: { ping: { kind: "malformed" } } }),
    );
    const malformed = trackResource(
      new StdioTransport({ command: malformedFixture.command, args: malformedFixture.args }),
      (resource) => resource.close(),
    );
    const closed = new Promise<Error | undefined>((resolve) => malformed.onClose(resolve));
    await malformed.start();
    await malformed.send({ jsonrpc: "2.0", id: 1, method: "ping" });
    await expect(closed).resolves.toMatchObject({
      message: expect.stringContaining("无效 JSON-RPC"),
    });

    const partialFixture = trackFixture(
      createMcpStdioFixture({
        behaviors: { ping: { kind: "partial", splitAt: 8, delayMs: 20 } },
      }),
    );
    const partial = trackResource(
      new StdioTransport({ command: partialFixture.command, args: partialFixture.args }),
      (resource) => resource.close(),
    );
    const messages: JsonRpcMessage[] = [];
    partial.onMessage((message) => messages.push(message));
    await partial.start();
    await partial.send({ jsonrpc: "2.0", id: 2, method: "ping" });
    await waitFor(() => messages.length === 1);
    expect(messages[0]).toMatchObject({ id: 2, result: {} });
  });

  it("emits a configurable 429 JSON-RPC error", async () => {
    const fixture = trackFixture(
      createMcpStdioFixture({
        behaviors: {
          "tools/call": { kind: "rate-limit", retryAfterMs: 250, message: "slow down" },
        },
      }),
    );
    const transport = trackResource(
      new StdioTransport({ command: fixture.command, args: fixture.args }),
      (resource) => resource.close(),
    );
    const messages: JsonRpcMessage[] = [];
    transport.onMessage((message) => messages.push(message));
    await transport.start();
    await transport.send({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "limited" },
    });
    await waitFor(() => messages.length === 1);
    expect(messages[0]).toMatchObject({
      id: 9,
      error: { code: 429, message: "slow down", data: { retryAfterMs: 250 } },
    });
  });

  it("atomically replaces persisted state while direct readers race a large write workload", async () => {
    const fixture = trackFixture(createMcpStdioFixture());
    const transport = trackResource(
      new StdioTransport({ command: fixture.command, args: fixture.args }),
      (resource) => resource.close(),
    );
    const messages: JsonRpcMessage[] = [];
    const method = `state_stress_${"x".repeat(128 * 1024)}`;
    const writes = 48;
    transport.onMessage((message) => messages.push(message));
    await transport.start();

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
  }, 15_000);

  it("persists launch state while the client restarts a crashed stub", async () => {
    const fixture = trackFixture(
      createMcpStdioFixture({
        tools: [{ name: "survives_restart" }],
        exitAfterRequests: { count: 3, launches: 1, delayMs: 20 },
      }),
    );
    const connection = trackResource(new McpConnection(fixtureConfig(fixture, 3)), (resource) =>
      resource.close(),
    );
    const states: string[] = [];
    connection.on("stateChange", (_from: string, to: string) => states.push(to));

    await connection.connect();
    await waitFor(
      () => fixture.state().launches >= 2 && connection.currentState === "READY",
      5_000,
    );

    expect(states).toContain("RECONNECTING");
    expect(fixture.state()).toMatchObject({ launches: 2 });
    expect(fixture.state().methods.initialize).toBeGreaterThanOrEqual(2);
  }, 10_000);
});
