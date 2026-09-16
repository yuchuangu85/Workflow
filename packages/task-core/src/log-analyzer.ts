// Log Analyzer（主设计 §8 N5）：流式 gz 解压、格式识别（简化）、堆栈/异常/错误码提取、时间窗裁剪、摘要。
import * as fs from "fs";
import * as path from "path";
import { StringDecoder } from "node:string_decoder";
import * as zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Transform, Writable } from "node:stream";
import { TypedError } from "@jira/shared-ipc";
import type { EvidenceBundle } from "@jira/agent-runtime";

const SIGNAL_RE =
  /(NullPointerException|IndexOutOfBoundsException|ClassCastException|IllegalStateException|OutOfMemoryError|ConnectException|SocketTimeoutException|SIGSEGV|SIGABRT)|(\b(E[A-Z]{2,}|HTTP \d{3}|-?\d{4,})\b)|(FATAL|ANR|OOM|crash|timeout|EXCEPTION|GC_FOR_ALLOC)/g;
const FRAME_RE =
  /(?:^|[\s(])([A-Za-z0-9_/.$]{1,256}\.(?:kt|java|ts|tsx|swift|py|cpp|c|m|mm)):(\d+)/gm;
const STREAM_OVERLAP_CHARS = 4 * 1024;

function emptyEvidence(): EvidenceBundle {
  return {
    exceptionType: [],
    keywords: [],
    errorCodes: [],
    stackFrames: [],
    summary: "",
  };
}

function mergeEvidence(target: EvidenceBundle, source: EvidenceBundle): void {
  target.exceptionType = [
    ...new Set([...(target.exceptionType ?? []), ...(source.exceptionType ?? [])]),
  ];
  target.stackFrames = [
    ...new Set([...(target.stackFrames ?? []), ...(source.stackFrames ?? [])]),
  ].slice(0, 50);
  target.errorCodes = [
    ...new Set([...(target.errorCodes ?? []), ...(source.errorCodes ?? [])]),
  ].slice(0, 20);
  target.keywords = [...new Set([...(target.keywords ?? []), ...(source.keywords ?? [])])];
  if (!target.summary && source.summary) target.summary = source.summary;
}

export interface AnalyzeResult {
  evidence: EvidenceBundle;
  files: string[];
  extracted: string[];
}

/** 流式 gzip 解压，限制解压后字节数，避免压缩炸弹占满内存/磁盘。 */
export async function gunzipFile(
  src: string,
  dest: string,
  maxOutputBytes = 100 * 1024 * 1024,
): Promise<void> {
  const temporary = `${dest}.part-${process.pid}-${Date.now()}`;
  let outputBytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        callback(
          new TypedError(
            "E_PAYLOAD_TOO_LARGE",
            `gzip 解压后超过大小上限（${maxOutputBytes} bytes）`,
          ),
        );
        return;
      }
      callback(null, chunk);
    },
  });
  try {
    await pipeline(
      fs.createReadStream(src),
      zlib.createGunzip(),
      limiter,
      fs.createWriteStream(temporary, { flags: "wx" }),
    );
    fs.renameSync(temporary, dest);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/**
 * Streams one supported log into the extractor. A bounded overlap preserves tokens that cross
 * stream chunk boundaries without retaining a whole file (including a pathological single line).
 */
async function extractFile(
  file: string,
  maxFileBytes: number,
  evidence: EvidenceBundle,
): Promise<void> {
  let decompressedBytes = 0;
  let overlap = "";
  const decoder = new StringDecoder("utf8");
  const consume = (chunk: Buffer | string): void => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (!text) return;
    const window = overlap + text;
    extract(window, evidence);
    overlap = window.slice(-STREAM_OVERLAP_CHARS);
  };
  const collector = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      try {
        consume(chunk);
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
    final(callback) {
      try {
        consume(decoder.end());
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
  });

  if (!/\.gz$/i.test(file)) {
    await pipeline(fs.createReadStream(file), collector);
    return;
  }

  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      decompressedBytes += chunk.length;
      if (decompressedBytes > maxFileBytes) {
        callback(
          new TypedError("E_PAYLOAD_TOO_LARGE", `gzip 解压后超过大小上限（${maxFileBytes} bytes）`),
        );
        return;
      }
      callback(null, chunk);
    },
  });
  await pipeline(fs.createReadStream(file), zlib.createGunzip(), limiter, collector);
}

// 目录内 .log/.txt/.gz 文本流式读取；压缩输入和解压输出都受大小上限保护。
export async function analyzeLogs(
  dir: string,
  maxFileBytes = 100 * 1024 * 1024,
): Promise<AnalyzeResult> {
  const files: string[] = [];
  const extracted: string[] = [];
  const evidence = emptyEvidence();
  const walk = async (directory: string): Promise<void> => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (/\.(log|txt|gz)$/i.test(entry.name)) {
        files.push(full);
        const stat = fs.statSync(full);
        if (stat.size > maxFileBytes) {
          evidence.summary += "（大文件跳过: " + entry.name + "）";
          continue;
        }
        try {
          const fileEvidence = emptyEvidence();
          await extractFile(full, maxFileBytes, fileEvidence);
          mergeEvidence(evidence, fileEvidence);
        } catch {
          evidence.summary += `（压缩日志跳过: ${entry.name}）`;
        }
      }
    }
  };
  if (!fs.existsSync(dir)) throw new TypedError("E_NOT_FOUND", "日志目录不存在: " + dir);
  await walk(dir);
  const firstFatal = evidence.summary;
  evidence.summary = firstFatal || "已分析 " + files.length + " 个日志文件";
  evidence.refs = files.map((file) => "log:" + path.basename(file));
  const keywords = evidence.keywords ?? [];
  if (keywords.length > 0) evidence.summary += " | 关键字: " + [...new Set(keywords)].join(",");
  return { evidence, files, extracted };
}

function extract(text: string, evidence: EvidenceBundle): void {
  const exceptions = new Set(evidence.exceptionType);
  const frames = new Set(evidence.stackFrames);
  const codes = new Set(evidence.errorCodes);
  const keywords = new Set(evidence.keywords);
  SIGNAL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SIGNAL_RE.exec(text))) {
    if (match[1]) exceptions.add(match[1]);
    else if (match[2]) codes.add(match[3] ?? match[2]);
    else if (match[4]) {
      keywords.add(match[4]);
      if (!evidence.summary && (match[4] === "FATAL" || match[4] === "EXCEPTION")) {
        const lineStart = text.lastIndexOf("\n", match.index) + 1;
        const lineEnd = text.indexOf("\n", match.index);
        evidence.summary = text
          .slice(lineStart, lineEnd < 0 ? undefined : lineEnd)
          .trim()
          .slice(0, 200);
      }
    }
  }
  // Frames must begin at a line/whitespace boundary and have a bounded path prefix, so parsing
  // remains linear even for an unstructured multi-megabyte line.
  FRAME_RE.lastIndex = 0;
  while ((match = FRAME_RE.exec(text))) frames.add(`${match[1]}:${match[2]}`);
  evidence.exceptionType = [...exceptions];
  evidence.stackFrames = [...frames].slice(0, 50);
  evidence.errorCodes = [...codes].slice(0, 20);
  evidence.keywords = [...keywords];
}
