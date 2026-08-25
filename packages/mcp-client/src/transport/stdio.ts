// stdio 传输（MCP 分册 §4.2）：spawn 数组化（不走 shell）、stdout 行协议、stderr 转 debug 日志。
import { spawn, type ChildProcess } from "node:child_process";
import * as readline from "node:readline";
import { createLogger, redactText } from "@mx/shared-telemetry";
import type { JsonRpcMessage } from "../types";
import type { Transport } from "./transport";

const log = createLogger("mcp.transport.stdio");

export interface StdioOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export class StdioTransport implements Transport {
  private child: ChildProcess | null = null;
  private readonly messageCbs = new Set<(msg: JsonRpcMessage) => void>();
  private readonly closeCbs = new Set<(err?: Error) => void>();
  private exited = false;
  private lastStderrLine = "";

  constructor(private readonly options: StdioOptions) {}

  async start(): Promise<void> {
    this.exited = false;
    this.lastStderrLine = "";
    this.child = spawn(this.options.command, this.options.args ?? [], {
      env: { ...process.env, ...this.options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.on("error", (err) => this.notifyClose(err));
    this.child.on("exit", (code, signal) => {
      this.exited = true;
      const detail = this.lastStderrLine ? ": " + this.lastStderrLine : "";
      this.notifyClose(
        new Error("stdio 子进程退出 code=" + String(code) + " signal=" + String(signal) + detail),
      );
    });
    const rl = readline.createInterface({ input: this.child.stdout! });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line) as JsonRpcMessage;
        for (const cb of this.messageCbs) cb(msg);
      } catch (err) {
        log.warn({ err }, "stdio 非 JSON 行，忽略");
      }
    });
    rl.on("close", () => {
      if (!this.exited) {
        const detail = this.lastStderrLine ? ": " + this.lastStderrLine : "";
        this.notifyClose(new Error("stdio stdout 关闭" + detail));
      }
    });
    const rlErr = readline.createInterface({ input: this.child.stderr! });
    rlErr.on("line", (line) => {
      this.lastStderrLine = redactText(line).slice(0, 300);
      log.debug({ server: "stdio" }, this.lastStderrLine);
    });
    // 就绪判定：子进程成功 spawn 即视为传输就绪（握手在 initialize 阶段）。
    await new Promise<void>((resolve, reject) => {
      this.child!.once("spawn", () => resolve());
      this.child!.once("error", (err) => reject(err));
    });
  }

  send(msg: JsonRpcMessage): void {
    if (!this.child || this.exited) throw new Error("stdio 传输未就绪");
    this.child.stdin!.write(JSON.stringify(msg) + "\n");
  }

  onMessage(cb: (msg: JsonRpcMessage) => void): void {
    this.messageCbs.add(cb);
  }

  onClose(cb: (err?: Error) => void): void {
    this.closeCbs.add(cb);
  }

  private notifyClose(err?: Error): void {
    for (const cb of this.closeCbs) cb(err);
  }

  async close(): Promise<void> {
    if (this.child && !this.exited) this.child.kill();
    this.child = null;
  }
}
