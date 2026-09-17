// aria2 大文件下载管理器：常驻 aria2c --enable-rpc 守护进程 + HTTP JSON-RPC。
// 分片下载（--split / --max-connection-per-server）+ 断点续传（--continue）+ 进度轮询。
// 二进制来自 @naria2/node（跨平台 optionalDependencies），打包时经 asarUnpack 解出可执行。
import { spawn } from "child_process";
import type { ChildProcess } from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as net from "net";
import * as path from "path";
import { TypedError } from "@jira/shared-ipc";

export interface Aria2DownloadRequest {
  url: string;
  /** 直连鉴权头（如 Jira Bearer）；只在主进程内使用，不回传渲染进程。 */
  headers?: Record<string, string>;
  dir: string;
  filename: string;
  /** 进度回调：percent 为 0~100 整数，缺 totalLength 时按 0 处理。 */
  onProgress?: (progress: Aria2Progress) => void;
  /** 轮询间隔（ms），默认 500。 */
  pollIntervalMs?: number;
  signal?: AbortSignal;
  maxBytesPerSecond?: number;
}

export interface Aria2Progress {
  percent: number;
  completedLength: number;
  totalLength: number;
  downloadSpeed: number;
}

export interface Aria2DownloaderOptions {
  /** 覆盖二进制解析（测试注入）。返回 null 表示不可用。 */
  resolveBinary?: () => Promise<string | null>;
  /** 分片连接数（每服务器），默认 5。 */
  connections?: number;
  /** 启动 RPC 就绪的超时（ms），默认 10000。 */
  startupTimeoutMs?: number;
}

interface Aria2Status {
  status: "active" | "waiting" | "paused" | "error" | "complete" | "removed";
  totalLength: string;
  completedLength: string;
  downloadSpeed: string;
  errorCode?: string;
  errorMessage?: string;
}

const DEFAULT_CONNECTIONS = 5;
const DEFAULT_STARTUP_TIMEOUT = 10_000;
const DEFAULT_POLL_INTERVAL = 500;

/**
 * 解析 aria2c 二进制路径：
 * 1) 环境变量 MX_ARIA2C（显式覆盖，测试/自带二进制场景）；
 * 2) @naria2/node 的 getNaria2Binary（动态 import：其 .cjs 入口传递性加载带顶层 await 的 ESM，
 *    CommonJS require 会抛 ERR_REQUIRE_ASYNC_MODULE，故必须走 import()）；
 * 找不到返回 null，让调用方回退到内存下载，不阻断功能。
 */
// tsc 以 module:CommonJS 编译时会把 import() 降级成 require()，而 @naria2/node 的
// .cjs 入口传递性加载带顶层 await 的 ESM，require 会抛 ERR_REQUIRE_ASYNC_MODULE。
// 用 Function 构造真正的运行时 import()，绕过 tsc 的降级，保留原生动态导入语义。
const dynamicImport = new Function("specifier", "return import(specifier)") as (
  specifier: string,
) => Promise<unknown>;

export async function resolveAria2Binary(): Promise<string | null> {
  const override = process.env.MX_ARIA2C?.trim();
  if (override) return fs.existsSync(override) ? ensureExecutable(override) : null;
  try {
    const mod = (await dynamicImport("@naria2/node")) as { getNaria2Binary?: () => string };
    const binary = mod.getNaria2Binary?.();
    if (binary && fs.existsSync(binary)) return ensureExecutable(binary);
  } catch {
    // 依赖缺失或平台二进制未安装：回退。
  }
  return null;
}

/**
 * 确保二进制可执行。@naria2/node 的 postinstall 只做 chmod +x，
 * 但 pnpm 默认拦截构建脚本（需 pnpm approve-builds），所以这里兜底补上执行位，
 * 避免用户没批准脚本时 aria2c 因权限缺失起不来。Windows 无需处理。
 */
function ensureExecutable(binary: string): string {
  if (process.platform === "win32") return binary;
  try {
    const mode = fs.statSync(binary).mode;
    if ((mode & 0o111) === 0) fs.chmodSync(binary, mode | 0o755);
  } catch {
    // 权限设置失败不阻断：调用方会在 spawn 阶段拿到明确错误。
  }
  return binary;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("无法分配 RPC 端口"))));
    });
  });
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 常驻 aria2c 守护进程 + HTTP JSON-RPC 客户端。首次 download() 时懒启动，
 * 进程复用给后续下载。dispose() 关闭守护进程（应用退出时调用）。
 */
export class Aria2Downloader {
  private child: ChildProcess | null = null;
  private endpoint: string | null = null;
  private secret: string | null = null;
  private startup: Promise<void> | null = null;
  private rpcId = 0;

  constructor(private readonly options: Aria2DownloaderOptions = {}) {}

  /** 二进制可用性探测：不可用时调用方应回退到内存下载。 */
  async isAvailable(): Promise<boolean> {
    const resolve = this.options.resolveBinary ?? resolveAria2Binary;
    return (await resolve()) !== null;
  }

  private async ensureDaemon(): Promise<void> {
    if (this.child && this.endpoint) return;
    if (!this.startup) this.startup = this.startDaemon();
    try {
      await this.startup;
    } catch (err) {
      this.startup = null;
      throw err;
    }
  }

