// stdio transport: shell-free spawn, bounded newline-delimited JSON-RPC and orderly shutdown.
import { spawn, type ChildProcess } from "node:child_process";
import { createLogger, redactText } from "@jira/shared-telemetry";
import type { JsonRpcMessage } from "../types";
import type { Transport } from "./transport";

const log = createLogger("mcp.transport.stdio");
const DEFAULT_MAX_STDOUT_LINE_BYTES = 1_048_576;
const DEFAULT_MAX_STDERR_LINE_BYTES = 16_384;
const DEFAULT_TERMINATE_TIMEOUT_MS = 1_000;
const DEFAULT_KILL_TIMEOUT_MS = 1_000;
const PLATFORM_ENV_KEYS = ["PATH", "HOME", "TMP", "TEMP", "TMPDIR", "LANG", "SystemRoot"] as const;

export interface StdioOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  maxStdoutLineBytes?: number;
  maxStderrLineBytes?: number;
  terminateTimeoutMs?: number;
  killTimeoutMs?: number;
}

class BoundedLineParser {
  private chunks: Buffer[] = [];
  private lineBytes = 0;
  private discarding = false;

  constructor(
    private readonly maxLineBytes: number,
    private readonly onLine: (line: Buffer) => void,
    private readonly onOverflow: () => void,
  ) {}

  feed(chunk: Buffer): void {
    let start = 0;
    for (let index = 0; index < chunk.length; index += 1) {
      if (chunk[index] !== 0x0a) continue;
      this.append(chunk.subarray(start, index));
      if (!this.discarding) this.emitLine();
      this.resetLine();
      start = index + 1;
    }
    this.append(chunk.subarray(start));
  }

  end(): void {
    if (!this.discarding && this.lineBytes > 0) this.emitLine();
    this.resetLine();
  }

  private append(part: Buffer): void {
    if (part.length === 0 || this.discarding) return;
    if (this.lineBytes + part.length > this.maxLineBytes) {
      this.discarding = true;
      this.chunks = [];
      this.lineBytes = 0;
      this.onOverflow();
      return;
    }
    this.chunks.push(part);
    this.lineBytes += part.length;
  }

  private emitLine(): void {
    const combined =
      this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.lineBytes);
    const line = combined.at(-1) === 0x0d ? combined.subarray(0, -1) : combined;
    this.onLine(line);
  }

  private resetLine(): void {
    this.chunks = [];
    this.lineBytes = 0;
    this.discarding = false;
  }
}

function minimalChildEnv(explicit: Record<string, string> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const entries = Object.entries(process.env);
  for (const key of PLATFORM_ENV_KEYS) {
    const value =
      process.env[key] ?? entries.find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1];
    if (value !== undefined) env[key] = value;
  }
  return { ...env, ...explicit };
}

function childHasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (childHasExited(child)) return true;
  return new Promise<boolean>((resolve) => {
    const finish = (exited: boolean): void => {
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      resolve(exited);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(childHasExited(child)), Math.max(0, timeoutMs));
    child.once("exit", onExit);
  });
}

export class StdioTransport implements Transport {
  private child: ChildProcess | null = null;
  private readonly messageCbs = new Set<(msg: JsonRpcMessage) => void>();
  private readonly closeCbs = new Set<(err?: Error) => void>();
  private exited = false;
  private closed = false;
  private closeNotified = false;
  private closePromise: Promise<void> | undefined;
  private lastStderrLine = "";

  constructor(private readonly options: StdioOptions) {}

