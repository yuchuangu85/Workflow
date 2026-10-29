import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeAgentSdkRuntime,
  buildClaudeQueryOptions,
  type ClaudeAgentSdkRuntimeOptions,
} from "../src/claude-agent-sdk-runtime";
import { CodexSdkRuntime } from "../src/codex-sdk-runtime";
import { WorkflowGatewayHostPort, WorkflowGatewayServer } from "../src/gateway-server";
import {
  CONVERSATION_READ_TOOLS,
  isWorkflowGatewayEnvEntry,
  prepareRuntimeInput,
  type AgentRuntimeInput,
  type WorkflowToolGateway,
} from "../src/runtime";

type ClaudeQueryParams = Parameters<NonNullable<ClaudeAgentSdkRuntimeOptions["clientFactory"]>>[0];
const directories: string[] = [];
const servers: WorkflowGatewayServer[] = [];
const auth = { kind: "api-key", apiKey: "adapter-test-not-a-real-key" } as const;

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(servers.splice(0).map((server) => server.stop()));
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function gateway(overrides: Partial<WorkflowToolGateway> = {}): WorkflowToolGateway {
  return {
    id: "workflow",
    command: process.execPath,
    args: ["-e", "host-owned gateway source"],
    env: { WORKFLOW_GATEWAY_TOKEN: "host-token", ELECTRON_RUN_AS_NODE: "1" },
    allowedTools: ["source.read"],
    ...overrides,
  };
}

function input(overrides: Partial<AgentRuntimeInput> = {}): AgentRuntimeInput {
  return {
    taskId: "task-adapter",
    runId: "run-adapter",
    agentId: "agent-adapter",
    prompt: "Use the host Gateway.",
    workflowGateway: gateway(),
    ...overrides,
  };
}

function queryFrom(
  messages: unknown[] = [
    { type: "result", subtype: "success", result: "done", is_error: false, permission_denials: [] },
  ],
) {
  return {
    close: vi.fn(),
    async *[Symbol.asyncIterator]() {
      for (const message of messages) yield message as never;
    },
  };
}

function claude(
  clientFactory: NonNullable<ClaudeAgentSdkRuntimeOptions["clientFactory"]> = () => queryFrom(),
) {
  const configDirectory = mkdtempSync(join(tmpdir(), "gateway-adapter-"));
  directories.push(configDirectory);
  return new ClaudeAgentSdkRuntime({ auth, configDirectory, clientFactory });
}

async function server(hostPort: WorkflowGatewayHostPort, allowedTools: string[]) {
  const instance = new WorkflowGatewayServer({
    identity: { gatewayId: "workflow", taskId: "task-adapter", runId: "run-adapter" },
    hostPort,
    allowedTools,
  });
  servers.push(instance);
  await instance.start();
  return instance;
}

function withElectronHost<T>(action: () => T, electron = true): T {
  const versions = { ...process.versions };
  if (!electron) delete versions.electron;
  else versions.electron = "37.0.0";
  vi.stubGlobal("process", { ...process, versions });
  try {
    return action();
  } finally {
    vi.unstubAllGlobals();
  }
}

const invalidEnvironmentEntries: Array<[string, unknown]> = [
  ["NODE_OPTIONS", "--require=/tmp/untrusted.js"],
  ["NODE_PATH", "/tmp/untrusted"],
  ["PATH", "/tmp/untrusted"],
  ["HOME", "/tmp/untrusted"],
  ["ELECTRON_ENABLE_LOGGING", "1"],
  ["ELECTRON_RUN_AS_NODE", "0"],
  ["ELECTRON_RUN_AS_NODE", "true"],
  ["ELECTRON_RUN_AS_NODE", ""],
  ["ELECTRON_RUN_AS_NODE", 1],
  ["ELECTRON_RUN_AS_NODE", "1\0"],
  ["WORKFLOW_RUN_ID", 1],
  ["WORKFLOW_RUN_ID", "bad\0value"],
];

