import { afterEach, describe, expect, it, vi } from "vitest";
import { LlmClient, type ToolChatMessage } from "../src";

const name = "jira.search";
const tools = [{ name, description: "Search", inputSchema: { type: "object" } }];
const messages: ToolChatMessage[] = [{ role: "user", content: "Find the fixture." }];
const options = { runId: "portable-test", turn: 1, retries: 0 };

afterEach(() => vi.unstubAllGlobals());

describe("portable names for strict HTTP tool APIs", () => {
  it.each(["openai-compatible", "anthropic"] as const)(
    "round-trips host names through %s",
    async (protocol) => {
      const anth = protocol === "anthropic";
      const fetch = vi.fn<typeof globalThis.fetch>();
      vi.stubGlobal("fetch", fetch);
      let wire = "";
      fetch
        .mockImplementationOnce(async (url, init) => {
          expect(url).toBe(
            anth ? "http://localhost/v1/messages" : "http://localhost/v1/chat/completions",
          );
          const request = JSON.parse(init!.body as string);
          wire = anth ? request.tools[0].name : request.tools[0].function.name;
          expect(wire).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
          expect(wire).not.toBe(name);
          return Response.json(
            anth
              ? {
                  stop_reason: "tool_use",
                  content: [{ type: "tool_use", id: "call_1", name: wire, input: {} }],
                }
              : {
                  choices: [
                    {
                      finish_reason: "tool_calls",
                      message: {
                        tool_calls: [
                          {
                            id: "call_1",
                            type: "function",
                            function: { name: wire, arguments: "{}" },
                          },
                        ],
                      },
                    },
                  ],
                },
          );
        })
        .mockResolvedValueOnce(
          Response.json(
            anth
              ? { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] }
              : {
                  choices: [{ finish_reason: "stop", message: { content: "done" } }],
                },
          ),
        );
      const client = new LlmClient({
        providers: [{ id: "test", kind: "api", protocol, baseUrl: "http://localhost/v1" }],
        portableToolNames: true,
      });
      const first = await client.nextToolTurn(messages, tools, options);
      expect(first.toolCalls).toEqual([{ name, callId: "call_1", input: {} }]);
      const toolResult = {
        callId: "call_1",
        toolName: name,
        ok: true,
        summary: "fixture",
        retryable: false,
        attempts: 1,
      };
      await expect(
        client.nextToolTurn(
          [
            ...messages,
            { role: "assistant", toolCalls: first.toolCalls },
            { role: "tool", toolResult },
          ],
          tools,
          { ...options, turn: 2 },
        ),
      ).resolves.toMatchObject({ assistantText: "done" });
      const history = JSON.parse(fetch.mock.calls[1][1]!.body as string).messages;
      expect(anth ? history[1].content[0].name : history[1].tool_calls[0].function.name).toBe(wire);
    },
  );
});
