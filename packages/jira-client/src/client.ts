// Jira REST 客户端（docs/contracts/rest-api-endpoints.md §2 端点落地，MCP 通道的能力兜底）。
import { isDeepStrictEqual } from "node:util";
import { adfToText, toAdf, type JiraRichText } from "./adf";
import { JiraTransport, type JiraTransportOptions, type JiraRequestOptions } from "./transport";
import { JiraMutationJournal } from "./mutations";
import { TypedError, type BusinessCapabilityIntent, type ExecutionReceipt } from "@jira/shared-ipc";
import { createLogger } from "@jira/shared-telemetry";
import type {
  CloneIssueOverrides,
  CreateIssueInput,
  CreateMeta,
  JiraAttachment,
  JiraComment,
  JiraTicket,
  JiraTransition,
  ManagedReleaseIssue,
  SearchPage,
  TransitionOutcome,
  JiraProjectPage, JiraStatus, JiraUser, JiraProject,
} from "./types";

const log = createLogger("jira.rest");

type ExpectedTransition = { fromStatusId: string; toStatusId: string };
function transitionIntent(key: string, body: unknown, expected?: ExpectedTransition) {
  // Keep the legacy signature when no managed preconditions were requested.
  return { action: "transition", key, body, ...(expected ? { expected } : {}) };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal?.reason instanceof TypedError ? signal.reason : new TypedError("E_ABORTED", "Jira 操作已取消")); return; }
    const abort = (): void => { clearTimeout(timer); reject(signal?.reason instanceof TypedError ? signal.reason : new TypedError("E_ABORTED", "Jira 操作已取消")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
function segment(value: string): string {
  if (typeof value !== "string" || !value.trim() || value === "." || value === ".." || [...value].some((character) => character.charCodeAt(0) < 32)) throw new TypedError("E_VALIDATION", "无效 Jira 资源标识");
  return encodeURIComponent(value);
}
function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}
function nonblankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
function pageNumber(value: number | undefined, fallback: number, min: number, max: number): number {
  const number = value ?? fallback;
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new TypedError("E_VALIDATION", "分页或轮询参数超出范围");
  return number;
}
export interface JiraOperationOptions extends JiraRequestOptions { idempotencyKey?: string }

const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const IMAGE_PATHS = [
  "/plugins/servlet/jeditor_file_provider",
  "/secure/attachment",
  "/rest/api/3/attachment/content",
  "/rest/api/3/attachment/thumbnail",
];

function isAllowedImagePath(pathname: string, basePathname: string): boolean {
  const basePath = basePathname.replace(/\/$/, "");
  return IMAGE_PATHS.some((path) => {
    const allowedPath = `${basePath}${path}`;
    return pathname === allowedPath || pathname.startsWith(allowedPath + "/");
  });
}

function resolveAllowedImageUrl(rawUrl: string, resolutionBase: URL, configuredBase: URL): URL | null {
  const candidates: URL[] = [];
  try {
    candidates.push(new URL(rawUrl, resolutionBase));
    const basePath = configuredBase.pathname.replace(/\/$/, "");
    if (rawUrl.startsWith("/") && basePath) {
      candidates.push(new URL(configuredBase.origin + basePath + rawUrl));
    }
  } catch {
    return null;
  }
  return (
    candidates.find(
      (url) =>
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        !url.hash &&
        url.origin === configuredBase.origin &&
        isAllowedImagePath(url.pathname, configuredBase.pathname),
    ) ?? null
  );
}

function imageMimeFromSignature(bytes: Buffer): string | null {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const header = bytes.subarray(0, 6).toString();
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP") {
    return "image/webp";
  }
  return null;
}


async function readLimitedResponseBody(resp: Response, maxBytes: number): Promise<Buffer> {
  const contentLength = Number(resp.headers.get("content-length") ?? "");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new TypedError("E_PAYLOAD_TOO_LARGE", "图片超过 10 MB 限制");
  }
  if (!resp.body) {
    const bytes = Buffer.from(await resp.arrayBuffer());
    if (bytes.length > maxBytes) throw new TypedError("E_PAYLOAD_TOO_LARGE", "图片超过 10 MB 限制");
    return bytes;
  }
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new TypedError("E_PAYLOAD_TOO_LARGE", "图片超过 10 MB 限制");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export type JiraDeployment = "cloud" | "server" | "auto";
export interface JiraRestOptions extends JiraTransportOptions { idempotencyDir?: string; deployment?: JiraDeployment }

export class JiraRestClient {
  private readonly transport: JiraTransport;
  private readonly mutations: JiraMutationJournal;
  private resolvedDeployment?: Exclude<JiraDeployment, "auto">;
  constructor(private readonly options: JiraRestOptions) {
    if (options.deployment !== undefined && !["cloud", "server", "auto"].includes(options.deployment)) {
      throw new TypedError("E_VALIDATION", "Unsupported Jira deployment mode");
    }
    this.options = { ...options, baseUrl: options.baseUrl.replace(/\/$/, ""), deployment: options.deployment ?? "cloud" };
    this.transport = new JiraTransport(this.options);
    this.mutations = new JiraMutationJournal(this.options.baseUrl, options.idempotencyDir);
  }
  /** Read the original durable send ledger locally; this never invokes Jira or a credential provider. */
  operationReceipt(idempotencyKey: string): ExecutionReceipt<BusinessCapabilityIntent> | null {
    return this.mutations.getReceipt(idempotencyKey);
  }
  private request<T>(method: string, path: string, body?: unknown, options?: JiraRequestOptions): Promise<T> {
    return this.transport.request<T>(method, path, body, options);
  }

