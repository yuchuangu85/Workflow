import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MAX_INPUT_RATIO,
  DEFAULT_MODEL_WINDOW_TOKENS,
  LlmClient,
  prepareChatContext,
  prepareToolContext,
  type LlmAuditEvent,
  type LlmContextBudgetOptions,
  type LlmUsageEvent,
} from "../src";
import type { ChatMessage, LlmToolDefinition, ToolChatMessage } from "../src/types";

type RequestRecord = { url: string; body: Record<string, unknown> };

let server: http.Server;
let baseUrl = "";
const requests: RequestRecord[] = [];

beforeAll(async () => {
  server = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      requests.push({ url: request.url ?? "", body: parsed });
      if (parsed.model === "large-window") {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: "retry on fallback" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          model: "budget-model",
          choices: [{ message: { content: "ok", tool_calls: [] }, finish_reason: "stop" }],
          usage: { prompt_tokens: 7, completion_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests.length = 0;
});

function client(options: {
  audits?: LlmAuditEvent[];
  usage?: LlmUsageEvent[];
  contextBudget: LlmContextBudgetOptions;
}): LlmClient {
  return new LlmClient({
    providers: [
      {
        id: "local",
        kind: "api",
        protocol: "openai-compatible",
        baseUrl,
        model: "budget-model",
      },
    ],
    contextBudget: options.contextBudget,
    onAudit: options.audits ? (event) => options.audits?.push(event) : undefined,
    onUsage: options.usage ? (event) => options.usage?.push(event) : undefined,
  });
}

function sentMessages(record: RequestRecord): Array<Record<string, unknown>> {
  return record.body.messages as Array<Record<string, unknown>>;
}

describe("LLM context budget", () => {
  it("uses the documented default 80% of a 128k model window", () => {
    const prepared = prepareChatContext([{ role: "user", content: "small" }]);
    expect(prepared.evidence).toMatchObject({
      modelWindowTokens: DEFAULT_MODEL_WINDOW_TOKENS,
      modelWindowSource: "default",
      maxInputRatio: DEFAULT_MAX_INPUT_RATIO,
      hardLimitTokens: 102_400,
      trimmedMessageCount: 0,
    });
  });

  it("uses a byte-for-token upper bound for CJK and emoji instead of undercounting them", () => {
    for (const content of ["界".repeat(30), "😀".repeat(30)]) {
      expect(() =>
        prepareChatContext([{ role: "user", content }], { modelWindowTokens: 200 }),
      ).toThrow("LLM input exceeds the context budget and cannot be trimmed safely");
    }
  });

  it("trims lower-priority assistant content and then the oldest historical turn", async () => {
    const audits: LlmAuditEvent[] = [];
    const usage: LlmUsageEvent[] = [];
    const secret = "OLD_SECRET_CONTENT_".repeat(30);
    const messages: ChatMessage[] = [
      { role: "system", content: "required policy" },
      { role: "user", content: secret },
      { role: "assistant", content: "old assistant ".repeat(30) },
      { role: "user", content: "latest required question" },
    ];

    await client({ audits, usage, contextBudget: { modelWindowTokens: 300 } }).chat(messages, {
      retries: 0,
    });

    expect(sentMessages(requests[0]!)).toEqual([
      { role: "system", content: "required policy" },
      { role: "user", content: "latest required question" },
    ]);
    const trimmed = audits.find((event) => event.type === "llm.context.trimmed");
    expect(trimmed?.contextBudget).toMatchObject({
      inputKind: "chat",
      modelWindowTokens: 300,
      modelWindowSource: "configured-default",
      maxInputRatio: 0.8,
      hardLimitTokens: 240,
      trimmedMessageCount: 2,
    });
    expect(trimmed?.contextBudget?.finalInputTokens).toBeLessThanOrEqual(240);
    expect(usage[0]?.contextBudget).toEqual(trimmed?.contextBudget);
    expect(JSON.stringify({ audits, usage })).not.toContain(secret);
  });

  it("preserves the latest user and its assistant/tool-result protocol suffix", async () => {
    const messages: ToolChatMessage[] = [
      { role: "user", content: "obsolete " + "x".repeat(500) },
      { role: "assistant", content: "obsolete answer" },
      { role: "user", content: "current request" },
      {
        role: "assistant",
        toolCalls: [{ callId: "call-1", name: "lookup", input: { key: "ABC-1" } }],
      },
      {
        role: "tool",
        toolResult: {
          callId: "call-1",
          toolName: "lookup",
          ok: true,
          summary: "current result",
          attempts: 1,
        },
      },
    ];
    const tools: LlmToolDefinition[] = [
      { name: "lookup", description: "lookup", inputSchema: { type: "object" } },
    ];

    await client({ contextBudget: { modelWindowTokens: 700 } }).nextToolTurn(messages, tools, {
      runId: "budget-run",
      turn: 2,
      retries: 0,
    });

    const sent = sentMessages(requests[0]!);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toEqual({ role: "user", content: "current request" });
    expect(sent[1]).toMatchObject({
      role: "assistant",
      tool_calls: [{ id: "call-1", function: { name: "lookup" } }],
    });
    expect(sent[2]).toMatchObject({ role: "tool", tool_call_id: "call-1" });
  });

  it("includes large tool schemas in the hard limit and records only their redacted size", async () => {
    const audits: LlmAuditEvent[] = [];
    const schemaSecret = "SCHEMA_SECRET_".repeat(40);
    const tools: LlmToolDefinition[] = [
      {
        name: "expensive_tool",
        description: "large schema",
        inputSchema: { type: "object", properties: { payload: { description: schemaSecret } } },
      },
    ];

    await expect(
      client({ audits, contextBudget: { modelWindowTokens: 300 } }).nextToolTurn(
        [{ role: "user", content: "small request" }],
        tools,
        { runId: "schema-budget", turn: 1, retries: 0 },
      ),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });

    expect(requests).toHaveLength(0);
    expect(audits).toEqual([
      expect.objectContaining({
        type: "llm.context.rejected",
        contextBudget: expect.objectContaining({
          inputKind: "tool",
          hardLimitTokens: 240,
          toolSchemaInputTokens: expect.any(Number),
        }),
      }),
    ]);
    expect(audits[0]?.contextBudget?.toolSchemaInputTokens).toBeGreaterThan(240);
    expect(JSON.stringify(audits)).not.toContain(schemaSecret);
  });

  it("re-budgets fallback dispatch using its smaller provider window", async () => {
    const audits: LlmAuditEvent[] = [];
    const usage: LlmUsageEvent[] = [];
    const fallbackClient = new LlmClient({
      providers: [
        {
          id: "primary",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl,
          model: "large-window",
        },
        {
          id: "fallback",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl,
          model: "small-window",
        },
      ],
      defaultProviderId: "primary",
      fallback: { enabled: true, providerIds: ["fallback"], requireExplicitApproval: true },
      contextBudget: {
        modelWindowTokensByProvider: { primary: 2_000, fallback: 500 },
      },
      onAudit: (event) => audits.push(event),
      onUsage: (event) => usage.push(event),
    });
    const messages: ChatMessage[] = [
      { role: "user", content: "old context ".repeat(80) },
      { role: "user", content: "latest request" },
    ];

    const result = await fallbackClient.chat(messages, { retries: 0 });

    expect(result).toMatchObject({ providerId: "fallback", fallbackUsed: ["primary"] });
    const primaryRequest = requests.find((request) => request.body.model === "large-window")!;
    const fallbackRequest = requests.find((request) => request.body.model === "small-window")!;
    expect(sentMessages(primaryRequest)).toHaveLength(2);
    expect(sentMessages(fallbackRequest)).toEqual([{ role: "user", content: "latest request" }]);
    expect(audits).toContainEqual(
      expect.objectContaining({
        type: "llm.context.trimmed",
        providerId: "fallback",
        contextBudget: expect.objectContaining({
          modelWindowTokens: 500,
          modelWindowSource: "provider",
          hardLimitTokens: 400,
        }),
      }),
    );
    expect(usage[0]?.contextBudget).toMatchObject({
      modelWindowTokens: 500,
      modelWindowSource: "provider",
    });
  });

  it("fails closed before an unmapped fallback dispatch when no provider-safe window exists", async () => {
    const audits: LlmAuditEvent[] = [];
    const fallbackClient = new LlmClient({
      providers: [
        {
          id: "primary",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl,
          model: "large-window",
        },
        { id: "fallback", kind: "api", protocol: "openai-compatible", baseUrl, model: "unknown" },
      ],
      defaultProviderId: "primary",
      fallback: { enabled: true, providerIds: ["fallback"], requireExplicitApproval: true },
      contextBudget: { modelWindowTokensByProvider: { primary: 2_000 } },
      onAudit: (event) => audits.push(event),
    });

    await expect(
      fallbackClient.chat([{ role: "user", content: "latest request" }], { retries: 0 }),
    ).rejects.toMatchObject({
      code: "E_VALIDATION",
      message: "LLM context budget has no provider-safe model window for this provider",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body.model).toBe("large-window");
    expect(audits).toContainEqual(
      expect.objectContaining({
        type: "llm.context.rejected",
        providerId: "fallback",
        destination: "local",
        errorCode: "E_VALIDATION",
      }),
    );
  });

  it("uses model windows when a provider override is not configured", () => {
    const prepared = prepareToolContext(
      [{ role: "user", content: "small" }],
      [{ name: "lookup", description: "lookup", inputSchema: { type: "object" } }],
      { modelWindowTokensByModel: { "configured-model": 500 } },
      { providerId: "provider", model: "configured-model" },
    );
    expect(prepared.evidence).toMatchObject({
      modelWindowTokens: 500,
      modelWindowSource: "model",
      toolSchemaInputTokens: expect.any(Number),
    });
  });

  it("reserves configured completion output from every provider input window", () => {
    const prepared = prepareChatContext(
      [{ role: "user", content: "small" }],
      { modelWindowTokens: 10_000 },
      { providerId: "provider", model: "model" },
      3_000,
    );
    expect(prepared.evidence).toMatchObject({
      modelWindowTokens: 10_000,
      reservedOutputTokens: 3_000,
      hardLimitTokens: 7_000,
    });
  });

  it("fails closed before dispatch when required input alone exceeds the hard limit", async () => {
    const audits: LlmAuditEvent[] = [];
    const secret = "LATEST_REQUIRED_SECRET_".repeat(40);

    await expect(
      client({ audits, contextBudget: { modelWindowTokens: 1_000 } }).chat(
        [
          { role: "system", content: "required" },
          { role: "user", content: secret },
        ],
        { retries: 0, requestId: "budget-rejected" },
      ),
    ).rejects.toMatchObject({
      code: "E_VALIDATION",
      message: "LLM input exceeds the context budget and cannot be trimmed safely",
    });

    expect(requests).toHaveLength(0);
    expect(audits).toEqual([
      expect.objectContaining({
        type: "llm.context.rejected",
        requestId: "budget-rejected",
        destination: "local",
        errorCode: "E_VALIDATION",
        contextBudget: expect.objectContaining({
          hardLimitTokens: 800,
          trimmedMessageCount: 0,
        }),
      }),
    ]);
    expect(JSON.stringify(audits)).not.toContain(secret);
  });
});
