import { describe, expect, it } from "vitest";
import { ToolRegistry } from "../src/registry";
import type { McpServerConfig } from "../src/types";

const stdio: McpServerConfig = { id: "s", enabled: true, transport: "stdio", command: "npx" };

describe("ToolRegistry（S5）", () => {
  it("命名空间拼装 + 跨 namespace 同名共存 + 同 namespace 冲突", () => {
    const reg = new ToolRegistry();
    reg.registerServer("jira-prod", { ...stdio, namespace: "jira", status: "active" }, [
      { name: "get_issue" },
    ]);
    reg.registerServer("gw", { ...stdio, namespace: "gw", status: "active" }, [
      { name: "get_issue" },
    ]);
    const conflict = reg.registerServer(
      "jira-prod2",
      { ...stdio, namespace: "jira", status: "active" },
      [{ name: "get_issue" }],
    );
    expect(conflict.conflicts.length).toBe(1);
    expect(reg.find("jira.get_issue")?.serverId).toBe("jira-prod");
    expect(reg.find("gw.get_issue")?.serverId).toBe("gw");
  });

  it("inspect 默认禁用 + toolPolicy allow 过滤 + 工具级开关", () => {
    const reg = new ToolRegistry();
    reg.registerServer("a", { ...stdio, status: "inspect" }, [{ name: "t1" }]);
    expect(reg.find("a.t1")?.enabled).toBe(false);
    reg.registerServer(
      "b",
      { ...stdio, status: "active", toolPolicy: { mode: "allow", list: ["t2"] } },
      [{ name: "t1" }, { name: "t2" }],
    );
    expect(reg.find("b.t1")?.enabled).toBe(false);
    expect(reg.find("b.t2")?.enabled).toBe(true);
    reg.setToolEnabled("b.t2", false);
    expect(reg.find("b.t2")?.enabled).toBe(false);
  });

  it("参数 Schema 校验拒绝越界参数", () => {
    const reg = new ToolRegistry();
    reg.registerServer("c", { ...stdio, status: "active" }, [
      {
        name: "search",
        inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      },
    ]);
    const entry = reg.find("c.search")!;
    expect(reg.validateArgs(entry, {}).valid).toBe(false);
    expect(reg.validateArgs(entry, { q: "x" }).valid).toBe(true);
  });
});
