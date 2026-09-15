// Formatter：err 序列化 + 大对象截断（日志分册 §5.1）。
import { redactObject, redactText } from "./redact";

export function serializeError(err: unknown): Record<string, unknown> {
  const serialize = (value: unknown, seen: WeakSet<object>): Record<string, unknown> => {
    if (!(value instanceof Error)) return { value: redactText(String(value)) };
    if (seen.has(value)) return { value: "[Circular]" };
    seen.add(value);
    const result = redactObject({
      name: value.name,
      message: value.message,
      stack: value.stack?.split("\n").slice(0, 20).join("\n"),
      cause: value.cause === undefined ? undefined : serialize(value.cause, seen),
    }) as Record<string, unknown>;
    seen.delete(value);
    return result;
  };
  return serialize(err, new WeakSet<object>());
}

export function truncate(value: unknown, maxLen = 8192): unknown {
  if (maxLen < 0) return "…[截断]";
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  if (serialized === undefined || serialized.length <= maxLen) return value;
  return serialized.slice(0, maxLen) + "…[截断]";
}

export function formatForLog(value: unknown): unknown {
  const redacted = value instanceof Error ? serializeError(value) : redactObject(value);
  return truncate(redacted);
}
