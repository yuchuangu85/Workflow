// McpManager = MCPBridge 面（MCP 分册 §9）：连接集合编排、注册表同步、路由入口、健康循环。
import { EventEmitter } from "events";
import { createLogger } from "@mx/shared-telemetry";
import { McpConnection, testConnection } from "./connection";
import type { McpServerConfig, McpToolInfo, TestConnectionResult } from "./types";
import type { McpConfigStore } from "./config-store";
import { ToolRegistry } from "./registry";
import {
  ToolRouter,
  type CircuitBreaker,
  type RestProvider,
  type RouterContext,
  type ToolCallRequest,
  type ToolCallResult,
} from "./router";

const log = createLogger("mcp.manager");

export interface ServerStatus {
  id: string;
  state: string;
  toolsCount: number;
  lastError?: string;
}

export class McpManager extends EventEmitter {
  private readonly connections = new Map<string, McpConnection>();
  private readonly registry = new ToolRegistry();
  private readonly router = new ToolRouter();
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly restProviders = new Map<string, RestProvider>();
  private readonly priorities = new Map<string, number>();
  private capabilities: Record<string, { providers: string[] }> = {};
  private healthTimer: NodeJS.Timeout | null = null;
  private config: McpServerConfig[] = [];

  constructor(private readonly store: McpConfigStore) {
    super();
  }

  // 配置 diff 生效：新增建连接、修改重建、删除断开（MCP 分册 §3.5）。
  sync(): void {
    const previous = new Map(this.config.map((server) => [server.id, JSON.stringify(server)]));
    const loaded = this.store.load();
    this.config = loaded.config.servers;
    this.capabilities = (loaded.config as McpConfigWithRouting).routing?.capabilities ?? {};
    this.priorities.clear();
    for (const s of loaded.config.servers) this.priorities.set(s.id, s.priority ?? 100);
    const enabled = this.config.filter((server) => server.enabled);
    const nextIds = new Set(enabled.map((server) => server.id));
    for (const id of [...this.connections.keys()]) {
      const next = enabled.find((server) => server.id === id);
      const changed = next !== undefined && previous.get(id) !== JSON.stringify(next);
      if (!nextIds.has(id) || changed) {
        const conn = this.connections.get(id)!;
        conn.disable();
        this.connections.delete(id);
        this.registry.unregisterServer(id);
        this.breakers.delete(id);
      }
    }
    for (const s of enabled) {
      const existing = this.connections.get(s.id);
      if (!existing) {
        const conn = new McpConnection(s);
        this.attach(conn, s);
        this.connections.set(s.id, conn);
        void conn.connect().catch((err) => this.emit("serverFailed", { id: s.id, err }));
      }
    }
  }

  private attach(conn: McpConnection, config: McpServerConfig): void {
    conn.on("stateChange", (_f: string, to: string) => {
      this.emit("serverStateChanged", { id: config.id, to });
      if (to === "READY") {
        const result = this.registry.registerServer(config.id, config, conn.toolList);
        if (result.conflicts.length > 0)
          log.warn({ conflicts: result.conflicts }, "工具命名空间冲突");
        this.emit("toolsUpdated", { id: config.id });
      }
    });
  }

  async call(req: ToolCallRequest): Promise<ToolCallResult> {
    const ctx: RouterContext & { priorities?: Map<string, number> } = {
      connections: this.connections,
      registry: this.registry,
      restProviders: this.restProviders,
      capabilities: this.capabilities,
      breakers: this.breakers,
      priorities: this.priorities,
    };
    return this.router.call(ctx, req);
  }

  listServers(): ServerStatus[] {
    return this.config.map((s) => {
      const conn = this.connections.get(s.id);
      return {
        id: s.id,
        state: conn?.currentState ?? "DISABLED",
        toolsCount: this.registry.list({ serverId: s.id }).length,
      };
    });
  }

  listTools(filter?: { serverId?: string; enabledOnly?: boolean }) {
    return this.registry.list(filter);
  }

  setToolEnabled(qualifiedName: string, enabled: boolean): void {
    this.registry.setToolEnabled(qualifiedName, enabled);
  }

  registerRestProvider(provider: RestProvider, tools: McpToolInfo[]): void {
    this.restProviders.set(provider.id, provider);
    this.registry.registerRest(provider.id, tools);
  }

  async test(draft: McpServerConfig): Promise<TestConnectionResult> {
    return testConnection(draft);
  }

  startHealth(intervalMs = 30000): void {
    this.healthTimer = setInterval(() => {
      for (const [id, conn] of this.connections) {
        if (conn.currentState !== "READY") continue;
        void conn.refreshTools().catch((err) => {
          log.warn({ id, err }, "健康探测失败，强制重启");
          conn.forceRestart("health probe failed");
        });
      }
    }, intervalMs);
    this.healthTimer.unref();
  }

  stopHealth(): void {
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = null;
  }

  async closeAll(): Promise<void> {
    this.stopHealth();
    await Promise.all([...this.connections.values()].map((c) => c.close()));
    this.connections.clear();
  }
}

interface McpConfigWithRouting {
  routing?: { capabilities?: Record<string, { providers: string[] }> };
}
