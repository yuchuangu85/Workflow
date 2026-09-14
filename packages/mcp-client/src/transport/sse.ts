// Legacy HTTP+SSE transport: GET advertises an endpoint, POST sends JSON-RPC to that exact endpoint.
import { createLogger, redactText } from "@jira/shared-telemetry";
import type { JsonRpcMessage } from "../types";
import { consumeSse, type SseEvent } from "./event-stream";
import { assertMcpUrl, assertSameOriginMcpUrl, buildMcpHeaders } from "./security";
import type { Transport } from "./transport";

const log = createLogger("mcp.transport.sse");
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_EVENT_BYTES = 1_048_576;
const DEFAULT_MAX_ERROR_BYTES = 16_384;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_MS = 250;

export interface SseOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxEventBytes?: number;
  maxErrorBytes?: number;
  maxReconnectAttempts?: number;
  reconnectDeadlineMs?: number;
}

function messageId(msg: JsonRpcMessage): number | string | undefined {
  return "id" in msg ? msg.id : undefined;
}

function safeError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(redactText(String(error)));
  const cause = (error as Error & { cause?: unknown }).cause;
  const detail = cause instanceof Error ? `${error.message}: ${cause.message}` : error.message;
  return new Error(redactText(detail));
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  let completed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        return text + decoder.decode();
      }
      total += value.byteLength;
      if (total > maxBytes) throw new Error("HTTP 错误响应超过大小限制");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class SseTransport implements Transport {
  private readonly messageCbs = new Set<(msg: JsonRpcMessage) => void>();
  private readonly closeCbs = new Set<(err?: Error) => void>();
  private readonly controllers = new Set<AbortController>();
  private readonly requestControllers = new Map<number | string, AbortController>();
  private readonly closeController = new AbortController();
  private readonly baseUrl: URL;
  private endpointUrl: URL | undefined;
  private lastEventId: string | undefined;
  private retryMs = DEFAULT_RETRY_MS;
  private closed = false;
  private closeNotified = false;
  private receiveTask: Promise<void> | undefined;
  private endpointResolve: (() => void) | undefined;
  private endpointReject: ((error: Error) => void) | undefined;

  constructor(private readonly options: SseOptions) {
    this.baseUrl = assertMcpUrl(options.url);
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error("sse 传输已关闭");
    if (this.receiveTask) return this.waitForEndpoint();
    const endpointReady = new Promise<void>((resolve, reject) => {
      this.endpointResolve = resolve;
      this.endpointReject = reject;
    });
    this.receiveTask = this.receiveLoop().catch((error: unknown) => {
      const err = safeError(error);
      this.endpointReject?.(err);
      this.notifyClose(err);
    });
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        endpointReady,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("SSE endpoint 握手超时")), timeoutMs);
        }),
      ]);
    } catch (error) {
      await this.close();
      throw safeError(error);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async waitForEndpoint(): Promise<void> {
    if (this.endpointUrl) return;
    throw new Error("SSE endpoint 尚未就绪");
  }

  private async receiveLoop(): Promise<void> {
    const maxRetries = this.options.maxReconnectAttempts ?? DEFAULT_MAX_RETRIES;
    const deadlineMs = this.options.reconnectDeadlineMs ?? 30_000;
    let attempts = 0;
    let deadline = Date.now() + deadlineMs;
    while (!this.closed) {
      if (attempts > maxRetries || Date.now() > deadline) {
        throw new Error("SSE 重连超过限制");
      }
      if (attempts > 0) {
        this.assertRetryWithinDeadline(deadline);
        await this.delay(this.retryMs);
      }
      const controller = this.trackController();
      let receivedEvent = false;
      try {
        const response = await fetch(this.baseUrl, {
          method: "GET",
          headers: buildMcpHeaders(this.options.headers, {
            accept: "text/event-stream",
            "content-type": undefined,
            "mcp-session-id": undefined,
            "mcp-protocol-version": undefined,
            "last-event-id": this.lastEventId,
          }),
          redirect: "manual",
          signal: controller.signal,
        });
        if (response.status >= 300 && response.status < 400)
          throw new Error("SSE GET 不允许重定向");
        if (!response.ok) {
          const detail = redactText(await readBoundedText(response, this.maxErrorBytes())).slice(
            0,
            300,
          );
          throw new Error(`SSE GET HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
        }
        if (
          !(response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")
        ) {
          throw new Error("SSE GET 返回了错误的 Content-Type");
        }
        await consumeSse(
          response,
          (event) => {
            receivedEvent = true;
            this.handleEvent(event);
          },
          controller.signal,
          this.options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES,
        );
        if (this.closed) return;
        attempts = receivedEvent ? 1 : attempts + 1;
        if (receivedEvent) deadline = Date.now() + deadlineMs;
      } catch (error) {
        if (this.closed || controller.signal.aborted) return;
        if (!this.endpointUrl) throw error;
        attempts += 1;
        log.warn({ err: safeError(error) }, "sse 事件流断开，准备重连");
      } finally {
        controller.abort();
        this.controllers.delete(controller);
      }
    }
  }

  private handleEvent(event: SseEvent): void {
    if (event.id !== undefined) this.lastEventId = event.id;
    if (event.retry !== undefined) this.retryMs = event.retry;
    if (event.event === "endpoint") {
      const endpoint = assertSameOriginMcpUrl(event.data.trim(), this.baseUrl);
      this.endpointUrl = endpoint;
      this.endpointResolve?.();
      this.endpointResolve = undefined;
      this.endpointReject = undefined;
      return;
    }
    if (!event.data.trim()) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(event.data) as JsonRpcMessage;
    } catch {
      throw new Error("SSE message 事件包含无效 JSON");
    }
    for (const cb of this.messageCbs) cb(msg);
  }

  async send(msg: JsonRpcMessage): Promise<void> {
    if (this.closed) throw new Error("sse 传输已关闭");
    const endpoint = this.endpointUrl;
    if (!endpoint) throw new Error("SSE endpoint 尚未就绪");
    const controller = this.trackController();
    const id = messageId(msg);
    if (id !== undefined) this.requestControllers.set(id, controller);
    const timer = setTimeout(
      () => controller.abort(),
      this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    );
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: buildMcpHeaders(this.options.headers, {
          accept: undefined,
          "content-type": "application/json",
          "mcp-session-id": undefined,
          "mcp-protocol-version": undefined,
          "last-event-id": undefined,
        }),
        body: JSON.stringify(msg),
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) throw new Error("SSE POST 不允许重定向");
      if (!response.ok) {
        const detail = redactText(await readBoundedText(response, this.maxErrorBytes())).slice(
          0,
          300,
        );
        throw new Error(`SSE POST HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
      }
      await readBoundedText(response, this.maxErrorBytes());
    } catch (error) {
      throw safeError(error);
    } finally {
      clearTimeout(timer);
      controller.abort();
      this.controllers.delete(controller);
      if (id !== undefined && this.requestControllers.get(id) === controller) {
        this.requestControllers.delete(id);
      }
    }
  }

  cancelRequest(id: number | string): void {
    this.requestControllers.get(id)?.abort();
  }

  onMessage(cb: (msg: JsonRpcMessage) => void): void {
    this.messageCbs.add(cb);
  }

  onClose(cb: (err?: Error) => void): void {
    this.closeCbs.add(cb);
  }

  private trackController(): AbortController {
    const controller = new AbortController();
    this.controllers.add(controller);
    return controller;
  }

  private maxErrorBytes(): number {
    return this.options.maxErrorBytes ?? DEFAULT_MAX_ERROR_BYTES;
  }

  private assertRetryWithinDeadline(deadline: number): void {
    if (this.retryMs > deadline - Date.now()) {
      throw new Error("SSE retry 超出重连 deadline");
    }
  }

  private async delay(ms: number): Promise<void> {
    if (ms <= 0 || this.closed) return;
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.closeController.signal.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.closeController.signal.addEventListener("abort", finish, { once: true });
    });
  }

  private notifyClose(err?: Error): void {
    if (this.closed || this.closeNotified) return;
    this.closeNotified = true;
    for (const cb of this.closeCbs) cb(err);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeController.abort();
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
    this.requestControllers.clear();
    this.endpointReject?.(new Error("SSE 传输已关闭"));
    await this.receiveTask?.catch(() => undefined);
    this.endpointUrl = undefined;
  }
}
