// Streamable HTTP 传输（MCP 分册 §4.2）：POST JSON-RPC，兼容 SSE 响应流解析。
import { createLogger, redactText } from "@mx/shared-telemetry";
import type { JsonRpcMessage } from "../types";
import type { Transport } from "./transport";

const log = createLogger("mcp.transport.http");

export interface HttpOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

function parseSse(text: string): JsonRpcMessage[] {
  const out: JsonRpcMessage[] = [];
  for (const block of text.split(/\n\n/)) {
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        try {
          out.push(JSON.parse(line.slice(5).trim()) as JsonRpcMessage);
        } catch {
          // 忽略非 JSON data
        }
      }
    }
  }
  return out;
}

function readableError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(String(error));
  const cause = (error as Error & { cause?: unknown }).cause;
  const causeMessage = cause instanceof Error ? cause.message : "";
  return new Error(redactText(causeMessage ? `${error.message}: ${causeMessage}` : error.message));
}

export class HttpTransport implements Transport {
  private readonly messageCbs = new Set<(msg: JsonRpcMessage) => void>();
  private readonly closeCbs = new Set<(err?: Error) => void>();
  private closed = false;
  private sessionId: string | undefined;
  private protocolVersion: string | undefined;

  constructor(private readonly options: HttpOptions) {}

  async start(): Promise<void> {
    // 无长连接；send 即请求。start 做一次可达性探测由上层决定，这里直接视为就绪。
  }

  async send(msg: JsonRpcMessage): Promise<void> {
    if (this.closed) throw new Error("http 传输已关闭");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 60000);
    try {
      const resp = await fetch(this.options.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...this.options.headers,
          ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
          ...(this.protocolVersion ? { "mcp-protocol-version": this.protocolVersion } : {}),
        },
        body: JSON.stringify(msg),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const detail = redactText((await resp.text()).trim()).slice(0, 300);
        throw new Error(
          "HTTP " + resp.status + " " + resp.statusText + (detail ? ": " + detail : ""),
        );
      }
      if ("method" in msg && msg.method === "initialize") {
        this.sessionId = resp.headers.get("mcp-session-id") ?? undefined;
      }
      const text = await resp.text();
      if (!text.trim()) return;
      const contentType = resp.headers.get("content-type") ?? "";
      const msgs: JsonRpcMessage[] = contentType.includes("text/event-stream")
        ? parseSse(text)
        : [JSON.parse(text) as JsonRpcMessage];
      if ("method" in msg && msg.method === "initialize") {
        for (const response of msgs) {
          if (!("result" in response) || !response.result) continue;
          const result = response.result as { protocolVersion?: unknown };
          if (typeof result.protocolVersion === "string") {
            this.protocolVersion = result.protocolVersion;
            break;
          }
        }
      }
      for (const m of msgs) for (const cb of this.messageCbs) cb(m);
    } catch (error) {
      const err = readableError(error);
      log.warn({ err }, "http 请求失败");
      for (const cb of this.closeCbs) cb(err);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  onMessage(cb: (msg: JsonRpcMessage) => void): void {
    this.messageCbs.add(cb);
  }

  onClose(cb: (err?: Error) => void): void {
    this.closeCbs.add(cb);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.sessionId = undefined;
    this.protocolVersion = undefined;
  }
}
