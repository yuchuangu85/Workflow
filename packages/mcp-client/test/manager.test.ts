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

  it("服务器失败时在列表中保留具体错误原因", async () => {
    const failedFile = path.join(dir, "mcp-failed.json");
    fs.writeFileSync(
      failedFile,
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "broken",
            enabled: true,
            transport: "stdio",
            command: process.execPath,
            args: ["-e", "console.error('配置目录不可访问'); process.exit(1)"],
            retry: { max: 0 },
            timeout: { requestMs: 500 },
          },
        ],
      }),
    );
    const manager = new McpManager(new McpConfigStore(failedFile));
    manager.sync();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("未收到 FAILED 状态")), 2_000);
      manager.on("serverStateChanged", (event: { id: string; to: string }) => {
        if (event.id === "broken" && event.to === "FAILED") {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    const status = manager.listServers().find((server) => server.id === "broken");
    expect(status?.lastError).toContain("配置目录不可访问");
    await manager.closeAll();
  });

  it("FAILED 服务器可手动重连并恢复 READY", async () => {
    const reconnectFile = path.join(dir, "mcp-manual-reconnect.json");
    const attemptsFile = path.join(dir, "manual-reconnect-attempts.txt");
    fs.writeFileSync(attemptsFile, "0");
    const failOnceScript = `
const fileSystem = require("fs");
const manualCountFile = process.env.MANUAL_RECONNECT_COUNT_FILE;
const count = Number(fileSystem.readFileSync(manualCountFile, "utf8")) + 1;
fileSystem.writeFileSync(manualCountFile, String(count));
if (count === 1) {
  console.error("首次连接失败");
  process.exit(1);
}
${STDIO_MOCK_SCRIPT}
`;
    fs.writeFileSync(
      reconnectFile,
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "recoverable",
            enabled: true,
            transport: "stdio",
            command: process.execPath,
            args: ["-e", failOnceScript],
            env: { MANUAL_RECONNECT_COUNT_FILE: attemptsFile },
            retry: { max: 0 },
            timeout: { requestMs: 1_000 },
          },
        ],
      }),
    );
    const manager = new McpManager(new McpConfigStore(reconnectFile));
    manager.sync();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("未收到 FAILED 状态")), 2_000);
      manager.on("serverStateChanged", (event: { id: string; to: string }) => {
        if (event.id === "recoverable" && event.to === "FAILED") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    await expect(manager.reconnect("recoverable")).resolves.toMatchObject({
      id: "recoverable",
      state: "READY",
    });
    expect(manager.listServers().find((server) => server.id === "recoverable")?.state).toBe(
      "READY",
    );
    await expect(manager.reconnect("recoverable")).rejects.toThrow(/FAILED/);
    await manager.closeAll();
  });
});

// —— 工具试用消息流（ADR-015 评估结论落地：自研试用面板）——
describe("McpManager 消息流（工具试用）", () => {
  it("call 记录请求/响应（脱敏）并经 messages() 返回", async () => {
    fs.writeFileSync(
      userFile,
      JSON.stringify({
        version: 1,
        servers: [
          {
            id: "mock2",
            enabled: true,
            transport: "stdio",
            command: process.execPath,
            args: ["-e", STDIO_MOCK_SCRIPT],
            namespace: "jira",
            status: "active",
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
        if (e.id === "mock2" && e.to === "READY") {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    const result = await manager.call({
      serverId: "mock2",
      tool: "get_issue",
      args: { key: "MX-1" },
    });
    expect(result.ok).toBe(true);
    const msgs = manager.messages();
    expect(msgs.length).toBeGreaterThanOrEqual(1);
    // 消息流新→旧：最新一条为本次调用。
    const last = msgs[0];
    expect(last.tool).toBe("get_issue");
    expect(last.serverId).toBe("mock2");
    expect(last.request).toEqual({ key: "MX-1" });
    expect((last.response as { ok: boolean }).ok).toBe(true);
    expect(typeof last.latencyMs).toBe("number");
  });

  it("附加字段敏感值在消息流中脱敏", async () => {
    // 直接构造 manager 并注入带敏感参数消息（脱敏已验证于 shared-telemetry，此处校验集成）。
    const store = new McpConfigStore(path.join(dir, "mcp-servers2.json"));
    const manager = new McpManager(store);
    // 通过一次假的 call 触发记录（使用 registry 空 → 失败也记录）
    await manager.call({ tool: "x.none", args: { apiKey: "sk-abcdef1234567890" } });
    const msgs = manager.messages();
    expect(msgs.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(msgs[0].request)).not.toContain("sk-abcdef");
  });
});
