// One connection generation owns its pending requests; reconnect never replays a tool call.
import { EventEmitter } from "events";
import { createLogger, redactObject, redactText, withSpan } from "@jira/shared-telemetry";
import { TypedError } from "@jira/shared-ipc";
import { HttpTransport } from "./transport/http";
import { SseTransport } from "./transport/sse";
import { StdioTransport } from "./transport/stdio";
import type { Transport } from "./transport/transport";
import type {
  InitResult,
  JsonRpcMessage,
  JsonRpcResponse,
  McpServerConfig,
  McpToolInfo,
  TestConnectionResult,
} from "./types";

const log = createLogger("mcp.connection");
export type ConnState =
  | "DISABLED"
  | "IDLE"
  | "SPAWNING"
  | "CONNECTING"
  | "INITIALIZING"
  | "READY"
  | "DEGRADED"
  | "RECONNECTING"
  | "FAILED";
export const CLIENT_INFO = { name: "mx-jira-agent-client", version: "0.1.0" };
// Session-based protocol family. 2026-07-28 has a different stateless lifecycle.
export const PROTOCOL_VERSION = "2025-11-25";
export const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  PROTOCOL_VERSION,
]);
interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  cleanup(): void;
}
interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolErrorMessage(result: Record<string, unknown>): string {
  const content = Array.isArray(result.content) ? result.content : [];
  const details = content
    .filter((item) => object(item) && item.type === "text" && typeof item.text === "string")
    .map((item) => {
      const text = (item as { text: string }).text;
      try {
        return JSON.stringify(redactObject(JSON.parse(text) as unknown));
      } catch {
        return text;
      }
    })
    .join("; ");
  const safe = redactText(details)
    .replace(/\b(?:Bearer|Basic)\s+[^\s;,"']+/gi, "[REDACTED]")
    .replace(/https?:\/\/[^\s<>"']+/gi, "[URL]")
    .replace(/((?:authorization|api[_-]?key|token|password|secret|cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s;,]+)/gi, "$1[REDACTED]")
    .replace(/\p{Cc}/gu, " ")
    .trim()
    .slice(0, 1000);
  return `MCP 工具返回错误（不自动重放）${safe ? `: ${safe}` : ""}`;
}

export function createTransport(config: McpServerConfig): Transport {
  if (config.transport === "stdio") {
    if (!config.command) throw new TypedError("E_VALIDATION", "stdio 缺少 command");
    return new StdioTransport({ command: config.command, args: config.args, env: config.env });
  }
  if (!config.url) throw new TypedError("E_VALIDATION", "MCP 缺少 URL");
  if (config.transport === "http")
    return new HttpTransport({
      url: config.url,
      headers: config.headers,
      timeoutMs: config.timeout?.requestMs,
    });
  return new SseTransport({ url: config.url, headers: config.headers });
}

export class McpConnection extends EventEmitter {
  private state: ConnState;
  private transport: Transport | null = null;
  private transportClosing: Promise<void> = Promise.resolve();
  private seq = 0;
  private generation = 0;
  private readonly pending = new Map<number | string, Pending>();
  private initResult: InitResult | null = null;
  private tools: McpToolInfo[] = [];
  private connectFlight: Promise<void> | null = null;
  private connectAbort: AbortController | null = null;
  private refreshFlight: Promise<McpToolInfo[]> | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private closedByUser = false;
  private lastErrorMessage: string | undefined;

  constructor(
    private readonly config: McpServerConfig,
    private readonly transportFactory: (config: McpServerConfig) => Transport = createTransport,
    private readonly prepareConfig: (config: McpServerConfig) => Promise<McpServerConfig> = async (
      value,
    ) => value,
  ) {
    super();
    this.state = config.enabled === false ? "DISABLED" : "IDLE";
  }
  get currentState(): ConnState {
    return this.state;
  }
  get toolList(): McpToolInfo[] {
    return structuredClone(this.tools);
  }
  get lastError(): string | undefined {
    return this.lastErrorMessage;
  }
  get initialized(): InitResult | null {
    return this.initResult ? structuredClone(this.initResult) : null;
  }

  async callTool(name: string, args?: unknown, options: RequestOptions = {}): Promise<unknown> {
    if (this.state !== "READY") throw new TypedError("E_SERVER", "MCP 连接尚未就绪");
    const result = await this.request("tools/call", { name, arguments: args ?? {} }, options);
    if (!object(result)) throw new TypedError("E_SERVER", "MCP 工具回执格式无效");
    if (result.isError) throw new TypedError("E_SERVER", toolErrorMessage(result));
    if (Array.isArray(result.content))
      return result.content
        .map((item: unknown) => (object(item) && typeof item.text === "string" ? item.text : ""))
        .join("");
    return result;
  }
  async ping(): Promise<void> {
    await this.request("ping", {});
  }

  refreshTools(): Promise<McpToolInfo[]> {
    if (this.refreshFlight) return this.refreshFlight;
    const generation = this.generation;
    const operation = (async () => {
      const tools: McpToolInfo[] = [];
      const seen = new Set<string>();
      const names = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 100; page++) {
        const result = await this.request("tools/list", cursor ? { cursor } : {});
        if (!object(result) || !Array.isArray(result.tools))
          throw new TypedError("E_SERVER", "MCP 工具目录回执无效");
        for (const tool of result.tools) {
          if (
            !object(tool) ||
            typeof tool.name !== "string" ||
            !tool.name.trim() ||
            tool.name.length > 128 ||
            names.has(tool.name)
          )
            throw new TypedError("E_SERVER", "MCP 工具名称无效或重复");
          names.add(tool.name);
          tools.push(tool as unknown as McpToolInfo);
        }
        if (tools.length > 10_000) throw new TypedError("E_SERVER", "MCP 工具目录超出预算");
        if (result.nextCursor === undefined) {
          if (generation !== this.generation)
            throw new TypedError("E_ABORTED", "MCP 工具目录已过期");
          this.tools = structuredClone(tools);
          this.emit("toolsChanged", this.toolList);
          return this.toolList;
        }
        if (
          typeof result.nextCursor !== "string" ||
          !result.nextCursor ||
          seen.has(result.nextCursor)
        )
          throw new TypedError("E_SERVER", "MCP 工具目录游标无进展");
        cursor = result.nextCursor;
        seen.add(cursor);
      }
      throw new TypedError("E_SERVER", "MCP 工具目录分页预算耗尽");
    })();
    this.refreshFlight = operation;
    void operation
      .finally(() => {
        if (this.refreshFlight === operation) this.refreshFlight = null;
      })
      .catch(() => undefined);
    return operation;
  }

  private setState(next: ConnState, reason?: string): void {
    const previous = this.state;
    this.state = next;
    if (next === "READY") this.lastErrorMessage = undefined;
    else if ((next === "FAILED" || next === "RECONNECTING") && reason)
      this.lastErrorMessage = reason;
    log.debug({ from: previous, to: next, server: this.config.id }, "mcp.state");
    this.emit("stateChange", previous, next, reason);
  }
  private wire(transport: Transport, generation: number): void {
    transport.onMessage((message) => {
      if (this.transport === transport && this.generation === generation) this.route(message);
    });
    transport.onClose((error) => {
      if (this.transport === transport && this.generation === generation)
        this.onTransportClosed(error);
    });
  }
  private route(message: JsonRpcMessage): void {
    if (!object(message) || message.jsonrpc !== "2.0") return;
    if ("method" in message) {
      if ("id" in message && (typeof message.id === "number" || typeof message.id === "string")) {
        const reply: JsonRpcMessage =
          message.method === "ping"
            ? { jsonrpc: "2.0", id: message.id, result: {} }
            : {
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32601, message: "Client capability not supported" },
              };
        void Promise.resolve()
          .then(() => this.transport?.send(reply))
          .catch(() => this.forceRestart("server request reply failed"));
      } else if (message.method === "notifications/tools/list_changed" && this.state === "READY") {
        void this.refreshTools().catch(() => this.forceRestart("tool catalog refresh failed"));
      }
      return;
    }
    if (!("id" in message) || (typeof message.id !== "number" && typeof message.id !== "string"))
      return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    pending.cleanup();
    const response = message as JsonRpcResponse;
    if ("result" in response === "error" in response)
      pending.reject(new TypedError("E_SERVER", "MCP JSON-RPC 回执格式无效"));
    else if (response.error)
      pending.reject(new TypedError("E_SERVER", "MCP JSON-RPC 错误: " + response.error.code));
    else pending.resolve(response.result);
  }

  private request(
    method: string,
    params?: unknown,
    options: RequestOptions = {},
  ): Promise<unknown> {
    const transport = this.transport;
    if (!transport) return Promise.reject(new TypedError("E_SERVER", "MCP 传输未连接"));
    if (options.signal?.aborted)
      return Promise.reject(new TypedError("E_ABORTED", "MCP 请求已取消"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const finishError = (error: unknown): void => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        pending.cleanup();
        pending.reject(error instanceof Error ? error : new TypedError("E_SERVER", "MCP 发送失败"));
      };
      const cancel = (error: Error): void => {
        finishError(error);
        (transport as Transport & { cancelRequest?(id: number | string): void }).cancelRequest?.(
          id,
        );
      };
      const abort = (): void => cancel(new TypedError("E_ABORTED", "MCP 请求已取消"));
      const timer = setTimeout(
        () => cancel(new TypedError("E_TIMEOUT", "MCP 请求超时: " + method)),
        options.timeoutMs ?? this.config.timeout?.requestMs ?? 60_000,
      );
      const cleanup = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
      };
      this.pending.set(id, { resolve, reject, cleanup });
      options.signal?.addEventListener("abort", abort, { once: true });
      // Promise assimilation also catches synchronous throws and thenables from custom transports.
      void Promise.resolve()
        .then(() => {
          if (this.pending.has(id)) return transport.send({ jsonrpc: "2.0", id, method, params });
        })
        .catch(finishError);
    });
  }
  private async notify(method: string, params?: unknown): Promise<void> {
    if (!this.transport) throw new TypedError("E_SERVER", "MCP 传输未连接");
    await this.transport.send({ jsonrpc: "2.0", method, params });
  }
  private async handshake(): Promise<void> {
    this.setState("INITIALIZING");
    const init = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    });
    if (
      !object(init) ||
      typeof init.protocolVersion !== "string" ||
      !SUPPORTED_PROTOCOL_VERSIONS.has(init.protocolVersion) ||
      !object(init.capabilities)
    )
      throw new TypedError("E_SERVER", "MCP 协议版本或初始化能力不兼容");
    this.initResult = init as unknown as InitResult;
    await this.notify("notifications/initialized");
    if ("tools" in init.capabilities) await this.refreshTools();
    else this.tools = [];
  }

  connect(): Promise<void> {
    if (!this.config.enabled || this.state === "READY") return Promise.resolve();
    if (this.connectFlight) return this.connectFlight;
    this.closedByUser = false;
    const generation = ++this.generation;
    const controller = new AbortController();
    this.connectAbort = controller;
    const timeout = setTimeout(
      () => controller.abort(new TypedError("E_TIMEOUT", "MCP 建连超时")),
      this.config.timeout?.connectMs ?? 15_000,
    );
    const operation = (async () => {
      this.setState(this.config.transport === "stdio" ? "SPAWNING" : "CONNECTING");
      let abortListener: (() => void) | undefined;
      const cancelled = new Promise<never>((_, reject) => {
        abortListener = () => reject(controller.signal.reason);
        controller.signal.addEventListener("abort", abortListener, { once: true });
      });
      try {
        await Promise.race([this.transportClosing, cancelled]);
        if (generation !== this.generation) throw new TypedError("E_ABORTED", "MCP 连接代次已过期");
        const prepared = await Promise.race([
          this.prepareConfig(structuredClone(this.config)),
          cancelled,
        ]);
        if (generation !== this.generation) throw new TypedError("E_ABORTED", "MCP 连接代次已过期");
        const transport = this.transportFactory(prepared);
        this.transport = transport;
        this.wire(transport, generation);
        await Promise.race([transport.start(), cancelled]);
        await Promise.race([
          withSpan("mcp.initialize." + this.config.id, () => this.handshake()),
          cancelled,
        ]);
        if (generation !== this.generation) throw new TypedError("E_ABORTED", "MCP 连接代次已过期");
        this.setState("READY", "initialize 完成");
        this.emit("ready", { init: this.initialized, tools: this.toolList });
      } catch (error) {
        if (generation === this.generation) {
          const transport = this.transport;
          this.transport = null;
          this.rejectPending(error instanceof Error ? error : new Error("MCP 建连失败"));
          await this.retireTransport(transport).catch(() => undefined);
          this.setState(
            "FAILED",
            error instanceof Error ? redactText(error.message).slice(0, 500) : "MCP 建连失败",
          );
          this.emit("failed", error);
        }
        throw error;
      } finally {
        clearTimeout(timeout);
        if (abortListener) controller.signal.removeEventListener("abort", abortListener);
        if (this.connectAbort === controller) this.connectAbort = null;
      }
    })();
    this.connectFlight = operation;
    void operation
      .finally(() => {
        if (this.connectFlight === operation) this.connectFlight = null;
      })
      .catch(() => undefined);
    return operation;
  }
  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.pending.clear();
  }
  private onTransportClosed(error?: Error): void {
    if (this.closedByUser || this.state === "DISABLED") return;
    const previous = this.transport;
    this.transport = null;
    this.generation++;
    const failure = error ?? new TypedError("E_SERVER", "MCP 连接已关闭");
    this.connectAbort?.abort(failure);
    this.rejectPending(failure);
    this.tools = [];
    this.initResult = null;
    this.refreshFlight = null;
    void this.retireTransport(previous).catch(() => undefined);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.reconnectAttempts >= (this.config.retry?.max ?? 3)) {
      this.setState("FAILED", "MCP 重连超限");
      this.emit("failed", failure);
      return;
    }
    const delay = Math.min(
      30_000,
      (this.config.retry?.backoffMs ?? 500) * 2 ** this.reconnectAttempts++,
    );
    this.setState("RECONNECTING", "MCP 连接中断，等待重连");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch(() => undefined);
    }, delay);
    this.reconnectTimer.unref();
  }
  forceRestart(reason: string): void {
    this.onTransportClosed(new TypedError("E_SERVER", reason));
  }
  async retry(): Promise<void> {
    await this.close();
    await this.connectFlight?.catch(() => undefined);
    this.reconnectAttempts = 0;
    this.closedByUser = false;
    this.setState("IDLE");
    await this.connect();
  }
  private retireTransport(transport: Transport | null): Promise<void> {
    if (transport) {
      // Preserve failed termination as a barrier: no new transport may overlap an unclosed child.
      const closing = Promise.resolve().then(() => transport.close());
      this.transportClosing = Promise.all([this.transportClosing, closing]).then(() => undefined);
    }
    return this.transportClosing;
  }
  disable(): void {
    void this.close().catch(() => undefined);
  }
  async close(): Promise<void> {
    this.closedByUser = true;
    this.generation++;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.connectAbort?.abort(new TypedError("E_ABORTED", "MCP 连接已关闭"));
    const transport = this.transport;
    this.transport = null;
    this.rejectPending(new TypedError("E_ABORTED", "MCP 连接已关闭"));
    this.tools = [];
    this.initResult = null;
    this.refreshFlight = null;
    this.setState("DISABLED");
    await this.retireTransport(transport);
  }
}

export async function testConnection(
  config: McpServerConfig,
  factory: (config: McpServerConfig) => Transport = createTransport,
  prepareConfig?: (config: McpServerConfig) => Promise<McpServerConfig>,
): Promise<TestConnectionResult> {
  const start = Date.now();
  const connection = new McpConnection({ ...config, enabled: true }, factory, prepareConfig);
  try {
    await connection.connect();
    return {
      protocolVersion: connection.initialized!.protocolVersion,
      capabilities: connection.initialized!.capabilities,
      tools: connection.toolList,
      latencyMs: Date.now() - start,
    };
  } finally {
    await connection.close();
  }
}
