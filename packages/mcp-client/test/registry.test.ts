import { describe, expect, it } from "vitest";
import { ToolRegistry } from "../src/registry";
import type { McpServerConfig, McpToolInfo } from "../src/types";

const stdio: McpServerConfig = { id: "s", enabled: true, transport: "stdio", command: "npx" };
const tool = (name: string, inputSchema: unknown = { type: "object" }): McpToolInfo => ({
  name,
  inputSchema,
});

describe("ToolRegistry（S5）", () => {
  it("命名空间拼装 + 跨 namespace 同名共存 + 同 namespace 冲突", () => {
    const reg = new ToolRegistry();
    reg.registerServer("jira-prod", { ...stdio, namespace: "jira", status: "active" }, [
      tool("get_issue"),
    ]);
    reg.registerServer("gw", { ...stdio, namespace: "gw", status: "active" }, [tool("get_issue")]);
    const conflict = reg.registerServer(
      "jira-prod2",
      { ...stdio, namespace: "jira", status: "active" },
      [tool("get_issue")],
    );
    expect(conflict.conflicts.length).toBe(1);
    expect(reg.find("jira.get_issue")?.serverId).toBe("jira-prod");
    expect(reg.find("gw.get_issue")?.serverId).toBe("gw");
  });

  it("inspect 可由用户显式启用，但策略 hard deny 不能被覆盖", () => {
    const reg = new ToolRegistry();
    reg.registerServer("a", { ...stdio, status: "inspect" }, [tool("t1")]);
    expect(reg.find("a.t1")?.enabled).toBe(false);
    reg.setToolEnabled("a.t1", true);
    expect(reg.find("a.t1")?.enabled).toBe(true);

    reg.registerServer(
      "b",
      { ...stdio, status: "active", toolPolicy: { mode: "allow", list: ["t2"] } },
      [tool("t1"), tool("t2")],
    );
    expect(reg.find("b.t1")?.enabled).toBe(false);
    reg.setToolEnabled("b.t1", true);
    expect(reg.find("b.t1")?.enabled).toBe(false);
    expect(reg.find("b.t2")?.enabled).toBe(true);
  });

  it("缺失、非 object、ref、正则与超深 Schema 均超出安全子集并 fail-closed", () => {
    const reg = new ToolRegistry();
    const deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let i = 0; i < 40; i += 1) {
      const next: Record<string, unknown> = {};
      cursor.properties = next;
      cursor = next;
    }
    const result = reg.registerServer("bad", { ...stdio, status: "active" }, [
      { name: "missing" },
      tool("array", []),
      tool("remote", { $ref: "https://evil.invalid/schema.json" }),
      tool("recursive", { $ref: "#" }),
      tool("catastrophic", {
        type: "object",
        properties: { value: { type: "string", pattern: "(a+)+$" } },
      }),
      tool("pattern-properties", {
        type: "object",
        patternProperties: { "(a+)+$": { type: "string" } },
      }),
      tool("deep", deep),
    ]);
    expect(result.invalidSchemas).toHaveLength(7);
    for (const name of [
      "missing",
      "array",
      "remote",
      "recursive",
      "catastrophic",
      "pattern-properties",
      "deep",
    ]) {
      reg.setToolEnabled(`bad.${name}`, true);
      const entry = reg.find(`bad.${name}`)!;
      expect(entry.schemaValid).toBe(false);
      expect(entry.enabled).toBe(false);
      expect(reg.validateArgs(entry, {}).valid).toBe(false);
    }
  });

  it("参数 Schema 仅注册时编译并在每次调用前拒绝越界参数", () => {
    const reg = new ToolRegistry();
    reg.registerServer("c", { ...stdio, status: "active" }, [
      tool("search", {
        type: "object",
        properties: { q: { type: "string" } },
        required: ["q"],
        additionalProperties: false,
      }),
    ]);
    const entry = reg.find("c.search")!;
    expect(reg.validateArgs(entry, {}).valid).toBe(false);
    expect(reg.validateArgs(entry, { q: "x" }).valid).toBe(true);
    expect(reg.validateArgs(entry, { q: "x", unexpected: true }).valid).toBe(false);
  });

  it("requiresApproval 与 quota 只来自本地 server 配置，不读取 server tool 元数据", () => {
    const reg = new ToolRegistry();
    reg.registerServer(
      "secure",
      {
        ...stdio,
        status: "active",
        toolPolicy: { mode: "deny", list: [], requiresApproval: ["mutate"] },
        quota: { qps: 2, dailyLimit: 10, maxConcurrent: 1 },
      },
      [{ name: "mutate", inputSchema: { type: "object" }, requiresApproval: false } as McpToolInfo],
    );
    expect(reg.find("secure.mutate")).toMatchObject({
      requiresApproval: true,
      quota: { qps: 2, dailyLimit: 10, maxConcurrent: 1 },
    });
  });
});
