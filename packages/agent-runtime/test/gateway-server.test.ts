import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as net from "node:net";
import * as readline from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WorkflowGatewayHostPort,
  WorkflowGatewayServer,
  type WorkflowGatewayRequestIdentity,
} from "../src";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

class ChildMcpClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: JsonRpcResponse) => void; reject: (error: Error) => void }
  >();
  readonly child: ChildProcessWithoutNullStreams;
  readonly stderr: string[] = [];

  constructor(command: string, args: string[], env: Record<string, string>) {
    this.child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    readline.createInterface({ input: this.child.stdout }).on("line", (line) => {
      const message = JSON.parse(line) as JsonRpcResponse;
      if (typeof message.id !== "number") return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      pending.resolve(message);
    });
    readline.createInterface({ input: this.child.stderr }).on("line", (line) => {
      this.stderr.push(line);
    });
    this.child.once("error", (error) => this.rejectAll(error));
    this.child.once("exit", (code, signal) => {
      if (this.pending.size > 0) {
        this.rejectAll(
          new Error(
            `gateway child exited code=${String(code)} signal=${String(signal)} stderr=${this.stderr.join(" | ")}`,
          ),
        );
      }
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  close(): void {
    this.child.stdin.end();
    this.child.kill();
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}

const servers: WorkflowGatewayServer[] = [];
const children: ChildMcpClient[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) child.close();
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

function sourceRoute() {
  return {
    name: "source.read",
    kind: "source" as const,
    description: "Read a source file through a host-owned boundary",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  };
}

async function start(
  hostPort: WorkflowGatewayHostPort,
  allowedTools: string[],
  options: { timeoutMs?: number; maxMessageBytes?: number } = {},
) {
  const server = new WorkflowGatewayServer({
    identity: { gatewayId: "workflow", taskId: "task-11", runId: "run-11" },
    hostPort,
    allowedTools,
    ...options,
  });
  servers.push(server);
  const gateway = await server.start();
  const child = new ChildMcpClient(gateway.command, gateway.args, gateway.env ?? {});
  children.push(child);
  return { server, gateway, child };
}

describe("WorkflowGatewayHostPort", () => {
  it("registers only named Jira, Skill, Python and Source routes and rejects duplicates", () => {
    const port = new WorkflowGatewayHostPort();
    port.register(sourceRoute(), () => "ok");
    port.register(
      {
        name: "jira.getIssue",
        kind: "jira",
        description: "Read an issue",
        inputSchema: { type: "object" },
        capabilities: ["read", "network"],
      },
      () => "issue",
    );
    port.register(
      {
        name: "skill.load",
        kind: "skill",
        description: "Load a trusted skill snapshot",
        inputSchema: { type: "object" },
      },
      () => "skill",
    );
    port.register(
      {
        name: "python.run",
        kind: "python",
        description: "Run a host-approved Python entrypoint",
        inputSchema: { type: "object" },
        capabilities: ["read", "command"],
      },
      () => "python",
    );

    expect(() => port.register(sourceRoute(), () => "duplicate")).toThrow(
      "E_GATEWAY_DUPLICATE_ROUTE",
    );
    expect(() =>
      port.register(
        {
          name: "shell.exec",
          kind: "python",
          description: "invalid namespace",
          inputSchema: {},
        },
        () => undefined,
      ),
    ).toThrow("E_GATEWAY_INVALID_ROUTE_NAME");
  });

  it.each([
    ["read", [], []],
    ["workspace-write", ["G1"], ["G3"]],
    ["workspace-write", ["G2"], ["VERIFY"]],
    ["command", ["G2"], ["G3"]],
    ["command", ["VERIFY"], ["G1"]],
    ["network", ["G3"], ["G2"]],
    ["jira-write", ["G4"], ["G3"]],
    ["python-external-process", ["G2"], ["G4"]],
    ["python-external-process", ["VERIFY"], ["G1"]],
  ] as const)(
    "maps %s to its explicit Workflow gate authority",
    (capability, acceptedGates, wrongGates) => {
      const route = {
        name: "source.effect",
        kind: "source" as const,
        description: "Capability matrix route",
        inputSchema: { type: "object" },
        capabilities: [capability],
      };
      const allowedCapabilities = ["read", capability] as const;
      const approvedCapabilities = ["read", capability] as const;
      const accepted = new WorkflowGatewayHostPort({
        allowedCapabilities,
        approvedCapabilities,
        approvedGates: acceptedGates,
      });
      accepted.register(route, () => undefined);
      expect(accepted.permits(accepted.route(route.name)!)).toBe(true);

      if (capability !== "read") {
        const wrong = new WorkflowGatewayHostPort({
          allowedCapabilities,
          approvedCapabilities,
          approvedGates: wrongGates,
        });
        wrong.register(route, () => undefined);
        expect(wrong.authorizationError(wrong.route(route.name)!)).toBe(
          "E_GATEWAY_GATE_REQUIRED",
        );
      }
    },
  );

  it("requires host-approved capability intersection and explicit approval for read tools", () => {
    const elevated = new WorkflowGatewayHostPort({
      allowedCapabilities: ["read", "network"],
      approvedCapabilities: ["read"],
      approvedGates: ["G3"],
    });
    elevated.register(
      {
        name: "jira.rawRequest",
        kind: "jira",
        description: "Outbound request",
        inputSchema: {},
        capabilities: ["read", "network"],
      },
      () => undefined,
    );
    expect(elevated.authorizationError(elevated.route("jira.rawRequest")!)).toBe(
      "E_GATEWAY_CAPABILITY_DENIED",
    );

    const approvalRequired = new WorkflowGatewayHostPort({
      approvalRequiredTools: ["source.read"],
    });
    approvalRequired.register(sourceRoute(), () => undefined);
    expect(approvalRequired.authorizationError(approvalRequired.route("source.read")!)).toBe(
      "E_GATEWAY_GATE_REQUIRED",
    );

    const approved = new WorkflowGatewayHostPort({
      approvalRequiredTools: ["source.read"],
      approvedTools: ["source.read"],
    });
    approved.register(sourceRoute(), () => undefined);
    expect(approved.permits(approved.route("source.read")!)).toBe(true);
  });

});

describe("WorkflowGatewayServer subprocess loopback", () => {
  it("serves a real stdio MCP child while binding request identity to the loopback host", async () => {
    const identities: WorkflowGatewayRequestIdentity[] = [];
    const handler = vi.fn(
      (input: Record<string, unknown>, context: { identity: WorkflowGatewayRequestIdentity }) => {
        identities.push(context.identity);
        return { text: `contents:${String(input.path)}` };
      },
    );
    const port = new WorkflowGatewayHostPort();
    port.register(sourceRoute(), handler);
    const { child } = await start(port, ["source.read"]);

    await expect(
      child.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "gateway-e2e", version: "1" },
      }),
    ).resolves.toMatchObject({
      result: { serverInfo: { name: "workflow" }, capabilities: { tools: {} } },
    });
    child.notify("notifications/initialized");
    await expect(child.request("tools/list")).resolves.toMatchObject({
      result: { tools: [{ name: "source.read" }] },
    });
    await expect(
      child.request("tools/call", { name: "source.read", arguments: { path: "src/a.ts" } }),
    ).resolves.toMatchObject({
      result: {
        structuredContent: { text: "contents:src/a.ts" },
        content: [{ type: "text", text: '{"text":"contents:src/a.ts"}' }],
      },
    });

    expect(handler).toHaveBeenCalledOnce();
    expect(identities).toEqual([
      expect.objectContaining({
        gatewayId: "workflow",
        taskId: "task-11",
        runId: "run-11",
        requestId: expect.any(String),
      }),
    ]);
  });

  it("invokes explicitly enabled Jira network and Python command routes", async () => {
    const port = new WorkflowGatewayHostPort({
      allowedCapabilities: ["read", "network", "command", "python-external-process"],
      approvedCapabilities: ["read", "network", "command", "python-external-process"],
      approvedGates: ["G2", "G3"],
    });
    port.register(
      {
        name: "jira.getIssue",
        kind: "jira",
        description: "Fetch an issue through the host Jira client",
        inputSchema: {
          type: "object",
          properties: { key: { type: "string" } },
          required: ["key"],
          additionalProperties: false,
        },
        capabilities: ["read", "network"],
      },
      (input) => ({ key: input.key }),
    );
    port.register(
      {
        name: "python.run",
        kind: "python",
        description: "Run a pre-approved Python entrypoint",
        inputSchema: { type: "object", additionalProperties: false },
        capabilities: ["read", "command", "python-external-process"],
      },
      () => ({ exitCode: 0 }),
    );
    const { child } = await start(port, ["jira.getIssue", "python.run"]);

    await expect(child.request("tools/list")).resolves.toMatchObject({
      result: { tools: [{ name: "jira.getIssue" }, { name: "python.run" }] },
    });
    await expect(
      child.request("tools/call", { name: "jira.getIssue", arguments: { key: "W-11" } }),
    ).resolves.toMatchObject({ result: { structuredContent: { key: "W-11" } } });
    await expect(
      child.request("tools/call", { name: "python.run", arguments: {} }),
    ).resolves.toMatchObject({ result: { structuredContent: { exitCode: 0 } } });
    await expect(
      child.request("tools/call", { name: "jira.getIssue", arguments: { key: 11 } }),
    ).resolves.toMatchObject({ error: { message: "E_GATEWAY_INVALID_REQUEST" } });
  });

  it("rejects elevated routes at startup under the default read-only authority", async () => {
    const handler = vi.fn(() => ({ ok: true }));
    const port = new WorkflowGatewayHostPort();
    port.register(
      {
        name: "source.write",
        kind: "source",
        description: "Write source",
        inputSchema: { type: "object" },
        capabilities: ["workspace-write"],
      },
      handler,
    );

    await expect(start(port, ["source.write"])).rejects.toThrow(
      "E_GATEWAY_CAPABILITY_DENIED:source.write",
    );
    expect(handler).not.toHaveBeenCalled();
  });

  it("rechecks gate authority on every invocation after startup", async () => {
    const handler = vi.fn(() => ({ ok: true }));
    const port = new WorkflowGatewayHostPort({
      allowedCapabilities: ["read", "network"],
      approvedCapabilities: ["read", "network"],
      approvedGates: ["G3"],
    });
    port.register(
      {
        name: "jira.rawRequest",
        kind: "jira",
        description: "Bounded outbound request",
        inputSchema: { type: "object", additionalProperties: false },
        capabilities: ["read", "network"],
      },
      handler,
    );
    const { child } = await start(port, ["jira.rawRequest"]);
    port.updateTaskAuthority({ approvedGates: [] });

    await expect(
      child.request("tools/call", { name: "jira.rawRequest", arguments: {} }),
    ).resolves.toMatchObject({ error: { message: "E_GATEWAY_GATE_REQUIRED" } });
    expect(handler).not.toHaveBeenCalled();
  });


  it("rejects a request whose task identity differs from the authenticated child", async () => {
    const port = new WorkflowGatewayHostPort();
    port.register(sourceRoute(), () => ({ ok: true }));
    const { gateway } = await start(port, ["source.read"]);
    const env = gateway.env ?? {};
    const socket = net.createConnection({
      host: "127.0.0.1",
      port: Number(env.WORKFLOW_GATEWAY_PORT),
    });
    const lines = readline.createInterface({ input: socket });
    const received: unknown[] = [];
    lines.on("line", (line) => received.push(JSON.parse(line)));
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    socket.write(`${JSON.stringify({
      type: "hello",
      protocolVersion: 1,
      token: env.WORKFLOW_GATEWAY_TOKEN,
      identity: { gatewayId: "workflow", taskId: "task-11", runId: "run-11" },
    })}\n`);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    socket.write(`${JSON.stringify({
      type: "list",
      id: "list-1",
      identity: {
        gatewayId: "workflow",
        taskId: "forged-task",
        runId: "run-11",
        requestId: "request-1",
      },
    })}\n`);
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[1]).toMatchObject({
      type: "result",
      id: "list-1",
      ok: false,
      error: { code: "E_GATEWAY_IDENTITY_MISMATCH" },
    });
    socket.destroy();
  });

  it("aborts a route at its bounded host timeout", async () => {
    const aborted = vi.fn();
    const port = new WorkflowGatewayHostPort();
    port.register(
      { ...sourceRoute(), timeoutMs: 25 },
      (_input, context) =>
        new Promise((_resolve, reject) => {
          context.signal.addEventListener("abort", () => {
            aborted();
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    );
    const { child } = await start(port, ["source.read"], { timeoutMs: 500 });

    await expect(
      child.request("tools/call", { name: "source.read", arguments: { path: "slow" } }),
    ).resolves.toMatchObject({ error: { message: "E_GATEWAY_TIMEOUT" } });
    expect(aborted).toHaveBeenCalledOnce();
  });

  it("enforces timeout and forwards MCP cancellation to the exact active request", async () => {
    const aborted = vi.fn();
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const port = new WorkflowGatewayHostPort();
    port.register(
      { ...sourceRoute(), timeoutMs: 2_000 },
      (_input, context) =>
        new Promise((_resolve, reject) => {
          markStarted();
          context.signal.addEventListener("abort", () => {
            aborted(context.identity.requestId);
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    );
    const { child } = await start(port, ["source.read"], { timeoutMs: 2_000 });

    const cancelled = child.request("tools/call", { name: "source.read", arguments: { path: "x" } });
    await started;
    child.notify("notifications/cancelled", { requestId: 1 });
    await expect(cancelled).resolves.toMatchObject({ error: { code: -32800, message: "E_GATEWAY_CANCELLED" } });
    expect(aborted).toHaveBeenCalledOnce();
  });

  it("rejects oversized MCP input before it reaches a registered handler", async () => {
    const handler = vi.fn(() => ({ ok: true }));
    const port = new WorkflowGatewayHostPort();
    port.register(sourceRoute(), handler);
    const { child } = await start(port, ["source.read"], { maxMessageBytes: 1024 });

    await expect(
      child.request("tools/call", {
        name: "source.read",
        arguments: { path: "x".repeat(2_000) },
      }),
    ).resolves.toMatchObject({ error: { message: "E_GATEWAY_REQUEST_TOO_LARGE" } });
    expect(handler).not.toHaveBeenCalled();
  });
});
