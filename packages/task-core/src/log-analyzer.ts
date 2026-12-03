// Log Analyzer（主设计 §8 N5）：流式 gz 解压、格式识别（简化）、堆栈/异常/错误码提取、时间窗裁剪、摘要。
import * as fs from "fs";
import * as path from "path";
import { createHash } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import * as zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { Transform, Writable } from "node:stream";
import { TypedError } from "@jira/shared-ipc";
import { isLogIdentity, logIdentityFromStat, type LogIdentity } from "./log-file-identity";
import type { EvidenceBundle } from "@jira/agent-runtime";

const SIGNAL_RE =
  /(NullPointerException|IndexOutOfBoundsException|ClassCastException|IllegalStateException|OutOfMemoryError|ConnectException|SocketTimeoutException|SIGSEGV|SIGABRT)|(\b(E[A-Z]{2,}|HTTP \d{3}|-?\d{4,})\b)|(FATAL|ANR|OOM|crash|timeout|EXCEPTION|GC_FOR_ALLOC)/g;
const FRAME_RE =
  /(?:^|[\s(])([A-Za-z0-9_/.$]{1,256}\.(?:kt|java|ts|tsx|swift|py|cpp|c|m|mm)):(\d+)/gm;
const STREAM_OVERLAP_CHARS = 4 * 1024;
const LEGACY_MAX_FILE_BYTES = 100 * 1024 * 1024;
const TSD_HEADER = Buffer.from("%TSD-Header-###%", "ascii");
/** Matches the TaskLogDao per-file guard with headroom for a segmentation marker. */
const DEFAULT_MAX_RETAINED_BYTES = 256 * 1024;
/** Kept below TaskLogDao's per-file line guard after any segmentation marker is added. */
const DEFAULT_MAX_RETAINED_LINES = 20_000;
const DEFAULT_MAX_RETAINED_FILES = 1_000;
/** A stream-safe last defence against a gzip bomb when callers use structured limits. */
const DEFAULT_HARD_DECOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;

function emptyEvidence(): EvidenceBundle {
  return {
    exceptionType: [],
    keywords: [],
    errorCodes: [],
    stackFrames: [],
    summary: "",
  };
}

/**
 * Structured limits are intentionally separate from the legacy numeric `maxFileBytes` argument.
 * A numeric second argument retains the former per-file skip semantics; production callers should
 * use soft/hard aggregate limits so oversized logs are sampled rather than silently discarded.
 */
export interface LogAnalysisOptions {
  /** Compatibility-only strict per-file limit. Inputs above it are skipped as in the former API. */
  maxFileBytes?: number;
  /** Aggregate soft byte budget: analysis remains streaming and durable content is segmented. */
  softMaxBytes?: number;
  /** Aggregate hard byte budget after decompression. A breach rejects analysis. */
  hardMaxBytes?: number;
  /** Aggregate soft line budget: durable content is sampled to head/tail windows. */
  softMaxLines?: number;
  /** Aggregate hard line budget. A breach rejects analysis. */
  hardMaxLines?: number;
  /** Maximum UTF-8 bytes retained across all persistable log representations. */
  maxRetainedBytes?: number;
  /** Maximum lines retained across all persistable log representations. */
  maxRetainedLines?: number;
  /** Maximum persistable file representations; evidence extraction still covers every supported file. */
  maxRetainedFiles?: number;
  /** @internal Test-only filesystem seam for deterministic open-after-validation race coverage. */
  _openSync?: typeof fs.openSync;
  /** @internal Host-only immutable identity expected for private N2 download artifacts. */
  _expectedArtifact?: LogArtifactDescriptor;
}

export type LogEvidenceType = "exception" | "error" | "keyword" | "stack";

/**
 * Host-only immutable snapshot of private N2 artifacts. It is deliberately not renderer data:
 * `directory` is an absolute canonical host path and each file is tied to the exact object and bytes
 * accepted before the user grants N3 analysis approval.
 */
export interface LogArtifactDescriptor {
  directory: string;
  dev: LogIdentity;
  ino: LogIdentity;
  files: Array<{
    relativePath: string;
    dev: LogIdentity;
    ino: LogIdentity;
    size: number;
    sha256: string;
  }>;
}

/** A host-only, deterministic location of one agent-visible signal in retained text. */
export interface LogEvidenceLocation {
  type: LogEvidenceType;
  value: string;
  file: string;
  line: number;
}

export interface RetainedLogFile {
  /** Original absolute path. It is host-only and must be converted to a safe relative path by callers. */
  file: string;
  /** Bounded, UTF-8-safe content representation suitable for durable storage. */
  content: string;
  sourceBytes: number;
  sourceLines: number;
  retainedBytes: number;
  retainedLines: number;
  segmentedByBytes: boolean;
  sampledByLines: boolean;
}

export interface LogAnalysisStats {
  analyzedBytes: number;
  analyzedLines: number;
  retainedBytes: number;
  retainedLines: number;
  filesConsidered: number;
  filesPersisted: number;
  byteSoftLimitExceeded: boolean;
  lineSoftLimitExceeded: boolean;
  filesSkipped: number;
}

export interface AnalyzeResult {
  evidence: EvidenceBundle;
  /** All supported file paths discovered under the requested directory, including skipped/corrupt files. */
  files: string[];
  /** Deprecated compatibility field; callers should use `retained` for durable content. */
  extracted: string[];
  /** Bounded host-only file representations. `persistLogAnalysis` must use these instead of rereading paths. */
  retained: RetainedLogFile[];
  /** Locations for every agent-visible signal, always derived from `retained` rather than raw files. */
  evidenceLocations: LogEvidenceLocation[];
  stats: LogAnalysisStats;
}

interface NormalizedOptions {
  legacyMaxFileBytes?: number;
  softMaxBytes?: number;
  hardMaxBytes?: number;
  softMaxLines?: number;
  hardMaxLines?: number;
  maxRetainedBytes: number;
  maxRetainedLines: number;
  maxRetainedFiles: number;
  openSync: typeof fs.openSync;
  expectedArtifact?: LogArtifactDescriptor;
}

interface FileStats {
  bytes: number;
  /** Logical line terminators: CRLF is one break, while CR and LF alone are both breaks. */
  lineBreaks: number;
  hasBytes: boolean;
  endsWithLineBreak: boolean;
  previousByteWasCarriageReturn: boolean;
}

interface CompletedFile {
  file: string;
  evidence: EvidenceBundle;
  stats: FileStats;
  capture?: BoundedCapture;
}

interface CanonicalLogRoot {
  realPath: string;
  dev: LogIdentity;
  ino: LogIdentity;
}

interface OpenedLogFile {
  descriptor: number;
  size: number;
  dev: LogIdentity;
  ino: LogIdentity;
}

class HardLogBudgetError extends TypedError {
  constructor(message: string) {
    super("E_PAYLOAD_TOO_LARGE", message);
    this.name = "HardLogBudgetError";
  }
}

function requireLimit(
  value: number | undefined,
  name: string,
  fallback?: number,
): number | undefined {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}

function normalizeOptions(input: number | LogAnalysisOptions | undefined): NormalizedOptions {
  if (typeof input === "number") {
    return {
      legacyMaxFileBytes: requireLimit(input, "maxFileBytes")!,
      maxRetainedBytes: DEFAULT_MAX_RETAINED_BYTES,
      maxRetainedLines: DEFAULT_MAX_RETAINED_LINES,
      maxRetainedFiles: DEFAULT_MAX_RETAINED_FILES,
      openSync: fs.openSync,
    };
  }
  if (input === undefined) {
    return {
      legacyMaxFileBytes: LEGACY_MAX_FILE_BYTES,
      maxRetainedBytes: DEFAULT_MAX_RETAINED_BYTES,
      maxRetainedLines: DEFAULT_MAX_RETAINED_LINES,
      maxRetainedFiles: DEFAULT_MAX_RETAINED_FILES,
      openSync: fs.openSync,
    };
  }
  const hardMaxBytes = requireLimit(input.hardMaxBytes, "hardMaxBytes");
  const softMaxBytes = requireLimit(input.softMaxBytes, "softMaxBytes");
  const hardMaxLines = requireLimit(input.hardMaxLines, "hardMaxLines");
  const softMaxLines = requireLimit(input.softMaxLines, "softMaxLines");
  if (softMaxBytes !== undefined && hardMaxBytes !== undefined && softMaxBytes > hardMaxBytes) {
    throw new TypeError("softMaxBytes must not exceed hardMaxBytes");
  }
  if (softMaxLines !== undefined && hardMaxLines !== undefined && softMaxLines > hardMaxLines) {
    throw new TypeError("softMaxLines must not exceed hardMaxLines");
  }
  return {
    legacyMaxFileBytes: requireLimit(input.maxFileBytes, "maxFileBytes"),
    softMaxBytes,
    hardMaxBytes,
    softMaxLines,
    hardMaxLines,
    maxRetainedBytes: requireLimit(
      input.maxRetainedBytes,
      "maxRetainedBytes",
      DEFAULT_MAX_RETAINED_BYTES,
    )!,
    maxRetainedLines: requireLimit(
      input.maxRetainedLines,
      "maxRetainedLines",
      DEFAULT_MAX_RETAINED_LINES,
    )!,
    maxRetainedFiles: requireLimit(
      input.maxRetainedFiles,
      "maxRetainedFiles",
      DEFAULT_MAX_RETAINED_FILES,
    )!,
    openSync: input._openSync ?? fs.openSync,
    expectedArtifact: input._expectedArtifact,
  };
}

function recordLineBreaks(stats: FileStats, buffer: Buffer): void {
  for (const byte of buffer) {
    if (byte === 0x0d) {
      stats.lineBreaks += 1;
      stats.previousByteWasCarriageReturn = true;
      stats.endsWithLineBreak = true;
      continue;
    }
    if (byte === 0x0a) {
      if (!stats.previousByteWasCarriageReturn) stats.lineBreaks += 1;
      stats.previousByteWasCarriageReturn = false;
      stats.endsWithLineBreak = true;
      continue;
    }
    stats.previousByteWasCarriageReturn = false;
    stats.endsWithLineBreak = false;
  }
}

function sourceLineCount(stats: FileStats): number {
  if (!stats.hasBytes) return 0;
  return stats.lineBreaks + (stats.endsWithLineBreak ? 0 : 1);
}

function countTextLines(value: string): number {
  if (value.length === 0) return 0;
  let count = 0;
  for (let index = 0; index < value.length; index += 1)
    if (value.charCodeAt(index) === 0x0a) count += 1;
  return count + (value.endsWith("\n") ? 0 : 1);
}

function toLogicalLines(value: string): string[] {
  if (value.length === 0) return [];
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function splitHeadAndTail<T>(items: readonly T[], count: number): T[] {
  if (count <= 0) return [];
  if (items.length <= count) return [...items];
  const head = Math.ceil(count / 2);
  const tail = Math.floor(count / 2);
  return [...items.slice(0, head), ...items.slice(items.length - tail)];
}

const BYTE_SEGMENT_MARKER = "[... log segmented ...]";
const LINE_SAMPLE_MARKER = "[... retained log lines were sampled ...]";

function trimRetainedLines(value: string, maxLines: number): { content: string; trimmed: boolean } {
  const lines = toLogicalLines(value);
  if (lines.length <= maxLines) return { content: value.replace(/\r\n?/g, "\n"), trimmed: false };
  if (maxLines === 0) return { content: "", trimmed: true };
  if (maxLines === 1) return { content: LINE_SAMPLE_MARKER, trimmed: true };
  const retained = splitHeadAndTail(lines, maxLines - 1);
  const headCount = Math.ceil((maxLines - 1) / 2);
  return {
    content: [
      ...retained.slice(0, headCount),
      LINE_SAMPLE_MARKER,
      ...retained.slice(headCount),
    ].join("\n"),
    trimmed: true,
  };
}

function trimLinesWithoutMarker(
  value: string,
  maxLines: number,
): { content: string; trimmed: boolean } {
  const lines = toLogicalLines(value);
  if (lines.length <= maxLines) return { content: value.replace(/\r\n?/g, "\n"), trimmed: false };
  return { content: splitHeadAndTail(lines, maxLines).join("\n"), trimmed: true };
}

function markerBuffer(maxBytes: number, detailed?: string): Buffer {
  for (const marker of [detailed, BYTE_SEGMENT_MARKER, "[...]", "…"]) {
    if (marker === undefined) continue;
    const candidate = Buffer.from(`\n${marker}\n`, "utf8");
    if (candidate.length <= maxBytes) return candidate;
  }
  return Buffer.alloc(0);
}

function utf8Prefix(value: Buffer, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) return "";
  const decoder = new StringDecoder("utf8");
  const decoded = decoder.write(value.subarray(0, Math.min(value.length, maxBytes)));
  let bytes = 0;
  let result = "";
  for (const character of decoded) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maxBytes) break;
    result += character;
    bytes += characterBytes;
  }
  return result;
}