  private async deployment(options: JiraRequestOptions = {}): Promise<Exclude<JiraDeployment, "auto">> {
    const configured = this.options.deployment ?? "cloud";
    if (configured !== "auto") return configured;
    if (this.resolvedDeployment) return this.resolvedDeployment;
    const info = await this.request<{ deploymentType?: unknown }>("GET", "/rest/api/2/serverInfo", undefined, options);
    if (info.deploymentType === "Cloud") this.resolvedDeployment = "cloud";
    else if (info.deploymentType === "Server" || info.deploymentType === "Data Center") this.resolvedDeployment = "server";
    else throw new TypedError("E_SERVER", "Jira serverInfo returned an unsupported deploymentType");
    return this.resolvedDeployment;
  }

  private read<T>(cloudPath: string, serverPath: string, options: JiraOperationOptions = {}): Promise<T> {
    if ((this.options.deployment ?? "cloud") === "cloud") return this.request<T>("GET", cloudPath, undefined, options);
    if (this.options.deployment === "server") return this.request<T>("GET", serverPath, undefined, options);
    return this.withDeadline(options, async (scoped) => {
      const deployment = await this.deployment(scoped);
      return this.request<T>("GET", deployment === "cloud" ? cloudPath : serverPath, undefined, scoped);
    });
  }

  private async rejectServerMutation(options: JiraOperationOptions): Promise<void> {
    if (await this.deployment(options) === "server") {
      throw new TypedError("E_VALIDATION", "Jira Server write operations are unsupported until mutation contracts are accepted");
    }
  }

