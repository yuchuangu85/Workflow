/** Renderer response security policy shared by packaged and development Electron windows. */
export function cspFor(devUrl?: string): string {
  let connect = "connect-src 'self'";
  if (devUrl) {
    try {
      const parsed = new URL(devUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        const websocketProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
        connect += ` ${parsed.origin} ${websocketProtocol}//${parsed.host}`;
      }
    } catch {
      // Invalid development configuration must not weaken CSP.
    }
  }
  return [
    "default-src 'self'",
    "script-src 'self'",
    // React currently emits a small number of inline style attributes; scripts remain nonce-free and
    // inline script execution is never permitted.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    connect,
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    "media-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}
