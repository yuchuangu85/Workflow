// 附件日志下载（主设计 §8 N4 + P1-9 预算）：REST 兜底、重试、大小校验、按单号目录落盘。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { TypedError } from "@jira/shared-ipc";
import { createLogger } from "@jira/shared-telemetry";
import type { JiraRestClient } from "@jira/jira-client";
import { gunzipFile } from "./log-analyzer";

const log = createLogger("task.logs");

export interface LogDownloadOptions {
  jira: JiraRestClient & {
    downloadAttachmentStream?: (id: string) => Promise<Response>;
  };
  /** Retained for call-site compatibility; manual downloads continue to use the configured root. */
  destRoot: string;
  /** App-owned root for automatic private artifacts; omitted only by isolated legacy callers. */
  artifactRoot?: string;
  maxBytes?: number;
  retries?: number;
  /** Canonical Jira attachment filenames keyed by attachment id; only direct log extensions are accepted. */
  attachmentFileNames?: Readonly<Record<string, string>>;
  /** Optional per-download-run throughput ceiling. Omit to preserve the existing unrestricted stream. */
  maxBytesPerSecond?: number;
  /** Test seam for deterministic transfer pacing. */
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

export function createTransferThrottle(
  options: Pick<LogDownloadOptions, "maxBytesPerSecond" | "now" | "sleep">,
): (bytes: number) => Promise<void> {
  const limit = options.maxBytesPerSecond;
  if (limit === undefined) return async () => undefined;
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new TypedError("E_VALIDATION", "附件下载速率上限必须是正数");
  }
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const startedAt = now();
  let transferred = 0;
  return async (bytes: number): Promise<void> => {
    transferred += bytes;
    const targetElapsedMs = (transferred / limit) * 1_000;
    const remainingMs = Math.ceil(targetElapsedMs - (now() - startedAt));
    if (remainingMs > 0) await sleep(remainingMs);
  };
}

async function streamToFile(
  response: Response,
  temporary: string,
  maxBytes: number,
  throttle: (bytes: number) => Promise<void>,
): Promise<number> {
  if (!response.body) throw new TypedError("E_SERVER", "附件响应没有可读内容");
  const writer = fs.createWriteStream(temporary, { flags: "wx", mode: 0o600 });
  const reader = response.body.getReader();
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new TypedError("E_PAYLOAD_TOO_LARGE", `附件超过大小上限（${maxBytes} bytes）`);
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
      const onError = (error: Error) => reject(error);
      writer.once("error", onError);
      writer.once("close", resolve);
      writer.end();
    });
    return size;
  } catch (error) {
    writer.destroy();
    if (!writer.closed) await new Promise<void>((resolve) => writer.once("close", resolve));
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function isGzipFile(file: string): boolean {
  const fd = fs.openSync(file, "r");
  try {
    const header = Buffer.alloc(2);
    return fs.readSync(fd, header, 0, 2, 0) === 2 && header[0] === 0x1f && header[1] === 0x8b;
  } finally {
    fs.closeSync(fd);
  }
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

function targetFilename(id: string, names: LogDownloadOptions["attachmentFileNames"]): string {
  const filename = names?.[id];
  if (filename === undefined) return `${id}.bin`;
  if (
    typeof filename !== "string" ||
    filename.length === 0 ||
    filename.length > 240 ||
    path.basename(filename) !== filename ||
    /[\\/]/.test(filename) ||
    hasControlCharacters(filename)
  ) {
    throw new TypedError("E_VALIDATION", "日志附件文件名无效");
  }
  const lower = filename.toLowerCase();
  const extension = path.extname(lower);
  if (/\.(?:tar\.gz|tgz)$/.test(lower) || !/^\.(?:log|txt|gz)$/.test(extension)) {
    throw new TypedError("E_VALIDATION", "日志附件必须是 .log、.txt 或 .gz 文件");
  }
  // Persist only the stable attachment id plus its validated extension. Jira filenames are display
  // metadata, never a filesystem path, and duplicate display names cannot overwrite one another.
  return `${id}${extension}`;
}

/**
 * Downloads land in a 0700 private artifact directory, never in the task's manually writable
 * ticket directory. The caller consumes the returned paths before its own lifecycle cleanup.
 * This deliberately avoids a path-based final rename whose parent could be swapped while a
 * provider request is in flight.
 */
function createPrivateStagingDirectory(artifactRoot?: string): string {
  const configuredBase = artifactRoot === undefined ? os.tmpdir() : path.resolve(artifactRoot);
  if (artifactRoot !== undefined) {
    fs.mkdirSync(configuredBase, { recursive: true, mode: 0o700 });
    const baseStat = fs.lstatSync(configuredBase);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      throw new TypedError("E_VALIDATION", "自动附件 artifact 根目录无效");
    }
    fs.chmodSync(configuredBase, 0o700);
  }
  const base = fs.realpathSync(configuredBase);
  const staging = fs.mkdtempSync(path.join(base, "jira-log-download-"));
  fs.chmodSync(staging, 0o700);
  const stat = fs.lstatSync(staging);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new TypedError("E_VALIDATION", "日志下载 staging 目录无效");
  }
  return staging;
}

