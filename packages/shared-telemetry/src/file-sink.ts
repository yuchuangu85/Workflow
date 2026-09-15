// 文件 sink：按模块分文件、按日 + 大小轮转、保留清理（日志分册 §7）。
// 同步追加写（appendFileSync）：保证轮转与写入原子、close 后立即可读。
import * as fs from "fs";
import * as path from "path";
import { formatForLog } from "./format";
import type { LogLevel } from "./logger";

export interface FileSinkEntry {
  module: string;
  file: string;
  entry: Record<string, unknown>;
}

export interface FileSinkOptions {
  dir: string;
  maxFileBytes?: number;
  retentionDays?: number;
  maxDirMb?: number;
  /** Minimum severity written to disk (inclusive). */
  level?: LogLevel;
}

const MODULE_FILE: Array<[RegExp, (m: string[]) => string]> = [
  [/^agents\./, () => "agents.log"],
  [/^mcp\./, () => "mcp.log"],
  [/^llm\./, () => "llm.log"],
  [/^renderer\./, () => "renderer.log"],
  [/^ext\.([^.]+)/, (m) => "ext." + m[1] + ".log"],
  [/^span$/, () => "spans.log"],
];

export class FileSink {
  private readonly sizes = new Map<string, number>();
  private readonly days = new Map<string, string>();
  private readonly maxBytes: number;
  private readonly retentionDays: number;
  private readonly maxDirMb: number;
  private readonly level: LogLevel;
  private closed = false;
  private readonly listeners = new Set<(event: FileSinkEntry) => void>();

  constructor(private readonly options: FileSinkOptions) {
    this.maxBytes = options.maxFileBytes ?? 20 * 1024 * 1024;
    this.retentionDays = options.retentionDays ?? 7;
    this.maxDirMb = options.maxDirMb ?? 500;
    this.level = options.level ?? "info";
    fs.mkdirSync(options.dir, { recursive: true });
    this.cleanup();
  }

  private fileFor(module: string): string {
    for (const [rx, fn] of MODULE_FILE) {
      const m = rx.exec(module);
      if (m) return fn(m);
    }
    return "main.log";
  }

  private day(): string {
    return new Date().toISOString().slice(0, 10);
  }

  private fullPath(file: string): string {
    return path.join(this.options.dir, file);
  }

  // 打开前检查轮转：跨日 rename，超大小 rename（同日多轮转：备份存在则追加序号）。
  private ensure(file: string): void {
    const full = this.fullPath(file);
    if (!this.sizes.has(file)) {
      this.sizes.set(file, fs.existsSync(full) ? fs.statSync(full).size : 0);
      this.days.set(file, this.day());
      return;
    }
    const today = this.day();
    const prevDay = this.days.get(file);
    const size = this.sizes.get(file) ?? 0;
    if (prevDay === today && size < this.maxBytes) return;
    if (fs.existsSync(full)) {
      let backup = file.replace(/\.log$/, "." + (prevDay ?? today) + ".log");
      let seq = 1;
      while (fs.existsSync(this.fullPath(backup))) {
        backup = file.replace(/\.log$/, "." + (prevDay ?? today) + "-" + seq + ".log");
        seq += 1;
      }
      fs.renameSync(full, this.fullPath(backup));
    }
    this.sizes.set(file, 0);
    this.days.set(file, today);
  }

  write(module: string, obj: Record<string, unknown>): void {
    if (this.closed || !this.accepts(obj.level)) return;
    const file = this.fileFor(module);
    this.ensure(file);
    const formatted = formatForLog(obj);
    const line = JSON.stringify(formatted) + "\n";
    fs.appendFileSync(this.fullPath(file), line);
    this.sizes.set(file, (this.sizes.get(file) ?? 0) + Buffer.byteLength(line));
    if (formatted && typeof formatted === "object" && !Array.isArray(formatted)) {
      const event = { module, file, entry: formatted as Record<string, unknown> };
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // Observability listeners must never break the production write path.
        }
      }
    }
  }

  private accepts(level: unknown): boolean {
    const weights: Record<LogLevel, number> = {
      trace: 10,
      debug: 20,
      info: 30,
      warn: 40,
      error: 50,
      fatal: 60,
    };
    if (level === undefined) return true; // span records may not carry a log severity.
    return typeof level === "string" && level in weights && weights[level as LogLevel] >= weights[this.level];
  }

  span(span: Record<string, unknown>): void {
    this.write("span", span);
  }

  onEntry(listener: (event: FileSinkEntry) => void): () => void {
    if (this.closed) return () => undefined;
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  cleanup(): void {
    const cutoff = Date.now() - this.retentionDays * 86400000;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(this.options.dir, { withFileTypes: true });
    } catch {
      return;
    }
    let total = 0;
    const keep: { name: string; size: number; mtime: number }[] = [];
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".log")) continue;
      const full = this.fullPath(e.name);
      const stat = fs.statSync(full);
      if (stat.mtimeMs < cutoff) {
        try {
          fs.unlinkSync(full);
          continue;
        } catch {
          // 忽略删除失败
        }
      }
      total += stat.size;
      keep.push({ name: e.name, size: stat.size, mtime: stat.mtimeMs });
    }
    if (total > this.maxDirMb * 1024 * 1024) {
      keep.sort((a, b) => a.mtime - b.mtime);
      let sum = total;
      for (const f of keep) {
        if (sum <= this.maxDirMb * 1024 * 1024) break;
        sum -= f.size;
        try {
          fs.unlinkSync(this.fullPath(f.name));
        } catch {
          // 忽略删除失败
        }
      }
    }
  }

  close(): void {
    this.closed = true;
    this.sizes.clear();
    this.listeners.clear();
  }
}
