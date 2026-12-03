import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { LlmClient } from "../src/client";
import type { LlmToolDefinition, ToolChatMessage } from "../src/types";

let server: http.Server;
let base = "";
const openAiRequests: Array<Record<string, unknown>> = [];
const anthropicRequests: Array<Record<string, unknown>> = [];
let openAiFailuresBeforeSuccess = 0;
let openAiSuccesses = 0;

function respond(res: http.ServerResponse, body: unknown): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (req.url === "/slow/openai/v1/chat/completions") {
        setTimeout(
          () =>
            respond(res, { choices: [{ finish_reason: "stop", message: { content: "late" } }] }),
          100,
        );
        return;
      }
      if (req.url === "/openai/v1/chat/completions") {
        openAiRequests.push(parsed);
        if (openAiFailuresBeforeSuccess > 0) {
          openAiFailuresBeforeSuccess -= 1;
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "transient mock failure" }));
          return;
        }
        openAiSuccesses += 1;
        if (openAiSuccesses === 1) {
          respond(res, {
            model: "gpt-tool-mock",
            choices: [
              {
                finish_reason: "tool_calls",
                message: {
                  content: "I need the catalog.",
                  tool_calls: [
                    {
                      id: "call_openai_1",
                      type: "function",
                      function: { name: "list_skills", arguments: "{}" },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 11, completion_tokens: 7 },
          });
          return;
        }
        respond(res, {
          model: "gpt-tool-mock",
          choices: [{ finish_reason: "stop", message: { content: "done" } }],
          usage: { prompt_tokens: 20, completion_tokens: 3 },
        });
        return;
      }
      if (req.url === "/anthropic/v1/messages") {
        anthropicRequests.push(parsed);
        if (anthropicRequests.length === 1) {
          respond(res, {
            model: "claude-tool-mock",
            stop_reason: "tool_use",
            content: [
              { type: "text", text: "I need the catalog." },
              { type: "tool_use", id: "toolu_1", name: "list_skills", input: {} },
            ],
            usage: { input_tokens: 13, output_tokens: 5 },
          });
          return;
        }
        respond(res, {
          model: "claude-tool-mock",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "done" }],
          usage: { input_tokens: 23, output_tokens: 4 },
        });
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => server.close());

beforeEach(() => {
  openAiRequests.length = 0;
  anthropicRequests.length = 0;
  openAiFailuresBeforeSuccess = 0;
  openAiSuccesses = 0;
});

const tools: LlmToolDefinition[] = [
  {
    name: "list_skills",
    description: "List Application Skills.",
    inputSchema: { type: "object", additionalProperties: false },
  },
];

function initialMessages(): ToolChatMessage[] {
  return [
    { role: "system", content: "Use tools through the host." },
    { role: "user", content: "Analyze ticket MX-7." },
  ];
}

function followUp(messages: ToolChatMessage[], callId: string): ToolChatMessage[] {
  return [
    ...messages,
    {
      role: "assistant",
      content: "I need the catalog.",
      toolCalls: [{ callId, name: "list_skills", input: {} }],
    },
    {
      role: "tool",
      toolResult: {
        callId,
        toolName: "list_skills",
        ok: true,
        output: [{ id: "workspace/log-analysis" }],
        summary: "1 Application Skill listed",
        attempts: 1,
      },
    },
  ];
}

describe("LlmClient Tool Call protocol", () => {
  it("losslessly maps OpenAI tool declarations, calls, results, finish reason, usage and fallback metadata", async () => {
    const client = new LlmClient({
      providers: [
        {
          id: "openai-mock",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: base + "/openai/v1",
          apiKey: "mock-key",
          model: "gpt-tool-mock",
        },
      ],
    });
    const messages = initialMessages();
    const first = await client.nextToolTurn(messages, tools, { runId: "run-openai", turn: 1 });

    expect(first).toMatchObject({
      providerId: "openai-mock",
      model: "gpt-tool-mock",
      assistantText: "I need the catalog.",
      toolCalls: [{ callId: "call_openai_1", name: "list_skills", input: {} }],
      finishReason: "tool_calls",
      usage: { promptTokens: 11, completionTokens: 7 },
      fallbackUsed: [],
    });
    expect(openAiRequests[0]).toMatchObject({
      model: "gpt-tool-mock",
      tools: [
        {
          type: "function",
          function: {
            name: "list_skills",
            description: "List Application Skills.",
            parameters: { type: "object", additionalProperties: false },
          },
        },
      ],
    });

    const second = await client.nextToolTurn(followUp(messages, "call_openai_1"), tools, {
      runId: "run-openai",
      turn: 2,
    });
    expect(second).toMatchObject({ finishReason: "stop", assistantText: "done" });
    const history = openAiRequests[1]!.messages as Array<Record<string, unknown>>;
    expect(history).toContainEqual({
      role: "assistant",
      content: "I need the catalog.",
      tool_calls: [
        {
          id: "call_openai_1",
          type: "function",
          function: { name: "list_skills", arguments: "{}" },
        },
      ],
    });
    expect(history).toContainEqual({
      role: "tool",
      tool_call_id: "call_openai_1",
      content: JSON.stringify({
        callId: "call_openai_1",
        toolName: "list_skills",
        ok: true,
        output: [{ id: "workspace/log-analysis" }],
        summary: "1 Application Skill listed",
        attempts: 1,
      }),
    });
  });

  it("maps Anthropic input_schema, tool_use and grouped user tool_result blocks", async () => {
    const client = new LlmClient({
      providers: [
        {
          id: "anthropic-mock",
          kind: "api",
          protocol: "anthropic",
          baseUrl: base + "/anthropic",
          apiKey: "mock-key",
          model: "claude-tool-mock",
        },
      ],
    });
    const messages = initialMessages();
    const first = await client.nextToolTurn(messages, tools, { runId: "run-anthropic", turn: 1 });
    expect(first).toMatchObject({
      providerId: "anthropic-mock",
      toolCalls: [{ callId: "toolu_1", name: "list_skills", input: {} }],
      finishReason: "tool_calls",
      usage: { promptTokens: 13, completionTokens: 5 },
    });
    expect(anthropicRequests[0]).toMatchObject({
      tools: [
        {
          name: "list_skills",
          description: "List Application Skills.",
          input_schema: { type: "object", additionalProperties: false },
        },
      ],
    });

    const second = await client.nextToolTurn(followUp(messages, "toolu_1"), tools, {
      runId: "run-anthropic",
      turn: 2,
    });
    expect(second).toMatchObject({ finishReason: "end_turn", assistantText: "done" });
    const history = anthropicRequests[1]!.messages as Array<Record<string, unknown>>;
    expect(history).toContainEqual({
      role: "assistant",
      content: [
        { type: "text", text: "I need the catalog." },
        { type: "tool_use", id: "toolu_1", name: "list_skills", input: {} },
      ],
    });
    expect(history).toContainEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: JSON.stringify({
            callId: "toolu_1",
            toolName: "list_skills",
            ok: true,
            output: [{ id: "workspace/log-analysis" }],
            summary: "1 Application Skill listed",
            attempts: 1,
          }),
          is_error: false,
        },
      ],
    });
  });

  it("keeps Tool Turn retry, timeout fallback, and external-API compliance semantics", async () => {
    openAiFailuresBeforeSuccess = 1;
    const retrying = new LlmClient({
      providers: [
        { id: "retry", kind: "api", protocol: "openai-compatible", baseUrl: base + "/openai/v1" },
      ],
    });
    await expect(
      retrying.nextToolTurn(initialMessages(), tools, { runId: "run-retry", turn: 1, retries: 1 }),
    ).resolves.toMatchObject({ toolCalls: [{ callId: "call_openai_1" }] });
    expect(openAiRequests).toHaveLength(2);

    openAiRequests.length = 0;
    openAiSuccesses = 0;
    const timed = new LlmClient({
      providers: [
        {
          id: "slow",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: base + "/slow/openai/v1",
          timeoutMs: 25,
        },
        { id: "working", kind: "api", protocol: "openai-compatible", baseUrl: base + "/openai/v1" },
      ],
      defaultProviderId: "slow",
      fallback: { enabled: true, providerIds: ["working"], requireExplicitApproval: true },
    });
    const fallback = await timed.nextToolTurn(initialMessages(), tools, {
      runId: "run-timeout",
      turn: 1,
      retries: 0,
    });
    expect(fallback).toMatchObject({ providerId: "working", fallbackUsed: ["slow"] });

    const blocked = new LlmClient({
      providers: [{ id: "official", kind: "api", protocol: "anthropic", apiKey: "mock" }],
      allowExternalApi: false,
    });
    await expect(
      blocked.nextToolTurn(initialMessages(), tools, {
        runId: "run-compliance",
        turn: 1,
        retries: 0,
      }),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
  });

  it("uses a strict CLI JSON envelope and rejects free text rather than guessing a local command", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-cli-tool-loop-"));
    const capture = path.join(dir, "envelope.json");
    const script = [
      "let input='';",
      "process.stdin.on('data', c => input += c);",
      "process.stdin.on('end', () => {",
      `require('node:fs').writeFileSync(process.argv[1], input);`,
      "console.log(JSON.stringify({protocol:'mx.tool-loop.v1',assistantText:'host should execute',toolCalls:[{callId:'cli_1',name:'list_skills',input:{}}],finishReason:'tool_calls',usage:{promptTokens:2,completionTokens:1}}));",
      "});",
    ].join("\n");
    const client = new LlmClient({
      allowExternalApi: true,
      allowedCliCommands: [process.execPath],
      providers: [
        { id: "cli", kind: "cli", command: process.execPath, args: ["-e", script, capture] },
      ],
    });
    const result = await client.nextToolTurn(initialMessages(), tools, {
      runId: "run-cli",
      turn: 1,
    });
    expect(result).toMatchObject({
      providerId: "cli",
      model: null,
      toolCalls: [{ callId: "cli_1", name: "list_skills", input: {} }],
      finishReason: "tool_calls",
      usage: { promptTokens: 2, completionTokens: 1 },
    });
    expect(JSON.parse(fs.readFileSync(capture, "utf8"))).toMatchObject({
      protocol: "mx.tool-loop.v1",
      runId: "run-cli",
      turn: 1,
      tools,
      messages: initialMessages(),
    });

    const malformed = new LlmClient({
      allowExternalApi: true,
      allowedCliCommands: [process.execPath],
      providers: [
        {
          id: "bad-cli",
          kind: "cli",
          command: process.execPath,
          args: ["-e", "console.log('list_skills {}')"],
        },
      ],
    });
    await expect(
      malformed.nextToolTurn(initialMessages(), tools, {
        runId: "run-bad-cli",
        turn: 1,
        retries: 0,
      }),
    ).rejects.toThrow("stdout 必须是单个合法 JSON");
  });

  it("maps native Claude CLI envelopes across host-owned tool turns without model-generated usage", async () => {
    const script = [
      "let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{",
      "const request=JSON.parse(input);const first=request.turn===1;",
      "const schema=JSON.parse(process.argv[process.argv.indexOf('--json-schema')+1]);",
      "if(schema.properties.usage||!request.responseFormat.includes('Do not execute'))process.exit(2);",
      "if(!first&&!request.messages.some(m=>m.role==='tool'&&m.toolResult.callId==='claude_1'))process.exit(3);",
      "const turn={protocol:'mx.tool-loop.v1',assistantText:first?'Request host catalog':'done',toolCalls:first?[{callId:'claude_1',name:'list_skills',input:{}}]:[],finishReason:first?'tool_calls':'stop'};",
      "console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,model:'claude-fixture',usage:{input_tokens:request.turn*10,output_tokens:3},...(first?{result:'Native schema output',structured_output:turn}:{result:JSON.stringify(turn)})}));",
      "});",
    ].join("\n");
    const client = new LlmClient({
      allowExternalApi: true,
      allowedCliCommands: [process.execPath],
      providers: [{ id: "claude-cli", kind: "cli", command: process.execPath, args: ["-e", script, "--"], cliOutputFormat: "claude-json" }],
    });
    const first = await client.nextToolTurn(initialMessages(), tools, { runId: "claude-cli", turn: 1, retries: 0 });
    expect(first).toMatchObject({
      providerId: "claude-cli", model: "claude-fixture", finishReason: "tool_calls",
      toolCalls: [{ callId: "claude_1", name: "list_skills", input: {} }],
      usage: { promptTokens: 10, completionTokens: 3, usageKnown: true },
    });
    const second = await client.nextToolTurn(followUp(initialMessages(), "claude_1"), tools, { runId: "claude-cli", turn: 2, retries: 0 });
    expect(second).toMatchObject({
      assistantText: "done", toolCalls: [], finishReason: "stop",
      usage: { promptTokens: 20, completionTokens: 3, usageKnown: true },
    });
  });

  it("keeps Tool Turn fallback semantics when the selected provider is unavailable", async () => {
    const client = new LlmClient({
      providers: [
        {
          id: "offline",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: "http://127.0.0.1:1/v1",
        },
        {
          id: "working",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: base + "/openai/v1",
        },
      ],
      defaultProviderId: "offline",
      fallback: { enabled: true, providerIds: ["working"], requireExplicitApproval: true },
    });
    const result = await client.nextToolTurn(initialMessages(), tools, {
      runId: "run-fallback",
      turn: 1,
      retries: 0,
    });
    expect(result.providerId).toBe("working");
    expect(result.fallbackUsed).toEqual(["offline"]);
  });
});
