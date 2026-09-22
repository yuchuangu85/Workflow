import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { McpConfigStore } from "../src/config-store";
import { McpManager } from "../src/manager";
import type { RestProvider } from "../src/router";
import { STDIO_MOCK_SCRIPT } from "./fixtures";
import { EventEmitter } from "events";
import type { McpConnection } from "../src/connection";
import type { McpServerConfig, McpToolInfo } from "../src/types";

const MANAGER_STDIO_MOCK_SCRIPT = STDIO_MOCK_SCRIPT.replace(
  'description: "mock 工具" }',
  'description: "mock 工具", inputSchema: { type: "object", additionalProperties: true } }',
);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mgr-"));
const userFile = path.join(dir, "mcp-servers.json");

describe("McpManager（S5 Bridge 面）", () => {
  it("test 在读取 vault token 前拒绝不安全 URL", async () => {
    const resolveSecret = vi.fn(async () => "must-not-be-read");
    const store = new McpConfigStore(path.join(dir, "unsafe-test.json"));
    const manager = new McpManager(store, { resolveSecret });
    await expect(
      manager.test({
        id: "unsafe-test",
        enabled: true,
        transport: "http",
        url: "http://evil.example.com/mcp",
        auth: "vault://token",
      }),
    ).rejects.toThrow("HTTPS");
    expect(resolveSecret).not.toHaveBeenCalled();
    await manager.closeAll();
  });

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
            args: ["-e", MANAGER_STDIO_MOCK_SCRIPT],
            namespace: "jira",
            status: "active",
            retry: { max: 2, backoffMs: 100 },
          },
        ],
      }),
    );
    const store = new McpConfigStore(userFile);
    const egress: Array<{ target: string; transport?: string; status: string; tool: string }> = [];
    const manager = new McpManager(store, { onEgress: (event) => egress.push(event) });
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
    expect(egress).toContainEqual(
      expect.objectContaining({
        target: `stdio:${path.basename(process.execPath)}`,
        transport: "stdio",
        status: "completed",
        tool: "get_issue",
      }),
    );

    // 同 id 修改需要重建连接，并清理旧命名空间中的工具。
    store.upsertServer({
      id: "mock",
      enabled: true,
      transport: "stdio",
      command: process.execPath,
      args: ["-e", MANAGER_STDIO_MOCK_SCRIPT],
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
    expect(status?.lastError).toContain("重连超限");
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
${MANAGER_STDIO_MOCK_SCRIPT}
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
            args: ["-e", MANAGER_STDIO_MOCK_SCRIPT],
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

class FakeConnection extends EventEmitter {
  currentState = "IDLE";
  readonly toolList: McpToolInfo[] = [
    { name: "tool", inputSchema: { type: "object", additionalProperties: true } },
  ];
  lastError: string | undefined;
  closeCalls = 0;
  pingCalls = 0;
  maxConcurrentPings = 0;
  private concurrentPings = 0;

  constructor(
    readonly config: McpServerConfig,
    private readonly events: string[],
    private readonly connectGate?: Promise<void>,
    private readonly closeGate?: Promise<void>,
    private readonly pingImpl: () => Promise<void> = async () => undefined,
  ) {
    super();
  }

  async connect(): Promise<void> {
    this.currentState = "CONNECTING";
    this.emit("stateChange", "IDLE", "CONNECTING");
    await this.connectGate;
    this.events.push(`connect:${this.config.id}:${this.config.namespace ?? ""}`);
    this.currentState = "READY";
    this.emit("stateChange", "CONNECTING", "READY");
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.events.push(`close-start:${this.config.id}:${this.config.namespace ?? ""}`);
    await this.closeGate;
    this.currentState = "DISABLED";
    this.events.push(`close-end:${this.config.id}:${this.config.namespace ?? ""}`);
  }

  async ping(): Promise<void> {
    this.pingCalls += 1;
    this.concurrentPings += 1;
    this.maxConcurrentPings = Math.max(this.maxConcurrentPings, this.concurrentPings);
    try {
      await this.pingImpl();
    } finally {
      this.concurrentPings -= 1;
    }
  }

  async refreshTools(): Promise<McpToolInfo[]> {
    return this.toolList;
  }

  async retry(): Promise<void> {
    await this.connect();
  }

  forceRestart(): void {
    this.currentState = "RECONNECTING";
  }

  async callTool(): Promise<unknown> {
    return "ok";
  }
}

function writeConfig(file: string, servers: McpServerConfig[]): void {
  fs.writeFileSync(file, JSON.stringify({ version: 1, servers }));
}

function fakeConfig(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: "runtime",
    enabled: true,
    transport: "http",
    url: "https://one.example/mcp",
    namespace: "one",
    status: "active",
    healthCheck: { enabled: true, intervalMs: 5_000 },
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("McpManager runtime lifecycle (P1-05)", () => {
  it("refreshes tool notifications and detaches stale tool listeners", async () => {
    const file = path.join(dir, "runtime-tools-changed.json");
    writeConfig(file, [fakeConfig()]);
    const created: FakeConnection[] = [];
    const manager = new McpManager(new McpConfigStore(file), {
      createConnection: (config) => {
        const conn = new FakeConnection(config, []);
        created.push(conn);
        return conn as unknown as McpConnection;
      },
    });
    await manager.sync();
    const first = created[0];
    first.toolList.splice(0, 1, { name: "new", inputSchema: { type: "object" } });
    first.emit("toolsChanged");
    expect(manager.listTools().map((tool) => tool.tool)).toEqual(["new"]);
    writeConfig(file, [fakeConfig({ namespace: "two" })]);
    await manager.sync();
    expect(first.listenerCount("toolsChanged")).toBe(0);
    first.emit("toolsChanged");
    expect(manager.listTools().map((tool) => tool.qualifiedName)).toEqual(["two.tool"]);
    await manager.closeAll();
    expect(created[1].listenerCount("toolsChanged")).toBe(0);
  });

  it("same-id effective transport/url/header/env/policy changes detach immediately and close before replacement", async () => {
    const file = path.join(dir, "runtime-diff.json");
    const events: string[] = [];
    const created: FakeConnection[] = [];
    const createConnection = (config: McpServerConfig): McpConnection => {
      const connection = new FakeConnection(config, events);
      created.push(connection);
      return connection as unknown as McpConnection;
    };
    const store = new McpConfigStore(file);
    writeConfig(file, [fakeConfig()]);
    const manager = new McpManager(store, { createConnection });
    await manager.sync();
    expect(manager.listTools({ enabledOnly: true })).toHaveLength(1);

    const revisions: McpServerConfig[] = [
      fakeConfig({ url: "https://two.example/mcp", namespace: "url" }),
      fakeConfig({ headers: { Authorization: "vault://token" }, namespace: "header" }),
      fakeConfig({ env: { TOKEN: "vault://env-token" }, namespace: "env" }),
      fakeConfig({ toolPolicy: { mode: "deny", list: ["other"] }, namespace: "policy" }),
      fakeConfig({ transport: "stdio", command: "fake", url: undefined, namespace: "transport" }),
    ];

    for (const revision of revisions) {
      store.upsertServer(revision);
      const settling = manager.sync();
      expect(manager.listTools()).toEqual([]);
      await settling;
      expect(manager.listTools().map((tool) => tool.qualifiedName)).toEqual([
        `${revision.namespace}.tool`,
      ]);
    }

    expect(created).toHaveLength(1 + revisions.length);
    for (let index = 0; index < revisions.length; index += 1) {
      const oldNamespace = index === 0 ? "one" : revisions[index - 1].namespace;
      const nextNamespace = revisions[index].namespace;
      expect(events.indexOf(`close-end:runtime:${oldNamespace}`)).toBeLessThan(
        events.indexOf(`connect:runtime:${nextNamespace}`),
      );
    }
    await manager.closeAll();
  });

  it("blocks replacement after a failed old-connection termination", async () => {
    const file = path.join(dir, "failed-close.json");
    writeConfig(file, [fakeConfig()]);
    let failClose!: (error: Error) => void;
    const closeGate = new Promise<void>((_, reject) => {
      failClose = reject;
    });
    const created: FakeConnection[] = [];
    const manager = new McpManager(new McpConfigStore(file), {
      createConnection: (config) => {
        const conn = new FakeConnection(config, [], undefined, closeGate);
        created.push(conn);
        return conn as unknown as McpConnection;
      },
    });
    await manager.sync();
    writeConfig(file, [fakeConfig({ namespace: "new" })]);
    const pending = manager.sync();
    const rejection = expect(pending).rejects.toThrow("still alive");
    failClose(new Error("still alive"));
    await rejection;
    expect(manager.listTools()).toEqual([]);
    await expect(manager.sync()).rejects.toThrow("still alive");
    expect(created).toHaveLength(1);
    await expect(manager.closeAll()).rejects.toThrow("still alive");
  });

  it("serializes rapid revisions and never publishes READY from a stale connection", async () => {
    const file = path.join(dir, "runtime-race.json");
    const events: string[] = [];
    const readyNamespaces: string[] = [];
    const created: FakeConnection[] = [];
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => (releaseClose = resolve));
    const createConnection = (config: McpServerConfig): McpConnection => {
      const connection = new FakeConnection(
        config,
        events,
        undefined,
        config.namespace === "one" ? closeGate : undefined,
      );
      created.push(connection);
      return connection as unknown as McpConnection;
    };
    writeConfig(file, [fakeConfig({ namespace: "one" })]);
    const store = new McpConfigStore(file);
    const manager = new McpManager(store, { createConnection });
    manager.on("serverStateChanged", ({ to }: { to: string }) => {
      if (to === "READY") {
        const tool = manager.listTools()[0];
        if (tool) readyNamespaces.push(tool.qualifiedName.split(".")[0]);
      }
    });
    await manager.sync();

    store.upsertServer(fakeConfig({ namespace: "stale", url: "https://stale.example/mcp" }));
    const stale = manager.sync();
    store.upsertServer(fakeConfig({ namespace: "latest", url: "https://latest.example/mcp" }));
    const latest = manager.sync();
    releaseClose();
    await Promise.all([stale, latest]);

    expect(created.map((connection) => connection.config.namespace)).toEqual(["one", "latest"]);
    expect(readyNamespaces).not.toContain("stale");
    expect(manager.listTools().map((tool) => tool.qualifiedName)).toEqual(["latest.tool"]);
    await manager.closeAll();
  });

  it("runs one Scheduler-owned health round without overlapping an active probe", async () => {
    const file = path.join(dir, "scheduler-health-round.json");
    let releasePing!: () => void;
    const pendingPing = new Promise<void>((resolve) => { releasePing = resolve; });
    const events: string[] = [];
    let connection!: FakeConnection;
    writeConfig(file, [fakeConfig()]);
    const manager = new McpManager(new McpConfigStore(file), {
      createConnection: (config) => {
        connection = new FakeConnection(config, events, undefined, undefined, () => pendingPing);
        return connection as unknown as McpConnection;
      },
    });
    await manager.sync();
    const first = manager.runHealthCheck();
    await Promise.resolve();
    expect(connection.pingCalls).toBe(1);
    const second = manager.runHealthCheck();
    await Promise.resolve();
    expect(connection.pingCalls).toBe(1);
    releasePing();
    await Promise.all([first, second]);
    expect(connection.maxConcurrentPings).toBe(1);
    await manager.closeAll();
  });

  it("startHealth is idempotent and does not overlap per-server ping probes", async () => {
    vi.useFakeTimers();
    const file = path.join(dir, "runtime-health.json");
    let resolvePing!: () => void;
    let pingGate = new Promise<void>((resolve) => (resolvePing = resolve));
    const events: string[] = [];
    let connection!: FakeConnection;
    writeConfig(file, [fakeConfig()]);
    const manager = new McpManager(new McpConfigStore(file), {
      createConnection: (config) => {
        connection = new FakeConnection(config, events, undefined, undefined, () => pingGate);
        return connection as unknown as McpConnection;
      },
    });
    await manager.sync();
    manager.startHealth();
    manager.startHealth();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(connection.pingCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(connection.pingCalls).toBe(1);
    expect(connection.maxConcurrentPings).toBe(1);

    resolvePing();
    await Promise.resolve();
    pingGate = Promise.resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(connection.pingCalls).toBe(2);
    expect(connection.maxConcurrentPings).toBe(1);
    await manager.closeAll();
  });

  it("keeps REST default capabilities across sync, prefers MCP primary, and removes provider cleanly", async () => {
    const file = path.join(dir, "runtime-rest-default.json");
    const events: string[] = [];
    const rest = vi.fn(async () => "rest-result");
    writeConfig(file, [fakeConfig({ namespace: "mcp", priority: 100 })]);
    const manager = new McpManager(new McpConfigStore(file), {
      createConnection: (config) => {
        const connection = new FakeConnection(config, events);
        connection.toolList.splice(0, 1, {
          name: "jira.search",
          inputSchema: { type: "object", additionalProperties: true },
        });
        return connection as unknown as McpConnection;
      },
    });
    manager.registerRestProvider(
      { id: "jira-rest", has: (tool) => tool === "jira.search", call: rest },
      [
        {
          name: "jira.search",
          inputSchema: { type: "object", additionalProperties: true },
        },
      ],
    );
    await manager.sync();

    const primary = await manager.call({ tool: "jira.search", args: {} });
    expect(primary).toMatchObject({ ok: true, serverId: "runtime", data: "ok" });
    expect(rest).not.toHaveBeenCalled();

    writeConfig(file, []);
    await manager.sync();
    const fallback = await manager.call({ tool: "jira.search", args: {} });
    expect(fallback).toMatchObject({ ok: true, serverId: "rest:jira-rest", data: "rest-result" });

    await manager.sync();
    const afterAnotherSync = await manager.call({ tool: "jira.search", args: {} });
    expect(afterAnotherSync.ok).toBe(true);
    manager.unregisterRestProvider("jira-rest");
    const removed = await manager.call({ tool: "jira.search", args: {} });
    expect(removed).toMatchObject({ ok: false, error: { code: "E_NOT_FOUND" } });
    expect(manager.listTools({ serverId: "jira-rest" })).toEqual([]);
    await manager.closeAll();
  });

  it("loaded capability routing overrides host REST defaults without bypassing registry policy", async () => {
    const file = path.join(dir, "runtime-rest-override.json");
    const jiraRest = vi.fn(async () => "jira-rest");
    const alternate = vi.fn(async () => "alternate");
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        servers: [],
        routing: { capabilities: { "jira.search": { providers: ["rest:alternate"] } } },
      }),
    );
    const manager = new McpManager(new McpConfigStore(file));
    const tool = {
      name: "jira.search",
      inputSchema: { type: "object", additionalProperties: true },
    };
    manager.registerRestProvider({ id: "jira-rest", has: () => true, call: jiraRest }, [tool]);
    manager.registerRestProvider({ id: "alternate", has: () => true, call: alternate }, [tool]);
    await manager.sync();

    const routed = await manager.call({ tool: "jira.search", args: {} });
    expect(routed).toMatchObject({ ok: true, serverId: "rest:alternate", data: "alternate" });
    expect(jiraRest).not.toHaveBeenCalled();

    manager.setToolEnabled("rest-alternate.jira.search", false);
    const denied = await manager.call({ tool: "jira.search", args: {} });
    expect(denied).toMatchObject({ ok: false, error: { code: "E_PERMISSION" } });
    expect(jiraRest).not.toHaveBeenCalled();
    await manager.closeAll();
  });

  it("closeAll is concurrency-safe and every caller waits for connection close", async () => {
    const file = path.join(dir, "runtime-close-race.json");
    const events: string[] = [];
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => (releaseClose = resolve));
    writeConfig(file, [fakeConfig()]);
    const manager = new McpManager(new McpConfigStore(file), {
      createConnection: (config) =>
        new FakeConnection(config, events, undefined, closeGate) as unknown as McpConnection,
    });
    await manager.sync();

    let firstSettled = false;
    let secondSettled = false;
    const first = manager.closeAll().then(() => (firstSettled = true));
    const second = manager.closeAll().then(() => (secondSettled = true));
    await Promise.resolve();
    expect(firstSettled).toBe(false);
    expect(secondSettled).toBe(false);
    releaseClose();
    await Promise.all([first, second]);
    expect(firstSettled).toBe(true);
    expect(secondSettled).toBe(true);
  });

  it("watch applies external config changes and closeAll stops later watch work", async () => {
    const file = path.join(dir, "runtime-watch.json");
    const events: string[] = [];
    const created: FakeConnection[] = [];
    writeConfig(file, [fakeConfig({ namespace: "watched-one" })]);
    const manager = new McpManager(new McpConfigStore(file), {
      createConnection: (config) => {
        const connection = new FakeConnection(config, events);
        created.push(connection);
        return connection as unknown as McpConnection;
      },
    });
    await manager.sync();
    await manager.startWatching();
    await new Promise((resolve) => setTimeout(resolve, 50));
    writeConfig(file, [fakeConfig({ namespace: "watched-two", url: "https://two.example/mcp" })]);
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("manager watch timeout")), 2_000);
      const poll = setInterval(() => {
        if (!manager.listTools().some((tool) => tool.qualifiedName === "watched-two.tool")) return;
        clearTimeout(deadline);
        clearInterval(poll);
        resolve();
      }, 10);
    });

    await manager.closeAll();
    const countAtClose = created.length;
    writeConfig(file, [fakeConfig({ namespace: "after-close" })]);
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(created).toHaveLength(countAtClose);
    expect(manager.listTools()).toEqual([]);
  });

  it("passes authorization and approvalId through router context", async () => {
    const file = path.join(dir, "runtime-authorization.json");
    const events: string[] = [];
    const authorizeToolCall = vi.fn(async () => false);
    writeConfig(file, [
      fakeConfig({
        toolPolicy: { mode: "allow", list: ["tool"], requiresApproval: ["tool"] },
      }),
    ]);
    const manager = new McpManager(new McpConfigStore(file), {
      authorizeToolCall,
      createConnection: (config) => new FakeConnection(config, events) as unknown as McpConnection,
    });
    await manager.sync();

    const result = await manager.call({ tool: "tool", args: { issue: "MX-1" }, approvalId: "a-1" });
    expect(result).toMatchObject({ ok: false, error: { code: "E_PERMISSION" } });
    expect(authorizeToolCall).toHaveBeenCalledWith({
      serverId: "runtime",
      tool: "tool",
      args: { issue: "MX-1" },
      approvalId: "a-1",
    });
    await manager.closeAll();
  });

  it("disabled server revokes tools synchronously and status never exposes connection secrets", async () => {
    const file = path.join(dir, "runtime-disabled.json");
    const events: string[] = [];
    const initial = fakeConfig({
      headers: { Authorization: "vault://secret-header" },
      env: { TOKEN: "vault://secret-env" },
      auth: "vault://secret-auth",
      url: "https://example.com/mcp?token=secret-query",
    });
    writeConfig(file, [initial]);
    const store = new McpConfigStore(file);
    const manager = new McpManager(store, {
      createConnection: (config) => new FakeConnection(config, events) as unknown as McpConnection,
    });
    await manager.sync();

    store.upsertServer({ ...initial, enabled: false });
    const settling = manager.sync();
    expect(manager.listTools()).toEqual([]);
    const serialized = JSON.stringify(manager.status());
    expect(serialized).not.toContain("secret-header");
    expect(serialized).not.toContain("secret-env");
    expect(serialized).not.toContain("secret-auth");
    expect(serialized).not.toContain("secret-query");
    await settling;
    await manager.closeAll();
  });
});
