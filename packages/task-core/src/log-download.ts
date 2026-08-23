// 附件日志下载（主设计 §8 N4 + P1-9 预算）：REST 兜底、重试、大小校验、按单号目录落盘。
import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@mx/shared-ipc";
import { createLogger } from "@mx/shared-telemetry";
import type { JiraRestClient } from "@mx/jira-client";
import { gunzipFile } from "./log-analyzer";

const log = createLogger("task.logs");

export interface LogDownloadOptions {
  jira: JiraRestClient;
  destRoot: string;
  maxBytes?: number;
  retries?: number;
}

export async function downloadLogs(
  ticketKey: string,
  attachmentIds: string[],
  opts: LogDownloadOptions,
): Promise<string[]> {
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024 * 1024;
  const dest = path.join(opts.destRoot, ticketKey);
  fs.mkdirSync(dest, { recursive: true });
  const out: string[] = [];
  for (const id of attachmentIds) {
    let lastErr: Error | null = null;
    let data: Buffer | null = null;
    for (let attempt = 0; attempt <= (opts.retries ?? 2); attempt += 1) {
      try {
        data = await opts.jira.downloadAttachment(id);
        break;
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        log.warn({ id, attempt, err }, "附件下载重试");
      }
    }
    if (!data) throw new TypedError("E_SERVER", "附件下载失败: " + id, lastErr?.message);
    if (data.length > maxBytes) {
      throw new TypedError(
        "E_PAYLOAD_TOO_LARGE",
        "附件超限（" + data.length + " > " + maxBytes + "）",
      );
    }
    const file = path.join(dest, id + ".bin");
    fs.writeFileSync(file, data);
    // 若为 gzip 则解压为 .log（便于分析）。
    if (data[0] === 0x1f && data[1] === 0x8b) {
      const outFile = file.replace(/\.bin$/, ".log");
      gunzipFile(file, outFile);
      fs.unlinkSync(file);
      out.push(outFile);
    } else {
      out.push(file);
    }
  }
  return out;
}
