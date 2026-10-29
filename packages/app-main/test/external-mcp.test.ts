import { PassThrough, Writable } from "node:stream";
import { setImmediate as immediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApplicationSkillRunDto, ImportedApplicationSkillDto } from "@jira/shared-ipc";
import { ExternalOperationRegistry, type ExternalGrant } from "../src/external-operations";
import {
  serveExternalMcp,
  type ExternalMcpGateway,
  type ExternalMcpTool,
} from "../src/external-mcp";

interface Response {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    protocolVersion?: string;
    tools?: ExternalMcpTool[];
    content?: Array<{ type: string; text: string }>;
    structuredContent?: unknown;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

const tool: ExternalMcpTool = {
  name: "echo",
  description: "Echo input",
  inputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    additionalProperties: false,
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function gateway() {
  return {
    list: vi.fn(async () => [tool]),
    call: vi.fn<ExternalMcpGateway["call"]>(async (_name, args) => args),
  };
}

const sessions: Array<{ input: PassThrough; output: Writable; done: Promise<void> }> = [];

function session(
  host: ExternalMcpGateway = gateway(),
  options: { blocked?: boolean; maxFrameBytes?: number } = {},
) {
  const input = new PassThrough();
  const frames: Buffer[] = [];
  const messages: Response[] = [];
  const callbacks: Array<(error?: Error | null) => void> = [];
  const output = new Writable({
    highWaterMark: options.blocked ? 1 : 16_384,
    write(chunk: Buffer, _encoding, callback) {
      frames.push(Buffer.from(chunk));
      messages.push(JSON.parse(chunk.toString("utf8")) as Response);
      if (options.blocked) callbacks.push(callback);
      else callback();
    },
  });
  const done = serveExternalMcp(host, { input, output, maxFrameBytes: options.maxFrameBytes });
  void done.catch(() => undefined);
  sessions.push({ input, output, done });
  return {
    input,
    output,
    done,
    frames,
    messages,
    callbacks,
    write: (message: unknown) => {
      input.write(`${JSON.stringify(message)}\n`);
    },
    response: (id: string | number | null) =>
      vi.waitFor(
        () => {
          const response = messages.find((message) => message.id === id);
          expect(response).toBeDefined();
          return response!;
        },
        { interval: 1, timeout: 2000 },
      ),
  };
}

type Session = ReturnType<typeof session>;

function request(target: Session, method: string, id: string | number, params?: unknown): void {
  target.write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
}

function notify(target: Session, method: string, params?: unknown): void {
  target.write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
}

async function initialize(target: Session, version = "2025-11-25"): Promise<Response> {
  request(target, "initialize", "init", {
    protocolVersion: version,
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  const response = await target.response("init");
  notify(target, "notifications/initialized");
  await immediate();
  return response;
}

afterEach(async () => {
  for (const target of sessions) target.input.destroy();
  await Promise.allSettled(sessions.map((target) => target.done));
  for (const target of sessions.splice(0)) target.output.destroy();
  await immediate();
  vi.restoreAllMocks();
});

describe("application Skill MCP operations", () => {
  const run: ApplicationSkillRunDto = {
    id: "run-1",
    commandId: "caller-command",
    skillId: "skill-1",
    kind: "invoke",
    status: "queued",
    createdAt: "2026-10-29T00:00:00.000Z",
    updatedAt: "2026-10-29T00:00:00.000Z",
  };
  const imported: ImportedApplicationSkillDto = {
    skillId: "skill-1",
    rootId: "managed",
    name: "package",
    files: 4,
    scripts: 1,
    tools: 1,
    warnings: [],
  };
  const operations: Array<[string, Record<string, unknown>, unknown]> = [
    ["applicationSkill.list", {}, { skills: [{ id: "skill-1" }] }],
    [
      "applicationSkill.saveProvider",
      {
        id: "sdk-profile",
        name: "SDK",
        runtime: "claude-agent-sdk",
        enabled: true,
        apiKey: "fixture-secret-only-in-request",
      },
      { id: "sdk-profile", name: "SDK", runtime: "claude-agent-sdk", enabled: true },
    ],
    [
      "applicationSkill.listProviders",
      {},
      {
        defaultId: "sdk-profile",
        providers: [{ id: "sdk-profile", name: "SDK", runtime: "codex-sdk", enabled: true }],
      },
    ],
    ["applicationSkill.import", { path: "/skills/package", name: "package" }, imported],
    [
      "applicationSkill.invoke",
      {
        skillId: "skill-1",
        input: { value: 3 },
        commandId: "caller-command",
        profileId: "sdk-profile",
      },
      run,
    ],
    [
      "applicationSkill.runTool",
      {
        skillId: "skill-1",
        toolName: "convert",
        input: null,
        commandId: "caller-command",
      },
      { ...run, kind: "tool", toolName: "convert" },
    ],
    ["applicationSkill.listRuns", {}, { runs: [run] }],
    ["applicationSkill.getRun", { id: "run-1" }, run],
    [
      "applicationSkill.runEvents",
      { id: "run-1", afterSequence: 0 },
      {
        events: [{ sequence: 1, at: run.createdAt, type: "queued" }],
      },
    ],
    ["applicationSkill.cancelRun", { id: "run-1" }, { ...run, status: "cancelled" }],
  ];

  function skillHost(grants: ExternalGrant[]) {
    const registry = new ExternalOperationRegistry();
    const handlers = new Map(operations.map(([name, , result]) => [name, vi.fn(() => result)]));
    for (const [name, handler] of handlers) registry.handle(name, handler);
    const grantTrust = vi.fn(() => ({ granted: true }));
    registry.handle("applicationSkill.grantTrust", grantTrust);
    const host: ExternalMcpGateway = {
      list: async () => registry.list(grants),
      call: async (name, payload) => registry.call(name, payload, "mcp", grants),
    };
    return { registry, host, handlers, grantTrust };
  }

  it("publishes the shared strict catalog and forwards all Skill inputs and result DTOs", async () => {
    const { registry, host, handlers } = skillHost(["read", "control", "configure"]);
    const target = session(host);
    await initialize(target);
    request(target, "tools/list", "catalog");
    expect((await target.response("catalog")).result?.tools).toEqual(
      registry.list(["read", "control", "configure"]),
    );
    for (const [index, [name, payload, result]] of operations.entries()) {
      request(target, "tools/call", index, { name, arguments: payload });
      expect((await target.response(index)).result).toEqual({
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      });
      expect(handlers.get(name)).toHaveBeenCalledExactlyOnceWith(undefined, payload);
    }
  });

  it.each(["invoke", "runTool"])(
    "preserves %s idempotency identity across independent MCP requests",
    async (action) => {
      const { host, handlers } = skillHost(["control"]);
      const target = session(host);
      await initialize(target);
      const payload = {
        skillId: "skill-1",
        input: { commandId: "nested", grants: ["configure"], toolName: "injected" },
        commandId: "caller-command",
        ...(action === "runTool" ? { toolName: "convert" } : { profileId: "sdk-profile" }),
      };
      for (const id of [1, 2]) {
        request(target, "tools/call", id, {
          name: `applicationSkill.${action}`,
          arguments: payload,
        });
        expect((await target.response(id)).result?.isError).toBeUndefined();
      }
      expect(handlers.get(`applicationSkill.${action}`)?.mock.calls).toEqual([
        [undefined, payload],
        [undefined, payload],
      ]);
    },
  );

  it("rejects profileId on runTool without invoking the handler", async () => {
    const { host, handlers } = skillHost(["control"]);
    const target = session(host);
    await initialize(target);
    request(target, "tools/call", 1, {
      name: "applicationSkill.runTool",
      arguments: {
        skillId: "s",
        toolName: "convert",
        input: {},
        commandId: "c",
        profileId: "sdk-profile",
      },
    });
    expect(await target.response(1)).toMatchObject({
      result: {
        isError: true,
        content: [{ type: "text", text: expect.stringContaining("additional properties") }],
      },
    });
    expect(handlers.get("applicationSkill.runTool")).not.toHaveBeenCalled();
  });

  it.each(["read", "control", "configure"] as const)(
    "filters the Skill catalog and calls for the independent %s grant",
    async (grant) => {
      const { host, registry, handlers, grantTrust } = skillHost([grant]);
      const target = session(host);
      await initialize(target);
      request(target, "tools/list", "catalog");
      const tools = (await target.response("catalog")).result?.tools;
      expect(tools).toEqual(registry.list([grant]));
      for (const [index, [name, payload]] of operations.entries()) {
        if (tools?.some((tool) => tool.name === name)) continue;
        request(target, "tools/call", index, { name, arguments: payload });
        expect(await target.response(index)).toMatchObject({
          error: { code: -32602, message: "Unknown tool" },
        });
        expect(handlers.get(name)).not.toHaveBeenCalled();
      }
      if (grant !== "configure") {
        request(target, "tools/call", "trust", {
          name: "applicationSkill.grantTrust",
          arguments: { grants: ["configure"] },
        });
        expect(await target.response("trust")).toMatchObject({ error: { code: -32602 } });
        expect(grantTrust).not.toHaveBeenCalled();
      }
    },
  );

  it("rechecks host grants after tools/list and preserves the execution permission denial", async () => {
    const grants: ExternalGrant[] = ["control"];
    const { host, handlers } = skillHost(grants);
    const target = session(host);
    await initialize(target);
    request(target, "tools/list", "catalog");
    await target.response("catalog");
    grants.splice(0);
    request(target, "tools/call", 1, {
      name: "applicationSkill.invoke",
      arguments: { skillId: "s", commandId: "c", input: { grants: ["control"] } },
    });
    expect(await target.response(1)).toMatchObject({
      result: {
        isError: true,
        content: [{ type: "text", text: expect.stringContaining("control") }],
      },
    });
    expect(handlers.get("applicationSkill.invoke")).not.toHaveBeenCalled();
  });

  it.each(operations)(
    "rejects unknown fields in %s arguments at the common host boundary",
    async (name, payload) => {
      const { host, handlers } = skillHost(["read", "control", "configure"]);
      const target = session(host);
      await initialize(target);
      request(target, "tools/call", 1, { name, arguments: { ...payload, grants: ["configure"] } });
      expect(await target.response(1)).toMatchObject({
        result: {
          isError: true,
          content: [{ type: "text", text: expect.stringContaining("additional properties") }],
        },
      });
      expect(handlers.get(name)).not.toHaveBeenCalled();
    },
  );
});

describe("standalone external MCP", () => {
  it.each(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"])(
    "negotiates %s and exposes only the supplied catalog",
    async (version) => {
      const host = gateway();
      const target = session(host);
      expect(await initialize(target, version)).toMatchObject({
        result: {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: { name: "workflow" },
        },
      });
      request(target, "tools/list", 1);
      expect(await target.response(1)).toMatchObject({ result: { tools: [tool] } });
      request(target, "tools/call", 2, { name: "echo", arguments: { text: "hello" } });
      expect(await target.response(2)).toMatchObject({
        result: { content: [{ type: "text", text: '{"text":"hello"}' }] },
      });
      expect((await target.response(2)).result?.structuredContent).toEqual(
        version === "2024-11-05" ? undefined : { text: "hello" },
      );
      expect(host.list).toHaveBeenCalledTimes(1);
      expect(host.call).toHaveBeenCalledWith("echo", { text: "hello" }, expect.any(AbortSignal));
      expect(
        target.frames.every(
          (frame) => frame.at(-1) === 10 && frame.subarray(0, -1).indexOf(10) === -1,
        ),
      ).toBe(true);
    },
  );

  it("offers the newest supported protocol when the requested version is unknown", async () => {
    const target = session();
    expect(await initialize(target, "2099-01-01")).toMatchObject({
      result: { protocolVersion: "2025-11-25" },
    });
  });

  it("requires initialization and the initialized notification before tool operations", async () => {
    const host = gateway();
    const target = session(host);
    notify(target, "notifications/initialized");
    request(target, "tools/list", 1);
    expect(await target.response(1)).toMatchObject({ error: { code: -32002 } });
    request(target, "initialize", 2, {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    await target.response(2);
    request(target, "tools/call", 3, { name: "echo" });
    expect(await target.response(3)).toMatchObject({ error: { code: -32002 } });
    expect(host.list).not.toHaveBeenCalled();
    notify(target, "notifications/initialized");
    request(target, "tools/list", 4);
    expect(await target.response(4)).toMatchObject({ result: { tools: [tool] } });
    request(target, "initialize", 5, {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(await target.response(5)).toMatchObject({ error: { code: -32600 } });
  });

  it("allows pings during initialization and does not answer notifications", async () => {
    const host = gateway();
    const target = session(host);
    notify(target, "tools/call", { name: "echo" });
    notify(target, "unknown/notification");
    notify(target, "notifications/cancelled", { requestId: "absent" });
    request(target, "ping", 1);
    expect(await target.response(1)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(target.messages).toHaveLength(1);
    expect(host.list).not.toHaveBeenCalled();
    expect(host.call).not.toHaveBeenCalled();
  });

  it("reports malformed initialize params and permits a subsequent valid initialization", async () => {
    const target = session();
    request(target, "initialize", 1, { protocolVersion: 123 });
    expect(await target.response(1)).toMatchObject({ error: { code: -32602 } });
    expect(await initialize(target)).toHaveProperty("result.protocolVersion", "2025-11-25");
  });

  it("decodes requests with Chinese bytes split inside a UTF-8 sequence", async () => {
    const host = gateway();
    const target = session(host);
    await initialize(target);
    const bytes = Buffer.from(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: "\u4f60\u597d" } } })}\n`,
    );
    for (const byte of bytes) target.input.write(Buffer.from([byte]));
    expect(await target.response(1)).toMatchObject({
      result: { structuredContent: { text: "\u4f60\u597d" } },
    });
    expect(host.call).toHaveBeenCalledWith(
      "echo",
      { text: "\u4f60\u597d" },
      expect.any(AbortSignal),
    );
  });

  it("returns RPC errors for parse errors, bad envelopes, batches, invalid IDs, and bad params", async () => {
    const target = session();
    target.input.write("not json\n");
    expect(await target.response(null)).toMatchObject({ error: { code: -32700 } });
    const invalid = [
      null,
      [],
      [{ jsonrpc: "2.0", method: "ping", id: 1 }],
      { jsonrpc: "1.0", method: "ping", id: 2 },
      { jsonrpc: "2.0", method: "ping", id: null },
      { jsonrpc: "2.0", method: "ping", id: true },
      { jsonrpc: "2.0", method: "ping", id: 1.5 },
      { jsonrpc: "2.0", method: "ping", id: 3, params: [] },
      { jsonrpc: "2.0", result: {}, id: 4 },
    ];
    for (const message of invalid) {
      const before = target.messages.length;
      target.write(message);
      await vi.waitFor(() => expect(target.messages.length).toBe(before + 1), { interval: 1 });
      expect(target.messages.at(-1)).toMatchObject({ error: { code: -32600 } });
    }
  });

  it("rejects unknown methods, unknown tools, non-object arguments, and unsupported cursors", async () => {
    const host = gateway();
    const target = session(host);
    await initialize(target);
    request(target, "unknown", 1);
    expect(await target.response(1)).toMatchObject({ error: { code: -32601 } });
    request(target, "tools/call", 2, { name: "task.abort", arguments: {} });
    expect(await target.response(2)).toMatchObject({ error: { code: -32602 } });
    for (const [index, args] of [null, [], "bad", 42].entries()) {
      request(target, "tools/call", index + 3, { name: "echo", arguments: args });
      expect(await target.response(index + 3)).toMatchObject({ error: { code: -32602 } });
    }
    request(target, "tools/list", 7, { cursor: "unrecognized" });
    expect(await target.response(7)).toMatchObject({ error: { code: -32602 } });
    expect(host.call).not.toHaveBeenCalled();
  });

  it("defaults omitted arguments to an object and leaves operation schema checks to the gateway", async () => {
    const host = gateway();
    const target = session(host);
    await initialize(target);
    request(target, "tools/call", 1, { name: "echo" });
    await target.response(1);
    request(target, "tools/call", 2, { name: "echo", arguments: { enforcedUpstream: true } });
    await target.response(2);
    expect(host.call.mock.calls.map((call) => call[1])).toEqual([{}, { enforcedUpstream: true }]);
  });

  it("returns gateway call failures as tool error results, not RPC errors", async () => {
    const host = gateway();
    host.call
      .mockRejectedValueOnce(new Error("permission denied"))
      .mockRejectedValueOnce("failure");
    const target = session(host);
    await initialize(target);
    for (const id of [1, 2]) {
      request(target, "tools/call", id, { name: "echo", arguments: {} });
      expect(await target.response(id)).toEqual({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [
            { type: "text", text: id === 1 ? "permission denied" : "Tool execution failed" },
          ],
        },
      });
    }
  });

  it("handles synchronous gateway throws and catalog failures without unhandled rejections", async () => {
    const host = gateway();
    host.list.mockRejectedValueOnce(new Error("list unavailable"));
    host.call.mockImplementation(() => {
      throw new Error("call failed synchronously");
    });
    const target = session(host);
    await initialize(target);
    request(target, "tools/list", 1);
    expect(await target.response(1)).toMatchObject({ error: { code: -32603 } });
    request(target, "tools/call", 2, { name: "echo" });
    expect(await target.response(2)).toMatchObject({
      result: { isError: true, content: [{ text: "call failed synchronously" }] },
    });
    expect(host.list).toHaveBeenCalledTimes(2);
  });

  it.each(["text", 7, false, null, [1, 2]])(
    "wraps primitive or array result %j as text without invalid structuredContent",
    async (value) => {
      const host = gateway();
      host.call.mockResolvedValue(value);
      const target = session(host);
      await initialize(target);
      request(target, "tools/call", 1, { name: "echo" });
      expect(await target.response(1)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [
            { type: "text", text: typeof value === "string" ? value : JSON.stringify(value) },
          ],
        },
      });
    },
  );

  it("aborts only the request wait and suppresses a cancelled gateway response", async () => {
    const work = deferred<unknown>();
    const host = gateway();
    host.call.mockReturnValue(work.promise);
    const target = session(host);
    await initialize(target);
    request(target, "tools/call", "call", { name: "echo", arguments: { text: "write" } });
    await vi.waitFor(() => expect(host.call).toHaveBeenCalledTimes(1), { interval: 1 });
    const signal = host.call.mock.calls[0][2]!;
    notify(target, "notifications/cancelled", { requestId: "call", reason: "stop waiting" });
    expect(signal.aborted).toBe(true);
    work.resolve({ completedWrite: true });
    request(target, "ping", 1);
    await target.response(1);
    expect(target.messages.some((message) => message.id === "call")).toBe(false);
    expect(host.call.mock.calls.map((call) => call[0])).toEqual(["echo"]);
  });

  it("cancels a request waiting for catalog discovery without dispatching the tool", async () => {
    const discovery = deferred<ExternalMcpTool[]>();
    const host = gateway();
    host.list.mockReturnValue(discovery.promise);
    const target = session(host);
    await initialize(target);
    request(target, "tools/call", 1, { name: "echo" });
    await vi.waitFor(() => expect(host.list).toHaveBeenCalledOnce(), { interval: 1 });
    notify(target, "notifications/cancelled", { requestId: 1 });
    discovery.resolve([tool]);
    request(target, "ping", 2);
    await target.response(2);
    expect(host.call).not.toHaveBeenCalled();
    expect(target.messages.some((message) => message.id === 1)).toBe(false);
  });

  it("does not cancel initialize and distinguishes numeric IDs from string IDs", async () => {
    const target = session();
    request(target, "initialize", "init", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    notify(target, "notifications/cancelled", { requestId: "init" });
    expect(await target.response("init")).toHaveProperty("result.protocolVersion");
    notify(target, "notifications/initialized");
    request(target, "ping", 1);
    request(target, "ping", "1");
    expect(await target.response(1)).toHaveProperty("result");
    expect(await target.response("1")).toHaveProperty("result");
  });

  it("rejects duplicate in-flight and already-completed IDs without dispatching twice", async () => {
    const work = deferred<unknown>();
    const host = gateway();
    host.call.mockReturnValue(work.promise);
    const target = session(host);
    await initialize(target);
    request(target, "tools/call", 1, { name: "echo" });
    await vi.waitFor(() => expect(host.call).toHaveBeenCalledOnce(), { interval: 1 });
    request(target, "tools/call", 1, { name: "echo" });
    expect(await target.response(null)).toMatchObject({ error: { code: -32600 } });
    work.resolve("done");
    await target.response(1);
    request(target, "tools/call", 1, { name: "echo" });
    await vi.waitFor(
      () => expect(target.messages.filter((message) => message.id === null)).toHaveLength(2),
      { interval: 1 },
    );
    expect(target.messages.filter((message) => message.id === 1)).toHaveLength(1);
    expect(host.call).toHaveBeenCalledOnce();
  });

  it("limits simultaneous requests to 16 while still accepting cancellation notifications", async () => {
    const host = gateway();
    host.call.mockReturnValue(new Promise(() => undefined));
    const target = session(host);
    await initialize(target);
    for (let id = 0; id < 17; id++) request(target, "tools/call", id, { name: "echo" });
    expect(await target.response(16)).toMatchObject({ error: { code: -32000 } });
    await vi.waitFor(() => expect(host.call).toHaveBeenCalledTimes(16), { interval: 1 });
    notify(target, "notifications/cancelled", { requestId: 0 });
    expect(host.call.mock.calls[0][2]?.aborted).toBe(true);
  });

  it("does not let cancelled non-cooperative calls bypass the gateway concurrency limit", async () => {
    const host = gateway();
    host.call.mockReturnValue(new Promise(() => undefined));
    const target = session(host);
    await initialize(target);
    for (let id = 0; id < 16; id++) {
      request(target, "tools/call", id, { name: "echo" });
      await vi.waitFor(() => expect(host.call).toHaveBeenCalledTimes(id + 1), { interval: 1 });
      notify(target, "notifications/cancelled", { requestId: id });
    }
    request(target, "tools/call", 16, { name: "echo" });
    expect(await target.response(16)).toMatchObject({ error: { code: -32000 } });
    expect(host.call).toHaveBeenCalledTimes(16);
    request(target, "ping", "still-responsive");
    await target.response("still-responsive");
  });

  it("honors output backpressure and writes queued frames in order", async () => {
    const target = session(undefined, { blocked: true });
    for (let id = 0; id < 3; id++) request(target, "ping", id);
    await target.response(0);
    await immediate();
    expect(target.messages.map((message) => message.id)).toEqual([0]);
    expect(target.output.writableLength).toBe(target.frames[0].length);
    target.callbacks.shift()!();
    await target.response(1);
    expect(target.messages.map((message) => message.id)).toEqual([0, 1]);
    target.callbacks.shift()!();
    await target.response(2);
    expect(target.messages.map((message) => message.id)).toEqual([0, 1, 2]);
    target.callbacks.shift()!();
  });

  it("suppresses a cancelled response queued behind a blocked output", async () => {
    const target = session(undefined, { blocked: true });
    request(target, "ping", 1);
    await target.response(1);
    request(target, "ping", 2);
    await immediate();
    notify(target, "notifications/cancelled", { requestId: 2 });
    target.callbacks.shift()!();
    await immediate();
    request(target, "ping", 3);
    await target.response(3);
    expect(target.messages.map((message) => message.id)).toEqual([1, 3]);
    target.callbacks.shift()!();
  });

  it("fails closed under a malformed-frame flood without buffering unlimited output", async () => {
    const target = session(undefined, { blocked: true, maxFrameBytes: 512 });
    target.input.write("invalid\n".repeat(10_000));
    await target.done;
    expect(target.frames).toHaveLength(1);
    expect(target.output.writableLength).toBeLessThanOrEqual(513);
    expect(target.input.listenerCount("data")).toBe(0);
  });

  it("bounds a valid-request flood even when every response is small", async () => {
    const target = session(undefined, { blocked: true });
    target.input.write(
      Array.from(
        { length: 1000 },
        (_, id) => `${JSON.stringify({ jsonrpc: "2.0", method: "ping", id })}\n`,
      ).join(""),
    );
    await target.done;
    expect(target.frames).toHaveLength(1);
    expect(target.output.writableLength).toBeLessThanOrEqual(1024 * 1024 + 1);
  });

  it("bounds the total bytes retained for string request ID replay detection", async () => {
    const target = session(undefined, { maxFrameBytes: 512 });
    for (let index = 0; index < 5; index++) {
      const id = `${index}${"x".repeat(399)}`;
      request(target, "ping", id);
      await target.response(id);
    }
    request(target, "ping", `5${"x".repeat(399)}`);
    await target.done;
    expect(target.frames).toHaveLength(5);
  });

  it("handles a gateway rejection after cancellation without sending a tool error", async () => {
    const work = deferred<unknown>();
    const host = gateway();
    host.call.mockReturnValue(work.promise);
    const target = session(host);
    await initialize(target);
    request(target, "tools/call", 1, { name: "echo" });
    await vi.waitFor(() => expect(host.call).toHaveBeenCalledOnce(), { interval: 1 });
    notify(target, "notifications/cancelled", { requestId: 1 });
    work.reject(new Error("late failure"));
    await immediate();
    expect(target.messages.map((message) => message.id)).toEqual(["init"]);
  });

  it("rejects oversized frames before their newline and rejects invalid UTF-8", async () => {
    const oversized = session(undefined, { maxFrameBytes: 512 });
    oversized.input.write(Buffer.alloc(513, 120));
    await oversized.done;
    expect(oversized.messages).toEqual([
      expect.objectContaining({ error: expect.objectContaining({ code: -32700 }) }),
    ]);
    const malformed = session();
    malformed.input.write(Buffer.from([0x80, 10]));
    await malformed.done;
    expect(malformed.messages[0]).toMatchObject({
      error: { code: -32700, message: "JSON line contains invalid UTF-8" },
    });
  });

  it("bounds outbound results and reports serialization failures as RPC errors", async () => {
    const host = gateway();
    host.call.mockResolvedValueOnce("x".repeat(2048));
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    host.call.mockResolvedValueOnce(cyclic);
    const target = session(host, { maxFrameBytes: 512 });
    await initialize(target);
    for (const id of [1, 2]) {
      request(target, "tools/call", id, { name: "echo" });
      expect(await target.response(id)).toMatchObject({ error: { code: -32603 } });
    }
    expect(target.frames.every((frame) => frame.length <= 513)).toBe(true);
  });

  it("returns on EOF without waiting for a gateway and suppresses late results", async () => {
    const work = deferred<unknown>();
    const host = gateway();
    host.call.mockReturnValue(work.promise);
    const target = session(host);
    await initialize(target);
    request(target, "tools/call", 1, { name: "echo" });
    await vi.waitFor(() => expect(host.call).toHaveBeenCalledOnce(), { interval: 1 });
    target.input.end();
    await target.done;
    expect(host.call.mock.calls[0][2]?.aborted).toBe(true);
    work.resolve("too late");
    await immediate();
    expect(target.messages.map((message) => message.id)).toEqual(["init"]);
  });

  it("returns on EOF with a blocked output and reports an incomplete final frame", async () => {
    const blocked = session(undefined, { blocked: true });
    request(blocked, "ping", 1);
    await blocked.response(1);
    request(blocked, "ping", 2);
    blocked.input.end();
    await blocked.done;
    expect(blocked.frames).toHaveLength(1);
    const partial = session();
    partial.input.end('{"jsonrpc":');
    await partial.done;
    expect(partial.messages[0]).toMatchObject({
      error: { code: -32700, message: "Incomplete JSON line at end of input" },
    });
  });

  it("handles caller close, output close, input errors, and write callback errors", async () => {
    const closed = session();
    closed.input.destroy();
    await expect(closed.done).resolves.toBeUndefined();
    const outputClosed = session();
    outputClosed.output.destroy();
    await expect(outputClosed.done).resolves.toBeUndefined();
    const failedInput = session();
    failedInput.input.destroy(new Error("read failed"));
    await expect(failedInput.done).rejects.toThrow("read failed");
    const failedWrite = session(undefined, { blocked: true });
    request(failedWrite, "ping", 1);
    await failedWrite.response(1);
    failedWrite.callbacks.shift()!(new Error("write failed"));
    await expect(failedWrite.done).rejects.toThrow("write failed");
    await immediate();
  });

  it("returns for already-closed streams and rejects invalid frame limits", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    input.destroy();
    await expect(serveExternalMcp(gateway(), { input, output })).resolves.toBeUndefined();
    await expect(serveExternalMcp(gateway(), { input, output, maxFrameBytes: 0 })).rejects.toThrow(
      RangeError,
    );
    output.destroy();
  });
});