function utf8Suffix(value: Buffer, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) return "";
  const start = Math.max(0, value.length - maxBytes);
  let boundary = start;
  while (boundary < value.length && (value[boundary]! & 0xc0) === 0x80) boundary += 1;
  const decoded = value.subarray(boundary).toString("utf8");
  let bytes = 0;
  const characters: string[] = [];
  for (const character of [...decoded].reverse()) {
    const characterBytes = Buffer.byteLength(character, "utf8");
    if (bytes + characterBytes > maxBytes) break;
    characters.push(character);
    bytes += characterBytes;
  }
  return characters.reverse().join("");
}

function segmentUtf8Parts(head: Buffer, tail: Buffer, maxBytes: number, marker: Buffer): string {
  const markerText = marker.toString("utf8");
  const payloadBytes = Math.max(0, maxBytes - marker.length);
  let headBudget = Math.ceil(payloadBytes / 2);
  let tailBudget = Math.floor(payloadBytes / 2);
  let headText = utf8Prefix(head, headBudget);
  let tailText = utf8Suffix(tail, tailBudget);

  for (;;) {
    const headBytes = Buffer.byteLength(headText, "utf8");
    const tailBytes = Buffer.byteLength(tailText, "utf8");
    const remainingBytes = maxBytes - marker.length - headBytes - tailBytes;
    if (remainingBytes <= 0) break;

    const expandedHead = utf8Prefix(head, headBudget + remainingBytes);
    const headGrowth = Buffer.byteLength(expandedHead, "utf8") - headBytes;
    headBudget += remainingBytes;
    if (headGrowth > 0 && headGrowth <= remainingBytes) {
      headText = expandedHead;
      continue;
    }

    const expandedTail = utf8Suffix(tail, tailBudget + remainingBytes);
    const tailGrowth = Buffer.byteLength(expandedTail, "utf8") - tailBytes;
    tailBudget += remainingBytes;
    if (tailGrowth > 0 && tailGrowth <= remainingBytes) {
      tailText = expandedTail;
      continue;
    }
    break;
  }

  return `${headText}${markerText}${tailText}`;
}

