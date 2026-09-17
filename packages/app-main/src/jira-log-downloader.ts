import { spawn } from "child_process";
import * as fs from "fs";
import { isIP } from "net";
import * as path from "path";
import type { JiraAttachment, JiraComment, JiraTicket } from "@jira/jira-client";
import { TypedError } from "@jira/shared-ipc";
import { createTransferThrottle } from "@jira/task-core";

const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
const URL_PATTERN = /https?:\/\/[^\s<>"']+/gi;
const IGNORED_HOSTS = ["jira.tcl.com", "idsaas-o.tclking.com", "tclking.com"];
const ARCHIVE_EXTENSIONS = [".tar.gz", ".tar.bz2", ".tar.xz", ".tgz", ".zip", ".tar", ".7z"];
const DLP_SENSITIVE_EXTENSIONS = new Set([
  ".txt", ".log", ".xml", ".json", ".html", ".htm", ".csv", ".trace", ".dump",
  ".ini", ".conf", ".properties", ".yaml", ".yml",
]);
const DEFAULT_SIZE_LIMIT = 1024 * 1024 * 1024;
const HARD_SIZE_LIMIT = 2 * 1024 * 1024 * 1024;
const HARD_EXTRACTED_FILE_LIMIT = 10_000;
const USER_AGENT = "Mozilla/5.0 Workflow-Jira-Log-Downloader/1.0";

export interface JiraLogDownloadClient {
  getIssue(key: string): Promise<Pick<JiraTicket, "descriptionMd">>;
  listComments(key: string, opts?: { startAt?: number; maxResults?: number }): Promise<JiraComment[]>;
  listAttachments(key: string): Promise<JiraAttachment[]>;
  attachmentDownloadDescriptor(id: string): Promise<{ url: string; headers: Record<string, string> }>;
}

export interface JiraLogDownloadItem {
  kind: "attachment" | "log";
  name: string;
  source: string;
  size: number;
  status: "listed" | "downloaded" | "skipped" | "failed";
  path?: string;
  reason?: string;
}

export interface JiraLogDownloadResult {
  defectId: string;
  directory: string;
  logSource: "comment" | "description" | "none";
  items: JiraLogDownloadItem[];
  extractedDirectories: string[];
  extractionErrors: Array<{ archive: string; message: string }>;
}

export interface JiraLogDownloadRequest {
  defectId: string;
  listOnly?: boolean;
  allowLargeFiles?: boolean;
  extractArchives?: boolean;
  sizeLimitBytes?: number;
  /** 解压后的累计字节上限，默认与下载大小上限相同。 */
  extractedSizeLimitBytes?: number;
  extractedFileLimit?: number;
}

export interface JiraLogDownloaderOptions {
  jira: JiraLogDownloadClient;
  downloadRoot: () => string;
  fetch?: typeof fetch;
  now?: () => Date;
  archiveCommand?: string;
  maxBytesPerSecond?: () => number | undefined;
}

interface DownloadTask {
  kind: "attachment" | "log";
  name: string;
  url: string;
  headers?: Record<string, string>;
  size: number;
}

interface PanFile {
  url: string;
  name: string;
  size: number;
}

function safeFilename(value: string): string {
  const base = value.replaceAll("\\", "/").split("/").at(-1) ?? "";
  const withoutControls = [...base]
    .map((character) => (character.charCodeAt(0) < 32 ? "_" : character))
    .join("");
  return withoutControls.replace(/[<>:"|?*]/g, "_").trim() || "attachment";
}

function filenameFromUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    return safeFilename(decodeURIComponent(url.pathname.replace(/\/$/, "").split("/").at(-1) || "log.bin"));
  } catch {
    return "log.bin";
  }
}

function dispositionFilename(value: string | null): string | undefined {
  if (!value) return undefined;
  const encoded = value.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
  const plain = value.match(/filename="?([^";]+)"?/i)?.[1];
  const selected = encoded ?? plain;
  if (!selected) return undefined;
  try {
    return safeFilename(decodeURIComponent(selected.trim()));
  } catch {
    return safeFilename(selected.trim());
  }
}

