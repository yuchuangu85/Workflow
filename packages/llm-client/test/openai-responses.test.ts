import { afterEach, describe, expect, it, vi } from "vitest";
import { LlmClient, type LlmAuditEvent, type LlmProvider, type ToolChatMessage } from "../src";

const messages = [{ role: "user", content: "Reply with OK" }] as const;
const provider = {
  id: "responses",
  kind: "api",
  protocol: "openai-responses",
  apiKey: "vault://responses-key",
  model: "test-responses-model",
} satisfies LlmProvider;

const text = (...parts: string[]) => ({
  type: "message",
  role: "assistant",
  content: parts.map((part) => ({ type: "output_text", text: part })),
});
const call = {
  type: "function_call",
  id: "fc_item",
  call_id: "call_host",
  name: "lookup",
  arguments: '{"name":"current"}',
  status: "completed",
};
const response = (...output: unknown[]) =>
  Response.json({
    status: "completed",
    model: provider.model,
    output,
    usage: { input_tokens: 12, output_tokens: 4 },
  });

function setup(apiProvider: LlmProvider = provider, allowExternalApi = true) {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const audit: LlmAuditEvent[] = [];
  const client = new LlmClient({
    providers: [apiProvider],
    allowExternalApi,
    allowedExternalOrigins: ["https://api.openai.com"],
    resolveVault: async () => "test-vault-secret",
    onAudit: (event) => audit.push(event),
  });
  return { fetch, client, audit };
}

const toolOptions = { runId: "responses-run", turn: 1, retries: 0 };
const tools = [
  {
    name: "lookup",
    description: "Look up a fixture",
    inputSchema: { type: "object", properties: { name: { type: "string" } } },
  },
];

afterEach(() => vi.unstubAllGlobals());

describe("OpenAI Responses transport", () => {
  it("sends a normal connection check without forcing a token cap; normalizes raw HTTP text and usage", async () => {
    const { client, fetch, audit } = setup();
    fetch.mockResolvedValueOnce(response({ type: "reasoning", summary: [] }, text("O"), text("K")));
    await expect(client.chat([...messages], { retries: 0 })).resolves.toMatchObject({
      content: "OK",
      model: provider.model,
      providerId: provider.id,
      usage: { promptTokens: 12, completionTokens: 4 },
    });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(init).toMatchObject({
      method: "POST",
      redirect: "manual",
      headers: { authorization: "Bearer test-vault-secret" },
    });
    expect(JSON.parse(init!.body as string)).toEqual({
      model: provider.model,
      input: messages,
      store: false,
    });
    expect(audit.map((event) => event.type)).toEqual([
      "llm.egress",
      "llm.started",
      "llm.completed",
    ]);
    expect(audit[0]).toMatchObject({ target: "https://api.openai.com", permitted: true });
    expect(JSON.stringify(audit)).not.toMatch(/Reply with OK|test-vault-secret/);
  });

  it("maps host function definitions, calls and results across stateless tool turns", async () => {
    const endpoint = "http://127.0.0.1:12345/proxy/v1/responses?route=local";
    const { client, fetch } = setup({ ...provider, baseUrl: endpoint });
    fetch.mockResolvedValueOnce(response(call)).mockResolvedValueOnce(response(text("done")));
    const first = await client.nextToolTurn(messages, tools, { ...toolOptions, maxTokens: 512 });
    expect(first).toMatchObject({
      finishReason: "tool_calls",
      assistantText: "",
      toolCalls: [{ callId: "call_host", name: "lookup", input: { name: "current" } }],
    });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(endpoint);
    expect(JSON.parse(init!.body as string)).toMatchObject({
      max_output_tokens: 512,
      input: messages,
      tools: [
        {
          type: "function",
          name: tools[0].name,
          description: tools[0].description,
          parameters: tools[0].inputSchema,
          strict: false,
        },
      ],
    });
    const toolResult = {
      callId: "call_host",
      toolName: "lookup",
      ok: false,
      summary: "Not found",
      errorCode: "E_NOT_FOUND",
      retryable: false,
      attempts: 1,
    };
    const history: ToolChatMessage[] = [
      ...messages,
      { role: "assistant", content: first.assistantText, toolCalls: first.toolCalls },
      { role: "tool", toolResult },
    ];
    await expect(
      client.nextToolTurn(history, tools, { ...toolOptions, turn: 2 }),
    ).resolves.toMatchObject({
      assistantText: "done",
      toolCalls: [],
      finishReason: "stop",
      usage: { promptTokens: 12, completionTokens: 4 },
    });
    const sent = JSON.parse(fetch.mock.calls[1][1]!.body as string);
    expect(sent.input).toEqual([
      ...messages,
      { type: "function_call", call_id: call.call_id, name: call.name, arguments: call.arguments },
      { type: "function_call_output", call_id: call.call_id, output: JSON.stringify(toolResult) },
    ]);
    expect(sent).not.toHaveProperty("previous_response_id");
  });

  it("round-trips dotted tool names without colliding with valid host names", async () => {
    const { client, fetch } = setup();
    const dottedName = "jira.lookup";
    const inventory = [
      { ...tools[0], name: dottedName },
      { ...tools[0], name: "jira_lookup" },
    ];
    let wireName: string;
    fetch
      .mockImplementationOnce(async (_url, init) => {
        const sent = JSON.parse(init!.body as string);
        wireName = sent.tools[0].name;
        expect(wireName).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
        expect(sent.tools[1].name).toBe("jira_lookup");
        expect(wireName).not.toBe(sent.tools[1].name);
        return response({ ...call, name: wireName });
      })
      .mockResolvedValueOnce(response(text("done")));
    const first = await client.nextToolTurn(messages, inventory, toolOptions);
    expect(first.toolCalls[0].name).toBe(dottedName);
    await client.nextToolTurn(
      [
        ...messages,
        { role: "assistant", toolCalls: first.toolCalls },
        {
          role: "tool",
          toolResult: {
            callId: call.call_id,
            toolName: dottedName,
            ok: true,
            summary: "found",
            attempts: 1,
          },
        },
      ],
      inventory,
      { ...toolOptions, turn: 2 },
    );
    const sent = JSON.parse(fetch.mock.calls[1][1]!.body as string);
    expect(sent.input[1]).toMatchObject({ name: wireName!, call_id: call.call_id });
  });

  it.each([
    ["malformed arguments", { status: "completed", output: [{ ...call, arguments: "bad" }] }],
    ["duplicate call IDs", { status: "completed", output: [call, { ...call, id: "fc_other" }] }],
    ["incomplete output", { status: "incomplete", output: [call] }],
  ])("rejects %s before returning any host Tool Call", async (_name, body) => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json(body));
    await expect(client.nextToolTurn(messages, tools, toolOptions)).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
  });

  it("aborts an outstanding request on the configured timeout", async () => {
    const { client, fetch } = setup({ ...provider, timeoutMs: 25 });
    fetch.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
    );
    await expect(client.chat([...messages], { retries: 0 })).rejects.toMatchObject({
      code: "E_TIMEOUT",
    });
    expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it("enforces external approval and does not follow redirects", async () => {
    const blocked = setup(provider, false);
    await expect(blocked.client.chat([...messages])).rejects.toMatchObject({
      code: "E_PERMISSION",
    });
    expect(blocked.fetch).not.toHaveBeenCalled();
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(
      new Response(null, {
        status: 307,
        headers: { location: "https://other.example/v1/responses" },
      }),
    );
    await expect(client.chat([...messages], { retries: 0 })).rejects.toMatchObject({
      code: "E_SERVER",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]?.redirect).toBe("manual");
  });
});
