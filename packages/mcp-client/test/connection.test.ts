import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { McpConnection, testConnection } from "../src/connection";
import type { Transport } from "../src/transport/transport";
import type { McpServerConfig } from "../src/types";
import { STDIO_MOCK_SCRIPT } from "./fixtures";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcp-"));
const countFile = path.join(dir, "launches.txt");

const stdioConfig: McpServerConfig = {
  id: "mock",
  enabled: true,
  transport: "stdio",
  command: process.execPath,
  args: ["-e", STDIO_MOCK_SCRIPT],
  env: { MOCK_COUNT_FILE: countFile },
  retry: { max: 3, backoffMs: 50 },
};

describe("MCPConnection（S4）", () => {
  it("stdio 连接：initialize + list_tools 到达 READY", async () => {
    const conn = new McpConnection(stdioConfig);
    const states: string[] = [];
    conn.on("stateChange", (_f: string, to: string) => states.push(to));
    await conn.connect();
    expect(conn.currentState).toBe("READY");
    expect(conn.initialized?.protocolVersion).toBe("2024-11-05");
    expect(conn.toolList.map((t) => t.name)).toContain("get_issue");
    expect(states).toContain("INITIALIZING");
    await conn.close();
  });

  it("testConnection 返回协议版本与工具清单", async () => {
    const result = await testConnection(stdioConfig);
    expect(result.protocolVersion).toBe("2024-11-05");
    expect(result.tools.map((t) => t.name)).toContain("get_issue");
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("子进程崩溃自动重启恢复 READY（重连 ≤ retry.max）", async () => {
    fs.writeFileSync(countFile, "0");
    const crashConfig: McpServerConfig = {
      ...stdioConfig,
      id: "crashy",
      args: ["-e", STDIO_MOCK_SCRIPT + "\nsetTimeout(() => process.exit(1), 100);"],
    };
    const conn = new McpConnection(crashConfig);
    const states: string[] = [];
    conn.on("stateChange", (_f: string, to: string) => states.push(to));
    await conn.connect();
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(states).toContain("RECONNECTING");
    expect(states.filter((s) => s === "READY").length).toBeGreaterThanOrEqual(1);
    const launches = Number(fs.readFileSync(countFile, "utf8"));
    expect(launches).toBeGreaterThanOrEqual(2);
    await conn.close();
  }, 15000);

  it("disabled 配置停留在 DISABLED", () => {
    const conn = new McpConnection({ ...stdioConfig, enabled: false });
    expect(conn.currentState).toBe("DISABLED");
  });

  it("异步发送失败立即终止请求并保留可展示的错误原因", async () => {
    const transport: Transport = {
      start: async () => undefined,
      send: async () => {
        throw new Error("TLS 连接被远端重置");
      },
      onMessage: () => undefined,
      onClose: () => undefined,
      close: async () => undefined,
    };
    const conn = new McpConnection(
      {
        id: "broken-http",
        enabled: true,
        transport: "http",
        url: "https://mcp.invalid",
        timeout: { requestMs: 5_000 },
      },
      () => transport,
    );
    const startedAt = Date.now();

    await expect(conn.connect()).rejects.toThrow("TLS 连接被远端重置");

    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(conn.currentState).toBe("FAILED");
    expect(conn.lastError).toBe("TLS 连接被远端重置");
  });
});
