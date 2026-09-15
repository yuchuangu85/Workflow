import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  LogEntryEvent,
  LogEntryView,
  LogQueryFilters,
  LogQueryRequest,
  LogQueryResponse,
  RendererLogIngestRequest,
} from "@jira/shared-ipc";
import { TypedError } from "@jira/shared-ipc";
import type { FileSink, FileSinkEntry, LogLevel } from "@jira/shared-telemetry";
import { redactObject } from "@jira/shared-telemetry";

const LEVELS = new Set<LogLevel>(["trace", "debug", "info", "warn", "error", "fatal"]);
const KINDS = new Set(["log", "span"] as const);
const MAX_QUERY_FILES = 64;
const MAX_QUERY_BYTES = 16 * 1024 * 1024;
const MAX_QUERY_RESULTS = 500;
const MAX_PARSED_LINES = 50_000;
const MAX_FILTER_LENGTH = 256;
const MAX_RENDERER_MESSAGE = 4_096;
const MAX_RENDERER_META_BYTES = 8 * 1024;
const SAFE_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9:._/@-]{0,255}$/;
const SAFE_MODULE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED_LOG_FIELDS = new Set([
  "ts",
  "time",
  "level",
  "logger",
  "msg",
  "message",
  "type",
  "sourceFile",
  "traceId",
  "spanId",
  "parentSpanId",
  "taskId",
]);

interface LogFile {
  name: string;
  fullPath: string;
  size: number;
  mtimeMs: number;
}

interface ReadChunk {
  text: string;
  bytes: number;
  truncated: boolean;
}

export interface LogObservabilityOptions {
  logsDir: string;
  fileSink?: FileSink;
  broadcast?: (topic: string, payload: unknown) => void;
}

function recordOf(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypedError("E_VALIDATION", `${label}必须是对象`);
  }
  return value as Record<string, unknown>;
}

function optionalString(value: unknown, label: string, maxLength = MAX_FILTER_LENGTH): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.length > maxLength) {
    throw new TypedError("E_VALIDATION", `${label}格式无效`);
  }
  return value;
}

function identifier(value: unknown, label: string): string | undefined {
  const result = optionalString(value, label);
  if (result !== undefined && !SAFE_IDENTIFIER.test(result)) {
    throw new TypedError("E_VALIDATION", `${label}格式无效`);
  }
  return result;
}

function parseFilters(value: unknown): LogQueryFilters {
  if (value === undefined) return {};
  const input = recordOf(value, "日志过滤条件");
  const filters: LogQueryFilters = {};
  if (input.levels !== undefined) {
    if (!Array.isArray(input.levels) || input.levels.length > LEVELS.size) {
      throw new TypedError("E_VALIDATION", "日志级别过滤无效");
    }
    const levels = input.levels.map((level) => {
      if (typeof level !== "string" || !LEVELS.has(level as LogLevel)) {
        throw new TypedError("E_VALIDATION", "日志级别过滤无效");
      }
      return level;
    });
    if (levels.length > 0) filters.levels = [...new Set(levels)];
  }
  if (input.kinds !== undefined) {
    if (!Array.isArray(input.kinds) || input.kinds.length > KINDS.size) {
      throw new TypedError("E_VALIDATION", "日志类型过滤无效");
    }
    const kinds = input.kinds.map((kind) => {
      if (typeof kind !== "string" || !KINDS.has(kind as "log" | "span")) {
        throw new TypedError("E_VALIDATION", "日志类型过滤无效");
      }
      return kind as "log" | "span";
    });
    if (kinds.length > 0) filters.kinds = [...new Set(kinds)];
  }
  const logger = optionalString(input.logger, "logger");
  const traceId = identifier(input.traceId, "traceId");
  const taskId = identifier(input.taskId, "taskId");
  const text = optionalString(input.text, "文本过滤");
  if (logger) filters.logger = logger;
  if (traceId) filters.traceId = traceId;
  if (taskId) filters.taskId = taskId;
  if (text) filters.text = text;
  return filters;
}

function parseRange(value: unknown): { from?: number; to?: number } {
  if (value === undefined) return {};
  const input = recordOf(value, "日志时间范围");
  const parse = (raw: unknown, label: string): number | undefined => {
    const text = optionalString(raw, label, 64);
    if (!text) return undefined;
    const parsed = Date.parse(text);
    if (!Number.isFinite(parsed)) throw new TypedError("E_VALIDATION", `${label}不是有效时间`);
    return parsed;
  };
  const from = parse(input.from, "开始时间");
  const to = parse(input.to, "结束时间");
  if (from !== undefined && to !== undefined && from > to) {
    throw new TypedError("E_VALIDATION", "开始时间不能晚于结束时间");
  }
  return { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) };
}

function parseQuery(value: unknown): {
  filters: LogQueryFilters;
  range: { from?: number; to?: number };
  limit: number;
} {
  const input = recordOf(value ?? {}, "日志查询请求") as LogQueryRequest & Record<string, unknown>;
  const limit = input.limit ?? 200;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_QUERY_RESULTS) {
    throw new TypedError("E_VALIDATION", `日志查询条数必须在 1-${MAX_QUERY_RESULTS} 之间`);
  }
  return { filters: parseFilters(input.filters), range: parseRange(input.range), limit };
}