export async function downloadLogs(
  ticketKey: string,
  attachmentIds: string[],
  opts: LogDownloadOptions,
): Promise<string[]> {
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(ticketKey)) {
    throw new TypedError("E_VALIDATION", "工单号格式无效");
  }
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024 * 1024;
  const throttle = createTransferThrottle(opts);
  const staging = createPrivateStagingDirectory(opts.artifactRoot);
  const out: string[] = [];
  const seenIds = new Set<string>();
  let completed = false;
  try {
    for (const id of attachmentIds) {
      if (!/^[A-Za-z0-9._-]+$/.test(id) || seenIds.has(id)) {
        throw new TypedError("E_VALIDATION", "附件标识无效或重复");
      }
      seenIds.add(id);
      const filename = targetFilename(id, opts.attachmentFileNames);
      let lastErr: Error | null = null;
      let stagedDownload: string | null = null;
      for (let attempt = 0; attempt <= (opts.retries ?? 2); attempt += 1) {
        const temporary = path.join(staging, `.${id}.download-${attempt}`);
        try {
          const streamDownload = opts.jira.downloadAttachmentStream;
          if (streamDownload) {
            const response = await streamDownload.call(opts.jira, id);
            const declared = Number(response.headers.get("content-length") ?? "") || 0;
            if (declared > maxBytes) {
              await response.body?.cancel();
              throw new TypedError("E_PAYLOAD_TOO_LARGE", `附件超过大小上限（${maxBytes} bytes）`);
            }
            await streamToFile(response, temporary, maxBytes, throttle);
          } else {
            const data = await opts.jira.downloadAttachment(id);
            if (data.length > maxBytes) {
              throw new TypedError(
                "E_PAYLOAD_TOO_LARGE",
                `附件超过大小上限（${data.length} > ${maxBytes}）`,
              );
            }
            const fd = fs.openSync(
              temporary,
              fs.constants.O_WRONLY |
                fs.constants.O_CREAT |
                fs.constants.O_EXCL |
                (fs.constants.O_NOFOLLOW ?? 0),
              0o600,
            );
            try {
              fs.writeFileSync(fd, data);
              fs.fsyncSync(fd);
            } finally {
              fs.closeSync(fd);
            }
          }
          stagedDownload = temporary;
          break;
        } catch (error) {
          lastErr = error instanceof Error ? error : new Error(String(error));
          fs.rmSync(temporary, { force: true });
          if (lastErr instanceof TypedError && lastErr.code === "E_PAYLOAD_TOO_LARGE") break;
          log.warn({ id, attempt, err: error }, "附件下载重试");
        }
      }
      if (!stagedDownload) {
        if (lastErr instanceof TypedError && lastErr.code === "E_PAYLOAD_TOO_LARGE") throw lastErr;
        throw new TypedError("E_SERVER", "附件下载失败: " + id, lastErr?.message);
      }

      let stagedOutput = stagedDownload;
      let outputFilename = filename;
      if (isGzipFile(stagedDownload)) {
        outputFilename = filename.replace(/\.(?:bin|gz)$/i, ".log");
        const decompressed = path.join(staging, outputFilename);
        await gunzipFile(stagedDownload, decompressed, maxBytes);
        fs.rmSync(stagedDownload, { force: true });
        stagedOutput = decompressed;
      } else {
        const output = path.join(staging, outputFilename);
        fs.renameSync(stagedDownload, output);
        stagedOutput = output;
      }
      const outputStat = fs.lstatSync(stagedOutput);
      if (outputStat.isSymbolicLink() || !outputStat.isFile()) {
        throw new TypedError("E_VALIDATION", "私有日志 artifact 在下载期间发生变化");
      }
      out.push(stagedOutput);
    }
    completed = true;
    return out;
  } finally {
    // On success the caller owns the private artifact directory until it has persisted its bounded
    // representation. Failed downloads never leave a partial artifact for later manual discovery.
    if (!completed) fs.rmSync(staging, { recursive: true, force: true });
  }
}
