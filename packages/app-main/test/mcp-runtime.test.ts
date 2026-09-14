import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, type Db } from "@jira/core-storage";
import { JiraRestClient } from "@jira/jira-client";
import {
  McpConfigStore,
  McpManager,
  McpConnection,
  type JsonRpcMessage,
  type Transport,
} from "@jira/mcp-client";
import {
  createJiraRestProvider,
  createMcpToolAuthorizer,
  JIRA_REST_READ_TOOLS,
  SqliteMcpQuotaStore,
} from "../src/mcp-runtime";
import { registerIpcHandlers } from "../src/handlers";

const roots: string[] = [];
const databases: Db[] = [];
const managers: McpManager[] = [];
const servers: http.Server[] = [];
const runtimes: Array<{ close(): Promise<void> }> = [];
const priorHome = process.env.MX_AGENT_HOME;
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
  await Promise.all(managers.splice(0).map((manager) => manager.closeAll()));
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const db of databases.splice(0)) db.close();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  if (priorHome === undefined) delete process.env.MX_AGENT_HOME;
  else process.env.MX_AGENT_HOME = priorHome;
  vi.restoreAllMocks();
});
function root(): string {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-runtime-"));
  roots.push(value);
  return value;
}
function database(file: string): Db {
  const db = openDatabase(file);
  databases.push(db);
  return db;
}