function listLogFiles(logsDir: string): { files: LogFile[]; truncated: boolean } {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(logsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { files: [], truncated: false };
    throw new TypedError("E_SERVER", "读取日志目录失败", String(error));
  }
  const files: LogFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
    const fullPath = path.join(logsDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) continue;
    files.push({ name: entry.name, fullPath, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return { files: files.slice(0, MAX_QUERY_FILES), truncated: files.length > MAX_QUERY_FILES };
}

function readTail(file: LogFile, maxBytes: number): ReadChunk {
  const bytes = Math.min(file.size, Math.max(0, maxBytes));
  if (bytes === 0) return { text: "", bytes: 0, truncated: file.size > 0 };
  const start = file.size - bytes;
  const buffer = Buffer.allocUnsafe(bytes);
  const fd = fs.openSync(file.fullPath, "r");
  try {
    fs.readSync(fd, buffer, 0, bytes, start);
  } finally {
    fs.closeSync(fd);
  }
  let text = buffer.toString("utf8");
  if (start > 0) {
    const firstLineBreak = text.indexOf("\n");
    text = firstLineBreak >= 0 ? text.slice(firstLineBreak + 1) : "";
  }
  return { text, bytes, truncated: start > 0 };
}

function entryTime(record: Record<string, unknown>): number | undefined {
  if (typeof record.ts === "string") {
    const parsed = Date.parse(record.ts);
    if (Number.isFinite(parsed)) return parsed;
  }
  for (const key of ["startTs", "endTs", "time"]) {
    if (typeof record[key] === "number" && Number.isFinite(record[key])) return record[key] as number;
  }
  return undefined;
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}…[截断]`;
}

function boundedAttributes(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const redacted = redactObject(value as Record<string, unknown>);
  const serialized = JSON.stringify(redacted);
  if (Buffer.byteLength(serialized) <= MAX_RENDERER_META_BYTES) return redacted;
  return { truncated: `${serialized.slice(0, MAX_RENDERER_META_BYTES)}…[截断]` };
}

function toEntry(
  value: unknown,
  sourceFile: string,
  id: string,
  fallbackTs?: number,
): LogEntryView | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = redactObject(value as Record<string, unknown>);
  const kind = record.type === "span" ? "span" : "log";
  const timestamp = entryTime(record) ?? fallbackTs ?? Date.now();
  const ts = new Date(timestamp).toISOString();
  const logger = boundedString(record.logger, 256);
  const traceId = boundedString(record.traceId, 256);
  const spanId = boundedString(record.spanId, 256);
  const parentSpanId = boundedString(record.parentSpanId, 256);
  const taskId = boundedString(record.taskId, 256);
  const message = boundedString(record.msg ?? record.message, 8_192);
  const name = boundedString(record.name, 512);
  const level = typeof record.level === "string" && LEVELS.has(record.level as LogLevel)
    ? record.level
    : undefined;
  const durationMs = typeof record.durationMs === "number" && Number.isFinite(record.durationMs)
    ? record.durationMs
    : undefined;
  const status = boundedString(record.status, 64);
  const attributes = boundedAttributes(record.attributes);
  return {
    id,
    kind,
    ts,
    ...(level ? { level } : {}),
    ...(logger ? { logger } : {}),
    ...(traceId ? { traceId } : {}),
    ...(spanId ? { spanId } : {}),
    ...(parentSpanId ? { parentSpanId } : {}),
    ...(taskId ? { taskId } : {}),
    ...(message ? { message } : {}),
    ...(name ? { name } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(status ? { status } : {}),
    ...(attributes ? { attributes } : {}),
    sourceFile,
  };
}

function matches(entry: LogEntryView, filters: LogQueryFilters, range: { from?: number; to?: number }): boolean {
  if (filters.levels?.length && (!entry.level || !filters.levels.includes(entry.level))) return false;
  if (filters.kinds?.length && !filters.kinds.includes(entry.kind)) return false;
  if (filters.logger && !entry.logger?.toLowerCase().includes(filters.logger.toLowerCase())) return false;
  if (filters.traceId && entry.traceId !== filters.traceId) return false;
  if (filters.taskId && entry.taskId !== filters.taskId) return false;
  const time = Date.parse(entry.ts);
  if (range.from !== undefined && time < range.from) return false;
  if (range.to !== undefined && time > range.to) return false;
  if (filters.text) {
    const haystack = JSON.stringify(entry).toLowerCase();
    if (!haystack.includes(filters.text.toLowerCase())) return false;
  }
  return true;
}

function cleanRendererMeta(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  const input = recordOf(value, "Renderer 日志元数据");
  const serialized = JSON.stringify(input);
  if (Buffer.byteLength(serialized) > MAX_RENDERER_META_BYTES) {
    throw new TypedError("E_PAYLOAD_TOO_LARGE", `Renderer 日志元数据不能超过 ${MAX_RENDERER_META_BYTES} 字节`);
  }
  const redacted = redactObject(input);
  return Object.fromEntries(Object.entries(redacted).filter(([key]) => !RESERVED_LOG_FIELDS.has(key)));
}

export class LogObservabilityService {
  private readonly subscriptions = new Map<string, LogQueryFilters>();
  private readonly stopListening?: () => void;
  private liveSequence = 0;

  constructor(private readonly options: LogObservabilityOptions) {
    this.stopListening = options.fileSink?.onEntry((event) => this.onFileEntry(event));
  }

  query(payload: unknown): LogQueryResponse {
    const request = parseQuery(payload);
    const listed = listLogFiles(this.options.logsDir);
    const entries: LogEntryView[] = [];
    let scannedFiles = 0;
    let scannedBytes = 0;
    let invalidLines = 0;
    let parsedLines = 0;
    let truncated = listed.truncated;

    for (const file of listed.files) {
      const remaining = MAX_QUERY_BYTES - scannedBytes;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const chunk = readTail(file, remaining);
      scannedFiles += 1;
      scannedBytes += chunk.bytes;
      truncated ||= chunk.truncated;
      const lines = chunk.text.split("\n");
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]!.trim();
        if (!line) continue;
        parsedLines += 1;
        if (parsedLines > MAX_PARSED_LINES) {
          truncated = true;
          break;
        }
        try {
          const entry = toEntry(JSON.parse(line), file.name, `${file.name}:${index + 1}`, file.mtimeMs);
          if (entry && matches(entry, request.filters, request.range)) entries.push(entry);
          else if (!entry) invalidLines += 1;
        } catch {
          invalidLines += 1;
        }
      }
      if (parsedLines > MAX_PARSED_LINES) break;
    }

    entries.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts) || a.id.localeCompare(b.id));
    if (entries.length > request.limit) truncated = true;
    return {
      entries: entries.slice(0, request.limit),
      truncated,
      scannedFiles,
      scannedBytes,
      invalidLines,
    };
  }

  ingestRenderer(payload: unknown): { ok: true; entry: LogEntryView } {
    if (!this.options.fileSink) throw new TypedError("E_INTERNAL", "Renderer 日志写入不可用");
    const input = recordOf(payload, "Renderer 日志") as RendererLogIngestRequest & Record<string, unknown>;
    if (typeof input.module !== "string" || !SAFE_MODULE.test(input.module)) {
      throw new TypedError("E_VALIDATION", "Renderer 日志模块名无效");
    }
    if (typeof input.level !== "string" || !LEVELS.has(input.level as LogLevel)) {
      throw new TypedError("E_VALIDATION", "Renderer 日志级别无效");
    }
    if (typeof input.message !== "string" || input.message.length > MAX_RENDERER_MESSAGE) {
      throw new TypedError("E_VALIDATION", `Renderer 日志消息不能超过 ${MAX_RENDERER_MESSAGE} 字符`);
    }
    const traceId = identifier(input.traceId, "traceId");
    const spanId = identifier(input.spanId, "spanId");
    const parentSpanId = identifier(input.parentSpanId, "parentSpanId");
    const taskId = identifier(input.taskId, "taskId");
    const logger = `renderer.${input.module}`;
    const record: Record<string, unknown> = {
      ...cleanRendererMeta(input.meta),
      ts: new Date().toISOString(),
      level: input.level,
      logger,
      msg: input.message,
      ...(traceId ? { traceId } : {}),
      ...(spanId ? { spanId } : {}),
      ...(parentSpanId ? { parentSpanId } : {}),
      ...(taskId ? { taskId } : {}),
    };
    this.options.fileSink.write(logger, record);
    const entry = toEntry(record, "renderer.log", `live:${++this.liveSequence}`)!;
    return { ok: true, entry };
  }

  subscribe(payload: unknown): { streamId: string } {
    const input = recordOf(payload ?? {}, "日志订阅请求");
    if (this.subscriptions.size >= 32) throw new TypedError("E_CONFLICT", "日志订阅数量超过限制");
    const streamId = randomUUID();
    this.subscriptions.set(streamId, parseFilters(input.filters));
    return { streamId };
  }

  unsubscribe(payload: unknown): { ok: true } {
    const input = recordOf(payload, "取消日志订阅请求");
    const streamId = optionalString(input.streamId, "streamId", 128);
    if (!streamId || !this.subscriptions.delete(streamId)) {
      throw new TypedError("E_NOT_FOUND", "日志订阅不存在");
    }
    return { ok: true };
  }

  close(): void {
    this.stopListening?.();
    this.subscriptions.clear();
  }

  private onFileEntry(event: FileSinkEntry): void {
    if (!this.options.broadcast || this.subscriptions.size === 0) return;
    const entry = toEntry(
      event.entry,
      event.file,
      `live:${Date.now()}:${++this.liveSequence}`,
      Date.now(),
    );
    if (!entry) return;
    const streamIds = [...this.subscriptions.entries()]
      .filter(([, filters]) => matches(entry, filters, {}))
      .map(([streamId]) => streamId);
    if (streamIds.length === 0) return;
    const payload: LogEntryEvent = { streamIds, entry };
    this.options.broadcast("logs.entry", payload);
  }
}