function segmentBytes(
  value: Buffer,
  maxBytes: number,
  detailedMarker?: string,
): { content: string; trimmed: boolean } {
  if (value.length <= maxBytes) {
    const content = value.toString("utf8");
    if (Buffer.byteLength(content, "utf8") <= maxBytes) return { content, trimmed: false };
  }
  if (maxBytes === 0) return { content: "", trimmed: true };
  const marker = markerBuffer(maxBytes, detailedMarker);
  return {
    content: segmentUtf8Parts(value, value, maxBytes, marker),
    trimmed: true,
  };
}

function segmentBytesForCapture(
  full: Buffer[] | undefined,
  head: Buffer,
  tail: Buffer,
  maxBytes: number,
  detailedMarker: string,
): { content: string; trimmed: boolean } {
  if (full !== undefined) return segmentBytes(Buffer.concat(full), maxBytes, detailedMarker);
  if (maxBytes === 0) return { content: "", trimmed: true };
  const marker = markerBuffer(maxBytes, detailedMarker);
  return {
    content: segmentUtf8Parts(head, tail, maxBytes, marker),
    trimmed: true,
  };
}

function appendTail(current: Buffer, next: Buffer, maxBytes: number): Buffer {
  if (maxBytes === 0) return Buffer.alloc(0);
  if (next.length >= maxBytes) return Buffer.from(next.subarray(next.length - maxBytes));
  const combined = Buffer.concat([current, next]);
  return combined.length <= maxBytes ? combined : combined.subarray(combined.length - maxBytes);
}

