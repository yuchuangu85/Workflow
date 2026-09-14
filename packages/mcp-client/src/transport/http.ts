// Streamable HTTP transport for the MCP 2025-03-26, 2025-06-18 and 2025-11-25 session family.
import { createLogger, redactText } from "@jira/shared-telemetry";
import type { JsonRpcMessage } from "../types";
import { consumeSse, type SseEvent } from "./event-stream";
import { assertMcpUrl, buildMcpHeaders } from "./security";
import { SseTransport } from "./sse";
import type { Transport } from "./transport";

const log = createLogger("mcp.transport.http");
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_JSON_BYTES = 1_048_576;
const DEFAULT_MAX_EVENT_BYTES = 1_048_576;
const DEFAULT_MAX_ERROR_BYTES = 16_384;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_RETRY_MS = 250;

export interface HttpOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxJsonBytes?: number;
  maxEventBytes?: number;
  maxErrorBytes?: number;
  maxReconnectAttempts?: number;
  reconnectDeadlineMs?: number;
  notificationStream?: boolean;
}

function isRequest(msg: JsonRpcMessage): msg is JsonRpcMessage & { id: number | string } {
  return "id" in msg && msg.id !== undefined && "method" in msg;
}

function isInitialize(msg: JsonRpcMessage): boolean {
  return "method" in msg && msg.method === "initialize";
}