  async start(): Promise<void> {
    if (this.closed) throw new Error("stdio 传输已关闭");
    this.exited = false;
    this.lastStderrLine = "";
    const child = spawn(this.options.command, this.options.args ?? [], {
      env: minimalChildEnv(this.options.env),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.on("error", (err) => this.failTransport(err));
    child.stdin?.on("error", (err) => this.failTransport(err));
    child.on("exit", (code, signal) => {
      this.exited = true;
      if (this.closed) return;
      const detail = this.lastStderrLine ? ": " + this.lastStderrLine : "";
      this.notifyClose(
        new Error("stdio 子进程退出 code=" + String(code) + " signal=" + String(signal) + detail),
      );
    });

    const stdoutParser = new BoundedLineParser(
      this.options.maxStdoutLineBytes ?? DEFAULT_MAX_STDOUT_LINE_BYTES,
      (line) => this.handleStdoutLine(line),
      () => this.failProtocol(new Error("stdio stdout 行超过大小限制")),
    );
    child.stdout!.on("data", (chunk: Buffer) => stdoutParser.feed(chunk));
    child.stdout!.on("end", () => stdoutParser.end());
    child.stdout!.on("close", () => {
      if (!this.exited && !this.closed) {
        const detail = this.lastStderrLine ? ": " + this.lastStderrLine : "";
        this.failTransport(new Error("stdio stdout 关闭" + detail));
      }
    });

    const stderrParser = new BoundedLineParser(
      this.options.maxStderrLineBytes ?? DEFAULT_MAX_STDERR_LINE_BYTES,
      (line) => this.handleStderrLine(line),
      () => {
        this.lastStderrLine = "stderr line exceeded size limit";
        log.debug({ server: "stdio" }, this.lastStderrLine);
      },
    );
    child.stderr!.on("data", (chunk: Buffer) => stderrParser.feed(chunk));
    child.stderr!.on("end", () => stderrParser.end());

    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
  }

  async send(msg: JsonRpcMessage): Promise<void> {
    const child = this.child;
    const stdin = child?.stdin;
    if (this.closed || !child || this.exited || !stdin || stdin.destroyed || !stdin.writable) {
      throw new Error("stdio 传输未就绪或已关闭");
    }
    try {
      await new Promise<void>((resolve, reject) => {
        stdin.write(JSON.stringify(msg) + "\n", (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error("stdio 写入失败: " + detail);
    }
  }

  onMessage(cb: (msg: JsonRpcMessage) => void): void {
    this.messageCbs.add(cb);
  }

  onClose(cb: (err?: Error) => void): void {
    this.closeCbs.add(cb);
  }

  private handleStdoutLine(bytes: Buffer): void {
    if (bytes.length === 0 || this.closed) return;
    let line: string;
    try {
      line = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      this.failProtocol(new Error("stdio stdout 包含无效 UTF-8"));
      return;
    }
    try {
      const msg = JSON.parse(line) as JsonRpcMessage;
      for (const cb of this.messageCbs) cb(msg);
    } catch {
      this.failProtocol(new Error("stdio stdout 包含无效 JSON-RPC"));
    }
  }

  private handleStderrLine(bytes: Buffer): void {
    if (bytes.length === 0) return;
    const line = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    this.lastStderrLine = redactText(line).slice(0, 300);
    log.debug({ server: "stdio" }, this.lastStderrLine);
  }

  private failProtocol(error: Error): void {
    if (this.closed) return;
    this.notifyClose(error);
    void this.close();
  }

  private failTransport(error: Error): void {
    if (this.closed) return;
    this.exited = childHasExited(this.child!);
    this.notifyClose(error);
  }

  private notifyClose(err?: Error): void {
    if (this.closed || this.closeNotified) return;
    this.closeNotified = true;
    for (const cb of this.closeCbs) cb(err);
  }

  close(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.closeInternal();
    return this.closePromise;
  }

  private async closeInternal(): Promise<void> {
    this.closed = true;
    const child = this.child;
    this.child = null;
    if (!child || childHasExited(child)) {
      this.exited = true;
      return;
    }
    child.stdin?.destroy();
    child.kill("SIGTERM");
    if (await waitForExit(child, this.options.terminateTimeoutMs ?? DEFAULT_TERMINATE_TIMEOUT_MS)) {
      this.exited = true;
      return;
    }
    child.kill("SIGKILL");
    if (!(await waitForExit(child, this.options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS))) {
      throw new Error("stdio 子进程在 SIGKILL 后仍未退出");
    }
    this.exited = true;
  }
}
