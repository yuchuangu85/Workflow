import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TypedError } from "@jira/shared-ipc";
import { JiraHttpError, JiraTransport } from "../src/transport";

let server: http.Server;
let redirectTarget: http.Server;
let baseUrl = "";
let redirectUrl = "";
let getAttempts = 0;
let postAttempts = 0;
let post429Attempts = 0;
let post503Attempts = 0;
let leakedAuthorization: string | undefined;
let sameOriginRedirectAuthorization: string | undefined;
let streamCancelled = false;
let idleStreamCancelled = false;
let truncatedAttempts = 0;
let streamRetryAttempts = 0;
const gzipDecodedBody = Buffer.from("decoded attachment payload ".repeat(8));
const gzipEncodedBody = gzipSync(gzipDecodedBody);

function json(res: http.ServerResponse, status: number, value: unknown, headers: http.OutgoingHttpHeaders = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(value));
}

beforeAll(async () => {
  redirectTarget = http.createServer((req, res) => {
    leakedAuthorization = req.headers.authorization;
    json(res, 200, { leaked: true });
  });
  await new Promise<void>((resolve) => redirectTarget.listen(0, "127.0.0.1", resolve));
  redirectUrl = `http://127.0.0.1:${(redirectTarget.address() as AddressInfo).port}`;

  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/slow-headers") {
      setTimeout(() => json(res, 200, { late: true }), 200);
      return;
    }
    if (url.pathname === "/slow-body") {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"late":');
      setTimeout(() => res.end("true}"), 200);
      return;
    }
    if (url.pathname === "/retry-read") {
      getAttempts += 1;
      if (getAttempts < 3) {
        json(res, 503, { secret: "must-not-surface" });
        return;
      }
      json(res, 200, { attempts: getAttempts });
      return;
    }
    if (url.pathname === "/stream-retry") {
      streamRetryAttempts += 1;
      if (streamRetryAttempts < 3) {
        res.writeHead(503, { "content-type": "application/octet-stream" });
        res.end("retry");
        return;
      }
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end("stream-ok");
      return;
    }
    if (url.pathname === "/retry-after-seconds") {
      json(res, 429, {}, { "retry-after": "1" });
      return;
    }
    if (url.pathname === "/retry-after-date") {
      json(res, 429, {}, { "retry-after": new Date(Date.now() + 2_000).toUTCString() });
      return;
    }
    if (url.pathname === "/post-once") {
      postAttempts += 1;
      res.destroy();
      return;
    }
    if (url.pathname === "/post-429") {
      post429Attempts += 1;
      json(res, 429, {}, { "retry-after": "1" });
      return;
    }
    if (url.pathname === "/post-503") {
      post503Attempts += 1;
      json(res, 503, {});
      return;
    }
    if (url.pathname === "/redirect") {
      res.writeHead(302, { location: `${redirectUrl}/capture?ticket=location-secret` });
      res.end("redirect-body-secret");
      return;
    }
    if (url.pathname === "/server-error") {
      json(res, 500, { secret: "server-body-secret" });
      return;
    }
    if (url.pathname === "/safe-redirect") {
      res.writeHead(302, { location: "/safe-target" });
      res.end();
      return;
    }
    if (url.pathname === "/safe-target" || url.pathname === "/jira/safe-target") {
      sameOriginRedirectAuthorization = req.headers.authorization;
      res.writeHead(200, { "content-type": "image/png" });
      res.end("image");
      return;
    }
    if (url.pathname === "/jira/safe-redirect") {
      res.writeHead(302, { location: "/safe-target" });
      res.end();
      return;
    }
    if (url.pathname === "/html-login") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!DOCTYPE html><html><body>login</body></html>");
      return;
    }
    if (url.pathname === "/gzip-stream") {
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-encoding": "gzip",
        "content-length": String(gzipEncodedBody.byteLength),
      });
      res.end(gzipEncodedBody);
      return;
    }
    if (url.pathname === "/truncated") {
      truncatedAttempts += 1;
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": "64",
        connection: "close",
      });
      res.end("short");
      return;
    }
    if (url.pathname === "/idle-stream") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write("first");
      const timer = setInterval(() => res.write("more"), 10);
      res.on("close", () => {
        clearInterval(timer);
        idleStreamCancelled = true;
      });
      return;
    }
    if (url.pathname === "/partial") {
      res.writeHead(206, { "content-type": "application/octet-stream" });
      res.end("partial");
      return;
    }
    if (url.pathname === "/stream-overflow") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      let writes = 0;
      const timer = setInterval(() => {
        writes += 1;
        if (!res.write(Buffer.alloc(8, writes))) streamCancelled = true;
        if (writes === 20) {
          clearInterval(timer);
          res.end();
        }
      }, 5);
      res.on("close", () => {
        clearInterval(timer);
        if (writes < 20) streamCancelled = true;
      });
      return;
    }
    if (url.pathname === "/stream-slow") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.write("first");
      const timer = setTimeout(() => res.end("second"), 500);
      res.on("close", () => clearTimeout(timer));
      return;
    }
    json(res, 404, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await Promise.all([
    new Promise<void>((resolve) => server.close(() => resolve())),
    new Promise<void>((resolve) => redirectTarget.close(() => resolve())),
  ]);
});