describe("production MCP runtime boundaries", () => {
  it("persists atomic per-server daily limits across connections and restart", async () => {
    const file = path.join(root(), "storage.db");
    const store1 = new SqliteMcpQuotaStore(database(file));
    const store2 = new SqliteMcpQuotaStore(database(file));
    const input = { serverId: "a", utcDate: "2026-09-11", limit: 2 };
    const attempts = await Promise.all([
      store1.consumeDaily(input),
      store2.consumeDaily(input),
      store1.consumeDaily(input),
    ]);
    expect(attempts.filter((item) => item.allowed)).toHaveLength(2);
    const reopened = new SqliteMcpQuotaStore(database(file));
    expect(await reopened.consumeDaily(input)).toEqual({ allowed: false, used: 2 });
    expect((await reopened.consumeDaily({ ...input, serverId: "b" })).allowed).toBe(true);
    expect((await reopened.consumeDaily({ ...input, utcDate: "2026-09-12" })).allowed).toBe(true);
  });
  it("requires a host confirmation and consumes a bound Gate approval, not a supplied token", async () => {
    const request = {
      serverId: "a",
      tool: "write",
      args: { destination: "safe" },
      approvalId: "forged",
    };
    expect(await createMcpToolAuthorizer(undefined)(request)).toBe(false);
    const audit: string[] = [];
    const confirm = vi.fn(async () => true);
    const authorize = createMcpToolAuthorizer(confirm, (event) => audit.push(event.action));
    expect(await authorize(request)).toBe(true);
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        serverId: "a",
        tool: "write",
        argumentsJson: JSON.stringify(request.args, null, 2),
        payloadHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    expect(audit).toEqual(["approval.created", "approval.approved", "approval.consumed"]);
    expect(await authorize(request)).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(await createMcpToolAuthorizer(async () => false)(request)).toBe(false);
    expect(await authorize({ ...request, args: { content: "x".repeat(9000) } })).toBe(false);
  });
  it("enforces native confirmation through manager and revokes deferred approval on disable", async () => {
    const store = new McpConfigStore(path.join(root(), "approval-mcp.json"));
    store.save({
      version: 1,
      servers: [
        {
          id: "writer",
          enabled: true,
          transport: "http",
          url: "https://unused.example/mcp",
          toolPolicy: { mode: "allow", list: ["write"], requiresApproval: ["write"] },
        },
      ],
    });
    let deliver: (message: JsonRpcMessage) => void = () => undefined;
    const dispatched = vi.fn();
    const transport: Transport = {
      start: async () => undefined,
      close: async () => undefined,
      onMessage: (handler) => {
        deliver = handler;
      },
      onClose: () => undefined,
      send: async (message) => {
        if (!("method" in message) || !("id" in message)) return;
        const result =
          message.method === "initialize"
            ? { protocolVersion: "2025-11-25", capabilities: { tools: {} } }
            : message.method === "tools/list"
              ? { tools: [{ name: "write", inputSchema: { type: "object" } }] }
              : { content: [{ type: "text", text: "done" }] };
        if (message.method === "tools/call") dispatched();
        deliver({ jsonrpc: "2.0", id: message.id!, result });
      },
    };
    let grant: ((value: boolean) => void) | undefined;
    const confirm = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          grant = resolve;
        }),
    );
    const manager = new McpManager(store, {
      authorizeToolCall: createMcpToolAuthorizer(confirm),
      createConnection: (config) => new McpConnection(config, () => transport),
    });
    managers.push(manager);
    await manager.sync();
    const first = manager.call({
      serverId: "writer",
      tool: "write",
      args: {},
      approvalId: "forged",
    });
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(dispatched).not.toHaveBeenCalled();
    grant!(true);
    expect(await first).toMatchObject({ ok: true });
    expect(dispatched).toHaveBeenCalledTimes(1);
    const stale = manager.call({ serverId: "writer", tool: "write", args: {} });
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2));
    store.upsertServer({ ...store.load().config.servers[0], enabled: false });
    await manager.sync();
    grant!(true);
    expect(await stale).toMatchObject({ ok: false, error: { code: "E_PERMISSION" } });
    expect(dispatched).toHaveBeenCalledTimes(1);
  });
  it("registers actual read-only Jira REST with schema enforcement and network dispatch", async () => {
    const server = http.createServer((req, res) => {
      expect(req.method).toBe("GET");
      expect(req.headers.authorization).toBe("Bearer test");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          key: "MX-1",
          fields: { summary: "real fixture", status: { id: "1", name: "Open" } },
        }),
      );
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = new JiraRestClient({
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      tokenProvider: async () => "test",
    });
    const store = new McpConfigStore(path.join(root(), "mcp.json"));
    store.save({ version: 1, servers: [] });
    const manager = new McpManager(store);
    managers.push(manager);
    manager.registerRestProvider(
      createJiraRestProvider(() => client),
      JIRA_REST_READ_TOOLS,
    );
    await manager.sync();
    const result = await manager.call({
      serverId: "offline-mcp",
      tool: "jira.getIssue",
      args: { key: "MX-1" },
    });
    expect(result).toMatchObject({
      ok: true,
      data: { key: "MX-1", title: "real fixture" },
      fallbackUsed: ["rest:jira-rest"],
    });
    expect(
      await manager.call({ tool: "jira.getIssue", args: { key: "MX-1", command: "unexpected" } }),
    ).toMatchObject({ ok: false });
    expect(createJiraRestProvider(() => client).has("jira.transition")).toBe(false);
  });
  it("uses Scheduler-owned health and config watching in app assembly, then exposes teardown", async () => {
    process.env.MX_AGENT_HOME = root();
    const health = vi.spyOn(McpManager.prototype, "startHealth");
    const watch = vi.spyOn(McpManager.prototype, "startWatching");
    const close = vi.spyOn(McpManager.prototype, "closeAll");
    const registered = new Map<string, (...args: unknown[]) => unknown>();
    const runtime = registerIpcHandlers(
      {
        handle: (channel, listener) => {
          registered.set(channel, listener as (...args: unknown[]) => unknown);
        },
      },
      () => undefined,
    );
    runtimes.push(runtime);
    // Scheduler owns the 30-second health cadence; the legacy per-server timer must remain off.
    expect(health).not.toHaveBeenCalled();
    expect(watch).toHaveBeenCalledOnce();
    expect(registered.has("scheduler.status")).toBe(true);
    expect(registered.has("scheduler.setEnabled")).toBe(true);
    const response = await registered.get("mcp.callTool")!(undefined, {
      serverId: "jira-rest",
      tool: "jira.getIssue",
      args: {},
    });
    expect(response).toMatchObject({ ok: false });
    await runtime.close();
    expect(close).toHaveBeenCalled();
  });
});