/** Captures an exact small file or a bounded first/last-byte representation without retaining streams. */
class BoundedCapture {
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private full: Buffer[] | undefined = [];
  private fullBytes = 0;
  private truncated = false;
  private head = Buffer.alloc(0);
  private tail = Buffer.alloc(0);

  constructor(private readonly maxBytes: number) {
    this.headLimit = Math.ceil(maxBytes / 2);
    this.tailLimit = Math.floor(maxBytes / 2);
  }

  consume(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (this.full !== undefined && this.fullBytes + chunk.length <= this.maxBytes) {
      this.full.push(Buffer.from(chunk));
      this.fullBytes += chunk.length;
      return;
    }
    if (this.full !== undefined) {
      this.truncated = true;
      const complete = Buffer.concat(this.full, this.fullBytes);
      this.full = undefined;
      this.fullBytes = 0;
      if (this.headLimit > 0) this.head = Buffer.from(complete.subarray(0, this.headLimit));
      if (this.tailLimit > 0)
        this.tail = Buffer.from(complete.subarray(Math.max(0, complete.length - this.tailLimit)));
    }
    if (this.head.length < this.headLimit) {
      const remaining = this.headLimit - this.head.length;
      this.head = Buffer.concat([this.head, chunk.subarray(0, remaining)]);
    }
    this.tail = Buffer.from(appendTail(this.tail, chunk, this.tailLimit));
  }

  finalize(
    sourceBytes: number,
    maxBytes: number,
    maxLines: number,
  ): {
    content: string;
    segmentedByBytes: boolean;
    sampledByLines: boolean;
  } {
    const source =
      this.full === undefined
        ? Buffer.concat([this.head, this.tail])
        : Buffer.concat(this.full, this.fullBytes);
    // Capture may have been constrained before final cross-file budget allocation. Once any bytes
    // have been dropped, preserve a marker even if the later allocation is larger than sourceBytes.
    const sourceNeedsSegmentation = this.truncated || sourceBytes > maxBytes;
    const detailedMarker = BYTE_SEGMENT_MARKER;
    let bytes = sourceNeedsSegmentation
      ? segmentBytesForCapture(this.full, this.head, this.tail, maxBytes, detailedMarker)
      : { content: source.toString("utf8"), trimmed: false };
    const sampled = trimRetainedLines(bytes.content, maxLines);
    bytes = segmentBytes(Buffer.from(sampled.content, "utf8"), maxBytes);
    const finalLines = trimLinesWithoutMarker(bytes.content, maxLines);
    const finalBytes = segmentBytes(Buffer.from(finalLines.content, "utf8"), maxBytes);
    return {
      content: finalBytes.content,
      segmentedByBytes: sourceNeedsSegmentation || bytes.trimmed || finalBytes.trimmed,
      sampledByLines: sampled.trimmed || finalLines.trimmed,
    };
  }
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

/** Streams one supported log into the extractor and optional bounded durable representation. */
async function extractFile(
  file: string,
  descriptor: number,
  options: NormalizedOptions,
  priorBytes: number,
  priorLines: number,
  capture?: BoundedCapture,
  expectedSha256?: string,
): Promise<CompletedFile> {
  const evidence = emptyEvidence();
  const stats: FileStats = {
    bytes: 0,
    lineBreaks: 0,
    hasBytes: false,
    endsWithLineBreak: false,
    previousByteWasCarriageReturn: false,
  };
  let overlap = "";
  const decoder = new StringDecoder("utf8");
  const consumeEvidence = (chunk: Buffer | string): void => {
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (!text) return;
    const window = overlap + text;
    extract(window, evidence);
    overlap = window.slice(-STREAM_OVERLAP_CHARS);
  };
  const defaultGzipHardLimit = /\.gz$/i.test(file) ? DEFAULT_HARD_DECOMPRESSED_BYTES : undefined;
  const consume = (chunk: Buffer): void => {
    stats.bytes += chunk.length;
    if (chunk.length > 0) {
      stats.hasBytes = true;
      recordLineBreaks(stats, chunk);
    }
    if (options.hardMaxBytes !== undefined && priorBytes + stats.bytes > options.hardMaxBytes) {
      throw new HardLogBudgetError(`日志累计超过硬上限（${options.hardMaxBytes} bytes）`);
    }
    if (
      options.hardMaxBytes === undefined &&
      defaultGzipHardLimit !== undefined &&
      stats.bytes > defaultGzipHardLimit
    ) {
      throw new HardLogBudgetError(`gzip 解压后超过安全上限（${defaultGzipHardLimit} bytes）`);
    }
    if (
      options.hardMaxLines !== undefined &&
      priorLines + sourceLineCount(stats) > options.hardMaxLines
    ) {
      throw new HardLogBudgetError(`日志累计超过硬上限（${options.hardMaxLines} lines）`);
    }
    capture?.consume(chunk);
    consumeEvidence(chunk);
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
        consumeEvidence(decoder.end());
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
  });

