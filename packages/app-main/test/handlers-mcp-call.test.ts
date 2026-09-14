// MCP 工具试用 handler 测试（ADR-015：工具试用面板 callTool/messages）。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { McpConfigStore, McpManager } from "@jira/mcp-client";
import { createMcpHandlers } from "../src/handlers";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcptrial-"));
const store = new McpConfigStore(path.join(dir, "mcp-servers.json"));
const manager = new McpManager(store);
const h = createMcpHandlers({ store, manager });

describe("MCP 工具试用 handlers（ADR-015）", () => {
  it("参数校验：缺 serverId/tool 抛类型错误", async () => {
    await expect(h.callTool({})).rejects.toThrow();
    await expect(h.callTool({ serverId: "s1" })).rejects.toThrow();
  });

  it("非法 JSON 参数被拒绝", async () => {
    await expect(h.callTool({ serverId: "s1", tool: "t", args: "not-json{" })).rejects.toThrow(
      /JSON/,
    );
  });

  it("服务器不存在时返回错误而不抛（路由语义）", async () => {
    const res = await h.callTool({ serverId: "nope", tool: "x.t", args: "{}" });
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });

  it("messages() 返回最近调用（新→旧）", () => {
    const msgs = h.messages();
    expect(Array.isArray(msgs)).toBe(true);
    // 调用过 nope 后有记录（即使失败）
    expect(msgs.some((m) => m.tool === "x.t")).toBe(true);
  });
});
