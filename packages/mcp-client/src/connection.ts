// MCPConnection：单服务器状态机（MCP 分册 §4.1）+ initialize 协商 + list_tools + 自动重启。
import { EventEmitter } from "events";
import { createLogger, withSpan } from "@mx/shared-telemetry";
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
export const PROTOCOL_VERSION = "2024-11-05";

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export function createTransport(config: McpServerConfig): Transport {
  if (config.transport === "stdio") {
    if (!config.command) throw new Error("stdio 缺少 command");
    return new StdioTransport({ command: config.command, args: config.args, env: config.env });
  }
  if (config.transport === "http") {
    if (!config.url) throw new Error("http 缺少 url");
    return new HttpTransport({
      url: config.url,
      headers: config.headers,
      timeoutMs: config.timeout?.requestMs,
    });
  }
  if (!config.url) throw new Error("sse 缺少 url");
  return new SseTransport({ url: config.url, headers: config.headers });
}

export class McpConnection extends EventEmitter {
  private state: ConnState = "DISABLED";
  private transport: Transport | null = null;
  private seq = 0;
  private readonly pending = new Map<number | string, Pending>();
  private initResult: InitResult | null = null;
  private tools: McpToolInfo[] = [];
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private closedByUser = false;
  private lastErrorMessage: string | undefined;

  constructor(
    private readonly config: McpServerConfig,
    private readonly transportFactory: (c: McpServerConfig) => Transport = createTransport,
    // 建连前解析 headers 里的 vault:// 引用；缺省时原样使用配置（凭证不入配置，见 secrets.ts）。
    private readonly prepareConfig: (c: McpServerConfig) => Promise<McpServerConfig> = async (c) =>
      c,
  ) {
    super();
    this.state = config.enabled === false ? "DISABLED" : "IDLE";
  }

  get currentState(): ConnState {
    return this.state;
  }

  get toolList(): McpToolInfo[] {
    return this.tools;
  }

  get lastError(): string | undefined {
    return this.lastErrorMessage;
  }