  // The descriptor was opened after identity/containment validation. Do not reopen `file` by path:
  // a directory or file replacement between validation and a second open would bypass that boundary.
  let input: fs.ReadStream | undefined;
  const sourceHash = expectedSha256 ? createHash("sha256") : undefined;
  try {
    // Inspect the verified descriptor without advancing the stream or decoding ciphertext.
    const header = Buffer.alloc(TSD_HEADER.length);
    if (fs.readSync(descriptor, header, 0, header.length, 0) === header.length && header.equals(TSD_HEADER)) {
      throw new TypedError(
        "E_VALIDATION",
        `日志文件受 TSD 加密保护：${path.basename(file)}。请使用企业授权方式导出可读取的日志后重试。`,
      );
    }
    input = fs.createReadStream(file, { fd: descriptor, autoClose: false });
    if (sourceHash) input.on("data", (chunk: string | Buffer) => { sourceHash.update(chunk); });
    if (!/\.gz$/i.test(file)) {
      await pipeline(input, collector);
    } else if (options.legacyMaxFileBytes === undefined) {
      await pipeline(input, zlib.createGunzip(), collector);
    } else {
      let decompressedBytes = 0;
      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          decompressedBytes += chunk.length;
          if (decompressedBytes > options.legacyMaxFileBytes!) {
            callback(
              new TypedError(
                "E_PAYLOAD_TOO_LARGE",
                `gzip 解压后超过大小上限（${options.legacyMaxFileBytes} bytes）`,
              ),
            );
            return;
          }
          callback(null, chunk);
        },
      });
      await pipeline(input, zlib.createGunzip(), limiter, collector);
    }
    if (sourceHash && sourceHash.digest("hex") !== expectedSha256) {
      throw new TypedError("E_VALIDATION", "私有日志 artifact 内容与下载快照不匹配");
    }
    return { file, evidence, stats, ...(capture === undefined ? {} : { capture }) };
  } finally {
    if (input === undefined) {
      fs.closeSync(descriptor);
    } else if (!input.closed) {
      // Wait for close before moving to the next file: a deferred destroy must not close a recycled
      // descriptor number belonging to that next file.
      await new Promise<void>((resolve) => {
        input!.once("close", resolve);
        input!.destroy();
      });
    }
  }
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

function sameFileIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function canonicalLogRoot(directory: string): CanonicalLogRoot {
  const entry = fs.lstatSync(directory, { bigint: true });
  if (entry.isSymbolicLink()) throw new TypedError("E_VALIDATION", "日志目录不能是符号链接");
  if (!entry.isDirectory()) throw new TypedError("E_VALIDATION", "日志路径不是目录");
  const realPath = fs.realpathSync(directory);
  const target = fs.lstatSync(realPath, { bigint: true });
  if (!target.isDirectory() || !sameFileIdentity(entry, target)) {
    throw new TypedError("E_VALIDATION", "日志目录在分析期间发生变化");
  }
  return { realPath, ...logIdentityFromStat(target) };
}

function sameRoot(left: CanonicalLogRoot, right: CanonicalLogRoot): boolean {
  return left.realPath === right.realPath && left.dev === right.dev && left.ino === right.ino;
}

function openReadableLogFile(
  directory: string,
  expectedRoot: CanonicalLogRoot,
  file: string,
  openSync: typeof fs.openSync,
  expectedFile?: LogArtifactDescriptor["files"][number],
): OpenedLogFile {
  const currentRoot = canonicalLogRoot(directory);
  if (!sameRoot(currentRoot, expectedRoot)) {
    throw new TypedError("E_VALIDATION", "日志目录在分析期间发生变化");
  }
  const expected = fs.lstatSync(file, { bigint: true });
  if (expected.isSymbolicLink() || !expected.isFile()) {
    throw new TypedError("E_VALIDATION", "日志文件必须是任务目录内的普通文件");
  }
  const realFile = fs.realpathSync(file);
  if (!isPathInside(currentRoot.realPath, realFile)) {
    throw new TypedError("E_VALIDATION", "日志文件通过符号链接越过任务下载目录");
  }
  let descriptor: number | undefined;
  try {
    const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
    descriptor = openSync(realFile, fs.constants.O_RDONLY | noFollow);
    const opened = fs.fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || !sameFileIdentity(expected, opened)) {
      throw new TypedError("E_VALIDATION", "日志文件在分析期间发生变化");
    }
    const identity = logIdentityFromStat(opened);
    if (
      expectedFile &&
      (identity.dev !== expectedFile.dev ||
        identity.ino !== expectedFile.ino ||
        opened.size !== BigInt(expectedFile.size))
    ) {
      throw new TypedError("E_VALIDATION", "私有日志 artifact 身份与下载快照不匹配");
    }
    const rootAfterOpen = canonicalLogRoot(directory);
    if (!sameRoot(rootAfterOpen, expectedRoot)) {
      throw new TypedError("E_VALIDATION", "日志目录在分析期间发生变化");
    }
    return { descriptor, size: Number(opened.size), ...identity };
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (error instanceof TypedError) throw error;
    throw new TypedError(
      "E_VALIDATION",
      "日志文件在分析期间发生变化或无法安全打开",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function listLogFiles(directory: string, root: CanonicalLogRoot): string[] {
  const files: string[] = [];
  const walk = (current: string): void => {
    const currentStat = fs.lstatSync(current);
    const realCurrent = fs.realpathSync(current);
    if (currentStat.isSymbolicLink() || !isPathInside(root.realPath, realCurrent)) {
      throw new TypedError("E_VALIDATION", "日志目录通过符号链接越过任务下载目录");
    }
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(log|txt|gz)$/i.test(entry.name)) files.push(full);
    }
  };
  walk(directory);
  return files.sort((left, right) => left.localeCompare(right));
}

