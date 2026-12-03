import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { TypedError } from "@jira/shared-ipc";
import type { JiraAttachment, JiraRestClient } from "@jira/jira-client";

export interface JiraDownloadSkillProgress {
  stage: string;
  filesCompleted: number;
  totalFiles: number;
  bytesDownloaded: number;
  totalBytes: number;
}
export interface JiraDownloadSkillAttachment { attachmentId: string; filename: string; sizeBytes: number }
export interface JiraDownloadSkillInput {
  ticketKey: string;
  attachments: readonly JiraDownloadSkillAttachment[];
  outputDir?: string;
  signal?: AbortSignal;
  onProgress?: (event: JiraDownloadSkillProgress) => void;
}
export interface JiraDownloadSkillResult {
  directory: string;
  files: string[];
  unavailable: Array<{ name: string; reason: string }>;
}
export interface JiraDownloadSkillPort {
  inventory(ticketKey: string, signal?: AbortSignal): Promise<JiraAttachment[]>;
  download(input: JiraDownloadSkillInput): Promise<JiraDownloadSkillResult>;
}
interface Options {
  credentials: () => Promise<{ baseUrl: string; token: string; username?: string }>;
  jira: () => Pick<JiraRestClient, "listAttachments"> | undefined;
  downloadRoot: () => string;
  artifactRoot?: string;
  skillDirectory?: string;
  pythonExecutable?: string;
  limits?: () => { maxFileBytes: number; maxTotalBytes: number; timeoutMs: number };
}

function skillDirectory(): string {
  const runtime = process as NodeJS.Process & { resourcesPath?: string; defaultApp?: boolean };
  return runtime.resourcesPath && !runtime.defaultApp
    ? path.join(runtime.resourcesPath, "jira-agent-skills", "jira-log-downloader")
    : path.join(__dirname, "..", "resources", "jira-agent-skills", "jira-log-downloader");
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TypedError("E_ABORTED", "下载 Skill 已取消，保留已有文件且不会自动重试");
}
function samePath(left: string, right: string): boolean {
  return path.relative(left, right) === "";
}
function regularDirectory(directory: string): string {
  for (let current = path.resolve(directory);;) {
    if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink()) throw new TypedError("E_VALIDATION", "下载 Skill 目录不能包含符号链接");
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const canonical = fs.realpathSync(directory);
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || !samePath(path.resolve(directory), canonical)) {
    throw new TypedError("E_VALIDATION", "下载 Skill 目录不能包含符号链接");
  }
  return canonical;
}
function safeProgress(value: unknown): JiraDownloadSkillProgress | undefined {
  if (!record(value) || !["inventory", "downloading", "completed", "incomplete"].includes(String(value.stage))) return undefined;
  const result = { stage: String(value.stage), filesCompleted: 0, totalFiles: 0, bytesDownloaded: 0, totalBytes: 0 };
  for (const key of ["filesCompleted", "totalFiles", "bytesDownloaded", "totalBytes"] as const) {
    const number = value[key];
    if (!Number.isSafeInteger(number) || (number as number) < 0) return undefined;
    result[key] = number as number;
  }
  if (result.filesCompleted > result.totalFiles || result.bytesDownloaded > result.totalBytes) return undefined;
  return result;
}

/** Fixed, packaged canonical Skill only. No URL downloader, shell, legacy CLI or model fallback. */
export class JiraDownloadSkill implements JiraDownloadSkillPort {
  constructor(private readonly options: Options) {}

  async inventory(ticketKey: string, signal?: AbortSignal): Promise<JiraAttachment[]> {
    cancelled(signal);
    const client = this.options.jira();
    if (!client) throw new TypedError("E_AUTH", "请先在设置中配置 Jira 站点与凭证");
    return client.listAttachments(ticketKey, { signal });
  }

