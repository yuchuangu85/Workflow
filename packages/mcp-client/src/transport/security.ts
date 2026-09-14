import { isIP } from "node:net";

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  if (normalized === "localhost" || normalized === "[::1]" || normalized === "::1") return true;
  if (isIP(normalized) !== 4) return false;
  const firstOctet = Number(normalized.split(".", 1)[0]);
  return firstOctet === 127;
}

/** Validate an MCP network URL and return its normalized URL form. */
export function assertMcpUrl(value: string | URL): URL {
  let url: URL;
  try {
    url = value instanceof URL ? new URL(value.href) : new URL(value);
  } catch {
    throw new Error("MCP URL 无效");
  }
  if (url.username || url.password) throw new Error("MCP URL 不允许包含凭证");
  if (url.hash) throw new Error("MCP URL 不允许包含片段");
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && isLoopbackHostname(url.hostname))
  ) {
    throw new Error("MCP URL 必须使用 HTTPS；HTTP 仅允许严格回环地址");
  }
  return url;
}

export function assertSameOriginMcpUrl(value: string, base: URL): URL {
  const resolved = assertMcpUrl(new URL(value, base));
  if (resolved.origin !== base.origin) throw new Error("MCP 服务返回了跨源 endpoint");
  return resolved;
}

export function buildMcpHeaders(
  userHeaders: Record<string, string> | undefined,
  reserved: Record<string, string | undefined>,
): Headers {
  const headers = new Headers(userHeaders);
  for (const [name, value] of Object.entries(reserved)) {
    if (value === undefined) headers.delete(name);
    else headers.set(name, value);
  }
  return headers;
}
