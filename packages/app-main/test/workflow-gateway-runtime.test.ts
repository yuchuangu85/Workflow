import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRuntimeRegistry, type AgentRuntimeProvider } from "@jira/agent-runtime";
import type { ToolboxPorts } from "@jira/toolbox";
import { AgentService } from "../src/agent-service";
import {
  AppMainWorkflowGatewayRuntime,
  type AgentWorkflowGatewayRuntime,
} from "../src/workflow-gateway-runtime";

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
    const rejectAll = (error: Error) => {
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    };
    this.child.once("error", rejectAll);
    this.child.once("exit", (code, signal) => {
      if (this.pending.size > 0) {
        rejectAll(new Error(`gateway child exited code=${String(code)} signal=${String(signal)}`));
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

  close(): void {
    this.child.stdin.end();
    this.child.kill();
  }
}

const closeables: Array<{ close(): void | Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(closeables.splice(0).map((item) => item.close()));
});

function toolbox(readFile: ToolboxPorts["source"]["readFile"]): Pick<ToolboxPorts, "jira" | "source"> {
  const unavailable = vi.fn(async () => ({ data: {} }));
  return {
    jira: {
      getIssue: unavailable,
      search: unavailable,
      listComments: unavailable,
      listAttachments: unavailable,
      getTransitions: unavailable,
    },
    source: {
      locate: unavailable,
      readFile,
      symbols: unavailable,
    },
  };
}

function result(agentId: string): string {
  return JSON.stringify({
    agentId,
    hypotheses: [],
    suspects: [],
    confidence: 0.9,
    evidenceRefs: ["summary"],
  });
}

describe("app-main Workflow Gateway production boundary", () => {
  it("keeps the production gateway read-only by default", async () => {
    const readFile = vi.fn(async (input, context) => ({
      data: {
        repoId: input.repoId,
        path: input.path,
        lines: ["export const safe = true;"],
        taskId: context.taskId,
        traceId: context.traceId,
      },
    }));
    const runtime = new AppMainWorkflowGatewayRuntime({ toolbox: toolbox(readFile) });
    closeables.push(runtime);
    const lease = await runtime.open({
      taskId: "task-gateway-e2e",
      runId: "run-gateway-e2e",
      agentId: "source-agent",
      allowedTools: ["source.read"],
    });
    closeables.push(lease);
    const child = new ChildMcpClient(
      lease.gateway.command,
      lease.gateway.args,
      lease.gateway.env ?? {},
    );
    closeables.push(child);

    expect(await child.request("tools/list", {})).toMatchObject({
      result: { tools: [expect.objectContaining({ name: "source.read" })] },
    });
    expect(
      await child.request("tools/call", {
        name: "source.read",
        arguments: { repoId: "repo-1", path: "src/sample.ts", fromLine: 1, toLine: 10 },
      }),
    ).toMatchObject({
      result: {
        structuredContent: {
          data: {
            repoId: "repo-1",
            path: "src/sample.ts",
            lines: ["export const safe = true;"],
            taskId: "task-gateway-e2e",
            traceId: "run-gateway-e2e",
          },
        },
      },
    });
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["source.patch", "source", "workspace-write", ["G1"], ["G3"]],
    ["source.verify", "source", "command", ["VERIFY"], ["G3"]],
    ["source.push", "source", "network", ["G3"], ["G2"]],
    ["jira.transition", "jira", "jira-write", ["G4"], ["G3"]],
    ["python.external", "python", "python-external-process", ["G2"], ["G4"]],
  ] as const)(
    "enforces the %s capability and gate matrix",
    async (name, kind, capability, approvedGates, wrongGates) => {
      const handler = vi.fn(() => ({ ok: true }));
      const runtime = new AppMainWorkflowGatewayRuntime({
        toolbox: toolbox(vi.fn(async () => ({ data: {} }))),
        allowedCapabilities: ["read", capability],
        extraRoutes: [
          {
            definition: {
              name,
              kind,
              description: `Exercise ${capability}`,
              inputSchema: { type: "object", additionalProperties: false },
              capabilities: [capability],
            },
            handler,
          },
        ],
      });
      closeables.push(runtime);

      await expect(
        runtime.open({
          taskId: `task-missing-capability-${capability}`,
          runId: "run-1",
          agentId: "matrix-agent",
          allowedTools: [name],
          workflowAuthority: {
            approvedCapabilities: ["read"],
            approvedGates,
            approvalRequiredTools: [name],
            approvedTools: [],
          },
        }),
      ).rejects.toThrow(`E_GATEWAY_CAPABILITY_DENIED:${name}`);

      await expect(
        runtime.open({
          taskId: `task-wrong-gate-${capability}`,
          runId: "run-1",
          agentId: "matrix-agent",
          allowedTools: [name],
          workflowAuthority: {
            approvedCapabilities: ["read", capability],
            approvedGates: wrongGates,
            approvalRequiredTools: [name],
            approvedTools: [],
          },
        }),
      ).rejects.toThrow(`E_GATEWAY_GATE_REQUIRED:${name}`);

      const lease = await runtime.open({
        taskId: `task-approved-${capability}`,
        runId: "run-1",
        agentId: "matrix-agent",
        allowedTools: [name],
        workflowAuthority: {
          approvedCapabilities: ["read", capability],
          approvedGates,
          approvalRequiredTools: [name],
          approvedTools: [],
        },
      });
      closeables.push(lease);
      const child = new ChildMcpClient(
        lease.gateway.command,
        lease.gateway.args,
        lease.gateway.env ?? {},
      );
      closeables.push(child);
      expect(await child.request("tools/call", { name, arguments: {} })).toMatchObject({
        result: { structuredContent: { ok: true } },
      });
      expect(handler).toHaveBeenCalledOnce();
    },
  );


  it("does not let an Agent manifest grant an approval-required workspace capability", async () => {
    const handler = vi.fn(() => ({ patched: true }));
    const gatewayRuntime = new AppMainWorkflowGatewayRuntime({
      toolbox: toolbox(vi.fn(async () => ({ data: {} }))),
      allowedCapabilities: ["read", "workspace-write"],
      extraRoutes: [
        {
          definition: {
            name: "source.patch",
            kind: "source",
            description: "Apply a task-approved workspace patch",
            inputSchema: { type: "object", additionalProperties: false },
            capabilities: ["workspace-write"],
          },
          handler,
        },
      ],
    });
    closeables.push(gatewayRuntime);
    const execute = vi.fn(async (input) => ({
      status: "completed" as const,
      runId: input.runId,
      finalResponse: result(input.agentId),
    }));
    const registry = new AgentRuntimeRegistry();
    registry.register({ id: "codex-workspace", execute, cancel: vi.fn() });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-gateway-authority-"));
    const agents = new AgentService(path.join(root, "agents"), path.join(root, "state.json"), {
      runtimeRegistry: registry,
      workflowGatewayRuntime: gatewayRuntime,
    });
    agents.save({
      agentManifest: 1,
      id: "workspace-agent",
      name: "Workspace Agent",
      version: "1.0.0",
      category: ["general"],
      description: "Requests workspace write access",
      match: { anyOf: [{ field: "keyword", in: ["patch"] }] },
      prompt: "Patch source",
      tools: {
        allow: ["source.patch"],
        requiresApproval: ["source.patch"],
        capabilities: ["workspace-write"],
      },
      runtime: { provider: "codex-workspace", mode: "workspace-write" },
    });
    const execution = {
      taskId: "task-manifest-cannot-grant",
      ticket: { key: "MX-11", title: "patch" },
      evidence: { summary: "patch", keywords: ["patch"] },
    };

    await expect(agents.analyze(execution, ["workspace-agent"])).rejects.toThrow(
      "E_GATEWAY_CAPABILITY_DENIED:source.patch",
    );
    expect(execute).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();

    await expect(
      agents.analyze(
        {
          ...execution,
          taskId: "task-host-approved",
          workflowGatewayTaskCapabilities: ["workspace-write"],
          workflowGatewayApprovedGates: ["G1"],
        },
        ["workspace-agent"],
      ),
    ).resolves.toHaveLength(1);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("binds the generated gateway to the Agent run and closes its lease after provider completion", async () => {
    const open = vi.fn<AgentWorkflowGatewayRuntime["open"]>(async (scope) => ({
      gateway: {
        id: "workflow-test",
        command: process.execPath,
        args: ["gateway-child"],
        allowedTools: [...scope.allowedTools],
      },
      close: vi.fn(async () => undefined),
    }));
    const gatewayRuntime: AgentWorkflowGatewayRuntime = {
      tools: ["source.read", "source.write"],
      open,
      close: vi.fn(async () => undefined),
    };
    const execute = vi.fn(async (input) => ({
      status: "completed" as const,
      runId: input.runId,
      finalResponse: result(input.agentId),
    }));
    const provider: AgentRuntimeProvider = { id: "codex-test", execute, cancel: vi.fn() };
    const registry = new AgentRuntimeRegistry();
    registry.register(provider);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-gateway-agent-"));
    const agents = new AgentService(path.join(root, "agents"), path.join(root, "state.json"), {
      runtimeRegistry: registry,
      workflowGatewayRuntime: gatewayRuntime,
    });
    agents.save({
      agentManifest: 1,
      id: "source-agent",
      name: "Source Agent",
      version: "1.0.0",
      category: ["general"],
      description: "Read source",
      match: { anyOf: [{ field: "keyword", in: ["source"] }] },
      prompt: "Read source",
      tools: { allow: ["source.read", "source.write"], deny: ["source.write"] },
      runtime: { provider: "codex-test", mode: "read-only" },
    });

    await agents.analyze(
      {
        taskId: "task-agent-gateway",
        ticket: { key: "MX-1", title: "source" },
        evidence: { summary: "source", keywords: ["source"] },
      },
      ["source-agent"],
    );

    expect(open).toHaveBeenCalledWith({
      taskId: "task-agent-gateway",
      runId: expect.stringMatching(/^agent-task-agent-gateway-source-agent-/),
      agentId: "source-agent",
      allowedTools: ["source.read"],
      capabilityAuthority: { agentAllowList: ["python"], taskGate: ["python"] },
      workflowAuthority: {
        approvedCapabilities: ["read"],
        approvedGates: [],
        approvalRequiredTools: [],
        approvedTools: [],
      },
    });
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowGateway: expect.objectContaining({ allowedTools: ["source.read"] }),
      }),
    );
    const lease = await open.mock.results[0]!.value;
    expect(lease.close).toHaveBeenCalledTimes(1);

    execute.mockRejectedValueOnce(new Error("provider failed"));
    await expect(
      agents.analyze(
        {
          taskId: "task-agent-gateway-failed",
          ticket: { key: "MX-2", title: "source" },
          evidence: { summary: "source", keywords: ["source"] },
        },
        ["source-agent"],
      ),
    ).rejects.toThrow("provider failed");
    const failedLease = await open.mock.results[1]!.value;
    expect(failedLease.close).toHaveBeenCalledTimes(1);
  });
});
