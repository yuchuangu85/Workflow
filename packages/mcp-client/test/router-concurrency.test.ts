import { describe, expect, it, vi } from "vitest";
import type { McpConnection } from "../src/connection";
import { ToolRegistry } from "../src/registry";
import { ToolRouter, type RouterContext } from "../src/router";
import type { McpServerConfig } from "../src/types";

const schema = { type: "object", additionalProperties: false };
const config: McpServerConfig = {
  id: "shared-server",
  enabled: true,
  transport: "stdio",
  command: process.execPath,
  status: "active",
  quota: { qps: 100, dailyLimit: 100, maxConcurrent: 1 },
};

function context(callTool: (tool: string, args: unknown) => Promise<unknown>): RouterContext {
  const registry = new ToolRegistry();
  registry.registerServer(config.id, config, [{ name: "work", inputSchema: schema }]);
  return {
    connections: new Map([
      [config.id, { currentState: "READY", callTool } as unknown as McpConnection],
    ]),
    registry,
    restProviders: new Map(),
    capabilities: {},
    breakers: new Map(),
    quotaStore: { consumeDaily: vi.fn(async () => ({ allowed: true, used: 1 })) },
  };
}

describe("ToolRouter keyed dispatch semaphore", () => {
  it("is FIFO and shares the server cap across router instances", async () => {
    const releases: Array<(value: string) => void> = [];
    const starts: number[] = [];
    const callTool = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          starts.push(starts.length + 1);
          releases.push(resolve);
        }),
    );
    const ctx = context(callTool);
    const first = new ToolRouter().call(ctx, { serverId: config.id, tool: "work" });
    const second = new ToolRouter().call(ctx, { serverId: config.id, tool: "work" });
    const third = new ToolRouter().call(ctx, { serverId: config.id, tool: "work" });

    await vi.waitFor(() => expect(starts).toEqual([1]));
    releases.shift()!("first");
    await vi.waitFor(() => expect(starts).toEqual([1, 2]));
    releases.shift()!("second");
    await vi.waitFor(() => expect(starts).toEqual([1, 2, 3]));
    releases.shift()!("third");
    await expect(Promise.all([first, second, third])).resolves.toMatchObject([
      { ok: true, data: "first" },
      { ok: true, data: "second" },
      { ok: true, data: "third" },
    ]);
  });

  it("cancels a waiter without dispatch or quota consumption and cleans up after failure", async () => {
    let failFirst!: (error: unknown) => void;
    const callTool = vi
      .fn<(tool: string, args: unknown) => Promise<unknown>>()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            failFirst = reject;
          }),
      )
      .mockResolvedValueOnce("follower");
    const ctx = context(callTool);
    const consumeDaily = vi.mocked(ctx.quotaStore!.consumeDaily);
    const router = new ToolRouter();
    const first = router.call(ctx, { serverId: config.id, tool: "work" });
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledTimes(1));

    const controller = new AbortController();
    const cancelled = router.call(ctx, {
      serverId: config.id,
      tool: "work",
      signal: controller.signal,
    });
    const follower = router.call(ctx, { serverId: config.id, tool: "work" });
    controller.abort();
    await expect(cancelled).resolves.toMatchObject({ ok: false, error: { code: "E_ABORTED" } });
    expect(consumeDaily).toHaveBeenCalledTimes(1);

    failFirst(new Error("boom"));
    await expect(first).resolves.toMatchObject({ ok: false, error: { code: "E_SERVER" } });
    await expect(follower).resolves.toMatchObject({ ok: true, data: "follower" });
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(consumeDaily).toHaveBeenCalledTimes(2);
  });

  it("rechecks policy after waiting before consuming quota or dispatching", async () => {
    let finish!: (value: string) => void;
    const callTool = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const ctx = context(callTool);
    const consumeDaily = vi.mocked(ctx.quotaStore!.consumeDaily);
    const router = new ToolRouter();
    const first = router.call(ctx, { serverId: config.id, tool: "work" });
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledTimes(1));
    const waiting = router.call(ctx, { serverId: config.id, tool: "work" });
    ctx.registry.setToolEnabled("shared-server.work", false);
    finish("first");

    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(waiting).resolves.toMatchObject({ ok: false, error: { code: "E_PERMISSION" } });
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(consumeDaily).toHaveBeenCalledTimes(1);
  });
});
