import { describe, expect, it } from "vitest";
import {
  interruptedToolCallEvents,
  recoverToolLoop,
  runToolLoop,
  type AgentToolCall,
  type AgentToolExecution,
  type ToolLoopEvent,
  type ToolLoopExecutor,
  type ToolLoopPrivateEvent,
  type ToolLoopProvider,
} from "../src/tool-loop";

function call(callId: string, name = "list_skills"): AgentToolCall {
  return { callId, name, input: {} };
}

function provider(
  turns: Array<{
    assistantText: string;
    toolCalls: AgentToolCall[];
    finishReason: "tool_calls" | "stop";
  }>,
): ToolLoopProvider {
  let index = 0;
  return {
    nextTurn: async () =>
      turns[index++] ?? { assistantText: "done", toolCalls: [], finishReason: "stop" },
  };
}

function executor(
  run: (call: AgentToolCall, attempts: number) => Promise<AgentToolExecution>,
): ToolLoopExecutor {
  const attempts = new Map<string, number>();
  return {
    execute: async (toolCall) => {
      const next = (attempts.get(toolCall.callId) ?? 0) + 1;
      attempts.set(toolCall.callId, next);
      return run(toolCall, next);
    },
  };
}

describe("provider-neutral Tool Loop", () => {
  it("persists unknown script termination as interrupted and never automatically retries or continues the model", async () => {
    const events: ToolLoopEvent[] = [];
    const privateEvents: ToolLoopPrivateEvent[] = [];
    const failure = Object.assign(new Error("termination unconfirmed"), { code: "E_SKILL_TOOL_TERMINATION_UNCONFIRMED" });
    let calls = 0;
    await expect(runToolLoop({
      runId: "unknown-termination",
      provider: { nextTurn: async () => {
        calls++;
        return { assistantText: "run", toolCalls: [call("unknown-call", "run_skill_script")], finishReason: "tool_calls" };
      } },
      executor: { describeCall: () => ({ kind: "script", idempotent: true }), execute: async () => { throw failure; } },
      persistence: { append: async (event, privateEvent) => { events.push(event); if (privateEvent) privateEvents.push(privateEvent); } },
    })).rejects.toBe(failure);
    expect(calls).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: "tool-call", status: "interrupted", idempotent: false, pendingAction: "abandon" });
    const recovery = recoverToolLoop({ runId: "unknown-termination", events, privateEvents });
    expect(recovery.pendingTurn?.calls[0]).toMatchObject({ idempotent: false, status: "interrupted" });
  });

  it("keeps call IDs exact and persists a turn and its result before the next provider turn", async () => {
    const events: ToolLoopEvent[] = [];
    const observedEventCounts: number[] = [];
    let turn = 0;
    const controlledProvider: ToolLoopProvider = {
      nextTurn: async () => {
        turn += 1;
        observedEventCounts.push(events.length);
        return turn === 1
          ? {
              assistantText: "I need the catalog",
              toolCalls: [call("call-list")],
              finishReason: "tool_calls",
            }
          : { assistantText: "final answer", toolCalls: [], finishReason: "stop" };
      },
    };

    const result = await runToolLoop({
      runId: "run-call-id",
      provider: controlledProvider,
      executor: executor(async (toolCall) => ({
        kind: "read",
        callId: toolCall.callId,
        toolName: toolCall.name,
        ok: true,
        output: [{ id: "log-analysis" }],
        summary: "1 Application Skill listed",
      })),
      persistence: { append: async (event) => void events.push(event) },
    });

    expect(result.status).toBe("completed");
    expect(result.toolResults).toEqual([
      expect.objectContaining({ callId: "call-list", toolName: "list_skills", ok: true }),
    ]);
    expect(observedEventCounts).toEqual([1, 6]);
    expect(events.map((event) => event.type)).toEqual([
      "started",
      "turn",
      "tool-call",
      "tool-call",
      "tool-call",
      "tool-result",
      "turn",
      "stopped",
    ]);
    expect(events[1]).toMatchObject({
      type: "turn",
      turn: 1,
      assistantText: "I need the catalog",
      toolCalls: [{ callId: "call-list", name: "list_skills" }],
    });
    expect(events[2]).toMatchObject({ type: "tool-call", callId: "call-list", status: "prepared" });
    expect(events[5]).toMatchObject({ type: "tool-result", callId: "call-list" });
  });

  it("returns partial output after the fourth request for one tool without executing it", async () => {
    let executions = 0;
    const result = await runToolLoop({
      runId: "run-repeated-tool",
      provider: provider([
        { assistantText: "1", toolCalls: [call("c1")], finishReason: "tool_calls" },
        { assistantText: "2", toolCalls: [call("c2")], finishReason: "tool_calls" },
        { assistantText: "3", toolCalls: [call("c3")], finishReason: "tool_calls" },
        { assistantText: "4", toolCalls: [call("c4")], finishReason: "tool_calls" },
      ]),
      executor: executor(async (toolCall) => {
        executions += 1;
        return {
          kind: "read",
          callId: toolCall.callId,
          toolName: toolCall.name,
          ok: true,
          output: {},
          summary: "ok",
        };
      }),
    });

    expect(executions).toBe(3);
    expect(result).toMatchObject({
      status: "partial",
      stopReason: "tool_call_limit",
      stopDetail: { toolName: "list_skills", maxCalls: 3 },
    });
    expect(result.toolResults.at(-1)).toMatchObject({
      callId: "c4",
      ok: false,
      errorCode: "E_TOOL_CALL_LIMIT",
    });
  });

  it("returns unknown-tool errors as results and never lets the provider execute a local tool", async () => {
    const received: string[] = [];
    const result = await runToolLoop({
      runId: "run-unknown-tool",
      provider: provider([
        {
          assistantText: "try it",
          toolCalls: [call("bad", "delete_everything")],
          finishReason: "tool_calls",
        },
      ]),
      executor: {
        execute: async (toolCall) => {
          received.push(toolCall.name);
          return {
            kind: "read",
            callId: toolCall.callId,
            toolName: toolCall.name,
            ok: false,
            summary: "Unknown Application Skill tool",
            errorCode: "E_UNKNOWN_TOOL",
            retryable: false,
          };
        },
      },
    });

    expect(received).toEqual(["delete_everything"]);
    expect(result.toolResults).toEqual([
      expect.objectContaining({ callId: "bad", errorCode: "E_UNKNOWN_TOOL", retryable: false }),
    ]);
  });

  it("retries only retryable Script Tool failures once, never permission/schema/hash/environment failures", async () => {
    let scriptAttempts = 0;
    const retried = await runToolLoop({
      runId: "run-script-retry",
      provider: provider([
        {
          assistantText: "run",
          toolCalls: [call("script", "declared_script")],
          finishReason: "tool_calls",
        },
      ]),
      executor: {
        ...executor(async (toolCall, attempt) => {
          scriptAttempts += 1;
          return attempt === 1
            ? {
                kind: "script",
                callId: toolCall.callId,
                toolName: toolCall.name,
                ok: false,
                summary: "tool timed out",
                errorCode: "E_SKILL_TOOL_TIMEOUT",
                retryable: true,
              }
            : {
                kind: "script",
                callId: toolCall.callId,
                toolName: toolCall.name,
                ok: true,
                output: { answer: "ok" },
                summary: "script completed",
              };
        }),
        describeCall: () => ({ kind: "script", idempotent: true }),
      },
    });
    expect(scriptAttempts).toBe(2);
    expect(retried.toolResults).toEqual([
      expect.objectContaining({ callId: "script", ok: true, attempts: 2 }),
    ]);

    let permissionAttempts = 0;
    const permission = await runToolLoop({
      runId: "run-no-permission-retry",
      provider: provider([
        {
          assistantText: "run",
          toolCalls: [call("permission", "declared_script")],
          finishReason: "tool_calls",
        },
      ]),
      executor: executor(async (toolCall) => {
        permissionAttempts += 1;
        return {
          kind: "script",
          callId: toolCall.callId,
          toolName: toolCall.name,
          ok: false,
          summary: "Trust Grant required",
          errorCode: "E_SKILL_GRANT_REQUIRED",
          retryable: true,
        };
      }),
    });
    expect(permissionAttempts).toBe(1);
    expect(permission.toolResults).toEqual([
      expect.objectContaining({ attempts: 1, errorCode: "E_SKILL_GRANT_REQUIRED" }),
    ]);
  });

  it("stops after eight turns with a durable, explicit partial-result reason", async () => {
    const events: ToolLoopEvent[] = [];
    const turns = Array.from({ length: 8 }, (_, index) => ({
      assistantText: `turn ${index + 1}`,
      toolCalls: [call(`call-${index + 1}`, `tool-${index + 1}`)],
      finishReason: "tool_calls" as const,
    }));
    const result = await runToolLoop({
      runId: "run-turn-limit",
      provider: provider(turns),
      executor: executor(async (toolCall) => ({
        kind: "read",
        callId: toolCall.callId,
        toolName: toolCall.name,
        ok: true,
        output: {},
        summary: "ok",
      })),
      persistence: { append: async (event) => void events.push(event) },
    });

    expect(result).toMatchObject({
      status: "partial",
      turns: 8,
      stopReason: "max_turns",
      stopDetail: { maxTurns: 8 },
    });
    expect(events.at(-1)).toMatchObject({
      type: "stopped",
      snapshot: { state: "partial", stopReason: "max_turns" },
    });
  });

  it("recovers a crash from the last complete Turn and retries only explicit idempotent calls", async () => {
    const events: ToolLoopEvent[] = [];
    const privateEvents: ToolLoopPrivateEvent[] = [];
    let crashAtRunning = true;
    const initialExecutor: ToolLoopExecutor = {
      describeCall: () => ({ kind: "script", idempotent: true }),
      execute: async (toolCall) => ({
        kind: "script",
        callId: toolCall.callId,
        toolName: toolCall.name,
        ok: true,
        summary: "should not execute",
      }),
    };
    await expect(
      runToolLoop({
        runId: "crash-idempotent",
        provider: provider([
          {
            assistantText: "run",
            toolCalls: [call("retry", "run_skill_script")],
            finishReason: "tool_calls",
          },
        ]),
        executor: initialExecutor,
        persistence: {
          append: async (event, privateEvent) => {
            events.push(event);
            if (privateEvent) privateEvents.push(privateEvent);
            if (event.type === "tool-call" && event.status === "running" && crashAtRunning) {
              crashAtRunning = false;
              throw new Error("crash injection");
            }
          },
        },
      }),
    ).rejects.toThrow("crash injection");

    const recovery = recoverToolLoop({ runId: "crash-idempotent", events, privateEvents });
    expect(recovery).toMatchObject({
      resumable: true,
      pendingTurn: { calls: [{ call: { callId: "retry" }, idempotent: true }] },
    });
    expect(interruptedToolCallEvents(recovery, "application_restart")).toHaveLength(1);

    let retried = 0;
    const resumed = await runToolLoop({
      runId: "crash-idempotent",
      recovery,
      provider: provider([{ assistantText: "done", toolCalls: [], finishReason: "stop" }]),
      executor: {
        describeCall: () => ({ kind: "script", idempotent: true }),
        execute: async (toolCall) => {
          retried += 1;
          return {
            kind: "script",
            callId: toolCall.callId,
            toolName: toolCall.name,
            ok: true,
            output: { ok: true },
            summary: "retried",
          };
        },
      },
      persistence: {
        append: async (event, privateEvent) => {
          events.push(event);
          if (privateEvent) privateEvents.push(privateEvent);
        },
      },
    });
    expect(retried).toBe(1);
    expect(resumed).toMatchObject({ status: "completed", turns: 2 });
  });

  it("requires confirmation for an interrupted non-idempotent call and is idempotent across duplicate recovery", async () => {
    const events: ToolLoopEvent[] = [
      {
        type: "started",
        at: "2026-09-03T00:00:00.000Z",
        runId: "manual",
        snapshot: { runId: "manual", state: "running", turns: 0, toolCalls: 0 },
      },
      {
        type: "turn",
        at: "2026-09-03T00:00:01.000Z",
        runId: "manual",
        turn: 1,
        assistantText: "run",
        finishReason: "tool_calls",
        toolCalls: [{ callId: "write", name: "run_skill_script", inputSummary: "{}" }],
        snapshot: { runId: "manual", state: "running", turns: 1, toolCalls: 0 },
      },
      {
        type: "tool-call",
        at: "2026-09-03T00:00:02.000Z",
        runId: "manual",
        turn: 1,
        callId: "write",
        toolName: "run_skill_script",
        kind: "script",
        idempotent: false,
        status: "running",
        attempts: 1,
        snapshot: { runId: "manual", state: "running", turns: 1, toolCalls: 1 },
      },
    ];
    const privateEvents: ToolLoopPrivateEvent[] = [
      {
        type: "turn",
        runId: "manual",
        turn: 1,
        toolCalls: [{ callId: "write", name: "run_skill_script", input: { change: true } }],
      },
    ];
    const recovery = recoverToolLoop({ runId: "manual", events, privateEvents });
    const interrupted = interruptedToolCallEvents(recovery, "application_restart");
    expect(interrupted).toHaveLength(1);
    events.push(...interrupted);
    const duplicate = recoverToolLoop({ runId: "manual", events, privateEvents });
    expect(interruptedToolCallEvents(duplicate, "application_restart")).toEqual([]);
    let executions = 0;
    const result = await runToolLoop({
      runId: "manual",
      recovery: duplicate,
      provider: provider([]),
      executor: {
        execute: async () => {
          executions += 1;
          throw new Error("must not run");
        },
      },
      persistence: { append: async (event) => void events.push(event) },
    });
    expect(executions).toBe(0);
    expect(result.stopReason).toBe("recovery_confirmation_required");
  });

  it("records cancellation as interruption and never publishes a completed result in the cancellation race", async () => {
    const events: ToolLoopEvent[] = [];
    let cancelled = false;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const loop = runToolLoop({
      runId: "cancel-race",
      provider: provider([
        {
          assistantText: "run",
          toolCalls: [call("slow", "run_skill_script")],
          finishReason: "tool_calls",
        },
      ]),
      executor: {
        describeCall: () => ({ kind: "script", idempotent: true }),
        execute: async (toolCall) => {
          await wait;
          return {
            kind: "script",
            callId: toolCall.callId,
            toolName: toolCall.name,
            ok: true,
            summary: "late success",
          };
        },
      },
      persistence: { append: async (event) => void events.push(event) },
      isCancelled: () => cancelled,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    cancelled = true;
    release();
    const result = await loop;
    expect(result.stopReason).toBe("cancelled");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool-call", callId: "slow", status: "interrupted" }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "tool-call", callId: "slow", status: "completed" }),
    );
    expect(events).not.toContainEqual(
      expect.objectContaining({ type: "tool-result", callId: "slow" }),
    );
  });
});