function isPrivateIp(hostname: string): boolean {
  const version = isIP(hostname);
  if (version === 4) {
    const octets = hostname.split(".").map(Number);
    return (
      octets[0] === 10 ||
      octets[0] === 127 ||
      (octets[0] === 169 && octets[1] === 254) ||
      (octets[0] === 172 && (octets[1] ?? 0) >= 16 && (octets[1] ?? 0) <= 31) ||
      (octets[0] === 192 && octets[1] === 168) ||
      octets[0] === 0
    );
  }
  if (version === 6) {
    const normalized = hostname.toLowerCase();
    return normalized === "::1" || normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("fe80:");
  }
  return false;
}

function safeDownloadUrl(rawUrl: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new TypedError("E_VALIDATION", "日志链接格式无效");
  }
  const hostname = url.hostname.toLowerCase();
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    isPrivateIp(hostname)
  ) {
    throw new TypedError("E_PERMISSION", "日志链接目标不受信任");
  }
  return url;
}

export function extractJiraLogUrls(text: string): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const match of text.matchAll(URL_PATTERN)) {
    const raw = match[0].replace(/[.,;:！，。；：)）】》]+$/u, "");
    let url: URL;
    try {
      url = safeDownloadUrl(raw);
    } catch {
      continue;
    }
    const host = url.hostname.toLowerCase();
    if (IGNORED_HOSTS.some((ignored) => host === ignored || host.endsWith(`.${ignored}`))) continue;
    if (!seen.has(url.href)) {
      seen.add(url.href);
      urls.push(url.href);
    }
  }
  return urls;
}

function archiveStem(file: string): string {
  const base = path.basename(file);
  const lower = base.toLowerCase();
  const extension = ARCHIVE_EXTENSIONS.find((candidate) => lower.endsWith(candidate));
  return extension ? base.slice(0, -extension.length) : path.parse(base).name;
}

function isArchive(file: string): boolean {
  const lower = file.toLowerCase();
  return ARCHIVE_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

function targetDirectory(root: string, defectId: string, now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return path.join(root, `${month}${day}_${defectId}`);
}

async function command(command: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (value: Buffer | string) => stdout.push(Buffer.from(value)));
    child.stderr.on("data", (value: Buffer | string) => stderr.push(Buffer.from(value)));
    child.once("error", reject);
    child.once("close", (code) => {
      const out = Buffer.concat(stdout).toString("utf8");
      const err = Buffer.concat(stderr).toString("utf8");
      if (code === 0) resolve({ stdout: out, stderr: err });
      else reject(new Error(err.trim() || `${command} exited with ${code ?? "unknown"}`));
    });
  });
}

function unsafeArchivePath(value: string): boolean {
  const normalized = value.replaceAll("\\", "/");
  return (
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(normalized) ||
    normalized.split("/").some((segment) => segment === "..")
  );
}

function safeArchiveEntries(listing: string): boolean {
  return listing
    .split(/\r?\n/)
    .filter(Boolean)
    .every((entry) => {
      const normalized = entry.replaceAll("\\", "/");
      // tar -tvf 的首字段可识别符号链接/硬链接；任何链接都拒绝，避免归档内路径逃逸。
      if (/^[lh][rwx-]{9}\s/.test(normalized)) return false;
      // 详细列表包含权限、用户、时间等字段；任一字段出现绝对/父级路径都拒绝。
      return !normalized.split(/\s+/).some(unsafeArchivePath);
    });
}

function inspectExtractedTree(directory: string, maxBytes: number, maxFiles: number): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error("压缩包包含符号链接");
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) {
        files += 1;
        bytes += stat.size;
        if (files > maxFiles || bytes > maxBytes) throw new Error("解压后内容超过资源上限");
      }
    }
  };
  walk(directory);
  return { bytes, files };
}

function renameDlpSensitiveFiles(directory: string): void {
  if (process.platform !== "win32") return;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const current = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      renameDlpSensitiveFiles(current);
      continue;
    }
    if (!entry.isFile() || isArchive(current)) continue;
    const extension = path.extname(entry.name).toLowerCase();
    if (!DLP_SENSITIVE_EXTENSIONS.has(extension)) continue;
    fs.renameSync(current, current.slice(0, -extension.length) + `_${extension.slice(1)}`);
  }
}

