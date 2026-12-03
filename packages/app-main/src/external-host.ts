import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  assertJsonSize,
  MAX_IPC_PAYLOAD_BYTES,
  MAX_IPC_RESPONSE_BYTES,
  toIpcError,
  TypedError,
  type IpcError,
} from "@jira/shared-ipc";
import { JsonLineDecoder } from "./bounded-json-lines";
import { RepositoryWriteLocks } from "./repository-write-lock";
import {
  parseExternalGrants,
  type ExternalGrant,
  type ExternalOperationRegistry,
} from "./external-operations";
import type { ExternalAuditActor } from "@jira/core-storage";
import type { ExternalMcpTool } from "./external-mcp";

const MAX_FRAME_BYTES = MAX_IPC_PAYLOAD_BYTES + 8192;
const MAX_REPLY_BYTES = MAX_IPC_RESPONSE_BYTES + 8192;
const MAX_ADMITTED_CALLS = 16;
const MAX_SOCKETS = 32;
const REPLY_FLUSH_TIMEOUT_MS = 5_000;
interface HostDescriptor {
  version: 1;
  instance: string;
  pid: number;
  kind: "desktop" | "headless";
  endpoint: string;
  tokens: { cli: string; mcp: string; desktop?: string };
}
export interface HostGrants {
  cli?: readonly string[];
  mcp?: readonly string[];
  desktop?: readonly string[];
}
interface HostRequest {
  id: string;
  token: string;
  method: "status" | "list" | "call" | "stop";
  grants?: string[];
  name?: string;
  input?: Record<string, unknown>;
}
type HostReply =
  { id: string; ok: true; data: unknown } | { id: string; ok: false; error: IpcError };

function privateDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(directory).isSymbolicLink())
    throw new TypedError("E_PERMISSION", "宿主状态目录不能是符号链接");
  fs.chmodSync(directory, 0o700);
}

function descriptorPath(home: string): string {
  return path.join(home, "runtime-host", "owner.json");
}

function readDescriptor(home: string): HostDescriptor {
  try {
    const file = descriptorPath(home);
    const stat = fs.lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.size > 8192 ||
      (process.platform !== "win32" &&
        ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())))
    ) {
      throw new TypedError("E_AUTH", "宿主连接文件权限或类型无效");
    }
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as HostDescriptor;
    if (
      value.version !== 1 ||
      typeof value.instance !== "string" ||
      !Number.isInteger(value.pid) ||
      value.pid < 1 ||
      !["desktop", "headless"].includes(value.kind) ||
      typeof value.endpoint !== "string" ||
      !value.endpoint ||
      ![value.tokens?.cli, value.tokens?.mcp].every(
        (token) => typeof token === "string" && /^[a-f0-9]{64}$/.test(token),
      ) ||
      (value.tokens?.desktop !== undefined &&
        (typeof value.tokens.desktop !== "string" || !/^[a-f0-9]{64}$/.test(value.tokens.desktop)))
    ) {
      throw new TypedError("E_AUTH", "宿主连接文件无效");
    }
    return value;
  } catch (error) {
    if (error instanceof TypedError) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new TypedError("E_NOT_FOUND", "宿主未运行；请打开 GUI 或运行 jira-agent host start", "host_unavailable");
    throw new TypedError("E_AUTH", "宿主连接文件无效或不可读");
  }
}

function sameToken(a: unknown, b: string | undefined): boolean {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    /^[a-f0-9]{64}$/.test(a) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b))
  );
}

function flushReply(socket: net.Socket, reply: HostReply): Promise<void> {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("close", finish);
      resolve();
    };
    // Bound the entire flush, not just idle time between writes to a slow reader.
    const timer = setTimeout(() => {
      socket.destroy();
      finish();
    }, REPLY_FLUSH_TIMEOUT_MS);
    socket.once("close", finish);
    try {
      socket.end(JSON.stringify(reply) + "\n", finish);
    } catch {
      socket.destroy();
      finish();
    }
  });
}

