import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { MAX_IPC_PAYLOAD_BYTES } from "@jira/shared-ipc";
import { currentAuditActor } from "@jira/core-storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachDesktopHost, claimApplicationHost, ExternalHostClient } from "../src/external-host";
import { registerAttachedHostIpcHandlers } from "../src/external-host-client";
import { createSecureIpcMain, createTrustedRendererGuard } from "../src/ipc-security";
import { ExternalOperationRegistry } from "../src/external-operations";

type Owner = ReturnType<typeof claimApplicationHost>;
interface Descriptor {
  version: number;
  instance: string;
  pid: number;
  kind: string;
  endpoint: string;
  tokens: { cli: string; mcp: string; desktop?: string };
}

const homes: string[] = [];
const owners: Owner[] = [];
const sockets = new Set<net.Socket>();
const unblock: Array<() => void> = [];

function bounded<T>(promise: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("external host test timed out")), 3_000);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  unblock.push(resolve);
  return { promise, resolve };
}

function holdNextReply() {
  const originalEnd = net.Socket.prototype.end;
  const held = barrier();
  const state: { socket?: net.Socket } = {};
  let release = () => undefined;
  vi.spyOn(net.Socket.prototype, "end").mockImplementation(function (
    this: net.Socket,
    ...args: unknown[]
  ) {
    if (!state.socket && typeof args[0] === "string" && args[0].includes('"ok":')) {
      state.socket = this;
      let released = false;
      release = () => {
        if (released) return;
        released = true;
        if (!this.destroyed) Reflect.apply(originalEnd, this, args);
      };
      unblock.push(release);
      held.resolve();
      return this;
    }
    return Reflect.apply(originalEnd, this, args) as net.Socket;
  });
  return { held: held.promise, release: () => release(), socket: () => state.socket };
}

function fixture(kind: "headless" | "desktop" = "headless") {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "external-host-test-"));
  homes.push(home);
  const owner = claim(home, kind);
  const registry = new ExternalOperationRegistry();
  const file = path.join(home, "runtime-host", "owner.json");
  const descriptor = () => JSON.parse(fs.readFileSync(file, "utf8")) as Descriptor;
  return { home, owner, registry, file, descriptor };
}

function claim(home: string, kind: "headless" | "desktop") {
  const owner = claimApplicationHost(home, kind, { cli: ["control", "approve"], mcp: [] });
  owners.push(owner);
  return owner;
}

// Resolve only on transport closure, so hostile-frame assertions also prove socket teardown.
function exchange(endpoint: string, frame: string | Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: endpoint });
    sockets.add(socket);
    let response = "";
    const timer = setTimeout(() => {
      reject(new Error("raw host socket did not close"));
      socket.destroy();
    }, 3_000);
    socket.setEncoding("utf8");
    socket.once("connect", () => socket.end(frame));
    socket.on("data", (chunk: string) => {
      response += chunk;
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "ECONNRESET" && error.code !== "EPIPE") reject(error);
    });
    socket.once("close", () => {
      clearTimeout(timer);
      sockets.delete(socket);
      resolve(response);
    });
  });
}

async function request(descriptor: Descriptor, overrides: Record<string, unknown>) {
  return JSON.parse(
    await exchange(
      descriptor.endpoint,
      JSON.stringify({
        id: "test-request",
        method: "status",
        token: descriptor.tokens.cli,
        ...overrides,
      }) + "\n",
    ),
  );
}

afterEach(async () => {
  vi.useRealTimers();
  for (const resolve of unblock.splice(0)) resolve();
  for (const socket of sockets) socket.destroy();
  try {
    for (const owner of owners.splice(0).reverse()) {
      await bounded(owner.close());
      await bounded(owner.release());
    }
  } finally {
    for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  }
});

