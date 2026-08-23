import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

describe("ToolRouter（S5）", () => {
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
      { name: "get_issue", inputSchema: { type: "object" } },
    ]);
    registry.registerServer("b", { ...cfg("b"), namespace: "gw", status: "active" }, [
      { name: "get_issue", inputSchema: { type: "object" } },
    ]);
    const connections = new Map<string, McpConnection>([
      ["a", connA],
      ["b", connB],
    ]);
    const breakers = new Map<string, CircuitBreaker>();
    return {
      connections,
      registry,
      restProviders: new Map(),
      capabilities: {},
      breakers,
      priorities: new Map([
        ["a", 10],
        ["b", 100],
      ]),
      ...overrides,
    };
  }

  it("裸名 priority 唯一最小直连；全限定直连；歧义报错", async () => {
    const router = new ToolRouter();
    const r1 = await router.call(ctx(), { tool: "get_issue", args: {} });
    expect(r1.ok).toBe(true);
    expect(r1.serverId).toBe("a");
    const r2 = await router.call(ctx(), { serverId: "b", tool: "get_issue", args: {} });
    expect(r2.ok).toBe(true);
    expect(r2.serverId).toBe("b");
    const ambiguous = await router.call(ctx({ priorities: new Map() }), { tool: "get_issue" });
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.error?.code).toBe("E_VALIDATION");
  });

  it("MCP 失败自动降级 REST（fallbackUsed 记录链路）", async () => {
    const restStub: RestProvider = {
      id: "jira-rest",
      has: (t) => t === "get_issue",
      call: async (tool, args) => ({ from: "rest", tool, args }),
    };
    const c = ctx({
      capabilities: { get_issue: { providers: ["mcp:a", "rest:jira-rest"] } },
      restProviders: new Map([["jira-rest", restStub]]),
    });
    // 让 a 的 tools/call 失败：用错误态连接。
    const badCfg = cfg("a", { namespace: "jira", priority: 10, env: { MOCK_TOOL_ERROR: "1" } });
    const badConn = new McpConnection(badCfg);
    await badConn.connect();
    c.connections.set("a", badConn);
    const router = new ToolRouter();
    const r = await router.call(c, { tool: "get_issue", args: {} });
    expect(r.ok).toBe(true);
    expect(r.serverId).toBe("rest:jira-rest");
    expect(r.fallbackUsed).toContain("rest:jira-rest");
    await badConn.close();
  });

  it("熔断：连续失败达到阈值 OPEN", async () => {
    const breaker = new CircuitBreaker(3, 30000);
    for (let i = 0; i < 3; i += 1) breaker.recordFailure();
    expect(breaker.currentState).toBe("OPEN");
    expect(breaker.allow()).toBe(false);
  });
});
