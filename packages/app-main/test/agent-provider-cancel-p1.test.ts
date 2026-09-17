import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it, vi } from "vitest";
import type { LlmToolTurnClient } from "@jira/llm-client";
import { AgentService } from "../src/agent-service";
import { createLlmToolLoopProvider, type ToolLoopEvent } from "@jira/agent-runtime";

const manifest = {
  agentManifest: 1 as const,
  id: "provider-cancel",
  name: "Provider Cancel",
  version: "1.0.0",
  category: ["test"],
  description: "Provider cancellation fixture",
  match: { anyOf: [{ field: "keyword" as const, in: ["provider-cancel"] }] },
  parallelizable: true,
  handoff: { accepts: [], emits: [] },
  tools: { allow: ["test_tool"] },
  prompt: "Return the requested analysis.",
};

const tools = [
  {
    name: "test_tool",
    description: "Controlled test tool",
    inputSchema: { type: "object", additionalProperties: false },
  },
];

function result(agentId = manifest.id) {
  return {
    providerId: "controlled",
    model: "test",
    assistantText: JSON.stringify({
      agentId,
      hypotheses: [],
      suspects: [],
      confidence: 0.8,
      evidenceRefs: ["summary"],
    }),
    toolCalls: [],
    finishReason: "stop",
    usage: { promptTokens: 1, completionTokens: 1 },
    latencyMs: 1,
    fallbackUsed: [],
  };
}

function service(client: LlmToolTurnClient) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-provider-cancel-p1-"));
  const provider = createLlmToolLoopProvider({ client, tools, providerId: "controlled" });
  const agents = new AgentService(path.join(root, "agents"), path.join(root, "state.json"), {
    toolLoop: {
      provider,
      executor: {
        async execute(call) {
          return {
            kind: "read" as const,
            callId: call.callId,
            toolName: call.name,
            ok: true,
            summary: "executed",
            attempts: 1,
          };
        },
      },
    },
  });
  agents.save(manifest);
  return agents;
}