function relativeLogFile(root: CanonicalLogRoot, file: string): string {
  const relative = path.relative(root.realPath, file).split(path.sep).join("/");
  if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
    throw new TypedError("E_VALIDATION", "日志文件不在任务下载目录内");
  }
  return relative;
}

function assertArtifactDescriptorShape(
  artifact: LogArtifactDescriptor,
): asserts artifact is LogArtifactDescriptor {
  if (
    !artifact ||
    typeof artifact.directory !== "string" ||
    !path.isAbsolute(artifact.directory) ||
    !isLogIdentity(artifact.dev) ||
    !isLogIdentity(artifact.ino) ||
    !Array.isArray(artifact.files)
  ) {
    throw new TypedError("E_VALIDATION", "私有日志 artifact 快照无效");
  }
  const names = new Set<string>();
  for (const file of artifact.files) {
    if (
      !file ||
      typeof file.relativePath !== "string" ||
      file.relativePath.length === 0 ||
      path.posix.isAbsolute(file.relativePath) ||
      file.relativePath === ".." ||
      file.relativePath.startsWith("../") ||
      file.relativePath.includes("\\") ||
      !isLogIdentity(file.dev) ||
      !isLogIdentity(file.ino) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      !/^[a-f0-9]{64}$/i.test(file.sha256) ||
      names.has(file.relativePath)
    ) {
      throw new TypedError("E_VALIDATION", "私有日志 artifact 快照无效");
    }
    names.add(file.relativePath);
  }
}

function expectedArtifactFiles(
  root: CanonicalLogRoot,
  files: string[],
  expectedArtifact: LogArtifactDescriptor | undefined,
): Map<string, LogArtifactDescriptor["files"][number]> | undefined {
  if (expectedArtifact === undefined) return undefined;
  assertArtifactDescriptorShape(expectedArtifact);
  if (
    expectedArtifact.directory !== root.realPath ||
    expectedArtifact.dev !== root.dev ||
    expectedArtifact.ino !== root.ino
  ) {
    throw new TypedError("E_VALIDATION", "私有日志 artifact 目录与下载快照不匹配");
  }
  const expected = new Map(expectedArtifact.files.map((file) => [file.relativePath, file]));
  if (expected.size !== files.length) {
    throw new TypedError("E_VALIDATION", "私有日志 artifact 文件清单与下载快照不匹配");
  }
  for (const file of files) {
    if (!expected.has(relativeLogFile(root, file))) {
      throw new TypedError("E_VALIDATION", "私有日志 artifact 文件清单与下载快照不匹配");
    }
  }
  return expected;
}

function hashOpenedLogFile(
  directory: string,
  root: CanonicalLogRoot,
  opened: OpenedLogFile,
): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(64 * 1024);
  try {
    for (;;) {
      const count = fs.readSync(opened.descriptor, buffer, 0, buffer.length, null);
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
    }
    const after = fs.fstatSync(opened.descriptor, { bigint: true });
    const identity = logIdentityFromStat(after);
    if (
      !after.isFile() ||
      identity.dev !== opened.dev ||
      identity.ino !== opened.ino ||
      after.size !== BigInt(opened.size)
    ) {
      throw new TypedError("E_VALIDATION", "私有日志 artifact 在校验期间发生变化");
    }
    if (!sameRoot(canonicalLogRoot(directory), root)) {
      throw new TypedError("E_VALIDATION", "私有日志 artifact 目录在校验期间发生变化");
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(opened.descriptor);
  }
}

/** Captures a private N2 artifact inventory using trusted descriptors rather than paths alone. */
export function describeLogArtifacts(directory: string): LogArtifactDescriptor {
  const root = canonicalLogRoot(directory);
  const files = listLogFiles(root.realPath, root);
  const descriptor: LogArtifactDescriptor = {
    directory: root.realPath,
    dev: root.dev,
    ino: root.ino,
    files: [],
  };
  for (const file of files) {
    const opened = openReadableLogFile(root.realPath, root, file, fs.openSync);
    descriptor.files.push({
      relativePath: relativeLogFile(root, file),
      dev: opened.dev,
      ino: opened.ino,
      size: opened.size,
      sha256: hashOpenedLogFile(root.realPath, root, opened),
    });
  }
  return descriptor;
}