describe("external host ownership and authentication", () => {
  it.each(["headless", "desktop"] as const)(
    "excludes another owner while %s holds the home",
    async (kind) => {
      const f = fixture(kind);
      for (const contender of ["headless", "desktop"] as const) {
        expect(() => claim(f.home, contender)).toThrowError(
          expect.objectContaining({ code: "E_CONFLICT" }),
        );
      }
      await f.owner.listen(f.registry);
      await expect(bounded(new ExternalHostClient(f.home, "cli").status())).resolves.toMatchObject({
        version: 1,
        instance: f.descriptor().instance,
        pid: process.pid,
        kind,
        home: fs.realpathSync.native(f.home),
        state: "ready",
      });
      await f.owner.close();
      expect(() => claim(f.home, "headless")).toThrowError(
        expect.objectContaining({ code: "E_CONFLICT" }),
      );
      await f.owner.release();
      expect(fs.existsSync(f.file)).toBe(false);
      const successor = claim(f.home, "headless");
      await successor.listen(new ExternalOperationRegistry());
      expect(f.descriptor().instance).not.toBe(f.owner.status().instance);
    },
  );

  it("publishes private connection metadata with distinct authenticated source tokens", async () => {
    const f = fixture();
    await f.owner.listen(f.registry);
    const descriptor = f.descriptor();
    expect(descriptor.tokens.cli).toMatch(/^[a-f0-9]{64}$/);
    expect(descriptor.tokens.mcp).toMatch(/^[a-f0-9]{64}$/);
    expect(descriptor.tokens.cli).not.toBe(descriptor.tokens.mcp);
    expect(descriptor.tokens.desktop).toMatch(/^[a-f0-9]{64}$/);
    expect(new Set(Object.values(descriptor.tokens)).size).toBe(3);
    if (process.platform !== "win32") {
      expect(fs.statSync(f.file).mode & 0o777).toBe(0o600);
      for (const directory of [
        path.dirname(f.file),
        path.join(f.home, "runtime-host", "locks"),
        path.dirname(descriptor.endpoint),
      ]) {
        expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
      }
      expect(fs.statSync(descriptor.endpoint).mode & 0o777).toBe(0o600);
    }
    for (const token of [undefined, "not-a-token", "0".repeat(64)]) {
      expect(
        await request(descriptor, { token, source: "cli", grants: ["control", "approve"] }),
      ).toMatchObject({ ok: false, error: { code: "E_AUTH" } });
    }
    for (const token of Object.values(descriptor.tokens)) {
      expect(await request(descriptor, { token })).toMatchObject({
        ok: true,
        data: { state: "ready" },
      });
    }
  });

  it("keeps legacy CLI/MCP descriptors usable but explicitly refuses GUI attachment", async () => {
    const f = fixture();
    await f.owner.listen(f.registry);
    const descriptor = f.descriptor();
    delete descriptor.tokens.desktop;
    fs.writeFileSync(f.file, JSON.stringify(descriptor));
    for (const actor of ["cli", "mcp"] as const) {
      await expect(new ExternalHostClient(f.home, actor).status()).resolves.toMatchObject({ state: "ready" });
    }
    await expect(attachDesktopHost(f.home)).rejects.toMatchObject({ code: "E_AUTH", message: expect.stringContaining("desktop") });
    expect(() => claim(f.home, "desktop")).toThrowError(expect.objectContaining({ code: "E_CONFLICT" }));
  });

  it("waits for an owner still publishing its endpoint without creating a second writer", async () => {
    const f = fixture();
    const pending = attachDesktopHost(f.home);
    await f.owner.listen(f.registry);
    const attached = await bounded(pending);
    expect(attached.status.instance).toBe(f.descriptor().instance);
    expect(() => claim(f.home, "desktop")).toThrowError(expect.objectContaining({ code: "E_CONFLICT" }));
  });

  it("times out a held but unready owner without reclaiming its lock", async () => {
    const f = fixture();
    vi.useFakeTimers();
    const result = attachDesktopHost(f.home).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(result).resolves.toMatchObject({ code: "E_TIMEOUT" });
    expect(fs.existsSync(f.file)).toBe(false);
    expect(() => claim(f.home, "desktop")).toThrowError(expect.objectContaining({ code: "E_CONFLICT" }));
  });

  it("classifies EOF halfway through a reply as a disconnect, not an accepted command or malformed full frame", async () => {
    const f = fixture();
    await f.owner.listen(f.registry);
    const client = new ExternalHostClient(f.home, "cli");
    const originalEnd = net.Socket.prototype.end;
    const frames = ['{"id":', 'not-json\n'];
    vi.spyOn(net.Socket.prototype, "end").mockImplementation(function (this: net.Socket, ...args: unknown[]) {
      if (frames.length && typeof args[0] === "string" && args[0].includes('"ok":'))
        args[0] = frames.shift();
      return Reflect.apply(originalEnd, this, args) as net.Socket;
    });
    await expect(client.status()).rejects.toMatchObject({ code: "E_SERVER", detail: "host_unavailable" });
    await expect(client.status()).rejects.toBeInstanceOf(SyntaxError);
    await expect(client.status()).resolves.toMatchObject({ state: "ready" });
  });

  it("marks only a missing owner descriptor as transient, not an invalid private descriptor", async () => {
    const f = fixture();
    await f.owner.listen(f.registry);
    const client = new ExternalHostClient(f.home,"cli");
    const original = fs.readFileSync(f.file);
    try {
      fs.unlinkSync(f.file);
      expect(()=>client.status()).toThrowError(expect.objectContaining({code:"E_NOT_FOUND",detail:"host_unavailable"}));
      fs.writeFileSync(f.file,"{",{mode:0o600});
      expect(()=>client.status()).toThrowError(expect.objectContaining({code:"E_AUTH"}));
    } finally { fs.writeFileSync(f.file,original,{mode:0o600}); }
  });

  it("pins a GUI attachment to the authenticated instance rather than silently changing owners", async () => {
    const f = fixture();
    f.registry.handle("task.list", () => []);
    await f.owner.listen(f.registry);
    const attached = await attachDesktopHost(f.home);
    const original = f.descriptor();
    try {
      fs.writeFileSync(f.file, JSON.stringify({ ...original, instance: randomUUID() }));
      expect(() => attached.client.call("task.list", {})).toThrowError(expect.objectContaining({ code: "E_CONFLICT" }));
    } finally {
      fs.writeFileSync(f.file, JSON.stringify(original));
    }
  });

  it.skipIf(process.platform === "win32")(
    "rejects non-private or symlinked connection files",
    async () => {
      const f = fixture();
      await f.owner.listen(f.registry);
      const client = new ExternalHostClient(f.home, "cli");
      const contents = fs.readFileSync(f.file, "utf8");
      try {
        fs.chmodSync(f.file, 0o644);
        expect(() => client.status()).toThrowError(expect.objectContaining({ code: "E_AUTH" }));
        fs.chmodSync(f.file, 0o600);
        const target = path.join(f.home, "descriptor-copy.json");
        fs.writeFileSync(target, contents, { mode: 0o600 });
        fs.unlinkSync(f.file);
        fs.symlinkSync(target, f.file);
        expect(() => client.list()).toThrowError(expect.objectContaining({ code: "E_AUTH" }));
      } finally {
        fs.rmSync(f.file, { force: true });
        fs.writeFileSync(f.file, contents, { mode: 0o600 });
      }
      await expect(bounded(client.status())).resolves.toMatchObject({ state: "ready" });
    },
  );

  it("does not delete a replacement descriptor or a newer owner's metadata", async () => {
    const f = fixture();
    await f.owner.listen(f.registry);
    await f.owner.close();
    const replacement = { ...f.descriptor(), instance: randomUUID() };
    fs.writeFileSync(f.file, JSON.stringify(replacement));
    await f.owner.release();
    expect(f.descriptor()).toEqual(replacement);
    const successor = claim(f.home, "desktop");
    await successor.listen(new ExternalOperationRegistry());
    const current = fs.readFileSync(f.file, "utf8");
    await f.owner.release();
    expect(fs.readFileSync(f.file, "utf8")).toBe(current);
    await expect(bounded(new ExternalHostClient(f.home, "cli").status())).resolves.toMatchObject({
      kind: "desktop",
    });
  });
});

