import { CHANNELS, TOPICS } from "./channels";
import { TypedError } from "./errors";
import { isIpcErrorCode } from "./protocol";
import type { IpcError, IpcErrorCode, IpcEnvelope, IpcMeta } from "./protocol";

/** Conservative limits for the JSON IPC transport. Large artifacts must use a file handle. */
export const MAX_IPC_PAYLOAD_BYTES = 1024 * 1024;
export const MAX_IPC_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_IPC_EVENT_BYTES = 256 * 1024;
export const MAX_SUBSCRIPTIONS_PER_RENDERER = 32;
export const MAX_IPC_EVENTS_PER_WINDOW = 120;
export const IPC_EVENT_WINDOW_MS = 10_000;

function flatten(value: unknown, output: string[]): void {
  if (typeof value === "string") {
    output.push(value);
    return;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  for (const child of Object.values(value as Record<string, unknown>)) flatten(child, output);
}

export function flattenChannelNames(): readonly string[] {
  const names: string[] = [];
  flatten(CHANNELS, names);
  return names;
}

export function flattenTopicNames(): readonly string[] {
  const names: string[] = [];
  flatten(TOPICS, names);
  return names;
}

export const IPC_CHANNEL_ALLOWLIST = new Set(flattenChannelNames());
export const IPC_TOPIC_ALLOWLIST = new Set(flattenTopicNames());

export function isAllowedChannel(channel: unknown): channel is string {
  return typeof channel === "string" && IPC_CHANNEL_ALLOWLIST.has(channel);
}

export function isAllowedTopic(topic: unknown): topic is string {
  return typeof topic === "string" && IPC_TOPIC_ALLOWLIST.has(topic);
}

/** Returns UTF-8 JSON bytes, or null when the value cannot cross Electron's JSON boundary. */
export function jsonByteLength(value: unknown): number | null {
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? null : new TextEncoder().encode(encoded).byteLength;
  } catch {
    return null;
  }
}

/** Every v1 IPC request uses an object payload; binary/large values must use an artifact handle. */
export function assertIpcPayloadSchema(
  payload: unknown,
): asserts payload is Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypedError("E_VALIDATION", "IPC 请求载荷必须是对象");
  }
}

export function assertJsonSize(value: unknown, limit: number, label = "IPC payload"): void {
  const bytes = jsonByteLength(value);
  if (bytes === null) throw new TypedError("E_VALIDATION", `${label} 必须是可序列化的 JSON 值`);
  if (bytes > limit) throw new TypedError("E_PAYLOAD_TOO_LARGE", `${label} 不能超过 ${limit} 字节`);
}

export function safeMeta(meta: unknown, now = Date.now()): IpcMeta {
  const input = meta && typeof meta === "object" ? (meta as Record<string, unknown>) : {};
  return {
    ...(typeof input.taskId === "string" && input.taskId.length <= 256
      ? { taskId: input.taskId }
      : {}),
    ...(typeof input.traceId === "string" && input.traceId.length <= 256
      ? { traceId: input.traceId }
      : {}),
    ...(typeof input.correlationId === "string" && input.correlationId.length <= 256
      ? { correlationId: input.correlationId }
      : {}),
    ts: now,
  };
}

export function makeResponse(requestId: string, data: unknown, meta?: unknown): IpcEnvelope {
  return { kind: "res", requestId, ok: true, data, meta: safeMeta(meta) };
}

export function makeError(
  requestId: string,
  code: IpcErrorCode,
  message: string,
  meta?: unknown,
  detail?: string,
): IpcEnvelope {
  const error: IpcError = { code, message, ...(detail ? { detail } : {}) };
  return { kind: "err", requestId, ok: false, error, meta: safeMeta(meta) };
}

export function toIpcError(error: unknown): IpcError {
  if (error instanceof TypedError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.detail ? { detail: error.detail } : {}),
    };
  }
  if (error && typeof error === "object") {
    const value = error as { code?: unknown; message?: unknown };
    if (isIpcErrorCode(value.code)) {
      return {
        code: value.code,
        message: typeof value.message === "string" ? value.message : "IPC 调用失败",
      };
    }
    if (typeof value.message === "string") return { code: "E_INTERNAL", message: value.message };
  }
  return { code: "E_INTERNAL", message: "IPC 调用失败" };
}

export class SlidingWindowRateLimiter {
  private readonly timestamps: number[] = [];
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  tryConsume(now = Date.now()): boolean {
    while (this.timestamps.length > 0 && this.timestamps[0]! <= now - this.windowMs)
      this.timestamps.shift();
    if (this.timestamps.length >= this.limit) return false;
    this.timestamps.push(now);
    return true;
  }
}