/** Revalidates a persisted private N2 artifact snapshot before a recovered task may proceed. */
export function verifyLogArtifacts(artifact: LogArtifactDescriptor): void {
  assertArtifactDescriptorShape(artifact);
  const root = canonicalLogRoot(artifact.directory);
  const files = listLogFiles(root.realPath, root);
  const expected = expectedArtifactFiles(root, files, artifact)!;
  for (const file of files) {
    const expectedFile = expected.get(relativeLogFile(root, file))!;
    const opened = openReadableLogFile(root.realPath, root, file, fs.openSync, expectedFile);
    if (hashOpenedLogFile(root.realPath, root, opened) !== expectedFile.sha256) {
      throw new TypedError("E_VALIDATION", "私有日志 artifact 内容与下载快照不匹配");
    }
  }
}

function isRecoverableGzipError(error: unknown, file: string, options: NormalizedOptions): boolean {
  if (!/\.gz$/i.test(file)) return false;
  if (
    options.legacyMaxFileBytes !== undefined &&
    error instanceof TypedError &&
    error.code === "E_PAYLOAD_TOO_LARGE" &&
    error.message.includes("gzip 解压后")
  ) {
    return true;
  }
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  return code === "Z_DATA_ERROR" || code === "Z_BUF_ERROR" || code === "Z_STREAM_ERROR";
}

function retainedLineAt(text: string, offset: number): number {
  let line = 1;
  let previousWasCarriageReturn = false;
  for (let index = 0; index < offset; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x0d) {
      line += 1;
      previousWasCarriageReturn = true;
    } else if (code === 0x0a) {
      if (!previousWasCarriageReturn) line += 1;
      previousWasCarriageReturn = false;
    } else {
      previousWasCarriageReturn = false;
    }
  }
  return line;
}

function evidenceLocationsInRetained(text: string, file: string): Map<string, LogEvidenceLocation> {
  const locations = new Map<string, LogEvidenceLocation>();
  const record = (type: LogEvidenceType, value: string, offset: number): void => {
    const key = `${type}\0${value}`;
    if (!locations.has(key))
      locations.set(key, { type, value, file, line: retainedLineAt(text, offset) });
  };
  SIGNAL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SIGNAL_RE.exec(text))) {
    if (match[1]) record("exception", match[1], match.index);
    else if (match[2]) record("error", match[3] ?? match[2], match.index);
    else if (match[4]) record("keyword", match[4], match.index);
  }
  FRAME_RE.lastIndex = 0;
  while ((match = FRAME_RE.exec(text))) record("stack", `${match[1]}:${match[2]}`, match.index);
  return locations;
}

function retainedEvidenceLocations(
  retained: readonly RetainedLogFile[],
  evidence: EvidenceBundle,
): LogEvidenceLocation[] {
  const locations = new Map<string, LogEvidenceLocation>();
  for (const item of retained) {
    for (const [key, location] of evidenceLocationsInRetained(item.content, item.file)) {
      if (!locations.has(key)) locations.set(key, location);
    }
  }
  const ordered: Array<[LogEvidenceType, readonly string[] | undefined]> = [
    ["exception", evidence.exceptionType],
    ["error", evidence.errorCodes],
    ["keyword", evidence.keywords],
    ["stack", evidence.stackFrames],
  ];
  return ordered.flatMap(([type, values]) =>
    (values ?? []).flatMap((value) => {
      const location = locations.get(`${type}\0${value}`);
      return location === undefined ? [] : [location];
    }),
  );
}

