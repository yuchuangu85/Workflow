import { isIP } from "node:net";
import { TypedError } from "@jira/shared-ipc";

export type JiraTransportErrorCode =
  | "E_TIMEOUT"
  | "E_ABORTED"
  | "E_AUTH"
  | "E_PERMISSION"
  | "E_NOT_FOUND"
  | "E_CONFLICT"
  | "E_VALIDATION"
  | "E_SERVER";

export interface JiraHttpErrorMetadata {
  retryable?: boolean;
  status?: number;
  retryAfterMs?: number;
  ambiguous?: boolean;
}

export class JiraHttpError extends TypedError {
  declare readonly code: JiraTransportErrorCode;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly ambiguous: boolean;

  constructor(code: JiraTransportErrorCode, message: string, metadata: JiraHttpErrorMetadata = {}) {
    super(code, message);
    this.name = "JiraHttpError";
    this.retryable = metadata.retryable ?? false;
    this.status = metadata.status;
    this.retryAfterMs = metadata.retryAfterMs;
    this.ambiguous = metadata.ambiguous ?? false;
  }
}

export interface JiraRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Host authority, checked after credential lookup immediately before a write fetch. */
  beforeWrite?: () => void;
}

export interface JiraStreamOptions extends JiraRequestOptions {
  maxBytes?: number;
  allowRedirect?: (next: URL) => boolean;
  maxRedirects?: number;
  accept?: string;
}

export interface JiraEgressEvent {
  type: "jira.egress";
  target: string;
  method: string;
  path: string;
}

export interface JiraTransportOptions {
  baseUrl: string;
  tokenProvider: (options?: { signal?: AbortSignal }) => Promise<string>;
  auth?: { type: "bearer" } | { type: "basic"; email: string };
  requestTimeoutMs?: number;
  attachmentTimeoutMs?: number;
  maxRetries?: number;
  maxRetryDelayMs?: number;
  maxJsonBytes?: number;
  maxAttachmentBytes?: number;
  /** Host-owned sanitized outbound target audit. */
  onEgress?: (event: JiraEgressEvent) => void;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_ATTACHMENT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_MAX_JSON_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024 * 1024;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

interface OperationContext {
  readonly signal: AbortSignal;
  readonly deadline: number;
  remainingMs(): number;
  setRetryable(retryable: boolean): void;
  dispose(): void;
}

function positiveInteger(value: number | undefined, fallback: number, field: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new JiraHttpError("E_VALIDATION", `${field} must be a positive integer`);
  }
  return resolved;
}

function nonNegativeInteger(value: number | undefined, fallback: number, field: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 0) {
    throw new JiraHttpError("E_VALIDATION", `${field} must be a non-negative integer`);
  }
  return resolved;
}

function abortError(ambiguous = false): JiraHttpError {
  return new JiraHttpError("E_ABORTED", "Jira request was aborted", { ambiguous });
}

function timeoutError(retryable: boolean, ambiguous = false): JiraHttpError {
  return new JiraHttpError("E_TIMEOUT", "Jira request timed out", { retryable, ambiguous });
}