  private async withDeadline<T>(opts: JiraOperationOptions, operation: (scoped: JiraOperationOptions) => Promise<T>): Promise<T> {
    const timeout = pageNumber(opts.timeoutMs ?? this.options.requestTimeoutMs, 60_000, 1, 2_147_483_647);
    const controller = new AbortController();
    const abort = (): void => controller.abort(new TypedError("E_ABORTED", "Jira 操作已取消"));
    if (opts.signal?.aborted) abort(); else opts.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(new TypedError("E_TIMEOUT", "Jira 操作总超时，结果未确认")), timeout);
    let onAbort: (() => void) | undefined;
    try {
      if (controller.signal.aborted) throw controller.signal.reason;
      const cancelled = new Promise<never>((_, reject) => {
        onAbort = () => reject(controller.signal.reason);
        controller.signal.addEventListener("abort", onAbort, { once: true });
      });
      return await Promise.race([operation({ ...opts, signal: controller.signal }), cancelled]);
    } finally {
      clearTimeout(timer);
      if (onAbort) controller.signal.removeEventListener("abort", onAbort);
      opts.signal?.removeEventListener("abort", abort);
    }
  }

  private mutate<T>(opts: JiraOperationOptions, intent: unknown, operation: (scoped: JiraOperationOptions) => Promise<T>): Promise<T> {
    return this.withDeadline(opts, async (scoped) => {
      await this.rejectServerMutation(scoped);
      return this.mutations.run(opts.idempotencyKey, intent, () => operation(scoped));
    });
  }

  async getIssue(key: string, options?: JiraOperationOptions & { textareaFieldIds?: string[] }): Promise<JiraTicket> {
    const textareaIds = options?.textareaFieldIds ?? [];
    if (textareaIds.length > 100 || textareaIds.some((id) => !/^customfield_[0-9]+$/.test(id))) throw new TypedError("E_VALIDATION", "多行自定义字段选择无效");
    const suffix = segment(key) +
      "?fields=summary,issuetype,status,priority,assignee,reporter,project,components,labels,fixVersions,versions,description,environment,attachment,comment,created,updated" + (textareaIds.length ? "," + textareaIds.join(",") : "");
    const raw = await this.read<Record<string, unknown>>(
      "/rest/api/3/issue/" + suffix,
      "/rest/api/2/issue/" + suffix,
      options,
    );
    const ticket = this.mapTicket(raw);
    if (textareaIds.length) {
      const fields = raw.fields as Record<string, unknown> | undefined;
      ticket.textareaFields = Object.fromEntries(textareaIds.map((id) => [id, fields?.[id] == null ? null : toAdf(fields[id] as JiraRichText)]));
    }
    return ticket;
  }

  async getManagedReleaseIssue(key: string, syncFieldId: string, options: JiraOperationOptions = {}): Promise<ManagedReleaseIssue> {
    if (typeof syncFieldId !== "string" || !/^customfield_[0-9]+$/.test(syncFieldId)) {
      throw new TypedError("E_VALIDATION", "Invalid managed release sync field ID");
    }
    const path = `/rest/api/3/issue/${segment(key)}?fields=status,issuetype,labels,assignee,${syncFieldId}&updateHistory=false`;
    return this.withDeadline(options, async (scoped) => {
      if (await this.deployment(scoped) !== "cloud") {
        throw new TypedError("E_VALIDATION", "Managed release issue reads require Jira Cloud");
      }
      const raw = jsonObject(await this.request<unknown>("GET", path, undefined, scoped));
      const fields = jsonObject(raw?.fields);
      const status = jsonObject(fields?.status);
      const issueType = jsonObject(fields?.issuetype);
      const labels = fields?.labels;
      const sync = fields?.[syncFieldId];
      const assignee = fields?.assignee;
      const syncOptionId = sync === null ? null : (jsonObject(sync)?.id ?? undefined);
      const assigneeAccountId = assignee === null ? null : (jsonObject(assignee)?.accountId ?? undefined);
      // These values also appear in native approval and must not be able to spoof its lines.
      const visible = (value: unknown): value is string => nonblankString(value) && value.length <= 256 &&
        !/[\u0000-\u001f\u007f-\u009f\u061c\u200e-\u200f\u2028-\u202e\u2066-\u2069]/u.test(value); // eslint-disable-line no-control-regex
      if (!raw || raw.key !== key || !visible(raw.id) ||
          !visible(status?.id) || !visible(status?.name) ||
          !visible(issueType?.id) || !visible(issueType?.name) ||
          !Array.isArray(labels) || labels.length > 128 || !labels.every(visible) ||
          (syncOptionId !== null && !visible(syncOptionId)) ||
          (assigneeAccountId !== null && !visible(assigneeAccountId))) {
        throw new TypedError("E_SERVER", "Jira returned incomplete or invalid managed release issue fields");
      }
      return {
        key, issueId: raw.id, issueTypeId: issueType.id, issueType: issueType.name,
        statusId: status.id, statusName: status.name, labels, syncOptionId, assigneeAccountId,
      };
    });
  }

  async search(jql: string, maxResults = 50, opts?: JiraOperationOptions): Promise<JiraTicket[]> {
    const page = await this.searchPage(jql, { ...opts, startAt: 0, maxResults });
    return page.issues;
  }

  // Cloud enhanced search has cursor tokens, not a reliable exact total.
  async searchPage(jql: string, opts: { startAt?: number; maxResults?: number; nextPageToken?: string; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<SearchPage> {
    const startAt = pageNumber(opts.startAt, 0, 0, 5000);
    const maxResults = pageNumber(opts.maxResults, 50, 1, 50);
    const deployment = await this.deployment(opts);
    if (deployment === "server") {
      if (opts.nextPageToken) throw new TypedError("E_VALIDATION", "Jira Server search uses startAt rather than cursor tokens");
      const query = new URLSearchParams({ jql, startAt: String(startAt), maxResults: String(maxResults), fields: "summary,issuetype,status,priority,assignee,reporter,project,components,labels,fixVersions,versions,description,environment,created,updated" });
      const raw = await this.request<{ issues?: Array<Record<string, unknown>>; total?: number; startAt?: number }>("GET", "/rest/api/2/search?" + query, undefined, opts);
      if (!Array.isArray(raw.issues) || !Number.isSafeInteger(raw.total) || (raw.total ?? -1) < 0) throw new TypedError("E_SERVER", "Jira Server search pagination response is invalid");
      const total = raw.total as number;
      const issues = raw.issues.map((item) => this.mapTicket(item));
      return { issues, startAt, total, totalExact: true, isLast: startAt + issues.length >= total };
    }
    let token = opts.nextPageToken; let skipped = token ? startAt : 0;
    const seen = new Set<string>(token ? [token] : []);
    for (let page = 0; page < 101; page++) {
      const limit = skipped < startAt ? Math.min(50, startAt - skipped) : maxResults;
      const query = new URLSearchParams({ jql, maxResults: String(limit), fields: "summary,issuetype,status,priority,assignee,reporter,project,components,labels,fixVersions,versions,description,environment,created,updated" });
      if (token) query.set("nextPageToken", token);
      const raw = await this.request<{ issues?: Array<Record<string, unknown>>; nextPageToken?: string; isLast?: boolean }>("GET", "/rest/api/3/search/jql?" + query, undefined, opts);
      if (!Array.isArray(raw.issues) || typeof raw.isLast !== "boolean" || (!raw.isLast && (typeof raw.nextPageToken !== "string" || !raw.nextPageToken || seen.has(raw.nextPageToken)))) throw new TypedError("E_SERVER", "Jira 搜索分页回执无效");
      if (raw.nextPageToken) seen.add(raw.nextPageToken);
      if (skipped < startAt) {
        skipped += raw.issues.length;
        if (raw.isLast) return { issues: [], total: skipped, startAt, isLast: true, totalExact: true };
        if (!raw.issues.length || skipped > startAt) throw new TypedError("E_SERVER", "Jira 搜索游标无法定位，请使用 nextPageToken");
        token = raw.nextPageToken; continue;
      }
      const issues = raw.issues.map((item) => this.mapTicket(item));
      return { issues, startAt, total: startAt + issues.length + (raw.isLast ? 0 : 1), totalExact: raw.isLast, isLast: raw.isLast, ...(raw.nextPageToken ? { nextPageToken: raw.nextPageToken } : {}) };
    }
    throw new TypedError("E_VALIDATION", "Jira 搜索分页预算耗尽，请使用 nextPageToken");
  }

  /** Cloud write preflight: require a real permission for this exact issue and principal. */
  async issueWritePermission(key: string, permission: "ADD_COMMENTS" | "TRANSITION_ISSUES", options: JiraOperationOptions = {}): Promise<boolean> {
    await this.rejectServerMutation(options);
    const raw = await this.request<{ permissions?: Record<string, {havePermission?:boolean}> }>("GET",
      "/rest/api/3/mypermissions?issueKey=" + segment(key) + "&permissions=" + permission, undefined, options);
    return raw.permissions?.[permission]?.havePermission === true;
  }
  async currentAccountId(options: JiraOperationOptions = {}): Promise<string> {
    await this.rejectServerMutation(options);
    const user = await this.request<{accountId?:string}>("GET", "/rest/api/3/myself", undefined, options);
    if(typeof user.accountId !== "string" || !/^[A-Za-z0-9:_-]{1,128}$/.test(user.accountId))
      throw new TypedError("E_AUTH","无法确认当前 Jira 服务主体");
    return user.accountId;
  }
  /**
   * Owner-side readback for a managed Cloud comment, not a text/display projection.
   * If its POST response was lost, require a complete bounded page and one candidate;
   * always read the individual resource independently. Never write or retry a POST.
   */
  async confirmPostedComment(
    key: string, text: string, accountId: string, knownId?: string,
  ): Promise<string | null> {
    if (this.options.deployment !== "cloud" || !accountId || !text) return null;
    type Raw = { id?: string; body?: unknown; author?: { accountId?: string } };
    const endpoint = "/rest/api/3/issue/" + segment(key) + "/comment";
    const expected = toAdf(text);
    const matches = (c: Raw) =>
      c?.author?.accountId === accountId && isDeepStrictEqual(c.body, expected);
    let id = knownId;
    if (id === undefined) {
      const page = await this.request<{ startAt?: number; total?: number; comments?: Raw[] }>(
        "GET", endpoint + "?startAt=0&maxResults=100",
      );
      if (page.startAt !== 0 || !Array.isArray(page.comments) ||
          page.total !== page.comments.length || page.total > 100) return null;
      const found = page.comments.filter(matches);
      if (found.length !== 1) return null;
      id = found[0].id;
    }
    if (typeof id !== "string" || !/^\d{1,64}$/.test(id)) return null;
    const comment = await this.request<Raw>("GET", endpoint + "/" + id);
    return comment?.id === id && matches(comment) ? id : null;
  }

  async listComments(
    key: string,
    opts: { startAt?: number; maxResults?: number; signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<JiraComment[]> {
    const suffix = segment(key) + "/comment?startAt=" + pageNumber(opts.startAt, 0, 0, 100000) + "&maxResults=" + pageNumber(opts.maxResults, 50, 1, 100);
    const raw = await this.read<{ comments?: Array<Record<string, unknown>> }>(
      "/rest/api/3/issue/" + suffix, "/rest/api/2/issue/" + suffix, opts,
    );
    return (raw.comments ?? []).map((c) => ({
      id: String(c.id ?? ""),
      author:
        ((c.author as Record<string, unknown> | undefined)?.displayName as string | undefined) ??
        "",
      created: String(c.created ?? ""),
      body: adfToText(c.body),
      ...(c.body && typeof c.body === "object" ? { bodyAdf: toAdf(c.body as JiraRichText) } : {}),
    }));
  }

  async listAttachments(key: string, options?: JiraOperationOptions): Promise<JiraAttachment[]> {
    const suffix = segment(key) + "?fields=attachment";
    const raw = await this.read<{ fields?: { attachment?: Array<Record<string, unknown>> } }>(
      "/rest/api/3/issue/" + suffix, "/rest/api/2/issue/" + suffix, options,
    );
    return (raw.fields?.attachment ?? []).map((a) => {
      const size = Number(a.size);
      if (!Number.isSafeInteger(size) || size < 0) {
        throw new TypedError("E_SERVER", "Jira 附件大小无效，无法安全执行下载预算检查");
      }
      return {
        id: String(a.id ?? ""),
        filename: String(a.filename ?? ""),
        size,
        mimeType: String(a.mimeType ?? ""),
        created: String(a.created ?? ""),
      };
    });
  }

  private async serverAttachmentUrl(id: string, options: JiraOperationOptions): Promise<URL> {
    const metadata = await this.request<{ content?: unknown }>("GET", "/rest/api/2/attachment/" + segment(id), undefined, options);
    if (typeof metadata.content !== "string") throw new TypedError("E_SERVER", "Jira Server attachment metadata is missing content URL");
    let url: URL;
    let base: URL;
    try { url = new URL(metadata.content); base = new URL(this.options.baseUrl + "/"); }
    catch { throw new TypedError("E_PERMISSION", "Jira Server attachment content URL is invalid"); }
    const basePath = base.pathname.replace(/\/$/, "");
    const prefixes = [`${basePath}/secure/attachment/`, `${basePath}/secure/thumbnail/`];
    const prefix = prefixes.find((candidate) => url.pathname.startsWith(candidate));
    const encodedId = prefix ? url.pathname.slice(prefix.length).split("/", 1)[0] : "";
    let pathId = "";
    try { pathId = decodeURIComponent(encodedId); } catch { /* rejected below */ }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== base.origin || url.username || url.password || url.hash || !prefix || pathId !== id) {
      throw new TypedError("E_PERMISSION", "Jira Server attachment content URL is outside the permitted attachment path");
    }
    return url;
  }

  private serverAttachmentRedirect(id: string, next: URL): boolean {
    try {
      const base = new URL(this.options.baseUrl + "/");
      const basePath = base.pathname.replace(/\/$/, "");
      const prefixes = [`${basePath}/secure/attachment/`, `${basePath}/secure/thumbnail/`];
      const prefix = prefixes.find((candidate) => next.pathname.startsWith(candidate));
      const encodedId = prefix ? next.pathname.slice(prefix.length).split("/", 1)[0] : "";
      return next.origin === base.origin && !next.username && !next.password && !next.hash && Boolean(prefix) && decodeURIComponent(encodedId) === id;
    } catch { return false; }
  }

  async downloadAttachmentStream(id: string, options: JiraOperationOptions & { maxBytes?: number } = {}): Promise<Response> {
    const deployment = await this.deployment(options);
    if (deployment === "cloud") return this.transport.stream("/rest/api/3/attachment/content/" + segment(id) + "?redirect=false", options);
    const url = await this.serverAttachmentUrl(id, options);
    return this.transport.stream(url.href, { ...options, maxRedirects: 5, allowRedirect: (next) => this.serverAttachmentRedirect(id, next) });
  }

  async downloadAttachment(id: string, options: JiraOperationOptions & { maxBytes?: number } = {}): Promise<Buffer> {
    // Compatibility buffer API has a deliberately smaller ceiling; large consumers stream to disk.
    const maxBytes = Math.min(options.maxBytes ?? 64 * 1024 * 1024, 64 * 1024 * 1024);
    const resp = await this.downloadAttachmentStream(id, { ...options, maxBytes });
    const chunks: Buffer[] = []; const reader = resp.body!.getReader();
    try { for (;;) { const item = await reader.read(); if (item.done) break; chunks.push(Buffer.from(item.value)); } }
    finally { reader.releaseLock(); }
    return Buffer.concat(chunks);
  }

  async fetchImage(rawUrl: string, options: JiraOperationOptions = {}): Promise<{ mimeType: string; bytes: Buffer }> {
    let base: URL;
    try {
      base = new URL(this.options.baseUrl + "/");
    } catch {
      throw new TypedError("E_VALIDATION", "图片地址格式非法");
    }
    const initialUrl = resolveAllowedImageUrl(rawUrl, base, base);
    if (!initialUrl) throw new TypedError("E_PERMISSION", "只允许读取 Jira 实例中的图片");

    const resp = await this.transport.stream(initialUrl.href, { ...options, maxBytes: IMAGE_MAX_BYTES,
      accept: "image/png,image/jpeg,image/gif,image/webp,application/octet-stream",
      maxRedirects: 5, allowRedirect: (url) => Boolean(resolveAllowedImageUrl(url.href, base, base)),
    });

    const declaredMimeType = (resp.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
    if (declaredMimeType !== "application/octet-stream" && !IMAGE_MIME_TYPES.has(declaredMimeType)) {
      await resp.body?.cancel();
      throw new TypedError("E_SERVER", "Jira 返回的内容不是支持的图片类型");
    }
    const bytes = await readLimitedResponseBody(resp, IMAGE_MAX_BYTES);
    const detectedMimeType = imageMimeFromSignature(bytes);
    if (!detectedMimeType || (declaredMimeType !== "application/octet-stream" && detectedMimeType !== declaredMimeType)) {
      throw new TypedError("E_SERVER", "Jira 返回的图片内容无效");
    }
    return { mimeType: detectedMimeType, bytes };
  }

  /**
   * 附件直连下载描述符：给 aria2 等外部下载器用的 URL + 鉴权头。
   * 把凭证解析留在客户端内（token 不出现在配置或 IPC 响应里），
   * 交给下载器的 headers 只在主进程内使用，不回传渲染进程。
   */
  async attachmentDownloadDescriptor(
    id: string, options: JiraOperationOptions = {},
  ): Promise<{ url: string; headers: Record<string, string> }> {
    const deployment = await this.deployment(options);
    const url = deployment === "cloud"
      ? this.options.baseUrl + "/rest/api/3/attachment/content/" + segment(id) + "?redirect=false"
      : (await this.serverAttachmentUrl(id, options)).href;
    const authorization = await this.transport.authorization(options);
    return { url, headers: { authorization } };
  }

  async getTransitions(key: string, options?: JiraOperationOptions & { requireFieldsMetadata?:boolean }): Promise<JiraTransition[]> {
    const suffix = segment(key) + "/transitions?expand=transitions.fields";
    const raw = await this.read<{ transitions?: Array<Record<string, unknown>> }>("/rest/api/3/issue/" + suffix, "/rest/api/2/issue/" + suffix, options);
    return (raw.transitions ?? []).map((t) => {
      if (options?.requireFieldsMetadata && (!t.fields || typeof t.fields !== "object" || Array.isArray(t.fields) ||
          Object.values(t.fields).some(v => !v || typeof v !== "object" || typeof v.required !== "boolean")))
        throw new TypedError("E_CONFLICT","Jira 流转没有提供完整的必填字段元数据");
      const to = t.to as { id?: string; name?: string } | undefined;
      return { id: String(t.id ?? ""), name: String(t.name ?? ""),
        ...(to?.id ? { to: { id: to.id, name: to.name ?? "" } } : {}),
        requiredFields: Object.entries((t.fields ?? {}) as Record<string, { required?: boolean }>).filter(([, field]) => field.required === true).map(([id]) => id) };
    });
  }

  /** Only the exact single-step, no-fields transition for this site and operation can settle G4. */
  hasConfirmedTransition(operationId: string, key: string, transitionId: string, expected: ExpectedTransition): boolean {
    return this.mutations.completedExact(operationId,
      transitionIntent(key, { transition: { id: transitionId }, fields: {} }, expected));
  }

  async transition(key: string, transitionId: string, fields: { resolution?: string; comment?: JiraRichText; fixVersions?: string[] },
    opts: JiraOperationOptions & {
      approvalId?: string; pollAttempts?: number; pollIntervalMs?: number; expected?: ExpectedTransition;
      /** Owner-only precondition, after Jira metadata checks and before the write. */
      beforeTransitionPost?: () => Promise<void>;
      /** Owner-only acknowledgment of a successful POST, not confirmation of the resulting status. */
      onTransitionAccepted?: () => void;
    } = {}): Promise<TransitionOutcome> {
    const attempts = pageNumber(opts.pollAttempts, 3, 0, 30);
    const interval = pageNumber(opts.pollIntervalMs, 300, 0, 60000);
    if (opts.signal?.aborted) throw new TypedError("E_ABORTED", "Jira 操作已取消");
    const body = { transition: { id: transitionId }, fields: {
      ...(fields.resolution ? { resolution: { name: fields.resolution } } : {}),
      ...(fields.fixVersions ? { fixVersions: fields.fixVersions.map((name) => ({ name })) } : {}),
    }, ...(fields.comment !== undefined ? { update: { comment: [{ add: { body: toAdf(fields.comment) } }] } } : {}) };
    return this.withDeadline(opts, async (scoped) => {
      await this.rejectServerMutation(scoped);
      return this.mutations.run(opts.idempotencyKey, transitionIntent(key, body, opts.expected), async () => {
      const target = (await this.getTransitions(key, {...scoped,requireFieldsMetadata:!!opts.expected})).find((transition) => transition.id === transitionId);
      if (!target) throw new TypedError("E_CONFLICT", "目标流转不可达（当前状态不允许该 transition）");
      if (!target.to?.id) throw new TypedError("E_SERVER", "Jira transition 缺少目标状态 ID，拒绝未确认写入");
      const before = await this.getIssue(key, scoped);
      if (opts.expected && (before.key !== key || before.statusId !== opts.expected.fromStatusId ||
          target.to.id !== opts.expected.toStatusId || target.requiredFields.length !== 0))
        throw new TypedError("E_CONFLICT", "流转及前置状态已改变，不符合精确授权");
      if (!before.statusId || before.statusId === target.to.id) throw new TypedError("E_CONFLICT", "无法可靠确认当前状态或同状态 transition，拒绝写入");
      if (opts.beforeTransitionPost) {
        scoped.signal?.throwIfAborted();
        await opts.beforeTransitionPost();
        scoped.signal?.throwIfAborted();
      }
      try { await this.request("POST", "/rest/api/3/issue/" + segment(key) + "/transitions", body, scoped); }
      catch (error) {
        if (error instanceof TypedError && error.code === "E_ABORTED") throw new TypedError("E_ABORTED", "Jira 走单已取消，远端结果未知；不会自动重试");
        if (error instanceof TypedError && ["E_AUTH", "E_NOT_FOUND", "E_VALIDATION", "E_CONFLICT", "E_PERMISSION"].includes(error.code)) throw new TypedError(error.code, "Jira 走单失败；写操作未自动重试，请复核");
        throw new TypedError("E_TIMEOUT", "Jira 走单响应未确认，远端结果未知；不会自动重试");
      }
      if (opts.onTransitionAccepted) {
        opts.onTransitionAccepted();
        scoped.signal?.throwIfAborted();
      }
      for (let i = 0; i <= attempts; i++) {
        if (i > 0) await delay(interval, scoped.signal);
        const current = await this.getIssue(key, scoped);
        if ((!opts.expected || current.key === key) && current.statusId === target.to.id) return { confirmed: true, status: current.status ?? target.to.name, statusId: target.to.id, previousStatus: before.status, previousStatusId: before.statusId };
      }
      throw new TypedError("E_TIMEOUT", "Jira transition 轮询耗尽，目标状态未确认；不会自动重试写入");
      });
    });
  }

  async addComment(key: string, body: JiraRichText, opts: JiraOperationOptions = {}): Promise<{ commentId: string }> {
    const payload = { body: toAdf(body) };
    return this.mutate(opts, { action: "comment", key, payload }, async (scoped) => {
      const raw = await this.request<{ id?: string }>("POST", "/rest/api/3/issue/" + segment(key) + "/comment", payload, scoped);
      if (!raw?.id) throw new TypedError("E_SERVER", "Jira 评论回执缺少 ID，写入结果未知");
      return { commentId: raw.id };
    });
  }

  async updateComment(key: string, commentId: string, body: JiraRichText, opts: JiraOperationOptions = {}): Promise<{ commentId: string }> {
    const payload = { body: toAdf(body) };
    return this.mutate(opts, { action: "updateComment", key, commentId, payload }, async (scoped) => {
      const result = await this.request<{ id?: string }>("PUT", `/rest/api/3/issue/${segment(key)}/comment/${segment(commentId)}`, payload, scoped);
      if (result?.id !== commentId) throw new TypedError("E_SERVER", "Jira 评论更新回执无效");
      return { commentId };
    });
  }

  private textareaFields(fields: Record<string, JiraRichText | null> = {}): Record<string, unknown> {
    return Object.fromEntries(Object.entries(fields).map(([id, value]) => {
      if (!/^customfield_[0-9]+$/.test(id)) throw new TypedError("E_VALIDATION", "多行自定义字段 ID 无效");
      return [id, value === null ? null : toAdf(value)];
    }));
  }

  async updateIssue(key: string, fields: { description?: JiraRichText | null; environment?: JiraRichText | null; textareaFields?: Record<string, JiraRichText | null> }, opts: JiraOperationOptions = {}): Promise<{ ok: true }> {
    const payload = { fields: { ...this.textareaFields(fields.textareaFields),
      ...(fields.description !== undefined ? { description: fields.description === null ? null : toAdf(fields.description) } : {}),
      ...(fields.environment !== undefined ? { environment: fields.environment === null ? null : toAdf(fields.environment) } : {}),
    } };
    return this.mutate(opts, { action: "updateIssue", key, payload }, async (scoped) => {
      await this.request("PUT", "/rest/api/3/issue/" + segment(key), payload, scoped); return { ok: true as const };
    });
  }

  async createIssue(input: CreateIssueInput, opts: JiraOperationOptions = {}): Promise<{ key: string }> {
    const payload = { fields: { ...this.textareaFields(input.textareaFields),
      project: { key: input.projectKey }, issuetype: { name: input.issueType }, summary: input.summary,
      ...(input.description !== undefined ? { description: toAdf(input.description) } : {}),
      ...(input.priority ? { priority: { name: input.priority } } : {}),
      ...(input.components ? { components: input.components.map((name) => ({ name })) } : {}),
      ...(input.fixVersions ? { fixVersions: input.fixVersions.map((name) => ({ name })) } : {}),
      ...(input.labels ? { labels: input.labels } : {}),
      ...(input.environment !== undefined ? { environment: toAdf(input.environment) } : {}),
    } };
    return this.mutate(opts, { action: "createIssue", payload }, async (scoped) => {
      const raw = await this.request<{ key?: string }>("POST", "/rest/api/3/issue", payload, scoped);
      if (!raw?.key) throw new TypedError("E_SERVER", "Jira 创建回执缺少 key，写入结果未知");
      return { key: raw.key };
    });
  }

  // 克隆创建新单（create_issue 兜底）：复制源单字段，overrides 可覆盖。
  async cloneIssue(
    sourceKey: string,
    overrides: CloneIssueOverrides = {}, opts: JiraOperationOptions = {},
  ): Promise<{ key: string; sourceKey: string }> {
    await this.rejectServerMutation(opts);
    const src = await this.getIssue(sourceKey, opts);
    if (!src.project) {
      throw new TypedError("E_VALIDATION", "源工单缺少 project 信息，无法克隆");
    }
    const created = await this.createIssue({
      projectKey: src.project,
      issueType: src.type ?? "Bug",
      summary: overrides.summary ?? src.title,
      description: overrides.description ?? src.descriptionAdf ?? src.descriptionMd,
      priority: overrides.priority ?? src.priority ?? undefined,
      components: overrides.components ?? src.components,
      fixVersions: overrides.fixVersions ?? src.fixVersions,
      labels: overrides.labels ?? src.labels,
      environment: overrides.environment ?? src.environmentAdf ?? src.environment ?? undefined,
    }, opts);
    log.info({ sourceKey, key: created.key }, "jira.clone");
    return { key: created.key, sourceKey };
  }

  // 重复链接：fromKey duplicates toKey（outward 指向方=from，inward 被指向方=to）。
  async markDuplicate(fromKey: string, toKey: string, opts?: JiraOperationOptions): Promise<{ ok: true }> {
    return this.createIssueLink("Duplicate", toKey, fromKey, opts);
  }

  // 关联链接：aKey relates to bKey（关系对称，方向不影响展示）。
  async relateIssues(aKey: string, bKey: string, opts?: JiraOperationOptions): Promise<{ ok: true }> {
    return this.createIssueLink("Relates", bKey, aKey, opts);
  }

  async getCreateMeta(projectKey: string, issueType: string, opts: JiraOperationOptions = {}): Promise<CreateMeta> {
    if (await this.deployment(opts) === "server") throw new TypedError("E_VALIDATION", "Jira Server create metadata is unsupported until its contract is accepted");
    const types: Array<{ id: string; name: string }> = [];
    for (let startAt = 0; ; ) {
      const page = await this.request<{ values?: Array<{ id: string; name: string }>; isLast?: boolean; total?: number }>("GET", `/rest/api/3/issue/createmeta/${segment(projectKey)}/issuetypes?startAt=${startAt}&maxResults=50`, undefined, opts);
      if (!Array.isArray(page.values)) throw new TypedError("E_SERVER", "Jira 创建类型元数据无效");
      types.push(...page.values); startAt += page.values.length;
      if (page.isLast === true || (page.total !== undefined && startAt >= page.total)) break;
      if (!page.values.length || startAt > 5000) throw new TypedError("E_SERVER", "Jira 创建类型分页无进展");
    }
    const target = types.find((type) => type.name === issueType || type.id === issueType);
    if (!target) throw new TypedError("E_NOT_FOUND", "项目中不存在指定工单类型");
    const fields: CreateMeta["fields"] = [];
    for (let startAt = 0; ; ) {
      const page = await this.request<{ values?: Array<{ fieldId: string; name?: string; required?: boolean; allowedValues?: Array<{ name?: string; value?: string }> }>; isLast?: boolean; total?: number }>("GET", `/rest/api/3/issue/createmeta/${segment(projectKey)}/issuetypes/${segment(target.id)}?startAt=${startAt}&maxResults=50`, undefined, opts);
      if (!Array.isArray(page.values)) throw new TypedError("E_SERVER", "Jira 创建字段元数据无效");
      fields.push(...page.values.map((f) => ({ id: f.fieldId, name: f.name ?? f.fieldId, required: f.required === true, allowedValues: (f.allowedValues ?? []).map((value) => value.name ?? value.value ?? "").filter(Boolean) })));
      startAt += page.values.length;
      if (page.isLast === true || (page.total !== undefined && startAt >= page.total)) break;
      if (!page.values.length || startAt > 5000) throw new TypedError("E_SERVER", "Jira 创建字段分页无进展");
    }
    return { projectKey, issueType, fields };
  }

  async listProjects(opts: JiraOperationOptions & { startAt?: number; maxResults?: number } = {}): Promise<JiraProjectPage> {
    const startAt = pageNumber(opts.startAt, 0, 0, 100000); const maxResults = pageNumber(opts.maxResults, 50, 1, 100);
    const deployment = await this.deployment(opts);
    if (deployment === "cloud") return this.request<JiraProjectPage>("GET", `/rest/api/3/project/search?startAt=${startAt}&maxResults=${maxResults}`, undefined, opts);
    const projects = await this.request<JiraProject[]>("GET", "/rest/api/2/project", undefined, opts);
    if (!Array.isArray(projects)) throw new TypedError("E_SERVER", "Jira Server project response is invalid");
    return { values: projects.slice(startAt, startAt + maxResults), startAt, maxResults, total: projects.length, isLast: startAt + maxResults >= projects.length };
  }
  async getProject(id: string, opts: JiraOperationOptions = {}): Promise<JiraProject> {
    return this.read<JiraProject>("/rest/api/3/project/" + segment(id), "/rest/api/2/project/" + segment(id), opts);
  }
  async listStatuses(opts: JiraOperationOptions = {}): Promise<JiraStatus[]> {
    return this.read<JiraStatus[]>("/rest/api/3/status", "/rest/api/2/status", opts);
  }
  async searchUsers(query: string, opts: JiraOperationOptions & { startAt?: number; maxResults?: number } = {}): Promise<JiraUser[]> {
    const startAt = pageNumber(opts.startAt, 0, 0, 999); const maxResults = pageNumber(opts.maxResults, 50, 1, 100);
    const deployment = await this.deployment(opts);
    const users = await this.request<Array<JiraUser & { name?: string; key?: string }>>("GET", deployment === "cloud"
      ? `/rest/api/3/user/search?query=${encodeURIComponent(query)}&startAt=${startAt}&maxResults=${maxResults}`
      : `/rest/api/2/user/search?username=${encodeURIComponent(query)}&startAt=${startAt}&maxResults=${maxResults}`, undefined, opts);
    return deployment === "cloud" ? users : users.map((user) => ({
      accountId: user.accountId || user.name || user.key || "", displayName: user.displayName, active: user.active,
      ...(user.emailAddress ? { emailAddress: user.emailAddress } : {}),
    }));
  }

  async createIssueLink(type: string, inwardKey: string, outwardKey: string, opts: JiraOperationOptions = {}): Promise<{ ok: true }> {
    const payload = { type: { name: type }, inwardIssue: { key: inwardKey }, outwardIssue: { key: outwardKey } };
    return this.mutate(opts, { action: "link", payload }, async (scoped) => {
      await this.request("POST", "/rest/api/3/issueLink", payload, scoped); return { ok: true as const };
    });
  }

  private mapTicket(raw: Record<string, unknown>): JiraTicket {
    const f = (raw.fields ?? {}) as Record<string, unknown>;
    const name = (v: unknown): string | null =>
      ((v as Record<string, unknown> | null)?.name as string | undefined) ?? null;
    const displayName = (v: unknown): string | null =>
      ((v as Record<string, unknown> | null)?.displayName as string | undefined) ?? null;
    const strArr = (v: unknown): string[] =>
      Array.isArray(v)
        ? v
            .map((i) => ((i as Record<string, unknown>).name as string | undefined) ?? "")
            .filter(Boolean)
        : [];
    return {
      key: String(raw.key ?? ""),
      title: String(f.summary ?? ""),
      type: name(f.issuetype),
      status: name(f.status),
      statusId: typeof (f.status as { id?: unknown } | undefined)?.id === "string" ? (f.status as { id: string }).id : null,
      priority: name(f.priority),
      assignee: displayName(f.assignee),
      reporter: displayName(f.reporter),
      project: ((f.project as Record<string, unknown> | null)?.key as string | undefined) ?? null,
      components: strArr(f.components),
      labels: Array.isArray(f.labels) ? (f.labels as string[]) : [],
      fixVersions: strArr(f.fixVersions),
      affectsVersions: strArr(f.versions),
      descriptionMd: adfToText(f.description),
      ...(f.description && typeof f.description === "object" ? { descriptionAdf: toAdf(f.description as JiraRichText) } : {}),
      ...(f.environment && typeof f.environment === "object" ? { environmentAdf: toAdf(f.environment as JiraRichText) } : {}),
      environment: f.environment == null ? null : adfToText(f.environment),
      url: this.options.baseUrl + "/browse/" + segment(String(raw.key ?? "")),
      createdAt: typeof f.created === "string" ? f.created : null,
      updatedAt: String(f.updated ?? ""),
    };
  }

  // RestProvider 面：供 ToolRouter 能力降级链调用（MCP 分册 §6.2）。
  has(tool: string): boolean {
    return [
      "jira.getIssue",
      "jira.search",
      "jira.searchPage",
      "jira.listComments",
      "jira.listAttachments",
      "jira.getTransitions",
      "jira.listProjects", "jira.getProject", "jira.listStatuses", "jira.searchUsers",
    ].includes(tool);
  }

  async call(tool: string, args: unknown): Promise<unknown> {
    const a = (args ?? {}) as Record<string, unknown>;
    switch (tool) {
      case "jira.getIssue":
        return this.getIssue(String(a.key));
      case "jira.search":
        return this.search(String(a.jql), Number(a.maxResults ?? 50));
      case "jira.searchPage":
        return this.searchPage(String(a.jql), {
          startAt: Number(a.startAt ?? 0),
          maxResults: Number(a.maxResults ?? 50),
          nextPageToken: typeof a.nextPageToken === "string" ? a.nextPageToken : undefined,
        });
      case "jira.listComments":
        return this.listComments(String(a.key));
      case "jira.listAttachments":
        return this.listAttachments(String(a.key));
      case "jira.getTransitions":
        return this.getTransitions(String(a.key));
      case "jira.listProjects": return this.listProjects({ startAt: Number(a.startAt ?? 0), maxResults: Number(a.maxResults ?? 50) });
      case "jira.getProject": return this.getProject(String(a.key));
      case "jira.listStatuses": return this.listStatuses();
      case "jira.searchUsers": return this.searchUsers(String(a.query ?? ""), { startAt: Number(a.startAt ?? 0), maxResults: Number(a.maxResults ?? 50) });
      default:
        throw new TypedError("E_NOT_FOUND", "REST 不提供工具: " + tool);
    }
  }
}
