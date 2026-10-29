import { randomUUID } from "node:crypto";
import {
  IPC_EVENT_WINDOW_MS,
  IPC_CHANNEL_ALLOWLIST,
  IPC_TOPIC_ALLOWLIST,
  MAX_IPC_EVENT_BYTES,
  MAX_IPC_PAYLOAD_BYTES,
  MAX_IPC_RESPONSE_BYTES,
  SlidingWindowRateLimiter,
  assertJsonSize,
  assertIpcPayloadSchema,
  isAllowedChannel,
  isAllowedTopic,
  isIpcEnvelope,
  makeError,
  makeResponse,
  safeMeta,
  toIpcError,
  TypedError,
} from "@jira/shared-ipc";
import type { IpcEnvelope } from "@jira/shared-ipc";
import { runWithTrace } from "@jira/shared-telemetry";

export interface IpcMainHandlePort {
  handle(
    channel: string,
    listener: (event: unknown, payload: unknown) => unknown | Promise<unknown>,
  ): void;
}

/** Close admission before shutdown and retain every accepted business invocation until settled. */
export function createDrainingIpcMain(ipcMain: IpcMainHandlePort): IpcMainHandlePort & { drain(): Promise<void> } {
  const flights = new Set<Promise<unknown>>();
  let closing = false;
  return {
    handle(channel, listener) {
      ipcMain.handle(channel, (event, payload) => {
        if (closing) throw new TypedError("E_TASK_STATE", "宿主正在关闭，不能接纳新操作");
        const flight = Promise.resolve().then(() => listener(event, payload));
        flights.add(flight);
        void flight.then(() => flights.delete(flight), () => flights.delete(flight));
        return flight;
      });
    },
    async drain() {
      closing = true;
      await Promise.allSettled([...flights]);
    },
  };
}

export interface IpcInvocationRecord {
  channel: string;
  requestId: string;
  traceId: string;
  taskId?: string;
  durationMs: number;
  status: "ok" | "failed";
  errorCode?: string;
}

export interface SecureIpcMainOptions {
  isTrustedSender: (event: unknown) => boolean;
  maxPayloadBytes?: number;
  maxResponseBytes?: number;
  onInvocation?: (record: IpcInvocationRecord) => void;
}

function requestIdOf(value: unknown): string {
  if (isIpcEnvelope(value) && value.kind === "req" && value.requestId.trim())
    return value.requestId;
  return randomUUID();
}

function requestOf(channel: string, value: unknown): Extract<IpcEnvelope, { kind: "req" }> | null {
  if (!isIpcEnvelope(value) || value.kind !== "req") return null;
  if (value.channel !== channel || value.requestId.trim().length === 0) return null;
  return value;
}

/**
 * Main-process registration boundary. All production handlers are installed through this
 * adapter; individual business handlers continue to receive their original payload shape.
 */