/** One owner per application home; reuses the repository's transactional PID/token lock. */
export function claimApplicationHost(
  home: string,
  kind: HostDescriptor["kind"],
  grants: HostGrants = {},
) {
  fs.mkdirSync(home, { recursive: true });
  home = fs.realpathSync.native(home);
  const controlRoot = path.join(home, "runtime-host");
  privateDirectory(controlRoot);
  const lockRoot = path.join(controlRoot, "locks");
  privateDirectory(lockRoot);
  const cliGrants = parseExternalGrants(grants.cli);
  const mcpGrants = parseExternalGrants(grants.mcp);
  const desktopGrants = parseExternalGrants(grants.desktop);
  const lock = new RepositoryWriteLocks(lockRoot).tryAcquire(home, `application-host:${kind}`);
  if (!lock)
    throw new TypedError(
      "E_CONFLICT",
      "此工作区已有 GUI 或 headless 宿主；复用现有宿主，或先安全关闭它",
    );
  const instance = randomUUID();
  let socketRoot: string | undefined;
  let endpoint: string;
  try {
    if (process.platform === "win32") endpoint = `\\\\.\\pipe\\workflow-${instance}`;
    else {
      socketRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wf-host-"));
      fs.chmodSync(socketRoot, 0o700);
      endpoint = path.join(socketRoot, "rpc.sock");
    }
  } catch (error) {
    lock.release();
    throw error;
  }
  const descriptor: HostDescriptor = {
    version: 1,
    instance,
    pid: process.pid,
    kind,
    endpoint,
    tokens: {
      cli: randomBytes(32).toString("hex"),
      mcp: randomBytes(32).toString("hex"),
      desktop: randomBytes(32).toString("hex"),
    },
  };
  const sockets = new Set<net.Socket>();
  const flights = new Set<Promise<void>>();
  let admittedCalls = 0;
  let server: net.Server | undefined;
  let closing = false;
  let stopRequested = false;
  let closeFlight: Promise<void> | undefined;
  let released = false;
  const status = () => ({
    version: 1,
    instance,
    pid: process.pid,
    kind,
    home,
    grants: { cli: cliGrants, mcp: mcpGrants, desktop: desktopGrants },
    state: closing ? "closing" : "ready",
  });
  return {
    status,
    async listen(registry: ExternalOperationRegistry, onStop?: () => void): Promise<void> {
      if (server || closing) throw new TypedError("E_TASK_STATE", "宿主已启动或正在关闭");
      server = net.createServer((socket) => {
        if (closing || sockets.size >= MAX_SOCKETS) {
          socket.destroy();
          return;
        }
        sockets.add(socket);
        socket.setTimeout(15_000, () => socket.destroy());
        socket.on("error", () => socket.destroy());
        socket.once("close", () => sockets.delete(socket));
        let received = false;
        const decoder = new JsonLineDecoder(
          MAX_FRAME_BYTES,
          (line) => {
            if (received || closing) {
              socket.destroy();
              return;
            }
            received = true;
            socket.pause();
            const flight = (async () => {
              let requestId = "invalid";
              let shouldStop = false;
              let reply: HostReply;
              try {
                const request = JSON.parse(line) as HostRequest;
                if (
                  !request ||
                  typeof request.id !== "string" ||
                  request.id.length > 128 ||
                  !["status", "list", "call", "stop"].includes(request.method)
                )
                  throw new TypedError("E_VALIDATION", "无效宿主请求");
                requestId = request.id;
                const actor: ExternalAuditActor | undefined = sameToken(
                  request.token,
                  descriptor.tokens.cli,
                )
                  ? "cli"
                  : sameToken(request.token, descriptor.tokens.mcp)
                    ? "mcp"
                    : sameToken(request.token, descriptor.tokens.desktop)
                      ? "desktop"
                      : undefined;
                if (!actor) throw new TypedError("E_AUTH", "宿主认证失败");
                const allowed = { cli: cliGrants, mcp: mcpGrants, desktop: desktopGrants }[actor];
                if (
                  request.grants !== undefined &&
                  (!Array.isArray(request.grants) ||
                    request.grants.some((grant) => typeof grant !== "string"))
                ) {
                  throw new TypedError("E_VALIDATION", "权限列表无效");
                }
                const requested =
                  request.grants === undefined ? allowed : parseExternalGrants(request.grants);
                const effective: ExternalGrant[] = allowed.filter((grant) =>
                  requested.includes(grant),
                );
                let data: unknown;
                socket.setTimeout(0);
                if (request.method === "status") data = status();
                else if (request.method === "list") data = registry.list(effective, actor);
                else if (request.method === "stop") {
                  if (actor !== "cli" || kind !== "headless" || !onStop)
                    throw new TypedError(
                      "E_PERMISSION",
                      "仅 CLI 可以关闭 headless 宿主；GUI 请从应用退出",
                    );
                  data = { requested: true, state: "closing" };
                  shouldStop = true;
                } else {
                  if (
                    typeof request.name !== "string" ||
                    !request.input ||
                    typeof request.input !== "object" ||
                    Array.isArray(request.input)
                  ) {
                    throw new TypedError("E_VALIDATION", "缺少操作名或对象载荷");
                  }
                  if (admittedCalls >= MAX_ADMITTED_CALLS) {
                    throw new TypedError("E_CONFLICT", "宿主已接纳的操作过多，请等待现有操作结束");
                  }
                  admittedCalls++;
                  try {
                    data = await registry.call(request.name, request.input, actor, effective);
                  } finally {
                    admittedCalls--;
                  }
                }
                reply = { id: requestId, ok: true, data };
                assertJsonSize(reply, MAX_REPLY_BYTES, "宿主响应");
              } catch (error) {
                reply = { id: requestId, ok: false, error: toIpcError(error) };
              }
              await flushReply(socket, reply);
              if (shouldStop && !stopRequested) {
                stopRequested = true;
                // The lifecycle callback must run after this flight leaves the drain set.
                setImmediate(() => onStop?.());
              }
            })();
            flights.add(flight);
            void flight.then(
              () => flights.delete(flight),
              () => flights.delete(flight),
            );
          },
          () => socket.destroy(),
        );
        socket.on("data", (chunk) => decoder.push(chunk));
        socket.on("end", () => decoder.end());
      });
      await new Promise<void>((resolve, reject) => {
        server!.once("error", reject);
        server!.listen(endpoint, () => {
          server!.removeListener("error", reject);
          resolve();
        });
      });
      server.on("error", () => {
        /* Existing clients fail closed on transport errors. */
      });
      // A desktop owner keeps serving CLI/MCP work after its last window closes.
      if (process.platform !== "win32") fs.chmodSync(endpoint, 0o600);
      const temporary = path.join(controlRoot, `${instance}.tmp`);
      try {
        fs.writeFileSync(temporary, JSON.stringify(descriptor), { mode: 0o600, flag: "wx" });
        fs.renameSync(temporary, descriptorPath(home));
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    },
    /** Stop admission and drain admitted operations before closing the task runtime. */
    close(): Promise<void> {
      if (closeFlight) return closeFlight;
      closing = true;
      closeFlight = (async () => {
        const closed = new Promise<void>((resolve) => {
          if (!server?.listening) resolve();
          else server.close(() => resolve());
        });
        for (const socket of sockets) {
          if (socket.readableFlowing !== false) socket.destroy();
        }
        await Promise.all([...flights]);
        for (const socket of sockets) socket.destroy();
        await closed;
      })();
      return closeFlight;
    },
    /** Called only after runtime shutdown has settled; never release a live writer early. */
    async release(): Promise<void> {
      if (released) return;
      await this.close();
      try {
        if (readDescriptor(home).instance === instance) fs.unlinkSync(descriptorPath(home));
      } catch (error) {
        if (!(error instanceof TypedError && error.code === "E_NOT_FOUND")) throw error;
      }
      while (!lock.release()) await new Promise((resolve) => setTimeout(resolve, 50));
      released = true;
      if (socketRoot) fs.rmSync(socketRoot, { recursive: true, force: true });
    },
  };
}

export class ExternalHostClient {
  constructor(
    private readonly home: string,
    private readonly source: ExternalAuditActor,
    private readonly grants?: readonly string[],
    private readonly expectedInstance?: string,
  ) {
    if (grants !== undefined) parseExternalGrants(grants);
  }

  list(signal?: AbortSignal): Promise<ExternalMcpTool[]> {
    return this.request("list", {}, signal) as Promise<ExternalMcpTool[]>;
  }
  call(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.request("call", { name, input }, signal);
  }
  status(signal?: AbortSignal): Promise<unknown> {
    return this.request("status", {}, signal);
  }
  stop(): Promise<unknown> {
    return this.request("stop");
  }

  private request(
    method: HostRequest["method"],
    data: Partial<HostRequest> = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted)
      return Promise.reject(
        new TypedError("E_ABORTED", "调用已取消；不代表已接纳的工作流操作被撤销"),
      );
    const descriptor = readDescriptor(this.home);
    if (this.expectedInstance !== undefined && descriptor.instance !== this.expectedInstance) {
      throw new TypedError("E_CONFLICT", "共享宿主已更换；请重新打开 GUI，禁止将操作转发到另一宿主");
    }
    const token = descriptor.tokens[this.source];
    if (!token) {
      throw new TypedError(
        "E_AUTH",
        "此宿主不支持独立 desktop 身份；请安全关闭并升级宿主后重新打开 GUI，CLI/MCP 仍可连接",
      );
    }
    const request: HostRequest = {
      ...data,
      id: randomUUID(),
      token,
      method,
      ...(this.grants === undefined ? {} : { grants: [...this.grants] }),
    };
    assertJsonSize(request, MAX_FRAME_BYTES, "宿主请求");
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ path: descriptor.endpoint });
      let settled = false;
      const finish = (error?: Error, value?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        socket.destroy();
        if (error) reject(error);
        else resolve(value);
      };
      const abort = () =>
        finish(
          new TypedError("E_ABORTED", "等待已取消；已接纳的工作流操作不会因此回滚，请查询任务状态"),
        );
      const timer = setTimeout(
        () =>
          finish(new TypedError("E_TIMEOUT", "宿主响应超时；请先查询任务状态，勿直接重发写操作", "host_unavailable")),
        300_000,
      );
      const decoder = new JsonLineDecoder(
        MAX_REPLY_BYTES,
        (line) => {
          try {
            const reply = JSON.parse(line) as HostReply;
            if (reply.id !== request.id || typeof reply.ok !== "boolean")
              throw new TypedError("E_SERVER", "宿主响应无效");
            if (reply.ok) finish(undefined, reply.data);
            else finish(new TypedError(reply.error.code, reply.error.message, reply.error.detail));
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
          }
        },
        (error) => finish(error),
      );
      socket.once("connect", () => socket.write(JSON.stringify(request) + "\n"));
      socket.on("data", (chunk) => decoder.push(chunk));
      // A complete reply (including a malformed full frame) settles in the data handler.
      // EOF before its LF leaves the result unknown, even when a prefix arrived.
      const disconnected = () => finish(new TypedError(
        "E_SERVER", "宿主连接关闭；写请求结果未知时先核对状态", "host_unavailable",
      ));
      socket.once("end", disconnected);
      socket.once("error", (error: NodeJS.ErrnoException) =>
        finish(
          new TypedError(
            "E_SERVER",
            "无法连接宿主；可能尚未就绪或已退出。写请求结果未知时先核对状态",
            ["ECONNREFUSED", "ECONNRESET", "EPIPE", "ENOENT", "ETIMEDOUT"].includes(error.code ?? "") ? "host_unavailable" : undefined,
          ),
        ),
      );
      socket.once("close", disconnected);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
  }
}

