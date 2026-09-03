import { describe, expect, it } from "vitest";
import {
  runToolLoop,
  type AgentToolCall,
  type AgentToolExecution,
  type ToolLoopEvent,
  type ToolLoopExecutor,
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
    expect(observedEventCounts).toEqual([1, 3]);
    expect(events.map((event) => event.type)).toEqual([
      "started",
      "turn",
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
    expect(events[2]).toMatchObject({ type: "tool-result", callId: "call-list" });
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
      executor: executor(async (toolCall, attempt) => {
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
});

it("persists only renderer-safe script run and artifact metadata", async () => {
  const events: ToolLoopEvent[] = [];
  await runToolLoop({
    runId: "run-script-artifact",
    provider: provider([
      { assistantText: "run", toolCalls: [call("script", "run_skill_script")], finishReason: "tool_calls" },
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
        artifacts: [{ handle: "application-skill-artifact://script-run-1/report.json", path: "report.json", bytes: 8 }],
        durationMs: 12,
        backend: "trusted-local",
        stderr: "secret stderr",
      },
      summary: "script complete",
    })),
    persistence: { append: async (event) => void events.push(event) },
  });

  expect(events).toContainEqual(expect.objectContaining({
    type: "tool-result",
    scriptRun: {
      runId: "script-run-1",
      skillId: "workspace/log-analysis",
      toolName: "analyze-log",
      durationMs: 12,
      backend: "trusted-local",
      artifacts: [{ handle: "application-skill-artifact://script-run-1/report.json", path: "report.json", bytes: 8 }],
    },
  }));
  expect(JSON.stringify(events)).not.toContain("secret stderr");
  expect(JSON.stringify(events)).not.toContain("private output");
});
