// McpManager = MCPBridge 面（MCP 分册 §9）：连接集合编排、注册表同步、路由入口、健康循环。
import { EventEmitter } from "events";
import { basename } from "node:path";
import { createLogger, redactObject } from "@jira/shared-telemetry";
import { createTransport, McpConnection, testConnection } from "./connection";
import { resolveServerSecrets, type SecretResolver } from "./secrets";
import type { McpConfig, McpServerConfig, McpToolInfo, TestConnectionResult } from "./types";
import type { McpConfigStore } from "./config-store";
import type { ToolQuotaStore } from "./quota";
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

export interface SafeServerConfig {
  id: string;
  name?: string;
  enabled: boolean;
  transport: McpServerConfig["transport"];
  namespace?: string;
  toolPolicy?: McpServerConfig["toolPolicy"];
  status?: McpServerConfig["status"];
  healthCheck?: McpServerConfig["healthCheck"];
  priority?: number;
  tags?: string[];
}

export interface McpManagerStatus {
  servers: ServerStatus[];
  config: SafeServerConfig[];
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

export interface AuthorizeToolCallRequest {
  serverId: string;
  tool: string;
  args: unknown;
  approvalId?: string;
}

const MESSAGE_LOG_LIMIT = 50;

type ConnectionFactory = (
  config: McpServerConfig,
  prepareConfig: (config: McpServerConfig) => Promise<McpServerConfig>,
) => McpConnection;

type ManagerRouterContext = RouterContext & {
  priorities?: Map<string, number>;
  authorizeToolCall?: (req: AuthorizeToolCallRequest) => Promise<boolean>;
  quotaStore?: ToolQuotaStore;
};

export interface McpEgressEvent {
  type: "mcp.egress";
  serverId?: string;
  transport?: McpServerConfig["transport"];
  target: string;
  tool: string;
  status: "completed" | "failed";
}

export interface McpManagerOptions {
  /** vault 条目读取（headers/env/auth 中的 vault:// 引用在建连前解析）。 */
  resolveSecret?: SecretResolver;
  /** Stdio launches are disabled by the desktop host when explicitly set to false. */
  allowStdio?: boolean;
  /** Router policy hook. The router resolves bare tool names before invoking it. */
  authorizeToolCall?: (req: AuthorizeToolCallRequest) => Promise<boolean>;
  /** Router-owned quota implementation, passed through without manager interpretation. */
  quotaStore?: ToolQuotaStore;
  /** Host-owned sanitized outbound target audit. */
  onEgress?: (event: McpEgressEvent) => void;
  /** Test/host seam; production defaults to McpConnection + createTransport. */
  createConnection?: ConnectionFactory;
}

interface ConnectionBinding {
  configKey: string;
  stateListener: (from: string, to: string) => void;
  toolsListener: () => void;
}

function mergeSection<T extends Record<string, unknown>>(base?: T, override?: T): T | undefined {
  if (!base && !override) return undefined;
  return { ...(base ?? ({} as T)), ...(override ?? ({} as T)) };
}

function effectiveServer(config: McpConfig, server: McpServerConfig): McpServerConfig {
  return structuredClone({
    ...server,
    timeout: mergeSection(config.defaults?.timeout, server.timeout),
    retry: mergeSection(config.defaults?.retry, server.retry),
    healthCheck: mergeSection(config.defaults?.healthCheck, server.healthCheck),
  });
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function safeConfig(config: McpServerConfig): SafeServerConfig {
  return {
    id: config.id,
    name: config.name,
    enabled: config.enabled,
    transport: config.transport,
    namespace: config.namespace,
    toolPolicy: config.toolPolicy
      ? { mode: config.toolPolicy.mode, list: [...config.toolPolicy.list] }
      : undefined,
    status: config.status,
    healthCheck: config.healthCheck ? { ...config.healthCheck } : undefined,
    priority: config.priority,
    tags: config.tags ? [...config.tags] : undefined,
  };
}

export class McpManager extends EventEmitter {
  private readonly connections = new Map<string, McpConnection>();
  private readonly connectionBindings = new Map<McpConnection, ConnectionBinding>();
  private readonly closingConnections = new Map<McpConnection, Promise<void>>();
  private readonly registry = new ToolRegistry();
  private readonly router = new ToolRouter();
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly restProviders = new Map<string, RestProvider>();
  private readonly restPriorities = new Map<string, number>();
  private readonly hostDefaultCapabilities = new Map<string, string[]>();
  private readonly priorities = new Map<string, number>();
  private readonly healthTimers = new Map<string, NodeJS.Timeout>();
  private readonly healthInFlight = new Set<string>();
  private capabilities: Record<string, { providers: string[] }> = {};
  private configuredCapabilities: Record<string, { providers: string[] }> = {};
  private config: McpServerConfig[] = [];
  private messageLog: McpMessageLogItem[] = [];
  private revision = 0;
  private syncTail: Promise<void> = Promise.resolve();
  private watching = false;
  private healthStarted = false;
  private healthIntervalOverride: number | undefined;
  private closed = false;
  private closeAllFlight: Promise<void> | null = null;

  private readonly onStoreChange = (): void => {
    void this.sync().catch((err) => this.emit("syncFailed", err));
  };

  constructor(
    private readonly store: McpConfigStore,
    private readonly options: McpManagerOptions = {},
  ) {
    super();
  }

  /** 建连用配置：所有凭证引用由 secrets 层解析，解析失败按 FAILED 呈现。 */
  private async connectConfig(server: McpServerConfig): Promise<McpServerConfig> {
    return resolveServerSecrets(server, this.options.resolveSecret);
  }

  /**
   * 应用当前配置快照。旧连接会先同步从 registry/map/listeners 中撤销，关闭完成后才替换。
   * 多次调用按 revision 串行收敛；过期 revision 不创建连接，也不能发布 READY。
   */
  sync(): Promise<void> {
    if (this.closed) return Promise.resolve();

    const revision = ++this.revision;
    const loaded = this.store.load();
    if (loaded.source === "fallback")
      this.emit(
        "syncFailed",
        new Error("MCP configuration rejected; retaining last valid snapshot"),
      );
    const nextConfig = loaded.config.servers.map((server) =>
      effectiveServer(loaded.config, server),
    );
    const enabled = nextConfig.filter(
      (server) =>
        server.enabled && (server.transport !== "stdio" || this.options.allowStdio !== false),
    );
    const nextById = new Map(enabled.map((server) => [server.id, canonical(server)]));
    const closing: Promise<void>[] = [];

    // Revocation is intentionally synchronous: disabled/changed tools disappear before sync() returns.
    for (const [id, conn] of [...this.connections]) {
      const binding = this.connectionBindings.get(conn);
      if (binding?.configKey !== nextById.get(id)) {
        this.detachConnection(id, conn);
        closing.push(this.safeClose(conn));
      }
    }

    this.config = nextConfig;
    this.configuredCapabilities =
      (loaded.config as McpConfigWithRouting).routing?.capabilities ?? {};
    this.rebuildCapabilities();
    this.rebuildPriorities();
    if (this.healthStarted) this.reconcileHealthTimers();

    const run = async (): Promise<void> => {
      await Promise.all([...closing, ...this.closingConnections.values()]);
      if (this.closed || revision !== this.revision) return;

      const starts: Promise<void>[] = [];
      for (const server of enabled) {
        if (this.connections.has(server.id)) continue;
        const conn = this.createConnection(server);
        this.connections.set(server.id, conn);
        this.attach(conn, server, canonical(server));
        starts.push(
          conn
            .connect()
            .then(() => this.emitEgress(server.id, "__connect__", "completed"))
            .catch((err) => {
              this.emitEgress(server.id, "__connect__", "failed");
              if (this.connections.get(server.id) === conn) {
                this.emit("serverFailed", { id: server.id, err });
              }
            }),
        );
      }
      await Promise.all(starts);
      if (!this.closed && revision === this.revision && this.healthStarted) {
        this.reconcileHealthTimers();
      }
    };

    const result = this.syncTail.catch(() => undefined).then(run);
    this.syncTail = result;
    return result;
  }

  private createConnection(config: McpServerConfig): McpConnection {
    const prepare = (candidate: McpServerConfig): Promise<McpServerConfig> =>
      this.connectConfig(candidate);
    return this.options.createConnection
      ? this.options.createConnection(config, prepare)
      : new McpConnection(config, createTransport, prepare);
  }

  private attach(conn: McpConnection, config: McpServerConfig, configKey: string): void {
    const toolsListener = (): void => {
      if (this.connections.get(config.id) !== conn || conn.currentState !== "READY") return;
      this.registry.unregisterServer(config.id);
      const result = this.registry.registerServer(config.id, config, conn.toolList);
      if (result.conflicts.length > 0)
        log.warn({ conflicts: result.conflicts }, "工具命名空间冲突");
      this.emit("toolsUpdated", { id: config.id });
    };
    const stateListener = (_from: string, to: string): void => {
      if (this.connections.get(config.id) !== conn) return;
      this.emit("serverStateChanged", { id: config.id, to });
      if (to === "READY") {
        toolsListener();
      } else if (to === "FAILED") {
        this.registry.unregisterServer(config.id);
        this.emit("toolsUpdated", { id: config.id });
      }
    };
    this.connectionBindings.set(conn, { configKey, stateListener, toolsListener });
    conn.on("toolsChanged", toolsListener);
    conn.on("stateChange", stateListener);
  }

  private detachConnection(id: string, conn: McpConnection): void {
    if (this.connections.get(id) === conn) this.connections.delete(id);
    const binding = this.connectionBindings.get(conn);
    if (binding) {
      conn.off("stateChange", binding.stateListener);
      conn.off("toolsChanged", binding.toolsListener);
    }
    this.connectionBindings.delete(conn);
    this.registry.unregisterServer(id);
    this.breakers.delete(id);
    this.clearHealthTimer(id);
    this.healthInFlight.delete(id);
    this.emit("toolsUpdated", { id });
  }

  private safeClose(conn: McpConnection): Promise<void> {
    const existing = this.closingConnections.get(conn);
    if (existing) return existing;
    const closing = Promise.resolve()
      .then(() => conn.close())
      .then(() => {
        this.closingConnections.delete(conn);
      });
    // A failed close remains a barrier to replacement instead of permitting overlapping processes.
    void closing.catch((err) => log.warn({ err }, "关闭旧 MCP 连接失败，阻止重建"));
    this.closingConnections.set(conn, closing);
    return closing;
  }

  private egressTargetForConfig(server: McpServerConfig): {
    serverId: string;
    transport: McpServerConfig["transport"];
    target: string;
  } {
    if (server.url) {
      try {
        return {
          serverId: server.id,
          transport: server.transport,
          target: new URL(server.url).origin,
        };
      } catch {
        return { serverId: server.id, transport: server.transport, target: "invalid-url" };
      }
    }
    return {
      serverId: server.id,
      transport: server.transport,
      target: `stdio:${basename(server.command ?? "unknown") || "unknown"}`,
    };
  }

  private emitEgress(
    serverId: string | undefined,
    tool: string,
    status: McpEgressEvent["status"],
  ): void {
    const server = serverId ? this.config.find((candidate) => candidate.id === serverId) : undefined;
    const target = server
      ? this.egressTargetForConfig(server)
      : { ...(serverId ? { serverId } : {}), target: "unknown" };
    this.options.onEgress?.({ type: "mcp.egress", ...target, tool, status });
  }

  async call(req: ToolCallRequest & { approvalId?: string }): Promise<ToolCallResult> {
    const ctx: ManagerRouterContext = {
      connections: this.connections,
      registry: this.registry,
      restProviders: this.restProviders,
      capabilities: this.capabilities,
      breakers: this.breakers,
      priorities: this.priorities,
      authorizeToolCall: this.options.authorizeToolCall,
      quotaStore: this.options.quotaStore,
      probeServer: (serverId) => this.probeServer(serverId),
    };
    const result = await this.router.call(ctx, this.applyConfiguredRestOverride(req));
    this.emitEgress(result.serverId ?? req.serverId, req.tool, result.ok ? "completed" : "failed");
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

  private applyConfiguredRestOverride(
    req: ToolCallRequest & { approvalId?: string },
  ): ToolCallRequest {
    if (req.serverId) return req;
    const matches = this.registry
      .list()
      .filter((entry) => entry.tool === req.tool || entry.qualifiedName === req.tool);
    if (matches.some((entry) => entry.source === "mcp" && entry.enabled)) return req;

    const configured = this.configuredCapabilities[req.tool]?.providers ?? [];
    for (const provider of configured) {
      if (!provider.startsWith("rest:")) continue;
      const serverId = provider.slice("rest:".length);
      if (matches.some((entry) => entry.source === "rest" && entry.serverId === serverId)) {
        return { ...req, serverId };
      }
    }
    return req;
  }

  /** 最近调用消息流（新→旧），工具试用面板展示。 */
  messages(): McpMessageLogItem[] {
    return [...this.messageLog].reverse();
  }

  listServers(): ServerStatus[] {
    return this.config.map((server) => {
      const conn = this.connections.get(server.id);
      return {
        id: server.id,
        state: conn?.currentState ?? "DISABLED",
        toolsCount: this.registry.list({ serverId: server.id }).length,
        lastError: conn?.lastError,
      };
    });
  }

  /** Runtime status plus a deliberately secret-free configuration clone. */
  status(): McpManagerStatus {
    return {
      servers: this.listServers().map(({ id, state, toolsCount }) => ({ id, state, toolsCount })),
      config: this.config.map(safeConfig),
    };
  }

  listTools(filter?: { serverId?: string; enabledOnly?: boolean }) {
    return this.registry.list(filter);
  }

  setToolEnabled(qualifiedName: string, enabled: boolean): void {
    this.registry.setToolEnabled(qualifiedName, enabled);
  }

  registerRestProvider(provider: RestProvider, tools: McpToolInfo[]): void {
    this.unregisterRestProvider(provider.id);
    this.restProviders.set(provider.id, provider);
    this.restPriorities.set(provider.id, 10_000);
    this.registry.registerRest(provider.id, tools);
    const providerName = `rest:${provider.id}`;
    for (const tool of tools) {
      const providers = this.hostDefaultCapabilities.get(tool.name) ?? [];
      if (!providers.includes(providerName)) {
        this.hostDefaultCapabilities.set(tool.name, [...providers, providerName]);
      }
    }
    this.rebuildCapabilities();
    this.rebuildPriorities();
  }

  unregisterRestProvider(id: string): void {
    this.restProviders.delete(id);
    this.restPriorities.delete(id);
    this.registry.unregisterServer(id);
    const providerName = `rest:${id}`;
    for (const [tool, providers] of [...this.hostDefaultCapabilities]) {
      const remaining = providers.filter((provider) => provider !== providerName);
      if (remaining.length > 0) this.hostDefaultCapabilities.set(tool, remaining);
      else this.hostDefaultCapabilities.delete(tool);
    }
    this.rebuildCapabilities();
    this.rebuildPriorities();
  }

  private rebuildCapabilities(): void {
    const defaults = Object.fromEntries(
      [...this.hostDefaultCapabilities].map(([tool, providers]) => [
        tool,
        { providers: [...providers] },
      ]),
    );
    this.capabilities = {
      ...defaults,
      ...Object.fromEntries(
        Object.entries(this.configuredCapabilities).map(([tool, capability]) => [
          tool,
          { providers: [...capability.providers] },
        ]),
      ),
    };
  }

  private rebuildPriorities(): void {
    this.priorities.clear();
    for (const server of this.config) this.priorities.set(server.id, server.priority ?? 100);
    for (const [id, priority] of this.restPriorities) this.priorities.set(id, priority);
  }

  async test(draft: McpServerConfig): Promise<TestConnectionResult> {
    try {
      const result = await testConnection(draft, createTransport, (config) => this.connectConfig(config));
      this.options.onEgress?.({
        type: "mcp.egress",
        ...this.egressTargetForConfig(draft),
        tool: "__test__",
        status: "completed",
      });
      return result;
    } catch (error) {
      this.options.onEgress?.({
        type: "mcp.egress",
        ...this.egressTargetForConfig(draft),
        tool: "__test__",
        status: "failed",
      });
      throw error;
    }
  }

  /** 无条件重建连接（凭证变更后生效用）。 */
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

  async startWatching(): Promise<void> {
    if (this.closed || this.watching) return;
    this.watching = true;
    this.store.on("change", this.onStoreChange);
    try {
      await this.store.startWatching();
    } catch (err) {
      this.store.off("change", this.onStoreChange);
      this.watching = false;
      throw err;
    }
  }

  async stopWatching(): Promise<void> {
    if (!this.watching) return;
    this.watching = false;
    this.store.off("change", this.onStoreChange);
    await this.store.stopWatching();
    await this.syncTail.catch(() => undefined);
  }

  startHealth(intervalMs?: number): void {
    if (this.closed) return;
    if (intervalMs !== undefined) this.healthIntervalOverride = intervalMs;
    this.healthStarted = true;
    this.reconcileHealthTimers();
  }

  stopHealth(): void {
    this.healthStarted = false;
    for (const id of [...this.healthTimers.keys()]) this.clearHealthTimer(id);
    this.healthInFlight.clear();
  }

  /** One Scheduler-owned health round. The legacy per-server timer remains opt-in only. */
  async runHealthCheck(): Promise<void> {
    if (this.closed) return;
    const ready = this.config.filter((server) =>
      server.enabled && server.healthCheck?.enabled !== false && this.connections.get(server.id)?.currentState === "READY",
    );
    await Promise.all(ready.map((server) => this.probeHealth(server.id)));
  }

  private reconcileHealthTimers(): void {
    const wanted = new Set<string>();
    for (const server of this.config) {
      if (!server.enabled || server.healthCheck?.enabled === false) continue;
      if (!this.connections.has(server.id)) continue;
      wanted.add(server.id);
      if (!this.healthTimers.has(server.id)) this.scheduleHealth(server.id);
    }
    for (const id of [...this.healthTimers.keys()]) {
      if (!wanted.has(id)) this.clearHealthTimer(id);
    }
  }

  private scheduleHealth(serverId: string): void {
    if (!this.healthStarted || this.closed || this.healthTimers.has(serverId)) return;
    const config = this.config.find((server) => server.id === serverId);
    if (!config || config.healthCheck?.enabled === false) return;
    const intervalMs = this.healthIntervalOverride ?? config.healthCheck?.intervalMs ?? 30_000;
    const timer = setTimeout(() => {
      this.healthTimers.delete(serverId);
      void this.probeHealth(serverId).finally(() => this.scheduleHealth(serverId));
    }, intervalMs);
    timer.unref();
    this.healthTimers.set(serverId, timer);
  }

  private async probeServer(serverId: string): Promise<boolean> {
    const conn = this.connections.get(serverId);
    if (!conn || conn.currentState !== "READY" || this.healthInFlight.has(serverId)) return false;
    this.healthInFlight.add(serverId);
    try {
      await conn.ping();
      return this.connections.get(serverId) === conn && conn.currentState === "READY";
    } catch {
      return false;
    } finally {
      this.healthInFlight.delete(serverId);
    }
  }

  private async probeHealth(serverId: string): Promise<void> {
    if (this.healthInFlight.has(serverId)) return;
    const conn = this.connections.get(serverId);
    if (!conn || conn.currentState !== "READY") return;
    const breaker = this.breakers.get(serverId);
    if (breaker && !breaker.allow()) return;

    this.healthInFlight.add(serverId);
    try {
      await conn.ping();
      this.emitEgress(serverId, "__health__", "completed");
      breaker?.recordSuccess();
    } catch (err) {
      this.emitEgress(serverId, "__health__", "failed");
      breaker?.recordFailure();
      if (this.connections.get(serverId) === conn) {
        log.warn({ id: serverId, err }, "健康探测失败，强制重启");
        conn.forceRestart("health probe failed");
      }
    } finally {
      this.healthInFlight.delete(serverId);
    }
  }

  private clearHealthTimer(serverId: string): void {
    const timer = this.healthTimers.get(serverId);
    if (timer) clearTimeout(timer);
    this.healthTimers.delete(serverId);
  }

  closeAll(): Promise<void> {
    if (!this.closeAllFlight) this.closeAllFlight = this.performCloseAll();
    return this.closeAllFlight;
  }

  private async performCloseAll(): Promise<void> {
    this.closed = true;
    this.revision += 1;
    this.stopHealth();

    // Abort/close active connects before waiting for the serialized sync tail.
    const closing: Promise<void>[] = [];
    for (const [id, conn] of [...this.connections]) {
      this.detachConnection(id, conn);
      closing.push(this.safeClose(conn));
    }
    const stopWatching = this.stopWatching();
    for (const id of this.restProviders.keys()) this.registry.unregisterServer(id);
    this.restProviders.clear();
    this.restPriorities.clear();
    this.hostDefaultCapabilities.clear();
    this.configuredCapabilities = {};
    this.breakers.clear();
    this.priorities.clear();
    this.capabilities = {};
    await Promise.all([
      stopWatching,
      this.syncTail.catch(() => undefined),
      ...closing,
      ...this.closingConnections.values(),
    ]);
    this.connections.clear();
    this.connectionBindings.clear();
    this.removeAllListeners();
  }
}

interface McpConfigWithRouting {
  routing?: { capabilities?: Record<string, { providers: string[] }> };
}
