// SSE 传输（基础版）：事件流 GET 接收 + 消息 POST 发送（legacy SSE 简化，完整握手 S5 补齐）。
import { createLogger } from "@mx/shared-telemetry";
import type { JsonRpcMessage } from "../types";
import type { Transport } from "./transport";

const log = createLogger("mcp.transport.sse");

export interface SseOptions {
  url: string;
  headers?: Record<string, string>;
}

export class SseTransport implements Transport {
  private readonly messageCbs = new Set<(msg: JsonRpcMessage) => void>();
  private readonly closeCbs = new Set<(err?: Error) => void>();
  private closed = false;

  constructor(private readonly options: SseOptions) {}

  async start(): Promise<void> {
    // 基础版：GET 事件流异步挂起，逐行解析 data 帧。
    void (async () => {
      try {
        const resp = await fetch(this.options.url, {
          headers: { accept: "text/event-stream", ...this.options.headers },
        });
        if (!resp.ok || !resp.body) throw new Error("SSE 握手失败 " + resp.status);
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop() ?? "";
          for (const line of lines) {
            if (line.startsWith("data:")) {
              try {
                const msg = JSON.parse(line.slice(5).trim()) as JsonRpcMessage;
                for (const cb of this.messageCbs) cb(msg);
              } catch {
                // 忽略非 JSON data
              }
            }
          }
        }
      } catch (err) {
        log.warn({ err }, "sse 事件流断开");
        for (const cb of this.closeCbs) cb(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  }

  async send(msg: JsonRpcMessage): Promise<void> {
    if (this.closed) throw new Error("sse 传输已关闭");
    await fetch(this.options.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.options.headers },
      body: JSON.stringify(msg),
    });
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
