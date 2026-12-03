import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeRegistry,
  loadDeclarative,
  type AgentRuntimeProvider,
} from "@jira/agent-runtime";
import { AgentService } from "../src/agent-service";
import { runtimeInvocationIdentity } from "../src/agent-runtime-checkpoint";

function service(registry: AgentRuntimeRegistry): AgentService {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-codex-agent-service-"));
  return new AgentService(path.join(root, "agents"), path.join(root, "state.json"), {
    runtimeRegistry: registry,
    workflowGateway: {
      id: "workflow",
      command: "/usr/local/bin/workflow-mcp",
      args: ["--stdio"],
      allowedTools: ["jira.getIssue", "skill.load", "python.run", "source.read"],
    },
  });
}

const manifest = {
  agentManifest: 1 as const,
  id: "codex-review",
  name: "Codex Review",
  version: "1.0.0",
  category: ["anr"],
  description: "Codex read-only review",
  match: { anyOf: [{ field: "keyword" as const, in: ["ANR"] }] },
  prompt: "检查 ANR 根因并给出证据。",
  tools: {
    allow: ["jira.getIssue", "skill.load", "python.run", "source.read"],
    deny: ["python.run"],
    requiresApproval: ["skill.load"],
  },
  runtime: { provider: "codex-test", mode: "read-only" as const },
};

function result() {
  return JSON.stringify({
    agentId: "codex-review",
    hypotheses: [],
    suspects: [],
    confidence: 0.9,
    evidenceRefs: ["summary"],
  });
}

describe("AgentService Codex Runtime integration", () => {
  it("routes a runtime manifest through the registry and passes read-only/gateway context", async () => {
    const execute = vi.fn(async (input) => ({
      status: "completed" as const,
      runId: input.runId,
      threadId: "thread-1",
      finalResponse: result(),
    }));
    const provider: AgentRuntimeProvider = { id: "codex-test", execute, cancel: vi.fn() };
    const registry = new AgentRuntimeRegistry();
    registry.register(provider);
    const agents = service(registry);
    agents.save(manifest);

    const runtimeEvents: string[] = [];
    const [analysis] = await agents.analyze(
      {
        taskId: "task-1",
        ticket: { key: "MX-1", title: "ANR" },
        evidence: { summary: "main thread blocked", keywords: ["ANR"] },
        sourceRepository: { id: "repo", path: "/repo" },
        providerProfileSnapshot: {
          snapshotId: "snapshot-1",
          profileId: "codex-profile",
          profileRevision: 2,
          source: "native-config",
          transport: "none",
          runtime: "codex-sdk",
          providerName: "codex-local",
          configHash: "a".repeat(64),
          permissions: ["read"],
          mcpTools: ["jira.getIssue", "skill.load", "python.run", "source.read"],
          skillIds: [],
          externalDataBoundary: { jira: true, logs: true, source: true, network: false },
          fallback: { enabled: false, providerIds: [], requireExplicitApproval: true },
          capturedAt: "2026-09-11T00:00:00.000Z",
        },
        onRuntimeEvent: (event) => {
          runtimeEvents.push(event.type);
        },
      },
      [manifest.id],
    );

    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        agentId: manifest.id,
        sandboxMode: "read-only",
        workingDirectory: "/repo",
        workflowGateway: expect.objectContaining({
          allowedTools: ["jira.getIssue", "source.read"],
        }),
        outputSchema: expect.objectContaining({ type: "object" }),
        providerProfileSnapshot: expect.objectContaining({
          snapshotId: "snapshot-1",
          profileRevision: 2,
        }),
      }),
    );
    const outputSchema = execute.mock.calls[0]?.[0].outputSchema as Record<string, unknown>;
    expect(outputSchema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: expect.objectContaining({
        agentId: expect.objectContaining({ type: "string" }),
        hypotheses: expect.objectContaining({ type: "array" }),
        suspects: expect.objectContaining({ type: "array" }),
        confidence: expect.objectContaining({ minimum: 0, maximum: 1 }),
        evidenceRefs: expect.objectContaining({ type: "array" }),
      }),
    });
    expect(runtimeEvents).toEqual(["egress.requested", "egress.sent", "egress.completed"]);
    expect(analysis).toMatchObject({
      agentId: manifest.id,
      runtime: { providerId: "codex-test", threadId: "thread-1", status: "completed" },
    });
    expect(
      analysis.evidenceRefs.some((ref) => ref.startsWith("runtime:agent-task-1-codex-review-")),
    ).toBe(true);
  });

  it("resumes the persisted run/thread pair and fails closed when the provider is missing", async () => {
    const resume = vi.fn(async (input, threadId) => ({
      status: "completed" as const,
      runId: input.runId,
      threadId,
      finalResponse: result(),
    }));
    const registry = new AgentRuntimeRegistry();
    registry.register({ id: "codex-test", execute: vi.fn(), resume, cancel: vi.fn() });
    const agents = service(registry);
    agents.save(manifest);

    const input = {
      taskId: "task-resume",
      ticket: { key: "MX-2", title: "ANR" },
      evidence: { summary: "resume", keywords: ["ANR"] },
      runtimeExecutionId: "execution-resume",
    };
    const invocation = runtimeInvocationIdentity(
      input,
      loadDeclarative(manifest).descriptor,
      "codex-test",
    );
    await agents.analyze(
      {
        ...input,
        runtimeRecoveries: [
          {
            runId: "persisted-run",
            threadId: "persisted-thread",
            taskId: input.taskId,
            status: "failed",
            invocation,
          },
        ],
      },
      [manifest.id],
    );
    expect(resume).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "persisted-run", threadId: "persisted-thread" }),
      "persisted-thread",
    );

    const missing = service(new AgentRuntimeRegistry());
    missing.save(manifest);
    await expect(
      missing.analyze(
        {
          taskId: "task-missing",
          ticket: { key: "MX-3", title: "ANR" },
          evidence: { summary: "x" },
        },
        [manifest.id],
      ),
    ).rejects.toThrow("Agent Runtime 不可用");
  });

  it("cancels every active runtime for one task without touching another task", async () => {
    let release!: () => void;
    const cancel = vi.fn(async () => {
      release?.();
    });
    const execute = vi.fn(
      (input) =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              status: "cancelled" as const,
              runId: input.runId,
              finalResponse: "",
              errorCode: "E_AGENT_RUNTIME_CANCELLED",
            });
        }),
    );
    const registry = new AgentRuntimeRegistry();
    registry.register({ id: "codex-test", execute, cancel });
    const agents = service(registry);
    agents.save(manifest);
    const running = agents.analyze(
      { taskId: "task-cancel", ticket: { key: "MX-4", title: "ANR" }, evidence: { summary: "x" } },
      [manifest.id],
    );
    await vi.waitFor(() => expect(execute).toHaveBeenCalled());

    agents.cancelTask("other-task");
    expect(cancel).not.toHaveBeenCalled();
    agents.cancelTask("task-cancel");
    expect(cancel).toHaveBeenCalledTimes(1);
    await expect(running).rejects.toThrow("Agent Runtime 未成功完成: E_AGENT_RUNTIME_CANCELLED");
  });
});