beforeEach(() => {
  getAttempts = 0;
  postAttempts = 0;
  post429Attempts = 0;
  post503Attempts = 0;
  leakedAuthorization = undefined;
  sameOriginRedirectAuthorization = undefined;
  streamCancelled = false;
  idleStreamCancelled = false;
  truncatedAttempts = 0;
  streamRetryAttempts = 0;
});

function transport(overrides: Partial<ConstructorParameters<typeof JiraTransport>[0]> = {}): JiraTransport {
  return new JiraTransport({
    baseUrl,
    tokenProvider: async () => "super-secret-token",
    maxRetryDelayMs: 10,
    ...overrides,
  });
}

describe("JiraTransport", () => {
  it("validates and freezes the effective base URL contract", async () => {
    expect(() => transport({ baseUrl: "ftp://jira.invalid" })).toThrowError(JiraHttpError);
    expect(() => transport({ baseUrl: "https://user:pass@jira.invalid" })).toThrowError(
      expect.objectContaining({ code: "E_VALIDATION" }),
    );
    expect(() => transport({ baseUrl: "https://jira.invalid?token=secret" })).toThrowError(
      expect.objectContaining({ code: "E_VALIDATION" }),
    );
    await expect(transport().request("GET", "https://evil.invalid/x")).rejects.toMatchObject({ code: "E_VALIDATION" });
  });

  it("creates bearer and basic authorization without exposing token lookup failures", async () => {
    await expect(transport().authorization()).resolves.toBe("Bearer super-secret-token");
    await expect(
      transport({ auth: { type: "basic", email: "dev@example.com" } }).authorization(),
    ).resolves.toBe(`Basic ${Buffer.from("dev@example.com:super-secret-token").toString("base64")}`);
    await expect(
      transport({ tokenProvider: async () => Promise.reject(new Error("token=do-not-leak")) }).authorization(),
    ).rejects.toMatchObject({ code: "E_AUTH", message: "Jira credential lookup failed" });
  });

  it("preserves TypedError compatibility and the public HTML-login diagnostic", async () => {
    const notFound = await transport({ maxRetries: 0 }).request("GET", "/missing").catch((error: unknown) => error);
    expect(notFound).toBeInstanceOf(TypedError);
    expect(notFound).toBeInstanceOf(JiraHttpError);
    expect(notFound).toMatchObject({ code: "E_NOT_FOUND", status: 404 });
    await expect(transport().request("GET", "/html-login")).rejects.toMatchObject({
      code: "E_AUTH",
      message: "Jira 返回了网页而不是 API JSON，请检查 Jira 地址和 Token（可能被登录页或 SSO 重定向）",
    });
  });

  it("bounds a token provider that ignores AbortSignal", async () => {
    const started = Date.now();
    await expect(
      transport({ tokenProvider: () => new Promise<string>(() => undefined) }).authorization({ timeoutMs: 30 }),
    ).rejects.toMatchObject({ code: "E_TIMEOUT" });
    expect(Date.now() - started).toBeLessThan(250);
  });

  it("times out both slow headers and slow JSON bodies", async () => {
    await expect(transport().request("GET", "/slow-headers", undefined, { timeoutMs: 30 })).rejects.toMatchObject({
      code: "E_TIMEOUT",
    });
    await expect(transport().request("GET", "/slow-body", undefined, { timeoutMs: 30 })).rejects.toMatchObject({
      code: "E_TIMEOUT",
    });
  });

  it("honors external abort through token lookup and fetch", async () => {
    const controller = new AbortController();
    const pending = transport({ tokenProvider: () => new Promise<string>(() => undefined) }).request(
      "GET",
      "/retry-read",
      undefined,
      { signal: controller.signal, timeoutMs: 1_000 },
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "E_ABORTED" });
  });

  it("preserves request token-provider E_AUTH and does not retry it", async () => {
    let tokenAttempts = 0;
    const failing = transport({
      maxRetries: 3,
      tokenProvider: async () => {
        tokenAttempts += 1;
        throw new Error("credential backend secret");
      },
    });
    await expect(failing.request("GET", "/retry-read")).rejects.toMatchObject({
      code: "E_AUTH",
      message: "Jira credential lookup failed",
      retryable: false,
    });
    expect(tokenAttempts).toBe(1);
    expect(getAttempts).toBe(0);
  });

  it("preserves an outer TypedError timeout category with a sanitized transport error", async () => {
    const controller = new AbortController();
    const pending = transport({ tokenProvider: () => new Promise<string>(() => undefined) }).request(
      "GET",
      "/retry-read",
      undefined,
      { signal: controller.signal, timeoutMs: 1_000 },
    );
    controller.abort(new TypedError("E_TIMEOUT", "outer transition secret timeout", "sensitive detail"));
    await expect(pending).rejects.toMatchObject({
      code: "E_TIMEOUT",
      message: "Jira request timed out",
      detail: undefined,
      retryable: true,
    });
  });

  it("clears a pending retry delay timer when aborted", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => new Response("{}", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    try {
      const pending = transport({ maxRetries: 3, maxRetryDelayMs: 1_000 }).request(
        "GET",
        "/retry-delay",
        undefined,
        { signal: controller.signal, timeoutMs: 5_000 },
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: "E_ABORTED" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("retries GET transient responses but never replays a mutation", async () => {
    await expect(transport().request<{ attempts: number }>("GET", "/retry-read")).resolves.toEqual({ attempts: 3 });
    expect(getAttempts).toBe(3);
    await expect(transport().request("POST", "/post-once", { change: true })).rejects.toMatchObject({
      code: "E_SERVER",
      ambiguous: true,
    });
    expect(postAttempts).toBe(1);

    await expect(transport().request("POST", "/post-429", { change: true })).rejects.toMatchObject({
      code: "E_SERVER",
      status: 429,
      retryable: false,
      ambiguous: false,
      retryAfterMs: 1_000,
    });
    expect(post429Attempts).toBe(1);

    await expect(transport().request("POST", "/post-503", { change: true })).rejects.toMatchObject({
      code: "E_SERVER",
      status: 503,
      retryable: false,
      ambiguous: true,
    });
    expect(post503Attempts).toBe(1);
  });

  it("does not cap Retry-After and fails when seconds or date exceed the total deadline", async () => {
    const secondsStart = Date.now();
    await expect(
      transport({ maxRetries: 1, maxRetryDelayMs: 1 }).request("GET", "/retry-after-seconds", undefined, {
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({ code: "E_TIMEOUT" });
    expect(Date.now() - secondsStart).toBeLessThan(500);

    await expect(
      transport({ maxRetries: 1, maxRetryDelayMs: 1 }).request("GET", "/retry-after-date", undefined, {
        timeoutMs: 100,
      }),
    ).rejects.toMatchObject({ code: "E_TIMEOUT" });
  });

  it("retries transient stream headers before returning the body", async () => {
    const response = await transport({ maxRetries: 3, maxRetryDelayMs: 10 }).stream("/stream-retry", {
      timeoutMs: 1_000,
      maxBytes: 100,
    });
    await expect(response.text()).resolves.toBe("stream-ok");
    expect(streamRetryAttempts).toBe(3);
  });

  it("classifies REST redirects with safe HTTP diagnostics without exposing credentials or response details", async () => {
    let error: JiraHttpError | undefined;
    try {
      await transport().request("GET", "/redirect");
    } catch (caught) {
      error = caught as JiraHttpError;
    }

    expect(error).toMatchObject({ code: "E_SERVER", status: 302 });
    expect(error?.message).toContain("HTTP 302");
    expect(error?.message).toMatch(/redirect/i);
    expect(error?.message).toMatch(/authentication/i);
    expect(error?.message).toMatch(/REST API version/i);
    expect(error?.message).toMatch(/proxy/i);
    const serializedError = JSON.stringify(error);
    expect(serializedError).not.toContain("redirect-body-secret");
    expect(serializedError).not.toContain("location-secret");
    expect(serializedError).not.toContain("super-secret-token");
    expect(serializedError).not.toContain(redirectUrl);
    expect(serializedError).not.toContain(baseUrl);
    expect(error?.message).not.toContain("super-secret-token");
    expect(error?.message).not.toContain(redirectUrl);
    expect(error?.message).not.toContain(baseUrl);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(leakedAuthorization).toBeUndefined();
  });

  it("keeps stream redirect permission handling separate from REST redirect diagnostics", async () => {
    await expect(
      transport().stream("/redirect", { allowRedirect: () => true, maxRedirects: 2 }),
    ).rejects.toMatchObject({ code: "E_PERMISSION", status: 302 });
  });

  it("includes the safe numeric status in generic unsuccessful HTTP errors without exposing secrets", async () => {
    let error: JiraHttpError | undefined;
    try {
      await transport({ maxRetries: 0 }).request("GET", "/server-error");
    } catch (caught) {
      error = caught as JiraHttpError;
    }

    expect(error).toMatchObject({ code: "E_SERVER", status: 500, retryable: false });
    expect(error?.message).toContain("HTTP 500");
    const serializedError = JSON.stringify(error);
    expect(serializedError).not.toContain("server-body-secret");
    expect(serializedError).not.toContain("super-secret-token");
    expect(serializedError).not.toContain(baseUrl);
    expect(error?.message).not.toContain("super-secret-token");
    expect(error?.message).not.toContain(baseUrl);
  });

  it("follows only explicitly approved same-base stream redirects under the shared deadline", async () => {
    const response = await transport().stream(`${baseUrl}/safe-redirect`, {
      accept: "image/*",
      allowRedirect: (next) => next.pathname === "/safe-target",
      maxRedirects: 1,
    });
    await expect(response.text()).resolves.toBe("image");
    expect(sameOriginRedirectAuthorization).toBe("Bearer super-secret-token");
  });

  it("keeps approved root-relative redirects inside a configured Jira base path", async () => {
    const response = await transport({ baseUrl: `${baseUrl}/jira` }).stream("/safe-redirect", {
      allowRedirect: (next) => next.pathname === "/jira/safe-target",
      maxRedirects: 1,
    });
    await expect(response.text()).resolves.toBe("image");
  });

  it("requires HTTP 200 for a full attachment stream", async () => {
    await expect(transport().stream("/partial")).rejects.toMatchObject({ code: "E_SERVER", status: 206 });
  });

  it("counts unknown-length stream bytes, errors on overflow, and cancels the source", async () => {
    const response = await transport().stream("/stream-overflow", { maxBytes: 20 });
    await expect(response.arrayBuffer()).rejects.toMatchObject({ code: "E_VALIDATION" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(streamCancelled).toBe(true);
  });

  it("does not compare compressed Content-Length with decoded stream bytes", async () => {
    expect(gzipEncodedBody.byteLength).not.toBe(gzipDecodedBody.byteLength);
    const response = await transport().stream("/gzip-stream", { maxBytes: gzipDecodedBody.byteLength });
    await expect(response.arrayBuffer()).resolves.toEqual(
      gzipDecodedBody.buffer.slice(gzipDecodedBody.byteOffset, gzipDecodedBody.byteOffset + gzipDecodedBody.byteLength),
    );
  });

  it("still enforces maxBytes against decoded gzip bytes", async () => {
    const response = await transport().stream("/gzip-stream", { maxBytes: gzipDecodedBody.byteLength - 1 });
    await expect(response.arrayBuffer()).rejects.toMatchObject({ code: "E_VALIDATION" });
  });

  it("rejects a truncated Content-Length stream without restarting after consumption begins", async () => {
    const response = await transport({ maxRetries: 3 }).stream("/truncated", { maxBytes: 100 });
    await expect(response.arrayBuffer()).rejects.toMatchObject({ code: "E_SERVER", status: 200 });
    expect(truncatedAttempts).toBe(1);
  });

  it("aborts and cancels an idle returned stream when its deadline expires", async () => {
    await transport().stream("/idle-stream", { timeoutMs: 40, maxBytes: 1_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(idleStreamCancelled).toBe(true);
  });

  it("cancels the source when the caller cancels consumption", async () => {
    const response = await transport().stream("/stream-overflow", { maxBytes: 1_000 });
    const reader = response.body?.getReader();
    expect((await reader?.read())?.done).toBe(false);
    await reader?.cancel("caller stopped");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(streamCancelled).toBe(true);
  });

  it("keeps attachment timeout active through body consumption", async () => {
    const response = await transport().stream("/stream-slow", { timeoutMs: 40, maxBytes: 100 });
    await expect(response.arrayBuffer()).rejects.toMatchObject({ code: "E_TIMEOUT" });
  });

  it("cleans the deadline timer after successful completion", async () => {
    let lateAbortCount = 0;
    const completed = transport({
      tokenProvider: async ({ signal } = {}) => {
        signal?.addEventListener("abort", () => { lateAbortCount += 1; });
        return "token";
      },
    });
    await expect(completed.request("GET", "/retry-read", undefined, { timeoutMs: 100 })).resolves.toEqual({ attempts: 3 });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(lateAbortCount).toBe(0);
  });

  it("does not include remote bodies, tokens, or URLs in typed errors", async () => {
    let error: JiraHttpError | undefined;
    try {
      await transport({ maxRetries: 0 }).request("GET", "/retry-read");
    } catch (caught) {
      error = caught as JiraHttpError;
    }
    expect(error).toMatchObject({ code: "E_SERVER", status: 503, retryable: true });
    expect(JSON.stringify(error)).not.toContain("must-not-surface");
    expect(error?.message).not.toContain("super-secret-token");
    expect(error?.message).not.toContain(baseUrl);
  });
});
