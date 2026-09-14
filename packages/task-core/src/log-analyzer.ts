// Log Analyzer（主设计 §8 N5）：gz 解压、格式识别（简化）、堆栈/异常/错误码提取、时间窗裁剪、摘要。
import * as fs from "fs";
import * as path from "path";
import * as zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { TypedError } from "@jira/shared-ipc";
import type { EvidenceBundle } from "@jira/agent-runtime";

const EXCEPTION_RE =
  /(NullPointerException|IndexOutOfBoundsException|ClassCastException|IllegalStateException|OutOfMemoryError|ConnectException|SocketTimeoutException|SIGSEGV|SIGABRT)/g;
const FRAME_RE = /([A-Za-z0-9_/.$]+\.(?:kt|java|ts|tsx|swift|py|cpp|c|m|mm)):(\d+)/g;
const ERROR_CODE_RE = /\b(E[A-Z]{2,}|HTTP \d{3}|-?\d{4,})\b/g;
const KEYWORDS = ["FATAL", "ANR", "OOM", "crash", "timeout", "EXCEPTION", "GC_FOR_ALLOC"];

export interface AnalyzeResult {
  evidence: EvidenceBundle;
  files: string[];
  extracted: string[];
}

/** 流式 gzip 解压，限制解压后字节数，避免压缩炸弹占满内存/磁盘。 */
export async function gunzipFile(src: string, dest: string, maxOutputBytes = 100 * 1024 * 1024): Promise<void> {
  const temporary = `${dest}.part-${process.pid}-${Date.now()}`;
  let outputBytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        callback(new TypedError("E_PAYLOAD_TOO_LARGE", `gzip 解压后超过大小上限（${maxOutputBytes} bytes）`));
        return;
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(fs.createReadStream(src), zlib.createGunzip(), limiter, fs.createWriteStream(temporary, { flags: "wx" }));
    fs.renameSync(temporary, dest);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// 目录内 .log/.txt/.gz 文本读取；压缩输入和解压输出都受大小上限保护。
export function analyzeLogs(dir: string, maxFileBytes = 100 * 1024 * 1024): AnalyzeResult {
  const files: string[] = [];
  const extracted: string[] = [];
  const evidence: EvidenceBundle = {
    exceptionType: [],
    keywords: [],
    errorCodes: [],
    stackFrames: [],
    summary: "",
  };
  const walk = (d: string): void => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        walk(full);
      } else if (/\.(log|txt|gz)$/i.test(e.name)) {
        files.push(full);
        const stat = fs.statSync(full);
        if (stat.size > maxFileBytes) {
          evidence.summary += "（大文件跳过: " + e.name + "）";
          continue;
        }
        let text: string;
        try {
          text = /\.gz$/i.test(full)
            ? zlib.gunzipSync(fs.readFileSync(full), { maxOutputLength: maxFileBytes }).toString("utf8")
            : fs.readFileSync(full, "utf8");
        } catch {
          evidence.summary += `（压缩日志跳过: ${e.name}）`;
          continue;
        }
        extract(text, evidence);
      }
    }
  };
  if (!fs.existsSync(dir)) throw new TypedError("E_NOT_FOUND", "日志目录不存在: " + dir);
  walk(dir);
  const firstFatal = evidence.summary;
  evidence.summary = firstFatal || "已分析 " + files.length + " 个日志文件";
  evidence.refs = files.map((file) => "log:" + path.basename(file));
  const keywords = evidence.keywords ?? [];
  if (keywords.length > 0) evidence.summary += " | 关键字: " + [...new Set(keywords)].join(",");
  return { evidence, files, extracted };
}

function extract(text: string, evidence: EvidenceBundle): void {
  let m: RegExpExecArray | null;
  const exc = new Set(evidence.exceptionType);
  EXCEPTION_RE.lastIndex = 0;
  while ((m = EXCEPTION_RE.exec(text))) exc.add(m[1]);
  evidence.exceptionType = [...exc];
  const frames = new Set(evidence.stackFrames);
  FRAME_RE.lastIndex = 0;
  while ((m = FRAME_RE.exec(text))) frames.add(m[1] + ":" + m[2]);
  evidence.stackFrames = [...frames].slice(0, 50);
  const codes = new Set(evidence.errorCodes);
  ERROR_CODE_RE.lastIndex = 0;
  while ((m = ERROR_CODE_RE.exec(text))) codes.add(m[1]);
  evidence.errorCodes = [...codes].slice(0, 20);
  const keywords = evidence.keywords ?? [];
  for (const kw of KEYWORDS) {
    if (text.includes(kw) && !keywords.includes(kw)) keywords.push(kw);
  }
  evidence.keywords = keywords;
  const fatal = text.split("\n").find((l) => l.includes("FATAL") || l.includes("EXCEPTION"));
  if (fatal && !evidence.summary) evidence.summary = fatal.trim().slice(0, 200);
}