/** Attach only to a ready, authenticated owner; never become another runtime writer. */
export async function attachDesktopHost(home: string) {
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      const descriptor = readDescriptor(home);
      const client = new ExternalHostClient(home, "desktop", undefined, descriptor.instance);
      const signal = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
      const status = await client.status(signal) as ReturnType<ReturnType<typeof claimApplicationHost>["status"]> | null;
      if (!status || status.version !== descriptor.version ||
        status.instance !== descriptor.instance || status.pid !== descriptor.pid ||
        status.kind !== descriptor.kind || status.home !== fs.realpathSync.native(home)) {
        throw new TypedError("E_AUTH", "宿主身份或应用数据目录不匹配，拒绝 GUI 附着");
      }
      if (status.state !== "ready") {
        throw new TypedError("E_TASK_STATE", "共享宿主正在关闭，请等待关闭完成后重新打开 GUI");
      }
      const operations = await client.list(signal);
      return { client, status, operations };
    } catch (error) {
      if (!(error instanceof TypedError) ||
        !["E_NOT_FOUND", "E_SERVER", "E_ABORTED"].includes(error.code)) throw error;
      if (Date.now() >= deadline) {
        throw new TypedError("E_TIMEOUT", "已有宿主持有写锁但尚未就绪；未创建第二宿主，请稍后重新打开 GUI");
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}
