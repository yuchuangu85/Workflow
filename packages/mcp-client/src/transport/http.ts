// Streamable HTTP 传输（MCP 分册 §4.2）：POST JSON-RPC，兼容 SSE 响应流解析。
import { createLogger } from "@mx/shared-telemetry";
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

export class HttpTransport implements Transport {
  private readonly messageCbs = new Set<(msg: JsonRpcMessage) => void>();
  private readonly closeCbs = new Set<(err?: Error) => void>();
  private closed = false;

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
        },
        body: JSON.stringify(msg),
        signal: controller.signal,
      });
      if (!resp.ok) {
        throw new Error("HTTP " + resp.status + " " + resp.statusText);
      }
      const text = await resp.text();
      const contentType = resp.headers.get("content-type") ?? "";
      const msgs: JsonRpcMessage[] = contentType.includes("text/event-stream")
        ? parseSse(text)
        : [JSON.parse(text) as JsonRpcMessage];
      for (const m of msgs) for (const cb of this.messageCbs) cb(m);
    } catch (err) {
      log.warn({ err }, "http 请求失败");
      for (const cb of this.closeCbs) cb(err instanceof Error ? err : new Error(String(err)));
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
  }
}
