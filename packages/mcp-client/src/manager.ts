// McpManager = MCPBridge 面（MCP 分册 §9）：连接集合编排、注册表同步、路由入口、健康循环。
import { EventEmitter } from "events";
import { createLogger, redactObject } from "@mx/shared-telemetry";
import { createTransport, McpConnection, testConnection } from "./connection";
import { resolveServerSecrets, type SecretResolver } from "./secrets";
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

/** 工具试用消息流条目（请求/响应脱敏，UI 工具试用面板展示）。 */
export interface McpMessageLogItem {
  ts: string;
  serverId: string;
  tool: string;
  request: unknown;
  response: unknown;
  latencyMs: number;
}

const MESSAGE_LOG_LIMIT = 50;

export interface McpManagerOptions {
  /** vault 条目读取（headers 里的 vault:// 引用在建连前解析；缺省时带引用的服务器直接失败）。 */
  resolveSecret?: SecretResolver;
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
  private messageLog: McpMessageLogItem[] = [];

  constructor(
    private readonly store: McpConfigStore,
    private readonly options: McpManagerOptions = {},
  ) {
    super();
  }

  /** 建连用配置：headers 的 vault:// 引用解析成真实值，解析失败按 FAILED 呈现。 */
  private async connectConfig(server: McpServerConfig): Promise<McpServerConfig> {
    return resolveServerSecrets(server, this.options.resolveSecret);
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
        const conn = new McpConnection(s, createTransport, (c) => this.connectConfig(c));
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
        this.registry.unregisterServer(config.id);
        const result = this.registry.registerServer(config.id, config, conn.toolList);
        if (result.conflicts.length > 0)
          log.warn({ conflicts: result.conflicts }, "工具命名空间冲突");
        this.emit("toolsUpdated", { id: config.id });
      } else if (to === "FAILED") {
        this.registry.unregisterServer(config.id);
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
    const result = await this.router.call(ctx, req);
    // 消息流记录（先脱敏再留存，工具试用面板/审计同源）。
    this.messageLog.push({
      ts: new Date().toISOString(),
      serverId: result.serverId ?? req.serverId ?? "",
      tool: req.tool,
      request: redactObject(req.args ?? {}),
      response: redactObject({
        ok: result.ok,
        data: result.data,
        error: result.error,
        fallbackUsed: result.fallbackUsed,
      }),
      latencyMs: result.latencyMs,
    });
    if (this.messageLog.length > MESSAGE_LOG_LIMIT) {
      this.messageLog = this.messageLog.slice(-MESSAGE_LOG_LIMIT);
    }
    return result;
  }

  /** 最近调用消息流（新→旧），工具试用面板展示。 */
  messages(): McpMessageLogItem[] {
    return [...this.messageLog].reverse();
  }

  listServers(): ServerStatus[] {
    return this.config.map((s) => {
      const conn = this.connections.get(s.id);
      return {
        id: s.id,
        state: conn?.currentState ?? "DISABLED",
        toolsCount: this.registry.list({ serverId: s.id }).length,
        lastError: conn?.lastError,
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
    return testConnection(draft, createTransport, (c) => this.connectConfig(c));
  }

  /**
   * 无条件重建连接（凭证变更后生效用）：不限当前状态，失败按 FAILED 呈现在状态列。
   * 与 reconnect 的区别：reconnect 是用户对 FAILED 服务器的手动重试，会校验状态。
   */
  async restart(serverId: string): Promise<ServerStatus> {
    const conn = this.connections.get(serverId);
    if (!conn) throw new Error(`MCP 服务器不存在或未启用: ${serverId}`);
    await conn.retry();
    return this.listServers().find((server) => server.id === serverId)!;
  }

  async reconnect(serverId: string): Promise<ServerStatus> {
    const conn = this.connections.get(serverId);
    if (!conn) throw new Error(`MCP 服务器不存在或未启用: ${serverId}`);
    if (conn.currentState !== "FAILED") {
      throw new Error(`只有 FAILED 状态的 MCP 服务器可以重连，当前状态: ${conn.currentState}`);
    }
    await conn.retry();
    return this.listServers().find((server) => server.id === serverId)!;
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