  async download(input: JiraDownloadSkillInput): Promise<JiraDownloadSkillResult> {
    cancelled(input.signal);
    if (!/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(input.ticketKey) || !input.attachments.length || input.attachments.length > 100) {
      throw new TypedError("E_VALIDATION", "下载 Skill 需要明确的工单与附件清单");
    }
    const ids = new Set<string>();
    for (const file of input.attachments) {
      if (!/^[A-Za-z0-9._-]{1,160}$/.test(file.attachmentId) || ids.has(file.attachmentId) || !file.filename || /[\\/\p{Cc}]/u.test(file.filename) || !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes < 0) {
        throw new TypedError("E_VALIDATION", "下载 Skill 附件清单无效");
      }
      ids.add(file.attachmentId);
    }
    const source = this.options.skillDirectory ?? skillDirectory();
    const script = path.join(source, "scripts", "jira_log_downloader.py");
    const instructions = path.join(source, "SKILL.md");
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(source, "manifest.json"), "utf8")) as Record<string, string>;
      for (const [relative, file] of [["SKILL.md", instructions], ["scripts/jira_log_downloader.py", script]]) {
        const stat = fs.lstatSync(file!);
        const digest = createHash("sha256").update(fs.readFileSync(file!)).digest("hex");
        if (stat.isSymbolicLink() || !stat.isFile() || manifest[relative!] !== digest) throw new Error("changed resource");
      }
    } catch {
      throw new TypedError("E_VALIDATION", "jira-log-downloader Skill 未打包或校验失败，已停止；不会回退其他下载器");
    }
    const credentials = await this.options.credentials();
    const baseUrl = new URL(credentials.baseUrl);
    if (baseUrl.protocol !== "https:" || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash || !credentials.token) {
      throw new TypedError("E_AUTH", "Jira 下载配置无效");
    }
    cancelled(input.signal);
    const root = regularDirectory(path.resolve(this.options.artifactRoot ?? os.tmpdir()));
    const directory = input.outputDir ? path.resolve(input.outputDir) : fs.mkdtempSync(path.join(root, "jira-log-download-"));
    if (!samePath(path.dirname(directory), root) || !path.basename(directory).startsWith("jira-log-download-")) {
      throw new TypedError("E_PERMISSION", "下载 Skill 输出必须位于宿主私有目录");
    }
    regularDirectory(directory);
    const limits = this.options.limits?.() ?? { maxFileBytes: 2 * 1024 ** 3, maxTotalBytes: 2 * 1024 ** 3, timeoutMs: 300_000 };
    for (const value of Object.values(limits)) if (!Number.isSafeInteger(value) || value <= 0) throw new TypedError("E_VALIDATION", "下载 Skill 限额无效");
    const request = { protocol: "jira-agent.skill.v1", role: "download", ticketKey: input.ticketKey, outputDir: directory, attachments: input.attachments, limits };
    const env: NodeJS.ProcessEnv = { PYTHONIOENCODING: "utf-8", JIRA_AGENT_PROGRESS: "1", JIRA_BASE_URL: baseUrl.href, JIRA_TOKEN: credentials.token };
    if (credentials.username) env.JIRA_USERNAME = credentials.username;
    for (const key of ["PATH", "Path", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "HOME", "USERPROFILE", "LOCALAPPDATA"]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const stdout = await new Promise<string>((resolve, reject) => {
      let output = "";
      let stderr = "";
      let stderrBytes = 0;
      let failure: TypedError | undefined;
      const child = spawn(this.options.pythonExecutable ?? (process.platform === "win32" ? "python" : "python3"), ["-I", "-B", "-X", "utf8", script], { cwd: source, env, shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      const fail = (error: TypedError): void => { failure ??= error; child.kill(); };
      const abort = (): void => fail(new TypedError("E_ABORTED", "下载 Skill 已取消，保留已有文件且不会自动重试"));
      const timer = setTimeout(() => fail(new TypedError("E_TIMEOUT", "下载 Skill 超时，保留已有文件且不会自动重试")), limits.timeoutMs);
      input.signal?.addEventListener("abort", abort, { once: true });
      if (input.signal?.aborted) abort();
      child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => { output += chunk; if (Buffer.byteLength(output) > 4 * 1024 ** 2) fail(new TypedError("E_PAYLOAD_TOO_LARGE", "下载 Skill 回执超过大小限制")); });
      child.stderr.on("data", (chunk: string) => {
        stderrBytes += Buffer.byteLength(chunk);
        if (stderrBytes > 2 * 1024 ** 2) { fail(new TypedError("E_PAYLOAD_TOO_LARGE", "下载 Skill 状态超过大小限制")); return; }
        stderr += chunk;
        let newline: number;
        while ((newline = stderr.indexOf("\n")) >= 0) {
          const line = stderr.slice(0, newline); stderr = stderr.slice(newline + 1);
          if (!line.startsWith("jira-agent.progress ") || line.length > 2048) continue;
          let event: JiraDownloadSkillProgress | undefined;
          try { event = safeProgress(JSON.parse(line.slice("jira-agent.progress ".length))); }
          catch { continue; }
          if (event) {
            try { input.onProgress?.(event); }
            catch (error) { fail(error instanceof TypedError ? error : new TypedError("E_SERVER", "下载状态处理失败，已停止 Skill")); }
          }
        }
      });
      child.stdin.on("error", () => fail(new TypedError("E_SERVER", "无法向下载 Skill 发送请求")));
      child.once("error", () => { failure ??= new TypedError("E_SERVER", "无法启动 Python 下载 Skill，请检查 Python 安装"); });
      child.once("close", (code) => {
        clearTimeout(timer); input.signal?.removeEventListener("abort", abort);
        if (failure) reject(failure);
        else if (code !== 0) reject(new TypedError("E_SERVER", "jira-log-downloader Skill 执行失败；请检查连接与配置，已有文件已保留"));
        else resolve(output);
      });
      child.stdin.end(JSON.stringify(request));
    });
    cancelled(input.signal);
    let result: unknown;
    try { result = JSON.parse(stdout); } catch { throw new TypedError("E_SERVER", "下载 Skill 未返回单一 JSON 回执"); }
    if (!record(result) || !record(result.ticket) || result.ticket.key !== input.ticketKey || !Array.isArray(result.files) || !Array.isArray(result.unavailable)) {
      throw new TypedError("E_SERVER", "下载 Skill 回执无效");
    }
    const seen = new Set<string>();
    const files = result.files.map((value: unknown) => {
      if (!record(value) || typeof value.path !== "string" || typeof value.attachmentId !== "string" || !ids.has(value.attachmentId) || seen.has(value.attachmentId)) throw new TypedError("E_VALIDATION", "下载 Skill 返回未授权或重复附件");
      const file = path.resolve(value.path);
      const stat = fs.lstatSync(file);
      const approved = input.attachments.find((item) => item.attachmentId === value.attachmentId)!;
      if (!samePath(path.dirname(file), directory) || !samePath(fs.realpathSync(file), file) || !stat.isFile() || stat.isSymbolicLink() || stat.size !== approved.sizeBytes || stat.size === 0) throw new TypedError("E_VALIDATION", "下载 Skill 文件路径或大小核验失败");
      seen.add(value.attachmentId);
      return file;
    });
    const unavailable = result.unavailable.map((value: unknown) => {
      if (!record(value) || typeof value.name !== "string" || typeof value.reason !== "string") throw new TypedError("E_SERVER", "下载 Skill 未完成条目无效");
      return { name: value.name.replace(/https?:\/\/\S+/g, "[外部来源]").slice(0, 200), reason: value.reason.replace(/https?:\/\/\S+/g, "[URL]").slice(0, 500) };
    });
    for (const file of input.attachments) if (!seen.has(file.attachmentId) && !unavailable.some((item) => item.name === file.filename)) unavailable.push({ name: file.filename, reason: "该附件没有完整下载回执" });
    return { directory, files, unavailable };
  }

  /** Existing Application Skill tool seam, backed by the same canonical Python entrypoint. */
  async run(input: { defectId: string; listOnly?: boolean; allowLargeFiles?: boolean; extractArchives?: boolean }): Promise<unknown> {
    if (input.extractArchives === true) throw new TypedError("E_VALIDATION", "受控下载 Skill 保留原始附件，不自动解压；不会回退其他下载器");
    const ticketKey = input.defectId.trim().toUpperCase();
    const inventory = await this.inventory(ticketKey);
    const supported = inventory.filter((file) => /\.(?:log|txt|gz|zip|7z|tar|tgz|mp4|mov|mkv|webm|avi|m4v)$/i.test(file.filename));
    if (input.listOnly) return { defectId: ticketKey, items: supported.map((file) => ({ name: file.filename, status: "listed", size: file.size })), skill: "jira-log-downloader", downloaded: false };
    if (!supported.length) throw new TypedError("E_NOT_FOUND", "没有受控下载 Skill 支持的日志或视频附件；外链不会自动下载");
    if (!input.allowLargeFiles && supported.some((file) => file.size > 1024 ** 3)) throw new TypedError("E_GATE_REQUIRED", "超过 1 GB 的附件需要显式确认");
    const savedSkill = new JiraDownloadSkill({ ...this.options, artifactRoot: path.join(path.resolve(this.options.downloadRoot()), ticketKey) });
    const result = await savedSkill.download({ ticketKey, attachments: supported.map((file) => ({ attachmentId: file.id, filename: file.filename, sizeBytes: file.size })) });
    return { defectId: ticketKey, directory: result.directory, skill: "jira-log-downloader", status: result.files.length && !result.unavailable.length ? "completed" : "incomplete", items: result.files.map((file) => ({ name: path.basename(file), status: "downloaded" })), unavailable: result.unavailable, extractedDirectories: [] };
  }
}
