import { describe, expect, it } from "vitest";
import {
  createLlmToolLoopProvider,
  runToolLoop,
  type LlmToolDefinition,
  type LlmToolTurnClient,
  type ToolChatMessage,
} from "../src";

const tools: LlmToolDefinition[] = [
  {
    name: "list_skills",
    description: "List Application Skills.",
    inputSchema: { type: "object", additionalProperties: false },
  },
];

describe("LlmToolLoopProvider", () => {
  it("forwards actual fallback provider metadata into the public turn event", async () => {
    const events: Array<{ phase: string; providerId?: string; fallbackUsed?: string[] }> = [];
    const client: LlmToolTurnClient = {
      async nextToolTurn() {
        return {
          providerId: "provider-b",
          model: "mock",
          assistantText: JSON.stringify({ agentId: "general" }),
          toolCalls: [],
          finishReason: "stop",
          usage: { promptTokens: 1, completionTokens: 1 },
          latencyMs: 1,
          fallbackUsed: ["provider-a"],
        };
      },
    };
    await runToolLoop({
      runId: "run-fallback",
      provider: createLlmToolLoopProvider({ client, tools, providerId: "provider-a" }),
      executor: {
        async execute() {
          throw new Error("not called");
        },
      },
      onProviderTurn: (event) => events.push(event),
    });
    expect(events[0]).toMatchObject({ phase: "requested", providerId: "provider-a" });
    expect(events[1]).toMatchObject({ phase: "sent", providerId: "provider-a" });
    expect(events[2]).toMatchObject({
      phase: "completed",
      providerId: "provider-b",
      fallbackUsed: ["provider-a"],
    });
  });

  it("retains assistant tool_calls and host Tool Results in the next provider turn", async () => {
    const histories: ToolChatMessage[][] = [];
    const client: LlmToolTurnClient = {
      async nextToolTurn(messages, receivedTools, options) {
        histories.push(messages.map((message) => ({ ...message })));
        expect(receivedTools).toEqual(tools);
        expect(options).toMatchObject({ runId: "run-llm-adapter", providerId: "provider-a" });
        if (options.turn === 1) {
          return {
            providerId: "provider-a",
            model: "mock",
            assistantText: "Read the catalog first.",
            toolCalls: [{ callId: "catalog-1", name: "list_skills", input: {} }],
            finishReason: "tool_calls",
            usage: { promptTokens: 1, completionTokens: 1 },
            latencyMs: 1,
            fallbackUsed: [],
          };
        }
        return {
          providerId: "provider-a",
          model: "mock",
          assistantText: JSON.stringify({
            agentId: "general",
            hypotheses: [],
            suspects: [],
            confidence: 0.9,
            evidenceRefs: ["catalog"],
          }),
          toolCalls: [],
          finishReason: "stop",
          usage: { promptTokens: 2, completionTokens: 2 },
          latencyMs: 1,
          fallbackUsed: [],
        };
      },
    };
    const result = await runToolLoop({
      runId: "run-llm-adapter",
      provider: createLlmToolLoopProvider({ client, tools, providerId: "provider-a" }),
      executor: {
        async execute(call) {
          expect(call).toEqual({ callId: "catalog-1", name: "list_skills", input: {} });
          return {
            kind: "read",
            callId: call.callId,
            toolName: call.name,
            ok: true,
            output: [{ id: "workspace/log-analysis" }],
            summary: "1 Application Skill listed",
          };
        },
      },
      initialMessages: [{ role: "user", content: "Analyze MX-7." }],
    });

    expect(result).toMatchObject({ status: "completed", stopReason: "provider_stop" });
    expect(histories).toHaveLength(2);
    expect(histories[1]).toContainEqual({
      role: "assistant",
      content: "Read the catalog first.",
      toolCalls: [{ callId: "catalog-1", name: "list_skills", input: {} }],
    });
    expect(histories[1]).toContainEqual({
      role: "tool",
      toolResult: expect.objectContaining({
        callId: "catalog-1",
        toolName: "list_skills",
        ok: true,
        output: [{ id: "workspace/log-analysis" }],
      }),
    });
  });
});
