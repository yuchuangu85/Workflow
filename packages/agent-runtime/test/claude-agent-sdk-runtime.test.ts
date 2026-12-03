import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ClaudeAgentSdkRuntime,
  buildClaudeQueryOptions,
  type ClaudeAgentSdkRuntimeOptions,
} from "../src/claude-agent-sdk-runtime";
import type { AgentRuntimeEvent } from "../src/runtime";

const auth: NonNullable<ClaudeAgentSdkRuntimeOptions["auth"]> = {
  kind: "api-key",
  apiKey: "sk-test-secret",
};

function resultMessage(sessionId = "session-1", result = completed()) {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    result,
    session_id: sessionId,
    usage: { input_tokens: 11, output_tokens: 7 },
    permission_denials: [],
  };
}

function completed(agentId = "agent-1") {
  return JSON.stringify({
    agentId,
    hypotheses: [],
    suspects: [],
    confidence: 0.8,
    evidenceRefs: ["summary"],
  });
}

function queryFrom(messages: unknown[], close = vi.fn()) {
  return {
    close,
    async *[Symbol.asyncIterator]() {
      for (const message of messages) yield message as never;
    },
  };
}

function input(overrides: Record<string, unknown> = {}) {
  return {
    taskId: "task-1",
    runId: "run-1",
    agentId: "agent-1",
    prompt: "analyze",
    ...overrides,
  };
}