  // tools/call 调用（结果取 text 内容拼接，无 content 时返回原始 result）。
  async callTool(name: string, args?: unknown): Promise<unknown> {
    const result = (await this.request("tools/call", { name, arguments: args ?? {} })) as {
      content?: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    if (result.isError) throw new Error("工具返回错误: " + name);
    if (Array.isArray(result.content)) {
      return result.content.map((c) => c.text ?? "").join("");
    }
    return result;
  }

  // 刷新工具清单（心跳探测复用，MCP 分册 §4.3）。
  async refreshTools(): Promise<McpToolInfo[]> {
    const listResult = (await this.request("tools/list", {})) as { tools: McpToolInfo[] };
    this.tools = listResult.tools ?? [];
    return this.tools;
  }

  // 健康失败强制重启：关闭传输走自动重连路径。
  forceRestart(reason: string): void {
    void this.transport?.close();
    this.transport = null;
    this.onTransportClosed(new Error(reason));
  }

  get initialized(): InitResult | null {
    return this.initResult;
  }

  private setState(next: ConnState, reason?: string): void {
    const from = this.state;
    this.state = next;
    if (next === "READY") this.lastErrorMessage = undefined;
    else if ((next === "FAILED" || next === "RECONNECTING") && reason) {
      this.lastErrorMessage = reason;
    }
    log.debug({ from, to: next, reason, server: this.config.id }, "mcp.state");
    this.emit("stateChange", from, next, reason);
  }

  private wire(transport: Transport): void {
    transport.onMessage((msg) => this.route(msg));
    transport.onClose((err) => this.onTransportClosed(err));
  }

  private route(msg: JsonRpcMessage): void {
    if (!("id" in msg) || msg.id === undefined) return; // 通知忽略（S4）
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    this.pending.delete(msg.id);
    clearTimeout(pending.timer);
    const resp = msg as JsonRpcResponse;
    if (resp.error) pending.reject(new Error(resp.error.message));
    else pending.resolve(resp.result);
  }

  private request(method: string, params?: unknown): Promise<unknown> {
    if (!this.transport) return Promise.reject(new Error("传输未就绪"));
    const id = ++this.seq;
    const req = { jsonrpc: "2.0" as const, id, method, params };
    const timeoutMs = this.config.timeout?.requestMs ?? 60000;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("请求超时: " + method));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      const rejectSend = (error: unknown): void => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      };
      try {
        const sent = this.transport!.send(req);
        if (sent instanceof Promise) void sent.catch(rejectSend);
      } catch (error) {
        rejectSend(error);
      }
    });
  }

  private notify(method: string, params?: unknown): void {
    try {
      const sent = this.transport?.send({ jsonrpc: "2.0", method, params });
      if (sent instanceof Promise) void sent.catch(() => undefined);
    } catch {
      // 同步发送错误会通过 transport close/state 事件反映；通知本身不阻断主请求。
    }
  }

  private async handshake(): Promise<{ init: InitResult; tools: McpToolInfo[] }> {
    this.setState("INITIALIZING");
    const init = (await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    })) as InitResult;
    this.initResult = init;
    this.notify("notifications/initialized");
    const listResult = (await this.request("tools/list", {})) as { tools: McpToolInfo[] };
    this.tools = listResult.tools ?? [];
    return { init, tools: this.tools };
  }

  async connect(): Promise<void> {
    if (this.state === "READY" || this.state === "DISABLED") return;
    this.closedByUser = false;
    this.setState(this.config.transport === "stdio" ? "SPAWNING" : "CONNECTING");
    try {
      // 每次建连都重新解析凭证：用户改完 Token 手动重连即可生效，不必重启应用。
      const transport = this.transportFactory(await this.prepareConfig(this.config));
      this.wire(transport);
      this.transport = transport;
      await transport.start();
      const { init, tools } = await withSpan("mcp.initialize." + this.config.id, async () =>
        this.handshake(),
      );
      this.setState("READY", "initialize 完成");
      this.emit("ready", { init, tools });
    } catch (err) {
      this.setState("FAILED", err instanceof Error ? err.message : String(err));
      this.emit("failed", err);
      throw err;
    }
  }

  private onTransportClosed(err?: Error): void {
    if (this.closedByUser || this.state === "DISABLED") return;
    this.transport = null;
    const closeError = err ?? new Error("传输连接已关闭");
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(closeError);
    }
    this.pending.clear();
    const retryMax = this.config.retry?.max ?? 3;
    if (this.reconnectAttempts >= retryMax) {
      this.setState("FAILED", "重连超限: " + closeError.message);
      this.emit("failed", closeError);
      return;
    }
    this.reconnectAttempts += 1;
    const backoff = (this.config.retry?.backoffMs ?? 500) * Math.pow(2, this.reconnectAttempts - 1);
    this.setState(
      "RECONNECTING",
      "第 " + this.reconnectAttempts + " 次重连（" + backoff + "ms 后）: " + closeError.message,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch(() => undefined);
    }, backoff);
  }

  async retry(): Promise<void> {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const previousTransport = this.transport;
    this.transport = null;
    try {
      await previousTransport?.close();
    } catch {
      // 旧连接已经失败，关闭失败不应阻断用户发起的新连接。
    }
    const retryError = new Error("连接正在手动重连");
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(retryError);
    }
    this.pending.clear();
    this.initResult = null;
    this.tools = [];
    this.reconnectAttempts = 0;
    if (this.state === "FAILED") this.setState("IDLE");
    this.closedByUser = false;
    await this.connect();
  }

  disable(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    void this.transport?.close();
    this.transport = null;
    this.setState("DISABLED");
  }

  async close(): Promise<void> {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    await this.transport?.close();
    this.transport = null;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("连接已关闭"));
    }
    this.pending.clear();
  }
}

// 临时连接测试（MCP 分册 §4.2）：不注册、不落库，返回协议版本/能力/工具/延迟。
export async function testConnection(
  config: McpServerConfig,
  factory: (c: McpServerConfig) => Transport = createTransport,
  prepareConfig?: (c: McpServerConfig) => Promise<McpServerConfig>,
): Promise<TestConnectionResult> {
  const start = Date.now();
  const conn = new McpConnection({ ...config, enabled: true }, factory, prepareConfig);
  await conn.connect();
  const result: TestConnectionResult = {
    protocolVersion: conn.initialized?.protocolVersion ?? "unknown",
    capabilities: conn.initialized?.capabilities ?? {},
    tools: conn.toolList,
    latencyMs: Date.now() - start,
  };
  await conn.close();
  return result;
}