  private async startDaemon(): Promise<void> {
    const resolve = this.options.resolveBinary ?? resolveAria2Binary;
    const binary = await resolve();
    if (!binary) throw new TypedError("E_INTERNAL", "aria2c 二进制不可用");
    const port = await freePort();
    const secret = crypto.randomBytes(16).toString("hex");
    const child = spawn(
      binary,
      [
        "--enable-rpc",
        "--rpc-listen-all=false",
        "--rpc-listen-port=" + port,
        "--rpc-secret=" + secret,
        // 分片续传核心参数：多连接分片 + 断点续传。
        "--continue=true",
        "--max-connection-per-server=" + (this.options.connections ?? DEFAULT_CONNECTIONS),
        "--split=" + (this.options.connections ?? DEFAULT_CONNECTIONS),
        "--min-split-size=1M",
        "--auto-file-renaming=false",
        "--allow-overwrite=true",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString();
    });
    this.child = child;
    this.endpoint = "http://127.0.0.1:" + port + "/jsonrpc";
    this.secret = secret;
    // 主进程异常退出时兜底杀掉守护进程，避免遗留孤儿 aria2c。
    const killOnExit = (): void => {
      if (child.pid && !child.killed) child.kill();
    };
    process.once("exit", killOnExit);

    const exited = new Promise<never>((_, reject) => {
      child.once("exit", (code) => {
        this.child = null;
        this.endpoint = null;
        reject(new TypedError("E_INTERNAL", "aria2c 退出（" + code + "）" + stderr.trim()));
      });
      child.once("error", (err) =>
        reject(new TypedError("E_INTERNAL", "aria2c 启动失败：" + err.message)),
      );
    });
    const ready = this.waitForReady();
    await Promise.race([ready, exited]);
  }

  /** 轮询 aria2.getVersion 直到 RPC 就绪或超时。 */
  private async waitForReady(): Promise<void> {
    const deadline = Date.now() + (this.options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT);
    for (;;) {
      try {
        await this.call<{ version: string }>("aria2.getVersion", []);
        return;
      } catch {
        if (Date.now() > deadline) throw new TypedError("E_INTERNAL", "aria2c RPC 启动超时");
        await delay(150);
      }
    }
  }

  private async call<T>(method: string, params: unknown[]): Promise<T> {
    if (!this.endpoint || !this.secret) throw new TypedError("E_INTERNAL", "aria2 RPC 未就绪");
    const id = "mx-" + ++this.rpcId;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: ["token:" + this.secret, ...params],
    });
    const resp = await fetch(this.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    if (!resp.ok) throw new TypedError("E_INTERNAL", "aria2 RPC HTTP " + resp.status);
    const json = (await resp.json()) as { result?: T; error?: { message?: string } };
    if (json.error)
      throw new TypedError("E_INTERNAL", "aria2 RPC 错误：" + (json.error.message ?? ""));
    return json.result as T;
  }

  /**
   * 下载单个文件。分片 + 续传由守护进程参数保证；进度经 onProgress 回调。
   * 成功 resolve 落盘绝对路径；失败/中止抛 TypedError。
   */
  async download(req: Aria2DownloadRequest): Promise<{ path: string }> {
    await this.ensureDaemon();
    const headerLines = Object.entries(req.headers ?? {}).map(([k, v]) => k + ": " + v);
    fs.mkdirSync(req.dir, { recursive: true });
    // aria2.addUri 直接返回 GID 字符串。
    const gid = await this.call<string>("aria2.addUri", [
      [req.url],
      {
        dir: req.dir,
        out: req.filename,
        header: headerLines,
        ...(req.maxBytesPerSecond === undefined
          ? {}
          : { "max-download-limit": String(req.maxBytesPerSecond) }),
      },
    ]);

    const interval = req.pollIntervalMs ?? DEFAULT_POLL_INTERVAL;
    for (;;) {
      if (req.signal?.aborted) {
        await this.call("aria2.remove", [gid]).catch(() => undefined);
        throw new TypedError("E_ABORTED", "下载已取消");
      }
      const status = await this.call<Aria2Status>("aria2.tellStatus", [
        gid,
        ["status", "totalLength", "completedLength", "downloadSpeed", "errorCode", "errorMessage"],
      ]);
      const total = Number(status.totalLength || 0);
      const completed = Number(status.completedLength || 0);
      const percent = total > 0 ? Math.min(100, Math.floor((completed / total) * 100)) : 0;
      req.onProgress?.({
        percent,
        completedLength: completed,
        totalLength: total,
        downloadSpeed: Number(status.downloadSpeed || 0),
      });
      if (status.status === "complete") {
        return { path: path.join(req.dir, req.filename) };
      }
      if (status.status === "error") {
        throw new TypedError(
          "E_SERVER",
          "aria2 下载失败（" + (status.errorCode ?? "?") + "）" + (status.errorMessage ?? ""),
        );
      }
      if (status.status === "removed") throw new TypedError("E_ABORTED", "下载已取消");
      await delay(interval);
    }
  }

  /** 关闭守护进程（应用退出时调用；重复调用安全）。 */
  async dispose(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.endpoint = null;
    this.startup = null;
    if (!child) return;
    await this.call("aria2.shutdown", []).catch(() => undefined);
    if (!child.killed) child.kill();
  }
}
