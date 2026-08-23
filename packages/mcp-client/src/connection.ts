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

  constructor(
    private readonly config: McpServerConfig,
    private readonly transportFactory: (c: McpServerConfig) => Transport = createTransport,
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
      this.transport!.send(req);
    });
  }

  private notify(method: string, params?: unknown): void {
    this.transport?.send({ jsonrpc: "2.0", method, params });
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
      const transport = this.transportFactory(this.config);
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
    const retryMax = this.config.retry?.max ?? 3;
    if (this.reconnectAttempts >= retryMax) {
      this.setState("FAILED", "重连超限: " + (err?.message ?? ""));
      this.emit("failed", err ?? new Error("重连超限"));
      return;
    }
    this.reconnectAttempts += 1;
    const backoff = (this.config.retry?.backoffMs ?? 500) * Math.pow(2, this.reconnectAttempts - 1);
    this.setState(
      "RECONNECTING",
      "第 " + this.reconnectAttempts + " 次重连（" + backoff + "ms 后）",
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch(() => undefined);
    }, backoff);
  }

  retry(): Promise<void> {
    this.reconnectAttempts = 0;
    if (this.state === "FAILED") this.setState("IDLE");
    return this.connect();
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
): Promise<TestConnectionResult> {
  const start = Date.now();
  const conn = new McpConnection({ ...config, enabled: true }, factory);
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
