// Formatter：err 序列化 + 大对象截断（日志分册 §5.1）。
import { redactObject } from "./redact";

export function serializeError(err: unknown): Record<string, unknown> {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message,
      stack: err.stack?.split("\n").slice(0, 20).join("\n"),
      cause: err.cause ? serializeError(err.cause) : undefined,
    };
  }
  return { value: String(err) };
}

export function truncate(value: unknown, maxLen = 8192): unknown {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  if (typeof value === "string") return s.length > maxLen ? s.slice(0, maxLen) + "…[截断]" : value;
  return value;
}

export function formatForLog(value: unknown): unknown {
  if (value instanceof Error) return serializeError(value);
  return truncate(redactObject(value));
}