describe("Gateway child launcher environment", () => {
  it("adds exactly the Node launcher flag only for an Electron host without changing the host environment", async () => {
    const port = new WorkflowGatewayHostPort();
    port.register(
      {
        name: "source.read",
        kind: "source",
        description: "Read source.",
        inputSchema: { type: "object" },
      },
      () => ({}),
    );
    const instance = await server(port, ["source.read"]);
    const before = process.env.ELECTRON_RUN_AS_NODE;
    const nodeGateway = withElectronHost(() => instance.gateway(), false);
    const electronGateway = withElectronHost(() => instance.gateway());
    expect(nodeGateway.env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
    expect(electronGateway).toMatchObject({
      command: process.execPath,
      args: ["-e", expect.any(String)],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
    expect(Object.keys(electronGateway.env!).filter((key) => !key.startsWith("WORKFLOW_"))).toEqual(
      ["ELECTRON_RUN_AS_NODE"],
    );
    expect(process.env.ELECTRON_RUN_AS_NODE).toBe(before);
  });

  it("shares the same exact-value validator across the adapters and conversation admission", () => {
    expect(isWorkflowGatewayEnvEntry("ELECTRON_RUN_AS_NODE", "1")).toBe(true);
    expect(isWorkflowGatewayEnvEntry("WORKFLOW_GATEWAY_TOKEN", "host-token")).toBe(true);
    for (const [key, value] of invalidEnvironmentEntries)
      expect(isWorkflowGatewayEnvEntry(key, value)).toBe(false);
  });

  it("passes the launcher flag to the Codex MCP config, never to the Agent environment", async () => {
    const clientFactory = vi.fn(async (options: Record<string, unknown>) => {
      expect(options).toMatchObject({
        config: {
          mcp_servers: {
            workflow: { env: { ELECTRON_RUN_AS_NODE: "1", WORKFLOW_ALLOWED_TOOLS: "source.read" } },
          },
        },
      });
      expect(options).not.toHaveProperty("env.ELECTRON_RUN_AS_NODE");
      return {
        startThread: () => ({
          id: "thread-adapter",
          run: async () => ({ finalResponse: "done", usage: null }),
        }),
        resumeThread: vi.fn(),
      };
    });
    const runtime = new CodexSdkRuntime({ clientFactory, resolveCliVersion: () => undefined });
    await expect(runtime.execute(input())).resolves.toMatchObject({ status: "completed" });
    expect(clientFactory).toHaveBeenCalledOnce();
  });

  it.each(["codex", "claude"] as const)(
    "%s rejects every non-Workflow env key except the exact launcher entry",
    async (kind) => {
      const clientFactory = vi.fn();
      const runtime =
        kind === "claude"
          ? claude(clientFactory)
          : new CodexSdkRuntime({ clientFactory, resolveCliVersion: () => undefined });
      for (const [key, value] of invalidEnvironmentEntries) {
        await expect(
          runtime.execute(
            input({
              workflowGateway: gateway({ env: { [key]: value } as Record<string, string> }),
            }),
          ),
        ).resolves.toMatchObject({ status: "failed", errorCode: "E_WORKFLOW_GATEWAY_ENV_DENIED" });
      }
      expect(clientFactory).not.toHaveBeenCalled();
    },
  );
});

describe("Claude real runtime Gateway policy", () => {
  it.each(["python.run", "jira.downloadSkillLogs"])(
    "does not make the host's default read-only capability policy authorize %s",
    async (name) => {
      const port = new WorkflowGatewayHostPort();
      const handler = vi.fn();
      port.register(
        {
          name,
          kind: name === "python.run" ? "python" : "jira",
          description: "Requires elevated host capabilities.",
          inputSchema: { type: "object" },
          capabilities:
            name === "python.run"
              ? ["read", "command", "python-external-process"]
              : ["read", "network"],
        },
        handler,
      );
      await expect(server(port, [name])).rejects.toThrow(`E_GATEWAY_CAPABILITY_DENIED:${name}`);
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it("assembles the host-approved task script/download routes through the real class and validates SDK startup", async () => {
    const port = new WorkflowGatewayHostPort({
      allowedCapabilities: ["read", "command", "python-external-process", "network"],
      approvedCapabilities: ["read", "command", "python-external-process", "network"],
      approvedGates: ["G2", "G3"],
    });
    port.register(
      {
        name: "python.run",
        kind: "python",
        description: "Run a granted Skill script.",
        inputSchema: { type: "object" },
        capabilities: ["read", "command", "python-external-process"],
      },
      () => ({ ok: true }),
    );
    port.register(
      {
        name: "jira.downloadSkillLogs",
        kind: "jira",
        description: "Download task Skill logs.",
        inputSchema: { type: "object" },
        capabilities: ["read", "network"],
      },
      () => ({ ok: true }),
    );
    const instance = await server(port, ["python.run", "jira.downloadSkillLogs"]);
    const scopedGateway = withElectronHost(() => instance.gateway());
    const clientFactory = vi.fn(async ({ options }: ClaudeQueryParams) => {
      expect(options.mcpServers.workflow).toMatchObject({
        env: {
          ELECTRON_RUN_AS_NODE: "1",
          WORKFLOW_ALLOWED_TOOLS: "python.run,jira.downloadSkillLogs",
        },
        tools: [
          { name: "python.run", permission_policy: "always_ask" },
          { name: "jira.downloadSkillLogs", permission_policy: "always_ask" },
        ],
      });
      expect(options.env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
      expect(options.permissionMode).toBe("dontAsk");
      expect(options.allowedTools).toEqual([]);
      expect(options.disallowedTools).toEqual(expect.arrayContaining(["Bash", "Write", "Edit"]));
      const tools = ["mcp__workflow__python.run", "mcp__workflow__jira.downloadSkillLogs"];
      expect(options.tools).toEqual(tools);
      for (const tool of tools)
        await expect(
          options.canUseTool(tool, {}, { signal: new AbortController().signal }),
        ).resolves.toEqual({ behavior: "allow" });
      for (const tool of [
        "Bash",
        "mcp__workflow__source.write",
        "mcp__other__python.run",
        "mcp__workflow__python.exec",
      ])
        await expect(
          options.canUseTool(tool, {}, { signal: new AbortController().signal }),
        ).resolves.toMatchObject({ behavior: "deny" });
      return queryFrom([
        {
          type: "system",
          subtype: "init",
          tools,
          mcp_servers: [{ name: "workflow", status: "connected" }],
          permissionMode: "dontAsk",
          plugins: [],
          skills: [],
        },
        {
          type: "result",
          subtype: "success",
          result: "done",
          is_error: false,
          permission_denials: [],
        },
      ]);
    });
    await expect(
      claude(clientFactory).execute(input({ purpose: "task", workflowGateway: scopedGateway })),
    ).resolves.toMatchObject({ status: "completed" });
    expect(clientFactory).toHaveBeenCalledOnce();
  });

  it.each([
    "python.exec",
    "python.anything",
    "jira.rawRequest",
    "jira.transitionIssue",
    "source.write",
    "shell.exec",
    "*",
  ])("does not widen task Gateway admission to %s", async (tool) => {
    const clientFactory = vi.fn();
    await expect(
      claude(clientFactory).execute(input({ workflowGateway: gateway({ allowedTools: [tool] }) })),
    ).resolves.toMatchObject({ status: "failed", errorCode: "E_AGENT_RUNTIME_PERMISSION_DENIED" });
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it("keeps the default non-script task Gateway read-only", async () => {
    const clientFactory = vi.fn(async ({ options }: ClaudeQueryParams) => {
      expect(options.tools).toEqual(["mcp__workflow__source.read"]);
      await expect(
        options.canUseTool(
          "mcp__workflow__python.run",
          {},
          { signal: new AbortController().signal },
        ),
      ).resolves.toMatchObject({ behavior: "deny" });
      await expect(
        options.canUseTool(
          "mcp__workflow__jira.downloadSkillLogs",
          {},
          { signal: new AbortController().signal },
        ),
      ).resolves.toMatchObject({ behavior: "deny" });
      return queryFrom();
    });
    await expect(claude(clientFactory).execute(input())).resolves.toMatchObject({
      status: "completed",
    });
  });
});

describe("strict conversation Gateway compatibility", () => {
  it("accepts only read tools plus the Electron launcher flag through prepareRuntimeInput and the real Claude class", async () => {
    const clientFactory = vi.fn(async ({ options }: ClaudeQueryParams) => {
      expect(options.mcpServers.workflow).toMatchObject({ env: { ELECTRON_RUN_AS_NODE: "1" } });
      expect(options.env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
      expect(options.tools).toEqual([]);
      expect(options.allowedTools).toEqual([]);
      expect(options.settingSources).toEqual([]);
      expect(options.permissionMode).toBe("default");
      return queryFrom();
    });
    const runtime = claude(clientFactory);
    const request = input({
      purpose: "conversation",
      workflowGateway: gateway({ allowedTools: [...CONVERSATION_READ_TOOLS] }),
    });
    const prepared = prepareRuntimeInput(runtime, request);
    expect(prepared.workflowGateway!.env).toMatchObject({ ELECTRON_RUN_AS_NODE: "1" });
    expect(Object.isFrozen(prepared.workflowGateway!.env)).toBe(true);
    await expect(runtime.execute(request)).resolves.toMatchObject({ status: "completed" });
  });

  it.each([
    "python.run",
    "jira.downloadSkillLogs",
    "skill.load",
    "skill.catalog",
    "skill.read",
    "source.write",
    "jira.transitionIssue",
  ])("rejects %s before SDK startup, even when a read is also supplied", async (tool) => {
    const clientFactory = vi.fn();
    const runtime = claude(clientFactory);
    const request = input({
      purpose: "conversation",
      workflowGateway: gateway({ allowedTools: ["source.read", tool] }),
    });
    expect(() => prepareRuntimeInput(runtime, request)).toThrow(
      "E_AGENT_RUNTIME_CONVERSATION_PERMISSION_DENIED",
    );
    await expect(runtime.execute(request)).rejects.toThrow(
      "E_AGENT_RUNTIME_CONVERSATION_PERMISSION_DENIED",
    );
    expect(() =>
      buildClaudeQueryOptions(request, { auth }, new AbortController(), async () => undefined),
    ).toThrow("E_AGENT_RUNTIME_PERMISSION_DENIED");
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it("rejects every invalid launcher/env value before strict conversation SDK startup", async () => {
    const clientFactory = vi.fn();
    const runtime = claude(clientFactory);
    for (const [key, value] of invalidEnvironmentEntries) {
      const request = input({
        purpose: "conversation",
        workflowGateway: gateway({ env: { [key]: value } as Record<string, string> }),
      });
      expect(() => prepareRuntimeInput(runtime, request)).toThrow(
        "E_AGENT_RUNTIME_CONVERSATION_PERMISSION_DENIED",
      );
      await expect(runtime.execute(request)).rejects.toThrow(
        "E_AGENT_RUNTIME_CONVERSATION_PERMISSION_DENIED",
      );
    }
    expect(clientFactory).not.toHaveBeenCalled();
  });
});