// 目录内 .log/.txt/.gz 文本流式读取。结构化配置执行 aggregate soft/hard budget，并返回有界持久化表示。
export async function analyzeLogs(
  dir: string,
  optionsOrLegacyMaxFileBytes: number | LogAnalysisOptions = LEGACY_MAX_FILE_BYTES,
): Promise<AnalyzeResult> {
  if (!fs.existsSync(dir)) throw new TypedError("E_NOT_FOUND", "日志目录不存在: " + dir);
  const options = normalizeOptions(optionsOrLegacyMaxFileBytes);
  const root = canonicalLogRoot(dir);
  const files = listLogFiles(dir, root);
  const expectedFiles = expectedArtifactFiles(root, files, options.expectedArtifact);
  const persistedCandidates = files.slice(0, options.maxRetainedFiles);
  const persistedCandidateSet = new Set(persistedCandidates);
  // Capture at the configured durable ceiling. If a soft aggregate limit breaches later, finalize()
  // shrinks these captures further without ever rereading raw files.
  const captureBytesPerFile =
    persistedCandidates.length === 0
      ? 0
      : Math.floor(options.maxRetainedBytes / persistedCandidates.length);
  const completed: CompletedFile[] = [];
  let analyzedBytes = 0;
  let analyzedLines = 0;
  let filesSkipped = 0;
  const notes: string[] = [];

  for (const file of files) {
    // Opening and fstat are part of the trust boundary. The stream below consumes that exact fd,
    // so a later path swap cannot redirect the contents after validation.
    const expectedFile = expectedFiles?.get(relativeLogFile(root, file));
    const opened = openReadableLogFile(dir, root, file, options.openSync, expectedFile);
    if (options.legacyMaxFileBytes !== undefined && opened.size > options.legacyMaxFileBytes) {
      fs.closeSync(opened.descriptor);
      filesSkipped += 1;
      notes.push(`大文件跳过: ${path.basename(file)}`);
      continue;
    }
    const capture = persistedCandidateSet.has(file)
      ? new BoundedCapture(captureBytesPerFile)
      : undefined;
    try {
      const result = await extractFile(
        file,
        opened.descriptor,
        options,
        analyzedBytes,
        analyzedLines,
        capture,
        expectedFile?.sha256,
      );
      result.file = file;
      analyzedBytes += result.stats.bytes;
      analyzedLines += sourceLineCount(result.stats);
      completed.push(result);
    } catch (error) {
      if (error instanceof HardLogBudgetError) throw error;
      if (isRecoverableGzipError(error, file, options)) {
        filesSkipped += 1;
        notes.push(`压缩日志跳过: ${path.basename(file)}`);
        continue;
      }
      throw error;
    }
  }

  const byteSoftLimitExceeded =
    options.softMaxBytes !== undefined && analyzedBytes > options.softMaxBytes;
  const lineSoftLimitExceeded =
    options.softMaxLines !== undefined && analyzedLines > options.softMaxLines;
  if (files.length > 0 && completed.length === 0 && options.legacyMaxFileBytes === undefined) {
    throw new TypedError("E_VALIDATION", "未能读取任何可分析日志");
  }
  const effectiveRetainedBytes = byteSoftLimitExceeded
    ? Math.min(options.maxRetainedBytes, options.softMaxBytes!)
    : options.maxRetainedBytes;
  const effectiveRetainedLines = lineSoftLimitExceeded
    ? Math.min(options.maxRetainedLines, options.softMaxLines!)
    : options.maxRetainedLines;
  const captured = completed.filter((result) => result.capture !== undefined);
  const allocateBudget = (
    totalBudget: number,
    measure: (result: CompletedFile) => number,
  ): Map<string, number> => {
    const allocation = new Map<string, number>();
    const totalWeight = captured.reduce((total, result) => total + Math.max(1, measure(result)), 0);
    let remainingBudget = totalBudget;
    let remainingWeight = totalWeight;
    for (const [index, result] of captured.entries()) {
      const weight = Math.max(1, measure(result));
      const budget =
        index === captured.length - 1
          ? remainingBudget
          : Math.floor((remainingBudget * weight) / remainingWeight);
      allocation.set(result.file, budget);
      remainingBudget -= budget;
      remainingWeight -= weight;
    }
    return allocation;
  };
  const bytesByFile = allocateBudget(effectiveRetainedBytes, (result) => result.stats.bytes);
  const linesByFile = allocateBudget(effectiveRetainedLines, (result) =>
    sourceLineCount(result.stats),
  );
  const retained: RetainedLogFile[] = completed.flatMap((result) => {
    if (!result.capture) return [];
    const sourceLines = sourceLineCount(result.stats);
    const finalized = result.capture.finalize(
      result.stats.bytes,
      bytesByFile.get(result.file) ?? 0,
      linesByFile.get(result.file) ?? 0,
    );
    const retainedBytes = Buffer.byteLength(finalized.content, "utf8");
    return [
      {
        file: result.file,
        content: finalized.content,
        sourceBytes: result.stats.bytes,
        sourceLines,
        retainedBytes,
        retainedLines: countTextLines(finalized.content),
        segmentedByBytes: finalized.segmentedByBytes,
        sampledByLines: finalized.sampledByLines,
      },
    ];
  });
  // Agent-visible evidence must be reconstructible from durable, bounded content. Re-scan only
  // retained text instead of exposing signals or refs from corrupt, skipped, or unretained files.
  const evidence = emptyEvidence();
  for (const item of retained) extract(item.content, evidence);
  const firstFatal = evidence.summary;
  evidence.summary = firstFatal || "已分析 " + completed.length + " 个日志文件";
  if (notes.length > 0) evidence.summary += `（${notes.join("；")}）`;
  if (byteSoftLimitExceeded) {
    evidence.summary += `（日志累计 ${analyzedBytes} bytes 超过软限，已流式分段保留）`;
  }
  if (lineSoftLimitExceeded) {
    evidence.summary += `（日志累计 ${analyzedLines} 行超过软限，已采样保留首尾窗口）`;
  }
  evidence.refs = retained.map((item) => {
    // `item.file` comes from lexical traversal; relative refs must use that same root rather than
    // the canonical realpath (for example macOS maps /var to /private/var).
    const relative = path.relative(path.resolve(dir), item.file).split(path.sep).join("/");
    if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) {
      throw new TypedError("E_VALIDATION", "日志文件不在任务下载目录内");
    }
    return `log:${relative}`;
  });
  const evidenceLocations = retainedEvidenceLocations(retained, evidence);
  const keywords = evidence.keywords ?? [];
  if (keywords.length > 0) evidence.summary += " | 关键字: " + [...new Set(keywords)].join(",");
  return {
    evidence,
    files,
    extracted: [],
    retained,
    evidenceLocations,
    stats: {
      analyzedBytes,
      analyzedLines,
      retainedBytes: retained.reduce((total, item) => total + item.retainedBytes, 0),
      retainedLines: retained.reduce((total, item) => total + item.retainedLines, 0),
      filesConsidered: files.length,
      filesPersisted: retained.length,
      byteSoftLimitExceeded,
      lineSoftLimitExceeded,
      filesSkipped,
    },
  };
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
