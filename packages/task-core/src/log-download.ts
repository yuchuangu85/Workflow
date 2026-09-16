// 附件日志下载（主设计 §8 N4 + P1-9 预算）：REST 兜底、重试、大小校验、按单号目录落盘。
import * as fs from "fs";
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
  destRoot: string;
  maxBytes?: number;
  retries?: number;
  /** Optional per-download-run throughput ceiling. Omit to preserve the existing unrestricted stream. */
  maxBytesPerSecond?: number;
  /** Test seam for deterministic transfer pacing. */
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

function transferThrottle(
  options: Pick<LogDownloadOptions, "maxBytesPerSecond" | "now" | "sleep">,
): (bytes: number) => Promise<void> {
  const limit = options.maxBytesPerSecond;
  if (limit === undefined) return async () => undefined;
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new TypedError("E_VALIDATION", "附件下载速率上限必须是正数");
  }
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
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
      writer.once("error", reject);
      writer.end(resolve);
    });
    return size;
  } catch (error) {
    writer.destroy();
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

export async function downloadLogs(
  ticketKey: string,
  attachmentIds: string[],
  opts: LogDownloadOptions,
): Promise<string[]> {
  if (!/^[A-Z][A-Z0-9_]*-\d+$/.test(ticketKey)) {
    throw new TypedError("E_VALIDATION", "工单号格式无效");
  }
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024 * 1024;
  const throttle = transferThrottle(opts);
  const root = path.resolve(opts.destRoot);
  fs.mkdirSync(root, { recursive: true });
  const realRoot = fs.realpathSync(root);
  const dest = path.join(realRoot, ticketKey);
  fs.mkdirSync(dest, { recursive: true });
  if (fs.realpathSync(dest) !== dest || path.relative(realRoot, dest).split(path.sep).includes("..")) {
    throw new TypedError("E_VALIDATION", "日志下载目录越界");
  }
  const out: string[] = [];
  for (const id of attachmentIds) {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) {
      throw new TypedError("E_VALIDATION", "附件标识无效");
    }
    let lastErr: Error | null = null;
    let temporary: string | null = null;
    let file: string | null = null;
    let downloaded = false;
    for (let attempt = 0; attempt <= (opts.retries ?? 2); attempt += 1) {
      temporary = path.join(dest, `.${id}.download-${process.pid}-${Date.now()}-${attempt}`);
      file = path.join(dest, id + ".bin");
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
            throw new TypedError("E_PAYLOAD_TOO_LARGE", `附件超过大小上限（${data.length} > ${maxBytes}）`);
          }
          const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
          try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        }
        fs.renameSync(temporary, file);
        downloaded = true;
        temporary = null;
        break;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (temporary) fs.rmSync(temporary, { force: true });
        temporary = null;
        if (lastErr instanceof TypedError && lastErr.code === "E_PAYLOAD_TOO_LARGE") break;
        log.warn({ id, attempt, err }, "附件下载重试");
      }
    }
    const downloadedFile = file;
    if (!downloaded || !downloadedFile || !fs.existsSync(downloadedFile)) {
      const payloadTooLarge = lastErr instanceof TypedError && lastErr.code === "E_PAYLOAD_TOO_LARGE";
      if (payloadTooLarge) throw lastErr;
      throw new TypedError("E_SERVER", "附件下载失败: " + id, lastErr?.message);
    }
    // 若为 gzip 则流式解压为 .log（便于分析），同时限制解压后大小。
    if (isGzipFile(downloadedFile)) {
      const outFile = downloadedFile.replace(/\.bin$/, ".log");
      try {
        await gunzipFile(downloadedFile, outFile, maxBytes);
        fs.unlinkSync(downloadedFile);
        out.push(outFile);
      } catch (error) {
        fs.rmSync(downloadedFile, { force: true });
        fs.rmSync(outFile, { force: true });
        throw error;
      }
    } else {
      out.push(downloadedFile);
    }
  }
  return out;
}
