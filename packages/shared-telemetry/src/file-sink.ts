// 文件 sink：按模块分文件、按日 + 大小轮转、保留清理（日志分册 §7）。
// 同步追加写（appendFileSync）：保证轮转与写入原子、close 后立即可读。
import * as fs from "fs";
import * as path from "path";
import { formatForLog } from "./format";

export interface FileSinkOptions {
  dir: string;
  maxFileBytes?: number;
  retentionDays?: number;
  maxDirMb?: number;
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
  private closed = false;

  constructor(private readonly options: FileSinkOptions) {
    this.maxBytes = options.maxFileBytes ?? 20 * 1024 * 1024;
    this.retentionDays = options.retentionDays ?? 7;
    this.maxDirMb = options.maxDirMb ?? 500;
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
    if (this.closed) return;
    const file = this.fileFor(module);
    this.ensure(file);
    const line = JSON.stringify(formatForLog(obj)) + "\n";
    fs.appendFileSync(this.fullPath(file), line);
    this.sizes.set(file, (this.sizes.get(file) ?? 0) + Buffer.byteLength(line));
  }

  span(span: Record<string, unknown>): void {
    this.write("span", span);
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
  }
}