describe("external host source grants and framing", () => {
  it("attributes desktop calls independently and cannot borrow or elevate CLI/MCP grants", async () => {
    const f = fixture();
    await f.owner.release();
    const owner = claimApplicationHost(f.home, "headless", { desktop: ["control", "configure"] });
    owners.push(owner);
    const run = vi.fn(() => ({ id: "skill-run-1", actor: currentAuditActor() }));
    f.registry.handle("applicationSkill.runTool", run);
    f.registry.handle("applicationSkill.listRuns", () => []);
    await owner.listen(f.registry);
    const input = { skillId: "builtin/offline-report", toolName: "build-report", commandId: "command-1", input: { title: "Report" } };
    const attached = await attachDesktopHost(f.home);
    await expect(attached.client.call("applicationSkill.runTool", input)).resolves.toEqual({ id: "skill-run-1", actor: "desktop" });
    for (const actor of ["cli", "mcp"] as const) {
      await expect(new ExternalHostClient(f.home, actor, ["control", "configure"]).call("applicationSkill.runTool", input))
        .rejects.toMatchObject({ code: "E_PERMISSION" });
      await expect(new ExternalHostClient(f.home, actor).call("applicationSkill.listRuns", {})).resolves.toEqual([]);
    }
    await expect(new ExternalHostClient(f.home, "desktop", []).call("applicationSkill.runTool", input))
      .rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("proxies catalog operations only behind trusted renderer and complete IPC envelopes", async () => {
    const f = fixture();
    const run = vi.fn(() => ({ id: "skill-run-1" }));
    f.registry.handle("applicationSkill.listRuns", run);
    const preview = vi.fn(() => ({ markdown: "# APP-1 report" }));
    f.registry.handle("report.preview", preview);
    f.registry.handle("applicationSkill.cancelRun", run);
    f.registry.handle("internal.secret", run);
    await f.owner.listen(f.registry);
    const attached = await attachDesktopHost(f.home);
    const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
    const port = createSecureIpcMain({ handle: (channel, listener) => { handlers.set(channel, listener); } }, {
      isTrustedSender: createTrustedRendererGuard({ trustedWebContentsIds: () => new Set([7]) }),
    });
    registerAttachedHostIpcHandlers(port, attached, new Set());
    const call = handlers.get("applicationSkill.listRuns")!;
    const event = { sender: { id: 7 }, senderFrame: { url: "file:///app/index.html", parent: null } };
    const envelope = { kind: "req", channel: "applicationSkill.listRuns", requestId: "req-1", payload: {}, meta: { ts: Date.now(), traceId: "trace-1" } };
    await expect(call(event, envelope)).resolves.toMatchObject({ kind: "res", requestId: "req-1", data: { id: "skill-run-1" }, meta: { traceId: "trace-1" } });
    await expect(call(undefined, envelope)).resolves.toMatchObject({ kind: "err", error: { code: "E_PERMISSION" } });
    await expect(call({ ...event, senderFrame: { url: "https://evil.example", parent: null } }, envelope)).resolves.toMatchObject({ kind: "err", error: { code: "E_PERMISSION" } });
    await expect(call(event, {})).resolves.toMatchObject({ kind: "err", error: { code: "E_VALIDATION" } });
    await expect(call(event, { ...envelope, channel: "task.create" })).resolves.toMatchObject({ kind: "err", error: { code: "E_VALIDATION" } });
    await expect(handlers.get("applicationSkill.cancelRun")!(event, { ...envelope, channel: "applicationSkill.cancelRun", payload: { id: "skill-run-1" } }))
      .resolves.toMatchObject({ kind: "err", error: { code: "E_PERMISSION" } });
    const request = { ...envelope, channel: "report.preview", payload: { taskId: "task-1" } };
    await expect(handlers.get("report.preview")!(event, request)).resolves.toMatchObject({
      kind: "res", data: { markdown: "# APP-1 report" },
    });
    await expect(handlers.get("report.preview")!(event, { ...request, payload: { taskId: "task-1", path: "/extra" } }))
      .resolves.toMatchObject({ kind: "err", error: { code: "E_VALIDATION" } });
    await expect(handlers.get("report.preview")!(undefined, request))
      .resolves.toMatchObject({ kind: "err", error: { code: "E_PERMISSION" } });
    expect(preview).toHaveBeenCalledTimes(1);
    expect(handlers.has("internal.secret")).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps CLI and MCP grants independent and intersects requested authority", async () => {
    const f = fixture();
    const create = vi.fn(() => ({ taskId: "task-1" }));
    const approve = vi.fn(() => ({ approved: true }));
    f.registry.handle("task.list", () => []);
    f.registry.handle("task.create", create);
    f.registry.handle("task.approve", approve);
    await f.owner.listen(f.registry);
    const cli = new ExternalHostClient(f.home, "cli");
    const mcp = new ExternalHostClient(f.home, "mcp", ["control", "approve", "automatic"]);
    expect((await bounded(cli.list())).map((tool) => tool.name)).toEqual([
      "task.list",
      "task.create",
      "task.approve",
    ]);
    expect((await bounded(mcp.list())).map((tool) => tool.name)).toEqual(["task.list"]);
    expect(
      (await bounded(new ExternalHostClient(f.home, "cli", []).list())).map((tool) => tool.name),
    ).toEqual(["task.list"]);
    await expect(bounded(cli.call("task.create", { key: "TEST-1" }))).resolves.toEqual({
      taskId: "task-1",
    });
    await expect(bounded(mcp.call("task.create", { key: "TEST-1" }))).rejects.toMatchObject({
      code: "E_PERMISSION",
    });
    await expect(
      bounded(new ExternalHostClient(f.home, "cli", []).call("task.create", { key: "TEST-1" })),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    const approval = { taskId: "task-1", approvalId: "approval-1", decision: "approve" };
    await expect(bounded(cli.call("task.approve", approval))).resolves.toEqual({ approved: true });
    expect(
      await request(f.descriptor(), {
        token: f.descriptor().tokens.mcp,
        method: "call",
        name: "task.approve",
        input: approval,
        source: "cli",
        actor: "human",
        grants: ["approve"],
      }),
    ).toMatchObject({ ok: false, error: { code: "E_PERMISSION" } });
    expect(create).toHaveBeenCalledTimes(1);
    expect(approve).toHaveBeenCalledTimes(1);
  });

  it("fails closed for raw-only handlers, unregistered catalog entries, and unknown grants", async () => {
    const f = fixture();
    const hidden = vi.fn(() => "private");
    f.registry.handle("internal.secret", hidden);
    await f.owner.listen(f.registry);
    const client = new ExternalHostClient(f.home, "cli");
    await expect(bounded(client.list())).resolves.toEqual([]);
    for (const name of ["internal.secret", "task.get", "external.list", "model.call"]) {
      await expect(bounded(client.call(name, {}))).rejects.toMatchObject({
        code: "E_CHANNEL_UNKNOWN",
      });
    }
    expect(hidden).not.toHaveBeenCalled();
    for (const grants of [["model"], ["admin"], "control", [1]]) {
      expect(await request(f.descriptor(), { grants })).toMatchObject({
        ok: false,
        error: { code: "E_VALIDATION" },
      });
    }
    expect(() => new ExternalHostClient(f.home, "mcp", ["model"])).toThrowError(
      expect.objectContaining({ code: "E_VALIDATION" }),
    );
    expect(await request(f.descriptor(), { method: "internal.secret" })).toMatchObject({
      ok: false,
      error: { code: "E_VALIDATION" },
    });
  });

  it.each(["json", "utf8", "incomplete", "oversized"])(
    "closes a malformed %s frame without dispatching",
    async (kind) => {
      const f = fixture();
      const handler = vi.fn(() => []);
      f.registry.handle("task.list", handler);
      await f.owner.listen(f.registry);
      const frames: Record<string, string | Buffer> = {
        json: "{broken-json}\n",
        utf8: Buffer.from([0xff, 0x0a]),
        incomplete: '{"id":"unfinished"',
        oversized: Buffer.alloc(MAX_IPC_PAYLOAD_BYTES + 8193, 0x78),
      };
      const response = await exchange(f.descriptor().endpoint, frames[kind]);
      if (response) expect(JSON.parse(response)).toMatchObject({ ok: false });
      expect(handler).not.toHaveBeenCalled();
      await expect(
        bounded(new ExternalHostClient(f.home, "cli").call("task.list", {})),
      ).resolves.toEqual([]);
    },
  );
});

describe("external host drain and stop lifecycle", () => {
  it("bounds admitted calls across repeated cancellations and preserves lifecycle access", async () => {
    const f = fixture();
    const finishWrites = barrier();
    const onStop = vi.fn();
    let active = 0;
    let maximum = 0;
    let committed = 0;
    const handler = vi.fn(async () => {
      active++;
      maximum = Math.max(maximum, active);
      try {
        await finishWrites.promise;
        committed++;
        return { taskId: `task-${committed}` };
      } finally {
        active--;
      }
    });
    f.registry.handle("task.create", handler);
    await f.owner.listen(f.registry, onStop);
    const client = new ExternalHostClient(f.home, "cli");
    for (let index = 0; index < 16; index++) {
      const controller = new AbortController();
      const result = client.call("task.create", { key: `TEST-${index}` }, controller.signal).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(index + 1));
      controller.abort();
      await expect(bounded(result)).resolves.toMatchObject({ error: { code: "E_ABORTED" } });
    }
    for (let index = 0; index < 8; index++) {
      await expect(
        bounded(client.call("task.create", { key: `EXCESS-${index}` })),
      ).rejects.toMatchObject({ code: "E_CONFLICT" });
    }
    expect(active).toBe(16);
    expect(maximum).toBe(16);
    expect(committed).toBe(0);
    await expect(bounded(client.status())).resolves.toMatchObject({ state: "ready" });
    await expect(bounded(client.list())).resolves.toEqual([
      expect.objectContaining({ name: "task.create" }),
    ]);
    await expect(bounded(client.stop())).resolves.toMatchObject({ requested: true });
    await vi.waitFor(() => expect(onStop).toHaveBeenCalledOnce());
    expect(active).toBe(16);
    finishWrites.resolve();
    await vi.waitFor(() => expect(committed).toBe(16));
    await expect(bounded(client.call("task.create", { key: "AFTER-SETTLEMENT" }))).resolves.toEqual(
      { taskId: "task-17" },
    );
    expect(maximum).toBe(16);
    expect(active).toBe(0);
    await bounded(f.owner.close());
    await bounded(f.owner.release());
  });

  it("leaves socket capacity for status, list and stop with 16 connected calls", async () => {
    const f = fixture();
    const finishWrites = barrier();
    const handler = vi.fn(async () => {
      await finishWrites.promise;
      return { committed: true };
    });
    const onStop = vi.fn();
    f.registry.handle("task.create", handler);
    await f.owner.listen(f.registry, onStop);
    const client = new ExternalHostClient(f.home, "cli");
    const results = Array.from({ length: 16 }, (_, index) =>
      client.call("task.create", { key: `TEST-${index}` }).then(
        (value) => ({ value }),
        (error) => ({ error }),
      ),
    );
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(16));
    await expect(bounded(client.status())).resolves.toMatchObject({ state: "ready" });
    await expect(bounded(client.list())).resolves.toHaveLength(1);
    await expect(bounded(client.call("task.create", { key: "EXCESS" }))).rejects.toMatchObject({
      code: "E_CONFLICT",
    });
    await expect(bounded(client.stop())).resolves.toMatchObject({ requested: true });
    await vi.waitFor(() => expect(onStop).toHaveBeenCalledOnce());
    finishWrites.resolve();
    await expect(bounded(Promise.all(results))).resolves.toEqual(
      Array.from({ length: 16 }, () => ({ value: { committed: true } })),
    );
  });

  it("keeps reply flushing inside the shutdown drain until the write callback", async () => {
    const f = fixture();
    await f.owner.listen(f.registry);
    const reply = holdNextReply();
    const result = new ExternalHostClient(f.home, "cli").status().then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await bounded(reply.held);
    let closed = false;
    const closing = f.owner.close().then(() => {
      closed = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);
    expect(reply.socket()?.destroyed).toBe(false);
    reply.release();
    await expect(bounded(result)).resolves.toMatchObject({ value: { state: "ready" } });
    await bounded(closing);
    expect(closed).toBe(true);
  });

  it("flushes the stop reply before invoking the lifecycle callback", async () => {
    const f = fixture();
    let closing: Promise<void> | undefined;
    const onStop = vi.fn(() => {
      closing = f.owner.close();
    });
    await f.owner.listen(f.registry, onStop);
    const reply = holdNextReply();
    const result = new ExternalHostClient(f.home, "cli").stop().then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await bounded(reply.held);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(onStop).not.toHaveBeenCalled();
    reply.release();
    await expect(bounded(result)).resolves.toMatchObject({ value: { requested: true } });
    await vi.waitFor(() => expect(onStop).toHaveBeenCalledOnce());
    await bounded(closing!);
  });

  it("settles a pending reply flush when its client disconnects", async () => {
    const f = fixture();
    f.registry.handle("task.list", () => []);
    await f.owner.listen(f.registry);
    const reply = holdNextReply();
    const controller = new AbortController();
    const result = new ExternalHostClient(f.home, "cli")
      .call("task.list", {}, controller.signal)
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    await bounded(reply.held);
    controller.abort();
    await expect(bounded(result)).resolves.toMatchObject({ error: { code: "E_ABORTED" } });
    await bounded(f.owner.close());
    expect(reply.socket()?.destroyed).toBe(true);
  });

  it("bounds an unwritable reply flush to five seconds", async () => {
    const f = fixture();
    await f.owner.listen(f.registry);
    const reply = holdNextReply();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const result = new ExternalHostClient(f.home, "cli").status().then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    await reply.held;
    let closed = false;
    const closing = f.owner.close().then(() => {
      closed = true;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(closed).toBe(false);
    expect(reply.socket()?.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    vi.useRealTimers();
    await bounded(closing);
    expect(reply.socket()?.destroyed).toBe(true);
    await expect(bounded(result)).resolves.toMatchObject({ error: { code: "E_SERVER" } });
  });

  it("drains an admitted write after caller cancellation and retains ownership until runtime settlement", async () => {
    const f = fixture();
    const admitted = barrier();
    const finishWrite = barrier();
    const runtimeSettled = barrier();
    let committed = false;
    f.registry.handle("task.create", async () => {
      admitted.resolve();
      await finishWrite.promise;
      committed = true;
      return { taskId: "task-1" };
    });
    await f.owner.listen(f.registry);
    const controller = new AbortController();
    const result = new ExternalHostClient(f.home, "cli")
      .call("task.create", { key: "TEST-1" }, controller.signal)
      .then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
    await bounded(admitted.promise);
    controller.abort();
    await expect(bounded(result)).resolves.toMatchObject({ error: { code: "E_ABORTED" } });
    let drained = false;
    const closing = f.owner.close().then(() => {
      drained = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(drained).toBe(false);
    expect(committed).toBe(false);
    expect(() => claim(f.home, "desktop")).toThrowError(
      expect.objectContaining({ code: "E_CONFLICT" }),
    );
    finishWrite.resolve();
    await bounded(closing);
    expect(committed).toBe(true);
    expect(f.owner.status().state).toBe("closing");
    expect(fs.existsSync(f.file)).toBe(true);
    expect(() => claim(f.home, "desktop")).toThrowError(
      expect.objectContaining({ code: "E_CONFLICT" }),
    );
    runtimeSettled.resolve();
    await runtimeSettled.promise;
    await f.owner.release();
    expect(fs.existsSync(f.file)).toBe(false);
    claim(f.home, "desktop");
  });

  it("does not admit a call whose signal was already aborted", async () => {
    const f = fixture();
    const handler = vi.fn(() => []);
    f.registry.handle("task.list", handler);
    await f.owner.listen(f.registry);
    const controller = new AbortController();
    controller.abort();
    await expect(
      new ExternalHostClient(f.home, "cli").call("task.list", {}, controller.signal),
    ).rejects.toMatchObject({ code: "E_ABORTED" });
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "headless", source: "cli", allowed: true },
    { kind: "headless", source: "mcp", allowed: false },
    { kind: "headless", source: "desktop", allowed: false },
    { kind: "desktop", source: "cli", allowed: false },
    { kind: "desktop", source: "mcp", allowed: false },
    { kind: "desktop", source: "desktop", allowed: false },
  ] as const)("restricts stop for $source on $kind", async ({ kind, source, allowed }) => {
    const f = fixture(kind);
    const stopped = barrier();
    const onStop = vi.fn(stopped.resolve);
    await f.owner.listen(f.registry, onStop);
    const client = new ExternalHostClient(f.home, source);
    if (allowed) {
      await expect(bounded(client.stop())).resolves.toMatchObject({
        requested: true,
        state: "closing",
      });
      await bounded(stopped.promise);
      await bounded(client.stop());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(onStop).toHaveBeenCalledTimes(1);
    } else {
      await expect(bounded(client.stop())).rejects.toMatchObject({ code: "E_PERMISSION" });
      expect(onStop).not.toHaveBeenCalled();
    }
  });

  it("rejects stop when no lifecycle callback is installed", async () => {
    const f = fixture();
    await f.owner.listen(f.registry);
    await expect(bounded(new ExternalHostClient(f.home, "cli").stop())).rejects.toMatchObject({
      code: "E_PERMISSION",
    });
  });
});
