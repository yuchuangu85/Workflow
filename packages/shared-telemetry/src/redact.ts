// 敏感信息脱敏（日志分册 §10）。S2 最小版：键名匹配 + 通用 token 模式；S3 扩展完整规则管线。
export const SENSITIVE_KEY_PATTERN =
  /(authorization|api[_-]?key|pat|token|password|secret|cookie|x-api-key)/i;

const TOKEN_PATTERNS: RegExp[] = [
  /(sk|ghp|glpat|xox[bap])[-_][A-Za-z0-9]{12,}/g,
  /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._-]{8,}/gi,
];

export const REDACTED = "[REDACTED]";

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key);
}

export function redactText(text: string): string {
  let out = text;
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  return out;
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactText(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (value instanceof Error) {
    const error: Record<string, unknown> = {
      name: redactText(value.name),
      message: redactText(value.message),
    };
    if (value.stack) error.stack = redactText(value.stack);
    if ("cause" in value && value.cause !== undefined) {
      error.cause = redactValue(value.cause, seen);
    }
    seen.delete(value);
    return error;
  }
  if (Array.isArray(value)) {
    const out = value.map((entry) => redactValue(entry, seen));
    seen.delete(value);
    return out;
  }

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSensitiveKey(key) ? REDACTED : redactValue(entry, seen);
  }
  seen.delete(value);
  return out;
}

// 递归脱敏对象中敏感键的值；返回深拷贝，不改原对象。
export function redactObject<T>(value: T): T {
  return redactValue(value, new WeakSet<object>()) as T;
}