export function createSecureIpcMain(
  ipcMain: IpcMainHandlePort,
  options: SecureIpcMainOptions,
): IpcMainHandlePort {
  const maxPayloadBytes = options.maxPayloadBytes ?? MAX_IPC_PAYLOAD_BYTES;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_IPC_RESPONSE_BYTES;
  const invokeLimiters = new Map<number, SlidingWindowRateLimiter>();

  return {
    handle(channel, listener) {
      if (!isAllowedChannel(channel)) {
        throw new Error(`IPC channel 未声明: ${channel}`);
      }
      ipcMain.handle(channel, async (event, incoming) => {
        const requestId = requestIdOf(incoming);
        const request = requestOf(channel, incoming);
        if (!request) return makeError(requestId, "E_VALIDATION", "IPC 请求信封无效");
        if (!options.isTrustedSender(event)) {
          return makeError(requestId, "E_PERMISSION", "未授权的 IPC 调用方", request.meta);
        }
        const senderId = (event as { sender?: { id?: unknown } } | undefined)?.sender?.id;
        if (typeof senderId === "number") {
          let limiter = invokeLimiters.get(senderId);
          if (!limiter) {
            limiter = new SlidingWindowRateLimiter(120, IPC_EVENT_WINDOW_MS);
            invokeLimiters.set(senderId, limiter);
          }
          if (!limiter.tryConsume())
            return makeError(requestId, "E_CONFLICT", "IPC 请求过于频繁", request.meta);
        }
        const meta = safeMeta(request.meta);
        const traceId = meta.traceId ?? `ipc-${request.requestId}`;
        const startedAt = Date.now();
        const report = (record: IpcInvocationRecord): void => {
          try {
            options.onInvocation?.(record);
          } catch {
            // Telemetry must never change IPC behavior.
          }
        };
        try {
          assertIpcPayloadSchema(request.payload);
          assertJsonSize(request.payload, maxPayloadBytes, "IPC 请求载荷");
          const data = await runWithTrace(
            { traceId, ...(meta.taskId ? { taskId: meta.taskId } : {}) },
            () => Promise.resolve(listener(event, request.payload)),
          );
          assertJsonSize(data, maxResponseBytes, "IPC 响应载荷");
          report({
            channel,
            requestId: request.requestId,
            traceId,
            ...(meta.taskId ? { taskId: meta.taskId } : {}),
            durationMs: Date.now() - startedAt,
            status: "ok",
          });
          return makeResponse(request.requestId, data, { ...meta, traceId });
        } catch (error) {
          const ipcError = toIpcError(error);
          report({
            channel,
            requestId: request.requestId,
            traceId,
            ...(meta.taskId ? { taskId: meta.taskId } : {}),
            durationMs: Date.now() - startedAt,
            status: "failed",
            errorCode: ipcError.code,
          });
          return {
            kind: "err",
            requestId,
            ok: false,
            error: ipcError,
            meta: safeMeta({ ...meta, traceId }),
          } satisfies IpcEnvelope;
        }
      });
    },
  };
}

export interface TrustedRendererGuardOptions {
  trustedWebContentsIds: () => ReadonlySet<number>;
  developmentUrl?: string;
}

/** Exact sender + frame origin check; URL prefixes are deliberately not accepted. */
export function createTrustedRendererGuard(
  options: TrustedRendererGuardOptions,
): (event: unknown) => boolean {
  const developmentOrigin = (() => {
    if (!options.developmentUrl) return undefined;
    try {
      return new URL(options.developmentUrl).origin;
    } catch {
      return undefined;
    }
  })();
  return (event) => {
    const value = event as
      | {
          sender?: { id?: unknown; isDestroyed?: () => boolean; getURL?: () => string };
          senderFrame?: { url?: unknown; parent?: unknown };
        }
      | undefined;
    const sender = value?.sender;
    if (!sender || typeof sender.id !== "number" || !options.trustedWebContentsIds().has(sender.id))
      return false;
    if (sender.isDestroyed?.()) return false;
    const frame = value?.senderFrame;
    if (!frame || frame.parent) return false;
    const frameUrl = typeof frame.url === "string" ? frame.url : sender.getURL?.();
    if (!frameUrl) return false;
    try {
      const parsed = new URL(frameUrl);
      if (parsed.protocol === "file:") return true;
      return developmentOrigin !== undefined && parsed.origin === developmentOrigin;
    } catch {
      return false;
    }
  };
}

/** Broadcast boundary: only declared topics and bounded JSON events reach a renderer. */
export function createSecureBroadcast(
  send: (topic: string, envelope: IpcEnvelope) => void,
): (topic: string, payload: unknown) => void {
  const limiter = new SlidingWindowRateLimiter(120, IPC_EVENT_WINDOW_MS);
  return (topic, payload) => {
    if (!isAllowedTopic(topic)) return;
    try {
      assertJsonSize(payload, MAX_IPC_EVENT_BYTES, "IPC 事件载荷");
    } catch {
      return;
    }
    if (!limiter.tryConsume()) return;
    send(topic, {
      kind: "evt",
      eventId: randomUUID(),
      topic,
      payload,
      meta: { ts: Date.now() },
    });
  };
}

export function isDeclaredChannel(channel: string): boolean {
  return IPC_CHANNEL_ALLOWLIST.has(channel);
}

export function isDeclaredTopic(topic: string): boolean {
  return IPC_TOPIC_ALLOWLIST.has(topic);
}