function operationContext(signal: AbortSignal | undefined, timeoutMs: number, retryable: boolean, ambiguous: boolean): OperationContext {
  const controller = new AbortController();
  const deadline = Date.now() + timeoutMs;
  let timeoutRetryable = retryable;
  const onAbort = (): void => {
    const reason = signal?.reason;
    controller.abort(
      reason instanceof TypedError && reason.code === "E_TIMEOUT"
        ? timeoutError(timeoutRetryable, ambiguous)
        : abortError(ambiguous),
    );
  };
  if (signal?.aborted) onAbort();
  else {
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  }
  const timer = setTimeout(() => controller.abort(timeoutError(timeoutRetryable, ambiguous)), timeoutMs);
  return {
    signal: controller.signal,
    deadline,
    remainingMs: () => Math.max(0, deadline - Date.now()),
    setRetryable: (value) => {
      timeoutRetryable = value;
    },
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

function signalReason(signal: AbortSignal, fallback: JiraHttpError): JiraHttpError {
  return signal.reason instanceof JiraHttpError ? signal.reason : fallback;
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal, fallback: JiraHttpError): Promise<T> {
  if (signal.aborted) return Promise.reject(signalReason(signal, fallback));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signalReason(signal, fallback));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.ceil(Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

function isTransientStatus(status: number, retryAfterMs: number | undefined): boolean {
  return RETRYABLE_STATUSES.has(status) || (status >= 500 && status <= 599 && retryAfterMs !== undefined);
}

function delayWithSignal(ms: number, context: OperationContext, retryable: boolean): Promise<void> {
  if (ms > context.remainingMs()) return Promise.reject(timeoutError(retryable));
  if (context.signal.aborted) {
    return Promise.reject(signalReason(context.signal, timeoutError(retryable)));
  }
  return new Promise<void>((resolve, reject) => {
    const cleanup = (): void => context.signal.removeEventListener("abort", onAbort);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      cleanup();
      reject(signalReason(context.signal, timeoutError(retryable)));
    };
    context.signal.addEventListener("abort", onAbort, { once: true });
    if (context.signal.aborted) onAbort();
  });
}

async function cancelBody(response: Response, reason?: unknown): Promise<void> {
  if (!response.body) return;
  try {
    await response.body.cancel(reason);
  } catch {
    // Cancellation is best-effort; the transport error remains authoritative.
  }
}

function contentLength(response: Response): number | undefined {
  const contentEncoding = response.headers.get("content-encoding")?.trim().toLowerCase();
  if (contentEncoding && contentEncoding !== "identity") return undefined;
  const raw = response.headers.get("content-length");
  if (raw === null || !/^\d+$/.test(raw.trim())) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

export class JiraTransport {
  private readonly baseUrl: string;
  private readonly baseOrigin: string;
  private readonly basePath: string;
  private readonly tokenProvider: JiraTransportOptions["tokenProvider"];
  private readonly auth: NonNullable<JiraTransportOptions["auth"]>;
  private readonly requestTimeoutMs: number;
  private readonly attachmentTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxRetryDelayMs: number;
  private readonly maxJsonBytes: number;
  private readonly maxAttachmentBytes: number;
  private readonly onEgress: JiraTransportOptions["onEgress"];

  constructor(options: JiraTransportOptions) {
    let parsed: URL;
    try {
      parsed = new URL(options.baseUrl);
    } catch {
      throw new JiraHttpError("E_VALIDATION", "baseUrl must be a valid HTTP(S) URL");
    }
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      throw new JiraHttpError("E_VALIDATION", "baseUrl must be HTTP(S) without credentials, query, or fragment");
    }
    const loopback = parsed.hostname === "localhost" || parsed.hostname === "[::1]" ||
      (isIP(parsed.hostname) === 4 && parsed.hostname.startsWith("127."));
    if (parsed.protocol === "http:" && !loopback) {
      throw new JiraHttpError("E_VALIDATION", "Jira requires HTTPS except for loopback development endpoints");
    }
    const basePath = parsed.pathname.replace(/\/+$/, "");
    this.baseUrl = parsed.origin + basePath;
    this.baseOrigin = parsed.origin;
    this.basePath = basePath;
    this.tokenProvider = options.tokenProvider;
    this.auth = options.auth ?? { type: "bearer" };
    if (this.auth.type === "basic" && (!this.auth.email || /[:\r\n]/.test(this.auth.email))) {
      throw new JiraHttpError("E_VALIDATION", "basic auth email must be non-empty and header-safe");
    }
    this.requestTimeoutMs = positiveInteger(options.requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS, "requestTimeoutMs");
    this.attachmentTimeoutMs = positiveInteger(
      options.attachmentTimeoutMs,
      DEFAULT_ATTACHMENT_TIMEOUT_MS,
      "attachmentTimeoutMs",
    );
    this.maxRetries = nonNegativeInteger(options.maxRetries, DEFAULT_MAX_RETRIES, "maxRetries");
    this.maxRetryDelayMs = positiveInteger(options.maxRetryDelayMs, DEFAULT_MAX_RETRY_DELAY_MS, "maxRetryDelayMs");
    this.maxJsonBytes = positiveInteger(options.maxJsonBytes, DEFAULT_MAX_JSON_BYTES, "maxJsonBytes");
    this.maxAttachmentBytes = positiveInteger(
      options.maxAttachmentBytes,
      DEFAULT_MAX_ATTACHMENT_BYTES,
      "maxAttachmentBytes",
    );
    this.onEgress = options.onEgress;
  }

  async authorization(options: JiraRequestOptions = {}): Promise<string> {
    const timeoutMs = positiveInteger(options.timeoutMs, this.requestTimeoutMs, "timeoutMs");
    const context = operationContext(options.signal, timeoutMs, false, false);
    try {
      return await this.authorizationWithin(context);
    } finally {
      context.dispose();
    }
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options: JiraRequestOptions = {},
  ): Promise<T> {
    const normalizedMethod = method.toUpperCase();
    const retryableMethod = normalizedMethod === "GET";
    const ambiguous = !retryableMethod;
    const timeoutMs = positiveInteger(options.timeoutMs, this.requestTimeoutMs, "timeoutMs");
    const context = operationContext(options.signal, timeoutMs, retryableMethod, ambiguous);
    const url = this.resolvePath(path);
    this.onEgress?.({
      type: "jira.egress",
      target: this.baseOrigin,
      method: normalizedMethod,
      path: url.pathname,
    });
    let serializedBody: string | undefined;
    try {
      if (context.signal.aborted) throw signalReason(context.signal, abortError(ambiguous));
      serializedBody = body === undefined ? undefined : JSON.stringify(body);
    } catch (error) {
      context.dispose();
      if (error instanceof JiraHttpError) throw error;
      throw new JiraHttpError("E_VALIDATION", "Jira request body is not JSON serializable");
    }

    try {
      for (let attempt = 0; ; attempt += 1) {
        let response: Response;
        try {
          const authorization = await this.authorizationWithin(context);
          if (!retryableMethod) {
            try { options.beforeWrite?.(); } catch {
              throw new JiraHttpError("E_PERMISSION", "Jira write authorization was revoked");
            }
          }
          response = await raceWithSignal(
            fetch(url, {
              method: normalizedMethod,
              redirect: "manual",
              signal: context.signal,
              headers: {
                authorization,
                accept: "application/json",
                ...(serializedBody === undefined ? {} : { "content-type": "application/json" }),
              },
              body: serializedBody,
            }),
            context.signal,
            timeoutError(retryableMethod, ambiguous),
          );
        } catch (error) {
          if (context.signal.aborted) {
            throw signalReason(context.signal, timeoutError(retryableMethod, ambiguous));
          }
          if (error instanceof JiraHttpError) throw error;
          if (!retryableMethod || attempt >= this.maxRetries) {
            throw new JiraHttpError("E_SERVER", "Jira network request failed", {
              retryable: retryableMethod,
              ambiguous,
            });
          }
          await delayWithSignal(this.retryDelay(attempt), context, true);
          continue;
        }

        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
        const transient = isTransientStatus(response.status, retryAfterMs);
        if (retryableMethod && transient && attempt < this.maxRetries) {
          await cancelBody(response);
          const delayMs = retryAfterMs ?? this.retryDelay(attempt);
          await delayWithSignal(delayMs, context, true);
          continue;
        }
        if (response.status < 200 || response.status >= 300) {
          await cancelBody(response);
          throw this.requestStatusError(
            response.status,
            retryableMethod && transient,
            retryAfterMs,
            !retryableMethod && response.status >= 500,
          );
        }
        return await this.readJson<T>(response, context);
      }
    } finally {
      context.dispose();
    }
  }

  async stream(path: string, options: JiraStreamOptions = {}): Promise<Response> {
    const timeoutMs = positiveInteger(options.timeoutMs, this.attachmentTimeoutMs, "timeoutMs");
    const maxBytes = positiveInteger(options.maxBytes, this.maxAttachmentBytes, "maxBytes");
    const maxRedirects = nonNegativeInteger(options.maxRedirects, options.allowRedirect ? 5 : 0, "maxRedirects");
    const accept = options.accept ?? "application/octet-stream";
    if (!accept || /[\r\n]/.test(accept)) throw new JiraHttpError("E_VALIDATION", "accept must be header-safe");
    const context = operationContext(options.signal, timeoutMs, true, false);
    const initialUrl = this.resolvePath(path);
    this.onEgress?.({
      type: "jira.egress",
      target: this.baseOrigin,
      method: "GET",
      path: initialUrl.pathname,
    });
    let response: Response;
    try {
      for (let attempt = 0; ; attempt += 1) {
        let url = initialUrl;
        try {
          const authorization = await this.authorizationWithin(context);
          let redirects = 0;
          for (;;) {
            response = await raceWithSignal(
              fetch(url, {
                method: "GET",
                redirect: "manual",
                signal: context.signal,
                headers: { authorization, accept },
              }),
              context.signal,
              timeoutError(true),
            );
            if (![301, 302, 303, 307, 308].includes(response.status)) break;
            const location = response.headers.get("location");
            const next = location === null ? undefined : this.resolveRedirect(location, url);
            const allowed =
              next !== undefined &&
              redirects < maxRedirects &&
              this.isWithinBase(next) &&
              options.allowRedirect !== undefined &&
              options.allowRedirect(new URL(next.href));
            if (!allowed || next === undefined) {
              if (options.allowRedirect !== undefined) {
                await cancelBody(response);
                throw new JiraHttpError("E_PERMISSION", "Jira attachment redirect was not permitted", {
                  status: response.status,
                });
              }
              break;
            }
            await cancelBody(response);
            redirects += 1;
            url = next;
          }
        } catch (error) {
          if (context.signal.aborted) throw signalReason(context.signal, timeoutError(true));
          if (error instanceof JiraHttpError) throw error;
          if (attempt >= this.maxRetries) {
            throw new JiraHttpError("E_SERVER", "Jira attachment request failed", { retryable: true });
          }
          await delayWithSignal(this.retryDelay(attempt), context, true);
          continue;
        }

        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
        const transient = isTransientStatus(response.status, retryAfterMs);
        if (transient && attempt < this.maxRetries) {
          await cancelBody(response);
          await delayWithSignal(retryAfterMs ?? this.retryDelay(attempt), context, true);
          continue;
        }
        break;
      }
    } catch (error) {
      context.dispose();
      if (context.signal.aborted) throw signalReason(context.signal, timeoutError(true));
      if (error instanceof JiraHttpError) throw error;
      throw new JiraHttpError("E_SERVER", "Jira attachment request failed", { retryable: true });
    }

    if (response.status !== 200) {
      context.dispose();
      await cancelBody(response);
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
      throw this.statusError(response.status, isTransientStatus(response.status, retryAfterMs), retryAfterMs);
    }
    context.setRetryable(false);
    const declaredLength = contentLength(response);
    if (declaredLength !== undefined && declaredLength > maxBytes) {
      context.dispose();
      await cancelBody(response);
      throw new JiraHttpError("E_VALIDATION", "Jira attachment exceeds the configured byte limit", {
        status: response.status,
      });
    }
    if (!response.body) {
      context.dispose();
      return response;
    }

    const reader = response.body.getReader();
    let total = 0;
    let finished = false;
    let failing = false;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      context.signal.removeEventListener("abort", onContextAbort);
      context.dispose();
      reader.releaseLock();
    };
    const fail = async (error: JiraHttpError): Promise<void> => {
      if (finished || failing) return;
      failing = true;
      context.signal.removeEventListener("abort", onContextAbort);
      context.dispose();
      streamController?.error(error);
      try {
        await reader.cancel(error);
      } catch {
        // Preserve the bounded transport error even if source cancellation fails.
      } finally {
        if (!finished) {
          finished = true;
          reader.releaseLock();
        }
      }
    };
    const onContextAbort = (): void => {
      void fail(signalReason(context.signal, timeoutError(false)));
    };
    const wrapped = new ReadableStream<Uint8Array>({
      start: (controller) => {
        streamController = controller;
        context.signal.addEventListener("abort", onContextAbort, { once: true });
        if (context.signal.aborted) onContextAbort();
      },
      pull: async (controller) => {
        if (finished || failing) return;
        try {
          const result = await raceWithSignal(reader.read(), context.signal, timeoutError(false));
          if (result.done) {
            if (declaredLength !== undefined && total !== declaredLength) {
              await fail(new JiraHttpError("E_SERVER", "Jira attachment body length did not match Content-Length", {
                status: response.status,
              }));
              return;
            }
            finish();
            controller.close();
            return;
          }
          total += result.value.byteLength;
          if (total > maxBytes) {
            await fail(new JiraHttpError("E_VALIDATION", "Jira attachment exceeds the configured byte limit", {
              status: response.status,
            }));
            return;
          }
          if (declaredLength !== undefined && total > declaredLength) {
            await fail(new JiraHttpError("E_SERVER", "Jira attachment body length did not match Content-Length", {
              status: response.status,
            }));
            return;
          }
          controller.enqueue(result.value);
        } catch (error) {
          const transportError = context.signal.aborted
            ? signalReason(context.signal, timeoutError(false))
            : error instanceof JiraHttpError
              ? error
              : new JiraHttpError("E_SERVER", "Jira attachment stream failed", { status: response.status });
          await fail(transportError);
        }
      },
      cancel: async (reason) => {
        if (finished) return;
        failing = true;
        try {
          await reader.cancel(reason);
        } finally {
          finish();
        }
      },
    });
    return new Response(wrapped, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  private async authorizationWithin(context: OperationContext): Promise<string> {
    let token: string;
    try {
      token = await raceWithSignal(
        Promise.resolve().then(() => this.tokenProvider({ signal: context.signal })),
        context.signal,
        timeoutError(false),
      );
    } catch (error) {
      if (context.signal.aborted) throw signalReason(context.signal, timeoutError(false));
      if (error instanceof JiraHttpError) throw error;
      throw new JiraHttpError("E_AUTH", "Jira credential lookup failed");
    }
    if (!token || /[\r\n]/.test(token)) throw new JiraHttpError("E_AUTH", "Jira credential is empty or invalid");
    return this.auth.type === "basic"
      ? `Basic ${Buffer.from(`${this.auth.email}:${token}`, "utf8").toString("base64")}`
      : `Bearer ${token}`;
  }

  private resolvePath(path: string): URL {
    if (!path || path.startsWith("//") || path.includes("#")) {
      throw new JiraHttpError("E_VALIDATION", "Jira path must be non-empty and must not contain a fragment");
    }
    let resolved: URL;
    try {
      resolved = /^[a-z][a-z\d+.-]*:/i.test(path)
        ? new URL(path)
        : new URL(`${this.baseUrl}/${path.replace(/^\/+/, "")}`);
    } catch {
      throw new JiraHttpError("E_VALIDATION", "Jira path must be a valid URL or relative path");
    }
    if (!this.isWithinBase(resolved)) {
      throw new JiraHttpError("E_VALIDATION", "Jira path must remain within the configured base URL");
    }
    return resolved;
  }

  private resolveRedirect(location: string, current: URL): URL | undefined {
    try {
      const standard = new URL(location, current);
      if (this.isWithinBase(standard) || !location.startsWith("/") || this.basePath === "") return standard;
      return new URL(`${this.baseOrigin}${this.basePath}${location}`);
    } catch {
      return undefined;
    }
  }

  private isWithinBase(url: URL): boolean {
    const requiredPrefix = this.basePath === "" ? "/" : `${this.basePath}/`;
    return (
      url.protocol === new URL(this.baseOrigin).protocol &&
      url.username === "" &&
      url.password === "" &&
      url.hash === "" &&
      url.origin === this.baseOrigin &&
      (url.pathname === this.basePath || url.pathname.startsWith(requiredPrefix))
    );
  }

  private retryDelay(attempt: number): number {
    return Math.min(250 * 2 ** attempt, this.maxRetryDelayMs);
  }

  private requestStatusError(
    status: number,
    retryable: boolean,
    retryAfterMs: number | undefined,
    ambiguous = false,
  ): JiraHttpError {
    if (status >= 300 && status < 400) {
      return new JiraHttpError(
        "E_SERVER",
        `Jira REST request returned HTTP ${status}. Check redirect handling, authentication, REST API version compatibility, and proxy configuration.`,
        { status, retryable, retryAfterMs, ambiguous },
      );
    }
    return this.statusError(status, retryable, retryAfterMs, ambiguous);
  }

  private statusError(
    status: number,
    retryable: boolean,
    retryAfterMs: number | undefined,
    ambiguous = false,
  ): JiraHttpError {
    const metadata = { status, retryable, retryAfterMs, ambiguous };
    if (status === 401 || status === 403) {
      return new JiraHttpError("E_AUTH", `Jira authentication failed (HTTP ${status})`, metadata);
    }
    if (status === 404) return new JiraHttpError("E_NOT_FOUND", "Jira resource was not found (HTTP 404)", metadata);
    if (status === 409) {
      return new JiraHttpError("E_CONFLICT", "Jira request conflicted with current state (HTTP 409)", metadata);
    }
    if (status >= 400 && status < 500 && status !== 429) {
      return new JiraHttpError("E_VALIDATION", `Jira rejected the request (HTTP ${status})`, metadata);
    }
    return new JiraHttpError("E_SERVER", `Jira server returned an unsuccessful HTTP ${status} response`, metadata);
  }

  private async readJson<T>(response: Response, context: OperationContext): Promise<T> {
    const declaredLength = contentLength(response);
    if (declaredLength !== undefined && declaredLength > this.maxJsonBytes) {
      await cancelBody(response);
      throw new JiraHttpError("E_SERVER", "Jira JSON response exceeds the configured byte limit", {
        status: response.status,
      });
    }
    if (!response.body) return undefined as T;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const result = await raceWithSignal(reader.read(), context.signal, timeoutError(false));
        if (result.done) break;
        total += result.value.byteLength;
        if (total > this.maxJsonBytes) {
          await reader.cancel();
          throw new JiraHttpError("E_SERVER", "Jira JSON response exceeds the configured byte limit", {
            status: response.status,
          });
        }
        chunks.push(result.value);
      }
    } catch (error) {
      if (context.signal.aborted) {
        await reader.cancel().catch(() => undefined);
        throw signalReason(context.signal, timeoutError(false));
      }
      if (error instanceof JiraHttpError) throw error;
      throw new JiraHttpError("E_SERVER", "Jira JSON response body failed", { status: response.status });
    } finally {
      reader.releaseLock();
    }
    if (total === 0) return undefined as T;
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new JiraHttpError("E_SERVER", "Jira returned invalid JSON", { status: response.status });
    }
    const trimmed = text.trimStart().toLowerCase();
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("text/html") || trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html")) {
      throw new JiraHttpError(
        "E_AUTH",
        "Jira 返回了网页而不是 API JSON，请检查 Jira 地址和 Token（可能被登录页或 SSO 重定向）",
        { status: response.status },
      );
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new JiraHttpError("E_SERVER", "Jira returned invalid JSON", { status: response.status });
    }
  }
}