function input(taskId: string, onToolLoopEvent?: (event: ToolLoopEvent) => void | Promise<void>) {
  return {
    taskId,
    ticket: { key: "MX-1", title: "Provider cancellation" },
    evidence: { summary: "provider-cancel", keywords: ["provider-cancel"] },
    ...(onToolLoopEvent ? { onToolLoopEvent } : {}),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("P1-02 AgentService provider cancellation", () => {
  it("passes the task signal to LlmClient, cancels only one task, and leaves a later run usable", async () => {
    const calls: Array<{ taskId: string; signal?: AbortSignal }> = [];
    const pending = deferred<ReturnType<typeof result>>();
    const client: LlmToolTurnClient = {
      nextToolTurn: vi.fn(async (_messages, _tools, options) => {
        calls.push({
          taskId: options.runId.includes("task-cancel") ? "task-cancel" : "task-later",
          signal: options.signal,
        });
        if (options.runId.includes("task-cancel")) return pending.promise;
        return result();
      }),
    };
    const agents = service(client);

    const cancelledRun = agents.analyze(input("task-cancel"), [manifest.id]);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const normalRun = agents.analyze(input("task-later"), [manifest.id]);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect((calls[0]!.signal as AbortSignal).aborted).toBe(false);
    expect((calls[1]!.signal as AbortSignal).aborted).toBe(false);

    agents.cancelTask("task-cancel");
    expect(calls[0]!.signal?.aborted).toBe(true);
    pending.reject(new DOMException("The operation was aborted", "AbortError"));

    await expect(cancelledRun).rejects.toThrow("Agent Tool Loop 未完成: cancelled");
    await expect(normalRun).resolves.toMatchObject([{ agentId: manifest.id }]);
    expect(calls[1]!.signal?.aborted).toBe(false);
  });

  it("does not execute a returned Tool Call after cancellation", async () => {
    const turnPersisted = deferred<void>();
    let executions = 0;
    let calls = 0;
    const client: LlmToolTurnClient = {
      nextToolTurn: vi.fn(async () => {
        calls += 1;
        return {
          ...result(),
          assistantText: "Read before cancellation",
          toolCalls: [{ callId: "call-1", name: "test_tool", input: {} }],
          finishReason: "tool_calls",
        };
      }),
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-provider-cancel-tools-p1-"));
    const provider = createLlmToolLoopProvider({ client, tools, providerId: "controlled" });
    const agents = new AgentService(path.join(root, "agents"), path.join(root, "state.json"), {
      toolLoop: {
        provider,
        executor: {
          async execute() {
            executions += 1;
            return {
              kind: "read",
              callId: "call-1",
              toolName: "test_tool",
              ok: true,
              summary: "executed",
              attempts: 1,
            };
          },
        },
      },
    });
    agents.save(manifest);

    const run = agents.analyze(
      input("task-tools", async (event) => {
        if (event.type === "turn") await turnPersisted.promise;
      }),
      [manifest.id],
    );
    await vi.waitFor(() => expect(calls).toBe(1));
    // The loop awaits persistence after receiving the tool call. Cancel at that
    // boundary to prove the host gate wins before executor execution.
    agents.cancelTask("task-tools");
    turnPersisted.resolve();
    await expect(run).rejects.toThrow("Agent Tool Loop 未完成: cancelled");
    expect(executions).toBe(0);
  });
});

describe("P1-02 direct Analyzer and L2 Router cancellation", () => {
  it("does not start a direct Provider when the task is cancelled before its analysis flight", async () => {
    const chat = vi.fn();
    const events: Array<{ type: string; taskId?: string }> = [];
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-direct-pre-cancel-p1-"));
    const agents = new AgentService(path.join(root, "agents"), path.join(root, "state.json"), {
      llm: { listProviders: () => ["controlled"], chat } as never,
      providerId: "controlled",
      onAgentEvent: (event) => events.push(event as { type: string; taskId?: string }),
    });
    agents.save(manifest);

    const run = agents.analyze(input("direct-pre-cancel"), [manifest.id]);
    agents.cancelTask("direct-pre-cancel");

    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(chat).not.toHaveBeenCalled();
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "agent.finish", taskId: "direct-pre-cancel" }),
    );
  });

  it("aborts one direct Analyzer request and suppresses its late result", async () => {
    const pending = new Map<string, ReturnType<typeof deferred<ReturnType<typeof result>>>>();
    const calls: Array<{ taskId: string; signal?: AbortSignal }> = [];
    const events: Array<{ type: string; taskId?: string }> = [];
    const llm = {
      listProviders: () => ["controlled"],
      chat: vi.fn(
        async (
          messages: Array<{ role: string; content: string }>,
          options: { signal?: AbortSignal },
        ) => {
          const user = JSON.parse(messages.find((message) => message.role === "user")!.content) as {
            ticket: { key: string };
          };
          const taskId = user.ticket.key === "MX-CANCEL" ? "direct-cancel" : "direct-later";
          calls.push({ taskId, signal: options.signal });
          const wait = deferred<ReturnType<typeof result>>();
          pending.set(taskId, wait);
          return wait.promise.then((turn) => ({
            content: turn.assistantText,
            providerId: turn.providerId,
            model: turn.model,
            usage: turn.usage,
            latencyMs: turn.latencyMs,
            fallbackUsed: turn.fallbackUsed,
          }));
        },
      ),
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-direct-cancel-p1-"));
    const agents = new AgentService(path.join(root, "agents"), path.join(root, "state.json"), {
      llm: llm as never,
      providerId: "controlled",
      onAgentEvent: (event) => events.push(event as { type: string; taskId?: string }),
    });
    agents.save(manifest);

    const cancelledRun = agents.analyze(
      {
        ...input("direct-cancel"),
        ticket: { key: "MX-CANCEL", title: "Provider cancellation" },
      },
      [manifest.id],
    );
    const laterRun = agents.analyze(
      {
        ...input("direct-later"),
        ticket: { key: "MX-LATER", title: "Provider cancellation" },
      },
      [manifest.id],
    );
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    agents.cancelTask("direct-cancel");
    expect(calls.find((call) => call.taskId === "direct-cancel")?.signal?.aborted).toBe(true);
    expect(calls.find((call) => call.taskId === "direct-later")?.signal?.aborted).toBe(false);
    pending.get("direct-cancel")!.resolve(result());
    pending.get("direct-later")!.resolve(result());

    await expect(cancelledRun).rejects.toMatchObject({ name: "AbortError" });
    await expect(laterRun).resolves.toMatchObject([{ agentId: manifest.id }]);
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "agent.finish", taskId: "direct-cancel" }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "agent.finish", taskId: "direct-later" }),
    );
  });

  it("aborts one L2 route request, emits no late decision, and does not retry", async () => {
    const pending = new Map<string, ReturnType<typeof deferred<string>>>();
    const calls: Array<{ taskId: string; signal?: AbortSignal }> = [];
    const events: Array<{ type: string; decision?: { taskId?: string } }> = [];
    const llm = {
      chat: vi.fn(
        async (
          messages: Array<{ role: string; content: string }>,
          options: { signal?: AbortSignal },
        ) => {
          const user = JSON.parse(messages.find((message) => message.role === "user")!.content) as {
            ticket: { key: string };
          };
          const taskId = user.ticket.key === "MX-ROUTE-CANCEL" ? "route-cancel" : "route-later";
          calls.push({ taskId, signal: options.signal });
          const wait = deferred<string>();
          pending.set(taskId, wait);
          return wait.promise.then((content) => ({
            content,
            providerId: "controlled",
            model: "test",
            usage: { promptTokens: 1, completionTokens: 1 },
            latencyMs: 1,
            fallbackUsed: [],
          }));
        },
      ),
    };
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-route-cancel-p1-"));
    const agents = new AgentService(path.join(root, "agents"), path.join(root, "state.json"), {
      llm: llm as never,
      providerId: "controlled",
      analyzer: {
        analyze: async () => {
          throw new Error("not used");
        },
      },
      onAgentEvent: (event) =>
        events.push(event as { type: string; decision?: { taskId?: string } }),
    });

    const cancelledRoute = agents.route({
      taskId: "route-cancel",
      ticket: { key: "MX-ROUTE-CANCEL", title: "opaque" },
      evidence: {},
    });
    const laterRoute = agents.route({
      taskId: "route-later",
      ticket: { key: "MX-ROUTE-LATER", title: "opaque" },
      evidence: {},
    });
    await vi.waitFor(() => expect(calls).toHaveLength(2));

    agents.cancelTask("route-cancel");
    expect(calls.find((call) => call.taskId === "route-cancel")?.signal?.aborted).toBe(true);
    expect(calls.find((call) => call.taskId === "route-later")?.signal?.aborted).toBe(false);
    const routeJson = JSON.stringify({
      primary: ["general"],
      confidence: 0.8,
      reason: "controlled",
    });
    pending.get("route-cancel")!.resolve(routeJson);
    pending.get("route-later")!.resolve(routeJson);

    await expect(cancelledRoute).rejects.toMatchObject({ name: "AbortError" });
    await expect(laterRoute).resolves.toMatchObject({ source: "l2", primary: ["general"] });
    expect(calls).toHaveLength(2);
    expect(events).not.toContainEqual(
      expect.objectContaining({
        type: "route.decision",
        decision: expect.objectContaining({ taskId: "route-cancel" }),
      }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({
        type: "route.decision",
        decision: expect.objectContaining({ taskId: "route-later" }),
      }),
    );
  });
});
