import { describe, expect, it, vi } from "vitest";
import { CodexSdkRuntime, buildCodexGatewayConfig } from "../src/codex-sdk-runtime";
import type { AgentRuntimeEvent } from "../src/runtime";

function completed(agentId = "agent-1") {
  return JSON.stringify({
    agentId,
    hypotheses: [],
    suspects: [],
    confidence: 0.8,
    evidenceRefs: ["summary"],
  });
}

describe("CodexSdkRuntime", () => {
  it("fails closed on exact-file log grants before starting the SDK", async () => {
    const clientFactory = vi.fn();
    const runtime = new CodexSdkRuntime({ clientFactory });
    await expect(runtime.execute({ taskId: "task-1", runId: "run-1", agentId: "log-analysis",
      prompt: "Read the approved log", sandboxMode: "read-only", approvedLogFiles: ["/approved.log"],
    })).rejects.toThrow("E_CODEX_SCOPED_LOG_READ_UNSUPPORTED");
    expect(clientFactory).not.toHaveBeenCalled();
  });
  it("starts a read-only thread, passes task-scoped MCP config and records thread/usage events", async () => {
    const events: AgentRuntimeEvent[] = [];
    const startThread = vi.fn(() => ({
      id: "thread-1",
      run: vi.fn(
        async (_prompt: string, options?: { outputSchema?: unknown; signal?: AbortSignal }) => {
          expect(options?.signal).toBeInstanceOf(AbortSignal);
          expect(options?.outputSchema).toEqual({ type: "object" });
          return {
            finalResponse: completed(),
            usage: { input_tokens: 11, output_tokens: 7, reasoning_output_tokens: 3 },
          };
        },
      ),
    }));
    const clientFactory = vi.fn(async () => ({
      startThread,
      resumeThread: vi.fn(),
    }));
    const runtime = new CodexSdkRuntime({
      clientFactory,
      now: () => "2026-09-11T00:00:00.000Z",
      resolveCliVersion: (command) => (command === "codex" ? "codex-cli 1.2.3" : undefined),
      resolveGitHead: (directory) => (directory === "/repo" ? "a".repeat(40) : undefined),
    });

    const result = await runtime.execute({
      taskId: "task-1",
      runId: "run-1",
      agentId: "agent-1",
      prompt: "analyze",
      workingDirectory: "/repo",
      providerProfileSnapshot: {
        snapshotId: "profile-snapshot-1",
        profileId: "codex-profile",
        profileRevision: 1,
        providerName: "codex-local",
        model: "codex-model-v1",
        transport: "none",
        runtime: "codex-sdk",
        configHash: "f".repeat(64),
      },
      outputSchema: { type: "object" },
      workflowGateway: {
        id: "workflow",
        command: "/usr/local/bin/workflow-mcp",
        args: ["--task", "task-1"],
        env: { WORKFLOW_RUN_ID: "run-1" },
        allowedTools: ["jira.getIssue", "skill.load", "python.run", "source.read"],
      },
      onEvent: (event) => events.push(event),
    });

    expect(clientFactory).toHaveBeenCalledWith({
      config: {
        mcp_servers: {
          workflow: {
            command: "/usr/local/bin/workflow-mcp",
            args: ["--task", "task-1"],
            env: {
              WORKFLOW_RUN_ID: "run-1",
              WORKFLOW_ALLOWED_TOOLS: "jira.getIssue,skill.load,python.run,source.read",
            },
          },
        },
      },
    });
    expect(startThread).toHaveBeenCalledWith({
      threadSource: "workflow",
      sandboxMode: "read-only",
      workingDirectory: "/repo",
      approvalPolicy: "never",
      networkAccessEnabled: false,
      webSearchMode: "disabled",
    });
    expect(result).toMatchObject({
      status: "completed",
      runId: "run-1",
      threadId: "thread-1",
      usage: { inputTokens: 11, outputTokens: 7, reasoningOutputTokens: 3 },
      metadata: {
        providerId: "codex-local",
        sdkVersion: "0.154.0",
        model: "codex-model-v1",
        cliVersion: "codex-cli 1.2.3",
        gitHead: "a".repeat(40),
        sandboxMode: "read-only",
        workingDirectory: "/repo",
        configHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(events.map((event) => event.type)).toEqual([
      "started",
      "thread",
      "turn.completed",
      "completed",
    ]);
    expect(events[0]).toMatchObject({
      type: "started",
      metadata: {
        model: "codex-model-v1",
        cliVersion: "codex-cli 1.2.3",
        gitHead: "a".repeat(40),
      },
    });
  });

  it("resumes an existing local thread using the supplied run id", async () => {
    const resumeThread = vi.fn(() => ({
      id: "thread-existing",
      run: vi.fn(async () => ({ finalResponse: completed(), usage: null })),
    }));
    const runtime = new CodexSdkRuntime({
      clientFactory: async () => ({ startThread: vi.fn(), resumeThread }),
    });

    const result = await runtime.resume(
      {
        taskId: "task-2",
        runId: "run-resume",
        agentId: "agent-1",
        prompt: "continue",
      },
      "thread-existing",
    );

    expect(resumeThread).toHaveBeenCalledWith(
      "thread-existing",
      expect.objectContaining({ sandboxMode: "read-only" }),
    );
    expect(result).toMatchObject({
      status: "completed",
      threadId: "thread-existing",
      runId: "run-resume",
    });
  });

  it("cancels only the exact active run and preserves its thread id", async () => {
    let signal: AbortSignal | undefined;
    const runtime = new CodexSdkRuntime({
      clientFactory: async () => ({
        startThread: () => ({
          id: "thread-cancel",
          run: (_prompt, options) =>
            new Promise((_resolve, reject) => {
              signal = options?.signal;
              options?.signal?.addEventListener("abort", () => {
                const error = new Error("aborted");
                error.name = "AbortError";
                reject(error);
              });
            }),
        }),
        resumeThread: vi.fn(),
      }),
    });
    const running = runtime.execute({
      taskId: "task-cancel",
      runId: "run-cancel",
      agentId: "agent-1",
      prompt: "wait",
    });
    await vi.waitFor(() => expect(signal).toBeInstanceOf(AbortSignal));

    await runtime.cancel("other-run");
    expect(signal?.aborted).toBe(false);
    await runtime.cancel("run-cancel");

    await expect(running).resolves.toMatchObject({
      status: "cancelled",
      threadId: "thread-cancel",
      errorCode: "E_AGENT_RUNTIME_CANCELLED",
    });
  });

  it("aborts on timeout and reports a resumable thread id", async () => {
    const runtime = new CodexSdkRuntime({
      defaultTimeoutMs: 5,
      clientFactory: async () => ({
        startThread: () => ({
          id: "thread-timeout",
          run: (_prompt, options) =>
            new Promise((_resolve, reject) => {
              options?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
            }),
        }),
        resumeThread: vi.fn(),
      }),
    });

    await expect(
      runtime.execute({
        taskId: "task-timeout",
        runId: "run-timeout",
        agentId: "agent-1",
        prompt: "wait",
      }),
    ).resolves.toMatchObject({
      status: "failed",
      threadId: "thread-timeout",
      errorCode: "E_AGENT_RUNTIME_TIMEOUT",
    });
  });

  it("denies workspace-write unless host policy explicitly enables it", async () => {
    const runtime = new CodexSdkRuntime({
      clientFactory: async () => ({ startThread: vi.fn(), resumeThread: vi.fn() }),
    });

    await expect(
      runtime.execute({
        taskId: "task-write",
        runId: "run-write",
        agentId: "agent-1",
        prompt: "write",
        sandboxMode: "workspace-write",
      }),
    ).resolves.toMatchObject({
      status: "failed",
      errorCode: "E_AGENT_RUNTIME_WRITE_SANDBOX_DENIED",
    });
  });
});

describe("buildCodexGatewayConfig", () => {
  it("rejects an empty tool allow-list", () => {
    expect(() =>
      buildCodexGatewayConfig({
        id: "workflow",
        command: "workflow-mcp",
        args: [],
        allowedTools: [],
      }),
    ).toThrow("E_WORKFLOW_GATEWAY_EMPTY_ALLOWLIST");
  });

  it("rejects arbitrary environment keys that could smuggle host secrets", () => {
    expect(() =>
      buildCodexGatewayConfig({
        id: "workflow",
        command: "workflow-mcp",
        args: [],
        env: { JIRA_TOKEN: "secret" },
        allowedTools: ["jira.getIssue"],
      }),
    ).toThrow("E_WORKFLOW_GATEWAY_ENV_DENIED");
  });
});