function isInitializedNotification(msg: JsonRpcMessage): boolean {
  return "method" in msg && msg.method === "notifications/initialized";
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
      if (total > maxBytes) throw new Error("HTTP 响应超过大小限制");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export class HttpTransport implements Transport {
  private readonly messageCbs = new Set<(msg: JsonRpcMessage) => void>();
  private readonly closeCbs = new Set<(err?: Error) => void>();
  private readonly controllers = new Set<AbortController>();
  private readonly requestControllers = new Map<number | string, AbortController>();
  private readonly cancelledRequests = new Set<number | string>();
  private readonly closeController = new AbortController();
  private readonly url: URL;
  private closed = false;
  private closeNotified = false;
  private sessionId: string | undefined;
  private protocolVersion: string | undefined;
  private notificationTask: Promise<void> | undefined;
  private legacy: SseTransport | undefined;
  private legacyNegotiated = false;
  private initializeAttempted = false;

  constructor(private readonly options: HttpOptions) {
    this.url = assertMcpUrl(options.url);
  }

  async start(): Promise<void> {
    if (this.closed) throw new Error("http 传输已关闭");
  }

  async send(msg: JsonRpcMessage): Promise<void> {
    if (this.closed) throw new Error("http 传输已关闭");
    if (this.legacy) return this.legacy.send(msg);
    const controller = this.trackController();
    const firstInitialize = isInitialize(msg) && !this.initializeAttempted;
    if (isInitialize(msg)) this.initializeAttempted = true;
    const requestId = isRequest(msg) ? msg.id : undefined;
    if (requestId !== undefined) {
      this.cancelledRequests.delete(requestId);
      this.requestControllers.set(requestId, controller);
    }
    const timer = setTimeout(() => {
      if (requestId !== undefined) this.cancelRequest(requestId);
      else controller.abort();
    }, this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const response = await fetch(this.url, {
        method: "POST",
        headers: this.requestHeaders(
          "application/json, text/event-stream",
          undefined,
          undefined,
          true,
        ),
        body: JSON.stringify(msg),
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        throw new Error("MCP HTTP 不允许重定向");
      }
      if (
        firstInitialize &&
        !this.sessionId &&
        !this.legacyNegotiated &&
        (response.status === 400 || response.status === 404 || response.status === 405)
      ) {
        this.legacyNegotiated = true;
        await response.body?.cancel().catch(() => undefined);
        await this.negotiateLegacy(msg);
        return;
      }
      if (response.status === 404 && this.sessionId) {
        await response.body?.cancel().catch(() => undefined);
        this.invalidateSession(new Error("MCP session 已失效 (HTTP 404)"));
        throw new Error("MCP session 已失效 (HTTP 404)");
      }
      if (!response.ok) throw await this.responseError(response);

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!isRequest(msg)) {
        if (response.status !== 202 && response.status !== 204 && response.status !== 200) {
          throw new Error(`MCP notification 返回了意外状态 ${response.status}`);
        }
        if (response.body) await readBoundedText(response, this.maxErrorBytes());
        if (isInitializedNotification(msg)) this.startNotificationStream();
        return;
      }

      if (contentType.includes("text/event-stream")) {
        await this.consumeRequestStream(response, msg, controller);
      } else if (contentType.includes("application/json")) {
        const text = await readBoundedText(
          response,
          this.options.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES,
        );
        const parsed = this.parseJsonMessage(text);
        this.emitMessage(parsed);
        if (!this.matches(parsed, msg.id)) throw new Error("MCP 响应 id 与请求不匹配");
        this.captureInitialize(msg, parsed, response.headers.get("mcp-session-id") ?? undefined);
      } else {
        throw new Error("MCP 请求响应必须是 application/json 或 text/event-stream");
      }
    } catch (error) {
      const err = safeError(error);
      if (!this.closed && !this.closeNotified && !(this.legacy && isInitialize(msg))) {
        log.warn({ err }, "http 请求失败");
      }
      throw err;
    } finally {
      clearTimeout(timer);
      controller.abort();
      this.controllers.delete(controller);
      if (requestId !== undefined) {
        const active = this.requestControllers.get(requestId);
        active?.abort();
        if (active) this.controllers.delete(active);
        this.requestControllers.delete(requestId);
        this.cancelledRequests.delete(requestId);
      }
    }
  }

  private async negotiateLegacy(initialMessage: JsonRpcMessage): Promise<void> {
    const legacy = new SseTransport({
      url: this.url.href,
      headers: this.options.headers,
      timeoutMs: this.options.timeoutMs,
      maxEventBytes: this.options.maxEventBytes,
      maxErrorBytes: this.options.maxErrorBytes,
      maxReconnectAttempts: this.options.maxReconnectAttempts,
      reconnectDeadlineMs: this.options.reconnectDeadlineMs,
    });
    legacy.onMessage((message) => this.emitMessage(message));
    legacy.onClose((error) => this.notifyClose(error));
    await legacy.start();
    if (this.closed) {
      await legacy.close();
      throw new Error("http 传输已关闭");
    }
    this.legacy = legacy;
    await legacy.send(initialMessage);
  }

  private async consumeRequestStream(
    initialResponse: Response,
    request: JsonRpcMessage & { id: number | string },
    initialController: AbortController,
  ): Promise<void> {
    const candidateSession = initialResponse.headers.get("mcp-session-id") ?? undefined;
    let response = initialResponse;
    let controller = initialController;
    let matched: JsonRpcMessage | undefined;
    let lastEventId: string | undefined;
    let retryMs = DEFAULT_RETRY_MS;
    let attempts = 0;
    const maxRetries = this.options.maxReconnectAttempts ?? DEFAULT_MAX_RETRIES;
    const deadline =
      Date.now() +
      (this.options.reconnectDeadlineMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    for (;;) {
      if (this.cancelledRequests.has(request.id)) throw new Error("MCP 请求已取消");
      await consumeSse(
        response,
        (event) => {
          if (event.id !== undefined) lastEventId = event.id;
          if (event.retry !== undefined) retryMs = event.retry;
          const parsed = this.messageFromEvent(event);
          if (!parsed) return false;
          this.emitMessage(parsed);
          if (this.matches(parsed, request.id)) {
            matched = parsed;
            return true;
          }
          return false;
        },
        controller.signal,
        this.options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES,
      );
      if (controller !== initialController) {
        controller.abort();
        this.controllers.delete(controller);
      }
      if (matched) {
        this.captureInitialize(request, matched, candidateSession);
        return;
      }
      if (lastEventId === undefined) throw new Error("MCP SSE 响应在匹配请求前结束");
      attempts += 1;
      if (attempts > maxRetries || Date.now() > deadline)
        throw new Error("MCP SSE 请求恢复超过限制");
      this.assertRetryWithinDeadline(retryMs, deadline, "MCP SSE 请求恢复");
      await this.delay(retryMs, controller.signal);
      if (this.cancelledRequests.has(request.id)) throw new Error("MCP 请求已取消");
      controller = this.trackController();
      if (request.id !== undefined) this.requestControllers.set(request.id, controller);
      response = await fetch(this.url, {
        method: "GET",
        headers: this.requestHeaders("text/event-stream", candidateSession, lastEventId, false),
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400)
        throw new Error("MCP SSE 恢复不允许重定向");
      if (response.status === 404 && (candidateSession || this.sessionId)) {
        this.invalidateSession(new Error("MCP session 已失效 (HTTP 404)"));
        throw new Error("MCP session 已失效 (HTTP 404)");
      }
      if (!response.ok) throw await this.responseError(response);
      if (
        !(response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")
      ) {
        throw new Error("MCP SSE 恢复返回了错误的 Content-Type");
      }
    }
  }

  private startNotificationStream(): void {
    if (
      this.notificationTask ||
      this.legacy ||
      this.options.notificationStream === false ||
      this.closed
    )
      return;
    this.notificationTask = this.notificationLoop().finally(() => {
      this.notificationTask = undefined;
    });
  }

  private async notificationLoop(): Promise<void> {
    const maxRetries = this.options.maxReconnectAttempts ?? DEFAULT_MAX_RETRIES;
    const deadlineMs = this.options.reconnectDeadlineMs ?? 30_000;
    let attempts = 0;
    let lastEventId: string | undefined;
    let retryMs = DEFAULT_RETRY_MS;
    let deadline = Date.now() + deadlineMs;
    while (!this.closed && !this.legacy) {
      if (attempts > maxRetries || Date.now() > deadline) {
        this.notifyClose(new Error("MCP notification SSE 重连超过限制"));
        return;
      }
      if (attempts > 0) await this.delay(Math.min(retryMs, Math.max(0, deadline - Date.now())));
      const controller = this.trackController();
      let receivedEvent = false;
      try {
        const response = await fetch(this.url, {
          method: "GET",
          headers: this.requestHeaders("text/event-stream", undefined, lastEventId, false),
          redirect: "manual",
          signal: controller.signal,
        });
        if (response.status === 405) {
          await response.body?.cancel().catch(() => undefined);
          return;
        }
        if (response.status >= 300 && response.status < 400)
          throw new Error("MCP notification GET 不允许重定向");
        if (response.status === 404 && this.sessionId) {
          await response.body?.cancel().catch(() => undefined);
          this.invalidateSession(new Error("MCP session 已失效 (HTTP 404)"));
          return;
        }
        if (!response.ok) throw await this.responseError(response);
        if (
          !(response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")
        ) {
          throw new Error("MCP notification GET 返回了错误的 Content-Type");
        }
        await consumeSse(
          response,
          (event) => {
            if (event.id !== undefined) lastEventId = event.id;
            if (event.retry !== undefined) retryMs = event.retry;
            const parsed = this.messageFromEvent(event);
            if (parsed && ("method" in parsed || !("id" in parsed))) {
              receivedEvent = true;
              this.emitMessage(parsed);
            }
          },
          controller.signal,
          this.options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES,
        );
        if (this.closed) return;
        attempts = receivedEvent ? 1 : attempts + 1;
        if (receivedEvent) deadline = Date.now() + deadlineMs;
      } catch (error) {
        if (this.closed || controller.signal.aborted) return;
        attempts += 1;
        log.warn({ err: safeError(error) }, "notification SSE 断开，准备重连");
      } finally {
        controller.abort();
        this.controllers.delete(controller);
      }
    }
  }

  private messageFromEvent(event: SseEvent): JsonRpcMessage | undefined {
    if (!event.data.trim()) return undefined;
    return this.parseJsonMessage(event.data);
  }

  private parseJsonMessage(text: string): JsonRpcMessage {
    const trimmed = text.trimStart();
    if (trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html")) {
      throw new Error("MCP 服务返回了网页而不是 JSON，请检查 MCP URL、认证信息和登录状态");
    }
    try {
      return JSON.parse(text) as JsonRpcMessage;
    } catch {
      throw new Error("MCP 服务返回了无效 JSON");
    }
  }

  private matches(message: JsonRpcMessage, id: number | string): boolean {
    return "id" in message && message.id === id && !("method" in message);
  }

  private captureInitialize(
    request: JsonRpcMessage,
    response: JsonRpcMessage,
    sessionId: string | undefined,
  ): void {
    if (!isInitialize(request) || !isRequest(request) || !this.matches(response, request.id))
      return;
    if (!("result" in response) || !response.result || typeof response.result !== "object") return;
    const result = response.result as { protocolVersion?: unknown };
    if (typeof result.protocolVersion !== "string") return;
    this.protocolVersion = result.protocolVersion;
    this.sessionId = sessionId;
  }

  private requestHeaders(
    accept: string,
    sessionOverride?: string,
    lastEventId?: string,
    includeContentType = false,
  ): Headers {
    return buildMcpHeaders(this.options.headers, {
      accept,
      "content-type": includeContentType ? "application/json" : undefined,
      "mcp-session-id": sessionOverride ?? this.sessionId,
      "mcp-protocol-version": this.protocolVersion,
      "last-event-id": lastEventId,
    });
  }

  private async responseError(response: Response): Promise<Error> {
    const detail = redactText(await readBoundedText(response, this.maxErrorBytes()))
      .trim()
      .slice(0, 300);
    return new Error(
      `HTTP ${response.status} ${response.statusText}${detail ? `: ${detail}` : ""}`,
    );
  }

  private invalidateSession(error: Error): void {
    this.sessionId = undefined;
    this.protocolVersion = undefined;
    for (const controller of this.controllers) controller.abort();
    this.notifyClose(error);
  }

  cancelRequest(id: number | string): void {
    if (this.legacy) {
      this.legacy.cancelRequest(id);
      return;
    }
    this.cancelledRequests.add(id);
    this.requestControllers.get(id)?.abort();
  }

  onMessage(cb: (msg: JsonRpcMessage) => void): void {
    this.messageCbs.add(cb);
  }

  onClose(cb: (err?: Error) => void): void {
    this.closeCbs.add(cb);
  }

  private emitMessage(message: JsonRpcMessage): void {
    for (const cb of this.messageCbs) cb(message);
  }

  private notifyClose(err?: Error): void {
    if (this.closed || this.closeNotified) return;
    this.closeNotified = true;
    for (const cb of this.closeCbs) cb(err);
  }

  private trackController(): AbortController {
    const controller = new AbortController();
    this.controllers.add(controller);
    return controller;
  }

  private maxErrorBytes(): number {
    return this.options.maxErrorBytes ?? DEFAULT_MAX_ERROR_BYTES;
  }

  private assertRetryWithinDeadline(retryMs: number, deadline: number, operation: string): void {
    if (retryMs > deadline - Date.now()) {
      throw new Error(`${operation} retry 超出 deadline`);
    }
  }

  private async delay(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0 || this.closed || signal?.aborted) return;
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        this.closeController.signal.removeEventListener("abort", finish);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      this.closeController.signal.addEventListener("abort", finish, { once: true });
      signal?.addEventListener("abort", finish, { once: true });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closeController.abort();
    const sessionId = this.sessionId;
    const protocolVersion = this.protocolVersion;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
    this.requestControllers.clear();
    this.cancelledRequests.clear();
    if (this.legacy) {
      await this.legacy.close();
      this.legacy = undefined;
      return;
    }
    await this.notificationTask?.catch(() => undefined);
    if (sessionId) {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(),
        Math.min(this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 3_000),
      );
      try {
        const response = await fetch(this.url, {
          method: "DELETE",
          headers: buildMcpHeaders(this.options.headers, {
            accept: "application/json, text/event-stream",
            "content-type": undefined,
            "mcp-session-id": sessionId,
            "mcp-protocol-version": protocolVersion,
            "last-event-id": undefined,
          }),
          redirect: "manual",
          signal: controller.signal,
        });
        await response.body?.cancel().catch(() => undefined);
      } catch {
        // Session deletion is explicitly best effort.
      } finally {
        clearTimeout(timer);
      }
    }
    this.sessionId = undefined;
    this.protocolVersion = undefined;
  }
}
