import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { McpConfigStore } from "../src/config-store";
import { McpManager } from "../src/manager";
import type { RestProvider } from "../src/router";
import { STDIO_MOCK_SCRIPT } from "./fixtures";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mgr-"));
const userFile = path.join(dir, "mcp-servers.json");

describe("McpManager（S5 Bridge 面）", () => {
  it("异构服务器并存、状态可见、统一 call", async () => {
    fs.writeFileSync(
      userFile,
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "mock",
            enabled: true,
            transport: "stdio",
            command: process.execPath,
            args: ["-e", STDIO_MOCK_SCRIPT],
            namespace: "jira",
            status: "active",
            retry: { max: 2, backoffMs: 100 },
          },
        ],
      }),
    );
    const store = new McpConfigStore(userFile);
    const manager = new McpManager(store);
    manager.sync();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("连接超时")), 5000);
      manager.on("serverStateChanged", (e: { id: string; to: string }) => {
        if (e.id === "mock" && e.to === "READY") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const status = manager.listServers();
    expect(status.find((s) => s.id === "mock")?.state).toBe("READY");
    expect(
      manager.listTools({ enabledOnly: true }).some((t) => t.qualifiedName === "jira.get_issue"),
    ).toBe(true);
    const r = await manager.call({ tool: "get_issue", args: {} });
    expect(r.ok).toBe(true);
    expect(r.serverId).toBe("mock");

    // 同 id 修改需要重建连接，并清理旧命名空间中的工具。
    store.upsertServer({
      id: "mock",
      enabled: true,
      transport: "stdio",
      command: process.execPath,
      args: ["-e", STDIO_MOCK_SCRIPT],
      namespace: "updated",
      status: "active",
      retry: { max: 2, backoffMs: 100 },
    });
    const reconnected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("重连超时")), 5000);
      manager.on("serverStateChanged", (event: { id: string; to: string }) => {
        if (event.id === "mock" && event.to === "READY") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    manager.sync();
    await reconnected;
    expect(manager.listTools().some((tool) => tool.qualifiedName === "jira.get_issue")).toBe(false);
    expect(manager.listTools().some((tool) => tool.qualifiedName === "updated.get_issue")).toBe(
      true,
    );

    // 禁用配置保留在列表中，但不维持连接。
    store.upsertServer({
      id: "disabled",
      enabled: false,
      transport: "stdio",
      command: "unused",
    });
    manager.sync();
    expect(manager.listServers().find((server) => server.id === "disabled")?.state).toBe(
      "DISABLED",
    );

    // 注册 REST 兜底 provider（能力链在配置 routing.capabilities 时生效）。
    const restStub: RestProvider = {
      id: "jira-rest",
      has: (t) => t === "jira.search",
      call: async () => [{ key: "MX-1" }],
    };
    manager.registerRestProvider(restStub, [{ name: "jira.search", description: "REST 兜底" }]);
    expect(manager.listTools().some((t) => t.source === "rest")).toBe(true);
    await manager.closeAll();
  }, 15000);
});