it("persists only renderer-safe script run and artifact metadata", async () => {
  const events: ToolLoopEvent[] = [];
  await runToolLoop({
    runId: "run-script-artifact",
    provider: provider([
      {
        assistantText: "run",
        toolCalls: [call("script", "run_skill_script")],
        finishReason: "tool_calls",
      },
    ]),
    executor: executor(async (toolCall) => ({
      kind: "script",
      callId: toolCall.callId,
      toolName: toolCall.name,
      ok: true,
      output: {
        runId: "script-run-1",
        skillId: "workspace/log-analysis",
        toolName: "analyze-log",
        result: { summary: "private output is only returned to the Provider" },
        artifacts: [
          {
            handle: "application-skill-artifact://script-run-1/report.json",
            path: "report.json",
            bytes: 8,
          },
        ],
        durationMs: 12,
        backend: "trusted-local",
        stderr: "secret stderr",
      },
      summary: "script complete",
    })),
    persistence: { append: async (event) => void events.push(event) },
  });

  expect(events).toContainEqual(
    expect.objectContaining({
      type: "tool-result",
      scriptRun: {
        runId: "script-run-1",
        skillId: "workspace/log-analysis",
        toolName: "analyze-log",
        durationMs: 12,
        backend: "trusted-local",
        artifacts: [
          {
            handle: "application-skill-artifact://script-run-1/report.json",
            path: "report.json",
            bytes: 8,
          },
        ],
      },
    }),
  );
  expect(JSON.stringify(events)).not.toContain("secret stderr");
  expect(JSON.stringify(events)).not.toContain("private output");
});