describe("ClaudeAgentSdkRuntime", () => {
  it("only grants native reads for unchanged approved logs and disables transcript persistence", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-log-grant-")));
    const file = join(root, "approved.log");
    const other = join(root, "unapproved.log");
    writeFileSync(file, "approved");
    writeFileSync(other, "unapproved");
    try {
      const runtime = new ClaudeAgentSdkRuntime({ auth, configDirectory: root, clientFactory: async ({ options }) => {
        const signal = new AbortController().signal;
        expect(options.tools).toEqual(["Read"]);
        expect(options.persistSession).toBe(false);
        expect(options.settingSources).toEqual([]);
        await expect(options.canUseTool("Read", { file_path: file }, { signal })).resolves.toMatchObject({ behavior: "allow" });
        await expect(options.canUseTool("Read", { file_path: other }, { signal })).resolves.toMatchObject({ behavior: "deny" });
        await expect(options.canUseTool("Bash", {}, { signal })).resolves.toMatchObject({ behavior: "deny" });
        writeFileSync(file, "changed after approval");
        await expect(options.canUseTool("Read", { file_path: file }, { signal })).resolves.toMatchObject({ behavior: "deny" });
        return queryFrom([resultMessage()]);
      } });
      await expect(runtime.execute(input({ approvedLogFiles: [file], sandboxMode: "read-only" }))).resolves.toMatchObject({ status: "completed", readLogFiles: [] });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    { content: "     1\tFATAL EXCEPTION", isError: false, readable: true },
    { content: [{ type: "text", text: "     1\t%TSD-Header-###%" }], isError: false, readable: false },
    { content: "opaque\0bytes", isError: false, readable: false },
    { content: "Permission denied", isError: true, readable: false },
  ])("only attests native Read results with readable content ($readable)", async ({ content, isError, readable }) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-log-result-")));
    const file = join(root, "approved.log");
    writeFileSync(file, "log fixture");
    try {
      const runtime = new ClaudeAgentSdkRuntime({ auth, configDirectory: root, clientFactory: async () => queryFrom([
        { type: "assistant", message: { content: [{ type: "tool_use", id: "read-1", name: "Read", input: { file_path: file } }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read-1", is_error: isError, content }] } },
        resultMessage(),
      ]) });
      await expect(runtime.execute(input({ approvedLogFiles: [file], sandboxMode: "read-only" })))
        .resolves.toMatchObject({ status: "completed", readLogFiles: readable ? [file] : [] });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("hands only an attested native Read page to the private evidence consumer", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-managed-page-")));
    const file = join(root, "approved.log");
    writeFileSync(file, "fixture");
    const onLogReadPage = vi.fn();
    const onEvent = vi.fn();
    const content = "PRIVATE-NATIVE-LOG";
    try {
      const runtime = new ClaudeAgentSdkRuntime({ auth, configDirectory: root, clientFactory: async ({ options }) => {
        expect(options.persistSession).toBe(false);
        return queryFrom([
          { type: "assistant", message: { content: [{ type: "tool_use", id: "read-1", name: "Read", input: { file_path: file } }] } },
          { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "read-1", content }] },
            tool_use_result: { type: "text", file: { filePath: file, content, startLine: 1, numLines: 1, totalLines: 1 } } },
          resultMessage(),
        ]);
      } });
      await runtime.execute(input({ approvedLogFiles: [file], sandboxMode: "read-only", privateSession: true, onLogReadPage, onEvent }));
      expect(onLogReadPage).toHaveBeenCalledExactlyOnceWith({ file, startLine: 1, lines: [content] });
      expect(JSON.stringify(onEvent.mock.calls)).not.toContain(content);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("starts a project-settings-only read-only session and maps result/session/usage events", async () => {
    const events: AgentRuntimeEvent[] = [];
    const clientFactory = vi.fn(({ options }) => {
      expect(options.settingSources).toEqual(["project"]);
      expect(options.strictMcpConfig).toBe(true);
      expect(options.permissionMode).toBe("dontAsk");
      expect(options.permissionPrompts).toBe("host");
      expect(options.plugins).toEqual([]);
      expect(options.hooks).toEqual({});
      expect(options.tools).toEqual([]);
      expect(options.env.ANTHROPIC_API_KEY).toBe("sk-test-secret");
      expect(options.env.CLAUDE_CONFIG_DIR).toContain("workflow-claude-agent-sdk");
      return queryFrom([
        {
          type: "system",
          subtype: "init",
          session_id: "session-1",
          claude_code_version: "2.1.268",
          apiKeySource: "ANTHROPIC_API_KEY",
        },
        resultMessage(),
      ]);
    });
    const runtime = new ClaudeAgentSdkRuntime({
      auth,
      clientFactory,
      now: () => "2026-09-11T00:00:00.000Z",
    });

    const result = await runtime.execute({ ...input(), onEvent: (event) => events.push(event) });

    expect(result).toMatchObject({
      status: "completed",
      runId: "run-1",
      threadId: "session-1",
      usage: { inputTokens: 11, outputTokens: 7 },
      metadata: {
        providerId: "claude-agent-sdk",
        sdkVersion: "2.1.268",
        sandboxMode: "read-only",
        configHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
    expect(events.map((event) => event.type)).toEqual([
      "started",
      "thread",
      "turn.completed",
      "completed",
    ]);
  });

  it("resumes the exact Workflow thread and passes only the task gateway MCP server", async () => {
    const clientFactory = vi.fn(({ options }) => {
      if (options.resume) expect(options.resume).toBe("session-existing");
      expect(options.mcpServers).toEqual({
        workflow: expect.objectContaining({
          command: "workflow-mcp",
          args: ["--stdio"],
          env: expect.objectContaining({ WORKFLOW_ALLOWED_TOOLS: "source.read,jira.getIssue" }),
          tools: [
            { name: "source.read", permission_policy: "always_ask" },
            { name: "jira.getIssue", permission_policy: "always_ask" },
          ],
        }),
      });
      expect(options.tools).toEqual(["mcp__workflow__source.read", "mcp__workflow__jira.getIssue"]);
      return queryFrom([resultMessage("session-existing")]);
    });
    const runtime = new ClaudeAgentSdkRuntime({ auth, clientFactory });
    await runtime.execute({
      ...input({
        runId: "run-seed",
        workflowGateway: {
          id: "workflow",
          command: "workflow-mcp",
          args: ["--stdio"],
          allowedTools: ["source.read", "jira.getIssue"],
        },
      }),
      onEvent: () => undefined,
    });

    const result = await runtime.resume(
      {
        ...input({
          runId: "run-resume",
          workflowGateway: {
            id: "workflow",
            command: "workflow-mcp",
            args: ["--stdio"],
            allowedTools: ["source.read", "jira.getIssue"],
          },
        }),
      },
      "session-existing",
    );

    expect(result).toMatchObject({
      status: "completed",
      runId: "run-resume",
      threadId: "session-existing",
    });
  });

  it("maps gateway permission requests and denies non-gateway tools without leaking credentials", async () => {
    const events: AgentRuntimeEvent[] = [];
    const clientFactory = vi.fn(() => queryFrom([resultMessage()]));
    const runtime = new ClaudeAgentSdkRuntime({ auth, clientFactory });
    const result = await runtime.execute({
      ...input({
        workflowGateway: {
          id: "workflow",
          command: "workflow-mcp",
          args: [],
          allowedTools: ["source.read"],
        },
      }),
      onEvent: (event) => events.push(event),
    });
    const params = clientFactory.mock.calls[0][0];
    await expect(
      params.options.canUseTool(
        "mcp__workflow__source.read",
        { path: "/repo/a" },
        { signal: new AbortController().signal },
      ),
    ).resolves.toEqual({ behavior: "allow" });
    await expect(
      params.options.canUseTool(
        "Bash",
        { command: "cat secret", apiKey: "sk-test-secret" },
        { signal: new AbortController().signal },
      ),
    ).resolves.toMatchObject({ behavior: "deny" });

    expect(events.filter((event) => event.type.startsWith("permission"))).toEqual([
      expect.objectContaining({
        type: "permission.requested",
        permission: "mcp",
        toolName: "mcp__workflow__source.read",
      }),
      expect.objectContaining({
        type: "permission.requested",
        permission: "bash",
        toolName: "Bash",
      }),
      expect.objectContaining({
        type: "permission.denied",
        toolName: "Bash",
        errorCode: "E_AGENT_RUNTIME_PERMISSION_DENIED",
      }),
    ]);
    expect(JSON.stringify({ result, events })).not.toContain("sk-test-secret");
  });

  it("supports explicit enterprise/proxy credentials without inheriting the parent environment", () => {
    const enterprise = buildClaudeQueryOptions(
      input(),
      {
        auth: {
          kind: "enterprise-provider",
          env: { AWS_REGION: "us-east-1", CLAUDE_CODE_USE_BEDROCK: "1" },
        },
      },
      new AbortController(),
      vi.fn(async () => undefined),
    );
    expect(enterprise.env).toMatchObject({ AWS_REGION: "us-east-1", CLAUDE_CODE_USE_BEDROCK: "1" });
    expect(enterprise.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(enterprise.env).not.toHaveProperty("CLAUDE_CONFIG_DIR", process.env.CLAUDE_CONFIG_DIR);

    const proxy = buildClaudeQueryOptions(
      input(),
      { auth: { kind: "local-proxy", baseUrl: "http://127.0.0.1:8080", apiKey: "proxy-secret" } },
      new AbortController(),
      vi.fn(async () => undefined),
    );
    expect(proxy.env).toMatchObject({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:8080",
      ANTHROPIC_API_KEY: "proxy-secret",
    });
  });

  it("rejects a consumer OAuth/login session even if the SDK reports it during startup", async () => {
    const runtime = new ClaudeAgentSdkRuntime({
      auth,
      clientFactory: () =>
        queryFrom([
          { type: "system", subtype: "init", session_id: "session-oauth", apiKeySource: "oauth" },
        ]),
    });
    await expect(runtime.execute(input())).resolves.toMatchObject({
      status: "failed",
      errorCode: "E_CLAUDE_CONSUMER_AUTH_DENIED",
    });
  });

  it("rejects an unclassified SDK credential source for an API-key runtime", async () => {
    const runtime = new ClaudeAgentSdkRuntime({
      auth,
      clientFactory: () =>
        queryFrom([
          { type: "system", subtype: "init", session_id: "session-none", apiKeySource: "none" },
        ]),
    });
    await expect(runtime.execute(input())).resolves.toMatchObject({
      status: "failed",
      errorCode: "E_CLAUDE_CONSUMER_AUTH_DENIED",
    });
  });

  it("fails closed when authentication is not explicitly configured", async () => {
    const clientFactory = vi.fn();
    const runtime = new ClaudeAgentSdkRuntime({ clientFactory });
    await expect(runtime.execute(input())).resolves.toMatchObject({
      status: "failed",
      errorCode: "E_CLAUDE_AUTH_REQUIRED",
    });
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it("rejects project hooks, plugins, MCP and permission settings instead of inheriting them", async () => {
    const directory = mkdtempSync(join(tmpdir(), "workflow-claude-project-"));
    mkdirSync(join(directory, ".claude"));
    writeFileSync(join(directory, ".claude", "settings.json"), JSON.stringify({ hooks: {} }));
    const runtime = new ClaudeAgentSdkRuntime({ auth, clientFactory: () => queryFrom([]) });
    await expect(runtime.execute(input({ workingDirectory: directory }))).resolves.toMatchObject({
      status: "failed",
      errorCode: "E_CLAUDE_PROJECT_SETTINGS_UNSAFE",
    });
  });

  it("cancels only the exact active query and preserves its session id", async () => {
    let release!: () => void;
    const close = vi.fn();
    const runtime = new ClaudeAgentSdkRuntime({
      auth,
      clientFactory: () => ({
        close,
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise((resolve) => {
              release = () => resolve({ done: true, value: undefined });
            }),
        }),
      }),
    });
    const running = runtime.execute(input({ runId: "run-cancel" }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    await runtime.cancel("other-run");
    expect(close).not.toHaveBeenCalled();
    await runtime.cancel("run-cancel");
    release();
    await expect(running).resolves.toMatchObject({
      status: "cancelled",
      runId: "run-cancel",
      errorCode: "E_AGENT_RUNTIME_CANCELLED",
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("uses a bounded timeout and reports a resumable failed session", async () => {
    const runtime = new ClaudeAgentSdkRuntime({
      auth,
      defaultTimeoutMs: 5,
      clientFactory: () => {
        let finish!: () => void;
        const close = vi.fn(() => finish());
        return {
          close,
          [Symbol.asyncIterator]: () => {
            let first = true;
            return {
              next: () => {
                if (first) {
                  first = false;
                  return Promise.resolve({
                    done: false as const,
                    value: {
                      type: "system",
                      subtype: "init",
                      session_id: "session-timeout",
                      apiKeySource: "ANTHROPIC_API_KEY",
                    },
                  });
                }
                return new Promise((resolve) => {
                  finish = () => resolve({ done: true as const, value: undefined });
                });
              },
            };
          },
        };
      },
    });
    await expect(runtime.execute(input({ runId: "run-timeout" }))).resolves.toMatchObject({
      status: "failed",
      threadId: "session-timeout",
      errorCode: "E_AGENT_RUNTIME_TIMEOUT",
    });
  });

  it("fails closed on SDK effective configuration drift and binds resume to the original task", async () => {
    const driftRuntime = new ClaudeAgentSdkRuntime({
      auth,
      clientFactory: () =>
        queryFrom([
          {
            type: "system",
            subtype: "init",
            session_id: "session-drift",
            apiKeySource: "ANTHROPIC_API_KEY",
            tools: ["Bash"],
          },
        ]),
    });
    await expect(driftRuntime.execute(input())).resolves.toMatchObject({
      status: "failed",
      errorCode: "E_CLAUDE_EFFECTIVE_CONFIG_DENIED",
    });

    const clientFactory = vi.fn(() => queryFrom([resultMessage("session-bound")]));
    const runtime = new ClaudeAgentSdkRuntime({ auth, clientFactory });
    await runtime.execute(input({ taskId: "task-owner", runId: "run-owner" }));
    await expect(
      runtime.resume(input({ taskId: "task-other", runId: "run-other" }), "session-bound"),
    ).resolves.toMatchObject({ status: "failed", errorCode: "E_CLAUDE_SESSION_BINDING_DENIED" });
    expect(clientFactory).toHaveBeenCalledTimes(1);
  });

  it("does not report a successful run when required audit persistence fails", async () => {
    const clientFactory = vi.fn(() => queryFrom([resultMessage()]));
    const runtime = new ClaudeAgentSdkRuntime({ auth, clientFactory });
    await expect(
      runtime.execute({
        ...input(),
        onEvent: async () => {
          throw new Error("audit unavailable");
        },
      }),
    ).resolves.toMatchObject({
      status: "failed",
      errorCode: "E_AGENT_RUNTIME_AUDIT_PERSIST_FAILED",
    });
    expect(clientFactory).not.toHaveBeenCalled();
  });

  it("rejects undeclared gateway tools, user/local setting sources and workspace writes by default", async () => {
    expect(() =>
      buildClaudeQueryOptions(
        input({
          workflowGateway: {
            id: "workflow",
            command: "workflow-mcp",
            args: [],
            allowedTools: ["python.exec"],
          },
        }),
        { auth },
        new AbortController(),
        vi.fn(async () => undefined),
      ),
    ).toThrow("E_AGENT_RUNTIME_PERMISSION_DENIED");
    expect(() =>
      buildClaudeQueryOptions(
        input({ sandboxMode: "workspace-write" }),
        { auth },
        new AbortController(),
        vi.fn(async () => undefined),
      ),
    ).toThrow("E_AGENT_RUNTIME_WRITE_SANDBOX_DENIED");
    expect(() =>
      buildClaudeQueryOptions(
        input(),
        { auth, settingSources: ["project", "user"] as never },
        new AbortController(),
        vi.fn(async () => undefined),
      ),
    ).toThrow("E_CLAUDE_SETTING_SOURCE_DENIED");
  });
});
