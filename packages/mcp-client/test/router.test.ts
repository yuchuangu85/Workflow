import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { McpConnection } from "../src/connection";
import { ToolRegistry } from "../src/registry";
import { CircuitBreaker, ToolRouter, type RestProvider, type RouterContext } from "../src/router";
import type { McpServerConfig } from "../src/types";
import { STDIO_MOCK_SCRIPT } from "./fixtures";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-router-"));
void dir;

const cfg = (id: string, extra: Partial<McpServerConfig> = {}): McpServerConfig => ({
  id,
  enabled: true,
  transport: "stdio",
  command: process.execPath,
  args: ["-e", STDIO_MOCK_SCRIPT],
  retry: { max: 1, backoffMs: 50 },
  ...extra,
});
const schema = {
  type: "object",
  properties: { q: { type: "string" } },
  additionalProperties: false,
};

describe("ToolRouter（S5/P1-05 security）", () => {
  let connA: McpConnection;
  let connB: McpConnection;

  beforeAll(async () => {
    connA = new McpConnection(cfg("a", { namespace: "jira", priority: 10 }));
    connB = new McpConnection(cfg("b", { namespace: "gw" }));
    await Promise.all([connA.connect(), connB.connect()]);
  });

  afterAll(async () => {
    await Promise.all([connA.close(), connB.close()]);
  });

  function ctx(
    overrides: Partial<RouterContext> = {},
  ): RouterContext & { priorities?: Map<string, number> } {
    const registry = new ToolRegistry();
    registry.registerServer("a", { ...cfg("a"), namespace: "jira", status: "active" }, [
      { name: "get_issue", inputSchema: schema },
    ]);
    registry.registerServer("b", { ...cfg("b"), namespace: "gw", status: "active" }, [
      { name: "get_issue", inputSchema: schema },
    ]);
    return {
      connections: new Map([
        ["a", connA],
        ["b", connB],
      ]),
      registry,
      restProviders: new Map(),
      capabilities: {},
      breakers: new Map(),
      priorities: new Map([
        ["a", 10],
        ["b", 100],
      ]),
      ...overrides,
    };
  }

  function addRest(
    c: RouterContext,
    provider: RestProvider,
    extra: Partial<McpServerConfig> = {},
  ): void {
    c.restProviders.set(provider.id, provider);
    c.registry.registerRest(provider.id, [{ name: "get_issue", inputSchema: schema }], undefined, {
      status: "active",
      toolPolicy: extra.toolPolicy,
      quota: extra.quota,
    });
  }

  it("裸名 priority 唯一最小直连；全限定直连；歧义 fail-closed 且不 fallback", async () => {
    const router = new ToolRouter();
    expect((await router.call(ctx(), { tool: "get_issue", args: {} })).serverId).toBe("a");
    expect(
      (await router.call(ctx(), { serverId: "b", tool: "get_issue", args: {} })).serverId,
    ).toBe("b");
    const restCall = vi.fn(async () => "rest");
    const c = ctx({
      priorities: new Map(),
      capabilities: { get_issue: { providers: ["rest:r"] } },
    });
    addRest(c, { id: "r", has: () => true, call: restCall });
    const ambiguous = await router.call(c, { tool: "get_issue" });
    expect(ambiguous.error?.code).toBe("E_AMBIGUOUS");
    expect(restCall).not.toHaveBeenCalled();
  });

  it("仅未派发的 MCP 不可用可降级 REST，且 REST 也经过 registry/schema gate", async () => {
    const restCall = vi.fn(async (tool, args) => ({ from: "rest", tool, args }));
    const c = ctx({ capabilities: { get_issue: { providers: ["mcp:a", "rest:jira-rest"] } } });
    addRest(c, { id: "jira-rest", has: (tool) => tool === "get_issue", call: restCall });
    c.connections.delete("a");
    const result = await new ToolRouter().call(c, { serverId: "a", tool: "get_issue", args: {} });
    expect(result.ok).toBe(true);
    expect(result.serverId).toBe("rest:jira-rest");
    expect(result.fallbackUsed).toEqual(["mcp:a", "rest:jira-rest"]);
    expect(restCall).toHaveBeenCalledTimes(1);
  });

  it("MCP 已派发后报错不执行 REST，避免未知副作用的重复执行", async () => {
    const badConn = new McpConnection(cfg("a", { env: { MOCK_TOOL_ERROR: "1" } }));
    await badConn.connect();
    const restCall = vi.fn(async () => "rest");
    const c = ctx({ capabilities: { get_issue: { providers: ["rest:r"] } } });
    c.connections.set("a", badConn);
    addRest(c, { id: "r", has: () => true, call: restCall });
    const result = await new ToolRouter().call(c, { serverId: "a", tool: "get_issue", args: {} });
    expect(result.error?.code).toBe("E_SERVER");
    expect(restCall).not.toHaveBeenCalled();
    await badConn.close();
  });

  it("无效参数和 requiresApproval 拒绝都不能被 fallback 绕过", async () => {
    const restCall = vi.fn(async () => "rest");
    const c = ctx({ capabilities: { get_issue: { providers: ["rest:r"] } } });
    c.registry.unregisterServer("a");
    c.registry.registerServer(
      "a",
      {
        ...cfg("a"),
        status: "active",
        toolPolicy: { mode: "deny", list: [], requiresApproval: ["get_issue"] },
      },
      [{ name: "get_issue", inputSchema: schema }],
    );
    addRest(c, { id: "r", has: () => true, call: restCall });

    const invalid = await new ToolRouter().call(c, {
      serverId: "a",
      tool: "get_issue",
      args: { unexpected: true },
    });
    expect(invalid.error?.code).toBe("E_VALIDATION");
    const noApproval = await new ToolRouter().call(c, {
      serverId: "a",
      tool: "get_issue",
      args: {},
    });
    expect(noApproval.error?.code).toBe("E_APPROVAL_REQUIRED");
    expect(restCall).not.toHaveBeenCalled();
  });

  it("approvalId 传给 host gate，拒绝 fail-closed，允许后才派发", async () => {
    const c = ctx();
    c.registry.unregisterServer("a");
    c.registry.registerServer(
      "a",
      {
        ...cfg("a"),
        status: "active",
        toolPolicy: { mode: "deny", list: [], requiresApproval: ["get_issue"] },
      },
      [{ name: "get_issue", inputSchema: schema }],
    );
    const authorize = vi.fn(async () => true);
    c.authorizeToolCall = authorize;
    const result = await new ToolRouter().call(c, {
      serverId: "a",
      tool: "get_issue",
      args: { q: "P1" },
      approvalId: "approval-1",
    });
    expect(result.ok).toBe(true);
    expect(authorize).toHaveBeenCalledWith({
      serverId: "a",
      tool: "get_issue",
      args: { q: "P1" },
      approvalId: "approval-1",
    });
  });

  it("显式 dailyLimit 无 durable store 时拒绝；store 原子拒绝时不派发", async () => {
    const c = ctx();
    c.registry.unregisterServer("a");
    c.registry.registerServer("a", { ...cfg("a"), status: "active", quota: { dailyLimit: 1 } }, [
      { name: "get_issue", inputSchema: schema },
    ]);
    const router = new ToolRouter();
    expect((await router.call(c, { serverId: "a", tool: "get_issue", args: {} })).error?.code).toBe(
      "E_QUOTA_STORE",
    );
    c.quotaStore = { consumeDaily: vi.fn(async () => ({ allowed: false, used: 1 })) };
    expect((await router.call(c, { serverId: "a", tool: "get_issue", args: {} })).error?.code).toBe(
      "E_QUOTA",
    );
    c.quotaStore = { consumeDaily: vi.fn(async () => ({ allowed: true, used: 1 })) };
    expect((await router.call(c, { serverId: "a", tool: "get_issue", args: {} })).ok).toBe(true);
  });

  it("maxConcurrent 对同一 server 的 MCP 调用统一 FIFO 排队并在完成后释放", async () => {
    const releases: Array<() => void> = [];
    const callTool = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          releases.push(() => resolve("ok"));
        }),
    );
    const fakeConn = { currentState: "READY", callTool } as unknown as McpConnection;
    const c = ctx({ connections: new Map([["a", fakeConn]]) });
    c.registry.unregisterServer("a");
    c.registry.unregisterServer("b");
    c.registry.registerServer(
      "a",
      { ...cfg("a"), status: "active", quota: { qps: 10, maxConcurrent: 1 } },
      [{ name: "get_issue", inputSchema: schema }],
    );
    const router = new ToolRouter();
    const first = router.call(c, { serverId: "a", tool: "get_issue", args: {} });
    const second = router.call(c, { serverId: "a", tool: "get_issue", args: {} });
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledTimes(1));
    releases.shift()!();
    expect((await first).ok).toBe(true);
    await vi.waitFor(() => expect(callTool).toHaveBeenCalledTimes(2));
    releases.shift()!();
    expect((await second).ok).toBe(true);
  });

  it("审批等待期间 policy 重新注册和 endpoint 替换使旧调用失效且不 fallback", async () => {
    let finishApproval!: (allowed: boolean) => void;
    const approvalPending = new Promise<boolean>((resolve) => {
      finishApproval = resolve;
    });
    const authorizeToolCall = vi.fn(() => approvalPending);
    const oldCall = vi.fn(async () => "old");
    const newCall = vi.fn(async () => "new");
    const oldConn = { currentState: "READY", callTool: oldCall } as unknown as McpConnection;
    const newConn = { currentState: "READY", callTool: newCall } as unknown as McpConnection;
    const restCall = vi.fn(async () => "rest");
    const c = ctx({
      connections: new Map([["a", oldConn]]),
      authorizeToolCall,
      capabilities: { get_issue: { providers: ["rest:r"] } },
    });
    c.registry.unregisterServer("a");
    c.registry.unregisterServer("b");
    c.registry.registerServer(
      "a",
      {
        ...cfg("a"),
        status: "active",
        toolPolicy: { mode: "deny", list: [], requiresApproval: ["get_issue"] },
      },
      [{ name: "get_issue", inputSchema: schema }],
    );
    addRest(c, { id: "r", has: () => true, call: restCall });

    const pending = new ToolRouter().call(c, {
      serverId: "a",
      tool: "get_issue",
      args: { q: "P1" },
      approvalId: "approval-old-registration",
    });
    await vi.waitFor(() => expect(authorizeToolCall).toHaveBeenCalledTimes(1));
    c.registry.registerServer(
      "a",
      {
        ...cfg("a"),
        status: "active",
        toolPolicy: { mode: "deny", list: ["get_issue"] },
      },
      [{ name: "get_issue", inputSchema: schema }],
    );
    c.connections.set("a", newConn);
    finishApproval(true);

    const result = await pending;
    expect(result.error?.code).toBe("E_PERMISSION");
    expect(oldCall).not.toHaveBeenCalled();
    expect(newCall).not.toHaveBeenCalled();
    expect(restCall).not.toHaveBeenCalled();
  });

  it("审批等待期间 setToolEnabled(false) 立即撤销旧调用且不派发", async () => {
    let finishApproval!: (allowed: boolean) => void;
    const approvalPending = new Promise<boolean>((resolve) => {
      finishApproval = resolve;
    });
    const authorizeToolCall = vi.fn(() => approvalPending);
    const callTool = vi.fn(async () => "must-not-run");
    const connection = { currentState: "READY", callTool } as unknown as McpConnection;
    const c = ctx({ connections: new Map([["a", connection]]), authorizeToolCall });
    c.registry.unregisterServer("a");
    c.registry.unregisterServer("b");
    c.registry.registerServer(
      "a",
      {
        ...cfg("a"),
        status: "active",
        toolPolicy: { mode: "deny", list: [], requiresApproval: ["get_issue"] },
      },
      [{ name: "get_issue", inputSchema: schema }],
    );

    const pending = new ToolRouter().call(c, {
      serverId: "a",
      tool: "get_issue",
      args: {},
    });
    await vi.waitFor(() => expect(authorizeToolCall).toHaveBeenCalledTimes(1));
    c.registry.setToolEnabled("a.get_issue", false);
    finishApproval(true);

    const result = await pending;
    expect(result.error?.code).toBe("E_PERMISSION");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("等待并发槽的调用不提前消费 durable daily quota，获准后仍受 QPS 限制", async () => {
    let finishDaily!: (value: { allowed: boolean; used: number }) => void;
    const dailyPending = new Promise<{ allowed: boolean; used: number }>((resolve) => {
      finishDaily = resolve;
    });
    const consumeDaily = vi.fn(() => dailyPending);
    const callTool = vi.fn(async () => "ok");
    const fakeConn = { currentState: "READY", callTool } as unknown as McpConnection;
    const c = ctx({
      connections: new Map([["a", fakeConn]]),
      quotaStore: { consumeDaily },
    });
    c.registry.unregisterServer("a");
    c.registry.unregisterServer("b");
    c.registry.registerServer(
      "a",
      {
        ...cfg("a"),
        status: "active",
        quota: { qps: 1, dailyLimit: 10, maxConcurrent: 1 },
      },
      [{ name: "get_issue", inputSchema: schema }],
    );
    const router = new ToolRouter();
    const first = router.call(c, { serverId: "a", tool: "get_issue", args: {} });
    await vi.waitFor(() => expect(consumeDaily).toHaveBeenCalledTimes(1));
    const racing = router.call(c, { serverId: "a", tool: "get_issue", args: {} });
    expect(consumeDaily).toHaveBeenCalledTimes(1);
    expect(callTool).not.toHaveBeenCalled();
    finishDaily({ allowed: true, used: 1 });
    expect((await first).ok).toBe(true);
    expect((await racing).error?.code).toBe("E_QUOTA");
    expect(consumeDaily).toHaveBeenCalledTimes(1);
  });

  it("caller 在审批等待中修改原 args 不影响 Gate payload 或最终 dispatch snapshot", async () => {
    let finishApproval!: (allowed: boolean) => void;
    const approvalPending = new Promise<boolean>((resolve) => {
      finishApproval = resolve;
    });
    let approvedArgs: unknown;
    const authorizeToolCall = vi.fn(async (request: { args: unknown }) => {
      approvedArgs = request.args;
      return approvalPending;
    });
    const callTool = vi.fn(async () => "ok");
    const fakeConn = { currentState: "READY", callTool } as unknown as McpConnection;
    const c = ctx({ connections: new Map([["a", fakeConn]]), authorizeToolCall });
    c.registry.unregisterServer("a");
    c.registry.unregisterServer("b");
    c.registry.registerServer(
      "a",
      {
        ...cfg("a"),
        status: "active",
        toolPolicy: { mode: "deny", list: [], requiresApproval: ["get_issue"] },
      },
      [{ name: "get_issue", inputSchema: schema }],
    );
    const callerArgs: { q: string; injected?: string } = { q: "before" };
    const resultPending = new ToolRouter().call(c, {
      serverId: "a",
      tool: "get_issue",
      args: callerArgs,
      approvalId: "native-confirmation",
    });
    await vi.waitFor(() => expect(authorizeToolCall).toHaveBeenCalledTimes(1));
    callerArgs.q = "after";
    callerArgs.injected = "late mutation";
    finishApproval(true);
    expect((await resultPending).ok).toBe(true);
    expect(approvedArgs).toEqual({ q: "before" });
    expect(Object.isFrozen(approvedArgs)).toBe(true);
    expect(callTool).toHaveBeenCalledWith("get_issue", approvedArgs);
    expect(callTool.mock.calls[0]?.[1]).toEqual({ q: "before" });
  });

  it("HALF_OPEN 探针等待期间 endpoint 替换时拒绝旧调用", async () => {
    const breaker = new CircuitBreaker(1, 0);
    breaker.recordFailure();
    let finishProbe!: (healthy: boolean) => void;
    const probe = new Promise<boolean>((resolve) => {
      finishProbe = resolve;
    });
    const oldCall = vi.fn(async () => "old");
    const newCall = vi.fn(async () => "new");
    const oldConn = { currentState: "READY", callTool: oldCall } as unknown as McpConnection;
    const newConn = { currentState: "READY", callTool: newCall } as unknown as McpConnection;
    const c = ctx({
      connections: new Map([["a", oldConn]]),
      breakers: new Map([["a", breaker]]),
      probeServer: vi.fn(() => probe),
    });
    c.registry.unregisterServer("b");
    const pending = new ToolRouter().call(c, { serverId: "a", tool: "get_issue", args: {} });
    await vi.waitFor(() => expect(breaker.currentState).toBe("HALF_OPEN"));
    c.connections.set("a", newConn);
    finishProbe(true);
    const result = await pending;
    expect(result.error?.code).toBe("E_PERMISSION");
    expect(oldCall).not.toHaveBeenCalled();
    expect(newCall).not.toHaveBeenCalled();
  });

  it("HALF_OPEN 只允许一个受控健康探针，其他并发调用立即拒绝", async () => {
    const breaker = new CircuitBreaker(1, 0);
    breaker.recordFailure();
    let finishProbe!: (healthy: boolean) => void;
    const probe = new Promise<boolean>((resolve) => {
      finishProbe = resolve;
    });
    const c = ctx({
      breakers: new Map([["a", breaker]]),
      probeServer: vi.fn(() => probe),
    });
    const router = new ToolRouter();
    const first = router.call(c, { serverId: "a", tool: "get_issue", args: {} });
    await vi.waitFor(() => expect(breaker.currentState).toBe("HALF_OPEN"));
    const second = await router.call(c, { serverId: "a", tool: "get_issue", args: {} });
    expect(second.error?.code).toBe("E_CIRCUIT_OPEN");
    finishProbe(true);
    expect((await first).ok).toBe(true);
    expect(breaker.currentState).toBe("CLOSED");
  });
});