async function extractRecursively(
  initial: string[],
  archiveCommand: string,
  maxBytes: number,
  maxFiles: number,
): Promise<{ directories: string[]; errors: Array<{ archive: string; message: string }> }> {
  const pending = [...initial];
  const visited = new Set<string>();
  const directories: string[] = [];
  const errors: Array<{ archive: string; message: string }> = [];
  let extractedBytes = 0;
  let extractedFiles = 0;
  while (pending.length > 0) {
    const archive = pending.shift()!;
    const key = path.resolve(archive);
    if (visited.has(key) || !fs.existsSync(archive) || !isArchive(archive)) continue;
    visited.add(key);
    const destination = path.join(path.dirname(archive), archiveStem(archive));
    const staging = `${destination}.part-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    try {
      const listing = await command(archiveCommand, ["-tf", archive]);
      if (!safeArchiveEntries(listing.stdout)) throw new Error("压缩包包含越界路径");
      // 详细列表可识别 tar 的符号链接/硬链接；某些归档工具不支持 -tvf 时继续依赖解压后 lstat 检查。
      const verbose = await command(archiveCommand, ["-tvf", archive]).catch(() => null);
      if (verbose && !safeArchiveEntries(verbose.stdout)) throw new Error("压缩包包含符号链接或越界路径");
      if (fs.lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error("压缩包目标目录不能是符号链接");
      }
      if (fs.existsSync(destination)) throw new Error("压缩包目标目录已存在");
      fs.mkdirSync(staging, { recursive: true });
      await command(archiveCommand, ["-xf", archive, "-C", staging]);
      const stats = inspectExtractedTree(staging, maxBytes - extractedBytes, maxFiles - extractedFiles);
      extractedBytes += stats.bytes;
      extractedFiles += stats.files;
      renameDlpSensitiveFiles(staging);
      fs.renameSync(staging, destination);
      directories.push(destination);
      const stack = [destination];
      while (stack.length > 0) {
        const directory = stack.pop()!;
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          if (entry.isSymbolicLink()) continue;
          const candidate = path.join(directory, entry.name);
          if (entry.isDirectory()) stack.push(candidate);
          else if (entry.isFile() && isArchive(candidate)) pending.push(candidate);
        }
      }
    } catch (error) {
      // 失败或超限的 staging 目录不能残留可被后续流程消费的部分结果。
      fs.rmSync(staging, { recursive: true, force: true });
      errors.push({ archive, message: error instanceof Error ? error.message : String(error) });
    }
  }
  return { directories, errors };
}

export class JiraLogDownloader {
  private readonly request: typeof fetch;

  constructor(private readonly options: JiraLogDownloaderOptions) {
    this.request = options.fetch ?? fetch;
  }

  private async fetchResponse(
    rawUrl: string,
    headers: Record<string, string> = {},
    method: "GET" | "HEAD" = "GET",
  ): Promise<Response> {
    let url = safeDownloadUrl(rawUrl);
    let requestHeaders: Record<string, string> = { "user-agent": USER_AGENT, ...headers };
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      const response = await this.request(url, { method, headers: requestHeaders, redirect: "manual" });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get("location");
      if (!location || redirects === 5) throw new TypedError("E_SERVER", "日志下载重定向无效或次数过多");
      const next = safeDownloadUrl(new URL(location, url).href);
      if (next.origin !== url.origin) {
        requestHeaders = Object.fromEntries(
          Object.entries(requestHeaders).filter(([key]) => key.toLowerCase() !== "authorization"),
        );
      }
      url = next;
    }
    throw new TypedError("E_SERVER", "日志下载重定向次数过多");
  }

  private async panJson(
    url: string,
    referer: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const target = safeDownloadUrl(url);
    if (target.hostname.toLowerCase() !== "pan.tcl.com") {
      throw new TypedError("E_PERMISSION", "T盘接口目标不受信任");
    }
    const response = await this.request(target, {
      method: body ? "POST" : "GET",
      headers: {
        "user-agent": USER_AGENT,
        "x-requested-with": "XMLHttpRequest",
        accept: "application/json",
        referer,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!response.ok) throw new TypedError("E_SERVER", `T盘接口返回 ${response.status}`);
    const text = await response.text();
    const trimmed = text.trimStart();
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    // T盘地址失效、被登录页或网关接管时会返回 HTML；不要把底层
    // JSON.parse 的 Unexpected token '<' 原样暴露给重试 UI。
    if (contentType.includes("text/html") || trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html")) {
      throw new TypedError(
        "E_AUTH",
        "T盘接口返回了网页而不是 JSON，请检查分享链接或 T盘登录状态",
      );
    }
    let value: unknown;
    try {
      value = text ? (JSON.parse(text) as unknown) : undefined;
    } catch {
      throw new TypedError("E_SERVER", "T盘接口返回了无效 JSON");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new TypedError("E_SERVER", "T盘接口返回无效 JSON");
    }
    return value as Record<string, unknown>;
  }

  private async resolvePanShare(rawUrl: string): Promise<PanFile[]> {
    const shareUrl = safeDownloadUrl(rawUrl);
    if (shareUrl.hostname.toLowerCase() !== "pan.tcl.com") return [];
    const shareId = shareUrl.pathname.replace(/\/$/, "").split("/").at(-1) || shareUrl.searchParams.get("hash") || "";
    if (!shareId || shareId.toLowerCase() === "s") throw new TypedError("E_VALIDATION", "无法解析 T盘 shareId");
    const base = shareUrl.origin;
    const referer = `${base}/web/share.html?hash=${encodeURIComponent(shareId)}`;
    const info = await this.panJson(`${base}/s/api/shareGetInfo?shareId=${encodeURIComponent(shareId)}`, referer);
    if (info.stat !== "OK") throw new TypedError("E_SERVER", `T盘分享解析失败: ${String(info.errText ?? info.stat ?? "unknown")}`);
    const share = info.share && typeof info.share === "object" && !Array.isArray(info.share)
      ? (info.share as Record<string, unknown>)
      : {};
    const candidates = Array.isArray(share.files)
      ? share.files
      : [share.fileInfo && typeof share.fileInfo === "object" ? share.fileInfo : share];
    const files: PanFile[] = [];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
      const file = candidate as Record<string, unknown>;
      const fid = String(file.fid ?? "");
      if (!fid) continue;
      const result = await this.panJson(`${base}/s/api/shareDownloadRequest`, referer, {
        fid,
        password: "",
        shareId,
      });
      if (result.stat !== "OK" || typeof result.downloadUrl !== "string") {
        throw new TypedError("E_SERVER", `T盘下载地址解析失败: ${String(result.errText ?? result.stat ?? fid)}`);
      }
      files.push({
        url: safeDownloadUrl(result.downloadUrl).href,
        name: safeFilename(String(file.name ?? "share_log")),
        size: Number(file.size ?? 0) || 0,
      });
    }
    if (files.length === 0) throw new TypedError("E_NOT_FOUND", "T盘分享中没有可下载文件");
    return files;
  }

  private async latestLogUrls(defectId: string, description: string): Promise<{ urls: string[]; source: JiraLogDownloadResult["logSource"] }> {
    const comments = await this.options.jira.listComments(defectId, { startAt: 0, maxResults: 100 });
    const newest = [...comments]
      .sort((a, b) => a.created.localeCompare(b.created))
      .reverse()
      .find((comment) => comment.body.includes("首次异常链接") && extractJiraLogUrls(comment.body).length > 0);
    if (newest) return { urls: extractJiraLogUrls(newest.body), source: "comment" };
    const urls = extractJiraLogUrls(description);
    return { urls, source: urls.length > 0 ? "description" : "none" };
  }

  private async download(task: DownloadTask, directory: string, request: JiraLogDownloadRequest): Promise<JiraLogDownloadItem> {
    const limit = request.sizeLimitBytes ?? DEFAULT_SIZE_LIMIT;
    if (task.size > HARD_SIZE_LIMIT || (!request.allowLargeFiles && task.size > limit)) {
      return { kind: task.kind, name: task.name, source: task.url, size: task.size, status: "skipped", reason: "文件超过大小上限" };
    }
    let response: Response;
    try {
      response = await this.fetchResponse(task.url, task.headers);
    } catch (error) {
      return { kind: task.kind, name: task.name, source: task.url, size: task.size, status: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
    if (!response.ok || !response.body) {
      return { kind: task.kind, name: task.name, source: task.url, size: task.size, status: "failed", reason: `HTTP ${response.status}` };
    }
    const declaredSize = Number(response.headers.get("content-length") ?? "") || task.size;
    if (declaredSize > HARD_SIZE_LIMIT || (!request.allowLargeFiles && declaredSize > limit)) {
      await response.body.cancel();
      return { kind: task.kind, name: task.name, source: task.url, size: declaredSize, status: "skipped", reason: "文件超过大小上限" };
    }
    const filename = dispositionFilename(response.headers.get("content-disposition")) ?? safeFilename(task.name);
    const destination = path.join(directory, filename);
    const temporary = `${destination}.part-${process.pid}-${Date.now()}`;
    const writer = fs.createWriteStream(temporary, { flags: "w" });
    const reader = response.body.getReader();
    const throttle = createTransferThrottle({ maxBytesPerSecond: this.options.maxBytesPerSecond?.() });
    let size = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > HARD_SIZE_LIMIT || (!request.allowLargeFiles && size > limit)) {
          await reader.cancel();
          throw new TypedError("E_PAYLOAD_TOO_LARGE", "文件超过大小上限");
        }
        await throttle(chunk.value.byteLength);
        if (!writer.write(Buffer.from(chunk.value))) {
          await new Promise<void>((resolve, reject) => {
            writer.once("drain", resolve);
            writer.once("error", reject);
          });
        }
      }
      await new Promise<void>((resolve, reject) => {
        writer.end(resolve);
        writer.once("error", reject);
      });
      fs.renameSync(temporary, destination);
      return { kind: task.kind, name: filename, source: task.url, size, status: "downloaded", path: destination };
    } catch (error) {
      writer.destroy();
      fs.rmSync(temporary, { force: true });
      const payloadTooLarge = error instanceof TypedError && error.code === "E_PAYLOAD_TOO_LARGE";
      return {
        kind: task.kind,
        name: filename,
        source: task.url,
        size,
        status: payloadTooLarge ? "skipped" : "failed",
        reason: error instanceof Error ? error.message : String(error),
      };
    } finally {
      reader.releaseLock();
    }
  }

  async run(request: JiraLogDownloadRequest): Promise<JiraLogDownloadResult> {
    const defectId = request.defectId.trim().toUpperCase();
    if (!ISSUE_KEY.test(defectId)) throw new TypedError("E_VALIDATION", "defectId 格式无效");
    const root = path.resolve(this.options.downloadRoot());
    const directory = targetDirectory(root, defectId, (this.options.now ?? (() => new Date()))());
    const [issue, attachments] = await Promise.all([
      this.options.jira.getIssue(defectId),
      this.options.jira.listAttachments(defectId),
    ]);
    const logs = await this.latestLogUrls(defectId, issue.descriptionMd);
    const tasks: DownloadTask[] = [];
    for (const attachment of attachments) {
      const descriptor = await this.options.jira.attachmentDownloadDescriptor(attachment.id);
      tasks.push({
        kind: "attachment",
        name: safeFilename(attachment.filename),
        url: descriptor.url,
        headers: descriptor.headers,
        size: attachment.size,
      });
    }
    for (const url of logs.urls) {
      if (new URL(url).hostname.toLowerCase() === "pan.tcl.com") {
        const files = await this.resolvePanShare(url);
        tasks.push(...files.map((file) => ({ kind: "log" as const, name: file.name, url: file.url, size: file.size })));
      } else {
        tasks.push({ kind: "log", name: filenameFromUrl(url), url, size: 0 });
      }
    }
    if (request.listOnly) {
      return {
        defectId,
        directory,
        logSource: logs.source,
        items: tasks.map((task) => ({ kind: task.kind, name: task.name, source: task.url, size: task.size, status: "listed" })),
        extractedDirectories: [],
        extractionErrors: [],
      };
    }
    fs.mkdirSync(directory, { recursive: true });
    const items: JiraLogDownloadItem[] = [];
    for (const task of tasks) items.push(await this.download(task, directory, request));
    const archives = items.flatMap((item) => item.status === "downloaded" && item.path && isArchive(item.path) ? [item.path] : []);
    const extraction = request.extractArchives === false
      ? { directories: [], errors: [] as Array<{ archive: string; message: string }> }
      : await extractRecursively(
          archives,
          this.options.archiveCommand ?? "tar",
          Math.min(request.extractedSizeLimitBytes ?? request.sizeLimitBytes ?? DEFAULT_SIZE_LIMIT, HARD_SIZE_LIMIT),
          Math.min(request.extractedFileLimit ?? HARD_EXTRACTED_FILE_LIMIT, HARD_EXTRACTED_FILE_LIMIT),
        );
    return {
      defectId,
      directory,
      logSource: logs.source,
      items,
      extractedDirectories: extraction.directories,
      extractionErrors: extraction.errors,
    };
  }
}
