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

// 递归脱敏对象中敏感键的值；返回深拷贝，不改原对象。
export function redactObject<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => redactObject(v)) as unknown as T;
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k) && typeof v === "string") {
        out[k] = REDACTED;
      } else {
        out[k] = redactObject(v);
      }
    }
    return out as unknown as T;
  }
  if (typeof value === "string") return redactText(value) as unknown as T;
  return value;
}
