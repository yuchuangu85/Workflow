import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LlmClient, type LlmAuditEvent, type LlmClientOptions } from "../src/client";
import type { ChatMessage, LlmProvider } from "../src/types";

let server: http.Server;
let baseUrl: string;
let requests: { path: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }[];
let handle: (res: http.ServerResponse) => void;
const messages: ChatMessage[] = [
  { role: "system", content: "system" },
  { role: "user", content: "hello" },
];

beforeEach(async () => {
  requests = [];
  handle = (res) => res.writeHead(500).end();
  server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => {
      requests.push({ path: req.url ?? "", headers: req.headers, body: JSON.parse(body) });
      handle(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
});

function provider(protocol: LlmProvider["protocol"] = "openai-compatible"): LlmProvider {
  return { id: "primary", kind: "api", protocol, baseUrl, apiKey: "vault://primary" };
}

function client(protocol?: LlmProvider["protocol"], opts?: Partial<LlmClientOptions>): LlmClient {
  return new LlmClient({
    providers: [provider(protocol)],
    resolveVault: async () => "resolved-key",
    ...opts,
  });
}

const frame = (value: unknown, event?: string) =>
  `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(value)}\n\n`;
const chatDelta = (content: string) => frame({ choices: [{ index: 0, delta: { content } }] });
const done = "data: [DONE]\n\n";
const sse = (res: http.ServerResponse) =>
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
const stops = {
  chat: done,
  responses: frame({
    type: "response.completed",
    response: {
      status: "completed",
      model: "remote",
      usage: { input_tokens: 5, output_tokens: 3 },
    },
  }),
  anthropic: frame({ type: "message_stop" }, "message_stop"),
};
const cases = [
  {
    protocol: "openai-compatible",
    path: "/chat/completions",
    first: frame({
      model: "remote",
      choices: [
        { index: 1, delta: { content: "other choice" } },
        { index: 0, delta: { content: "你🙂", reasoning_content: "hidden" } },
      ],
    }),
    last:
      chatDelta(" ok") +
      frame({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } }) +
      stops.chat,
    json: {
      choices: [{ message: { content: "gateway", reasoning_content: "hidden" } }],
      model: "remote",
    },
  },
  {
    protocol: "openai-responses",
    path: "/responses",
    first:
      frame({ type: "response.reasoning_summary_text.delta", delta: "hidden" }) +
      frame({ type: "response.output_text.delta", delta: "你🙂" }, "response.output_text.delta"),
    last:
      frame({ type: "response.output_text.delta", delta: " ok" }) +
      frame({ type: "response.output_text.done", text: "你🙂 ok" }) +
      stops.responses,
    json: {
      status: "completed",
      model: "remote",
      output: [
        { type: "reasoning", content: [{ type: "output_text", text: "hidden" }] },
        { type: "message", content: [{ type: "output_text", text: "gateway" }] },
      ],
    },
  },
  {
    protocol: "anthropic",
    path: "/v1/messages",
    first:
      frame({
        type: "message_start",
        message: { model: "remote", usage: { input_tokens: 5, output_tokens: 1 } },
      }) +
      frame({
        type: "content_block_delta",
        delta: { type: "thinking_delta", thinking: "hidden" },
      }) +
      frame({ type: "content_block_delta", delta: { type: "text_delta", text: "你🙂" } }),
    last:
      frame({ type: "content_block_delta", delta: { type: "text_delta", text: " ok" } }) +
      frame({ type: "message_delta", usage: { output_tokens: 3 } }) +
      stops.anthropic,
    json: {
      model: "remote",
      content: [
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "gateway" },
      ],
    },
  },
] as const;

describe.each(cases)("$protocol", ({ protocol, path, first, last, json }) => {
  it("delivers public UTF-8 deltas before completion and retains metadata and usage", async () => {
    let response!: http.ServerResponse;
    handle = (res) => {
      response = sse(res);
      const bytes = Buffer.from(": keepalive\r\n\r\n" + first.replaceAll("\n", "\r\n"));
      const split = bytes.indexOf(Buffer.from("🙂")) + 1;
      response.write(bytes.subarray(0, split));
      setImmediate(() => response.write(bytes.subarray(split)));
    };
    const audits: LlmAuditEvent[] = [];
    const deltas: string[] = [];
    const result = await client(protocol, { onAudit: (event) => audits.push(event) }).streamChat(
      messages,
      {
        requestId: "test-stream",
        maxTokens: 120,
        temperature: 0.2,
        timeoutMs: 1500,
        onDelta: (delta) => {
          deltas.push(delta);
          // The server deliberately cannot finish before the first callback.
          if (deltas.length === 1) response.end(last);
        },
      },
    );
    expect(deltas).toEqual(["你🙂", " ok"]);
    expect(result).toMatchObject({
      content: "你🙂 ok",
      model: "remote",
      fallbackUsed: [],
      providerId: "primary",
      usage: { promptTokens: 5, completionTokens: 3 },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ path, body: { stream: true, temperature: 0.2 } });
    if (protocol === "anthropic") {
      expect(requests[0].headers["x-api-key"]).toBe("resolved-key");
      expect(requests[0].body).toMatchObject({
        max_tokens: 120,
        system: "system",
        messages: [messages[1]],
      });
    } else {
      expect(requests[0].headers.authorization).toBe("Bearer resolved-key");
      expect(requests[0].body).toMatchObject(
        protocol === "openai-responses"
          ? { max_output_tokens: 120, input: messages, store: false }
          : { max_tokens: 120, messages },
      );
    }
    expect(audits.map((e) => e.type)).toEqual(["llm.egress", "llm.started", "llm.completed"]);
    expect(audits[0]).toMatchObject({ requestId: "test-stream", target: baseUrl, permitted: true });
  });

  it("accepts a gateway's successful JSON response once without a second request", async () => {
    handle = (res) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(json));
    const onDelta = vi.fn();
    await expect(client(protocol).streamChat(messages, { onDelta })).resolves.toMatchObject({
      content: "gateway",
      usage: { usageKnown: false },
    });
    expect(onDelta.mock.calls).toEqual([["gateway"]]);
    expect(requests).toHaveLength(1);
    expect(requests[0].body.stream).toBe(true);
  });
});

it("handles multi-line data and CR-only/split CRLF delimiters", async () => {
  handle = (res) => {
    sse(res).write(": ping\r");
    setImmediate(() =>
      res.end('\n\rdata: {"choices":\rdata: [{"delta":{"content":"joined"}}]}\r\r' + done),
    );
  };
  const onDelta = vi.fn();
  await expect(client().streamChat(messages, { onDelta })).resolves.toMatchObject({
    content: "joined",
  });
  expect(onDelta.mock.calls).toEqual([["joined"]]);
});

it("aborts from the first callback without delivering later buffered frames", async () => {
  handle = (res) => sse(res).write(chatDelta("first") + chatDelta("second") + done);
  const controller = new AbortController();
  const onDelta = vi.fn(() => controller.abort());
  await expect(
    client().streamChat(messages, { onDelta, signal: controller.signal }),
  ).rejects.toMatchObject({ code: "E_ABORTED" });
  expect(onDelta.mock.calls).toEqual([["first"]]);
  expect(requests).toHaveLength(1);
});

it("aborts before dispatch and while waiting on a stalled body", async () => {
  const preAborted = AbortSignal.abort();
  const onDelta = vi.fn();
  await expect(
    client().streamChat(messages, { onDelta, signal: preAborted }),
  ).rejects.toMatchObject({ code: "E_ABORTED" });
  expect(requests).toHaveLength(0);
  const controller = new AbortController();
  handle = (res) => sse(res).write(chatDelta("first"));
  onDelta.mockImplementationOnce(() => setTimeout(() => controller.abort(), 10));
  await expect(
    client().streamChat(messages, { onDelta, signal: controller.signal, timeoutMs: 500 }),
  ).rejects.toMatchObject({ code: "E_ABORTED" });
  expect(onDelta.mock.calls).toEqual([["first"]]);
});

it("aborts during pending credential resolution without dispatching", async () => {
  const controller = new AbortController();
  const resolveVault = vi.fn(() => {
    controller.abort();
    return new Promise<string>(() => {});
  });
  await expect(
    client(undefined, { resolveVault }).streamChat(messages, {
      onDelta: vi.fn(),
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ code: "E_ABORTED" });
  expect(resolveVault).toHaveBeenCalledOnce();
  expect(requests).toHaveLength(0);
});

it("times out after a partial result and never retries or falls back", async () => {
  handle = (res) => sse(res).write(chatDelta("first"));
  const onDelta = vi.fn();
  const audits: LlmAuditEvent[] = [];
  const llm = client(undefined, {
    providers: [provider(), { ...provider(), id: "unused", baseUrl: `${baseUrl}/unused` }],
    fallback: { enabled: true, providerIds: ["unused"], requireExplicitApproval: true },
    onAudit: (event) => audits.push(event),
  });
  await expect(
    llm.streamChat(messages, { onDelta, timeoutMs: 300, retries: 5 }),
  ).rejects.toMatchObject({ code: "E_TIMEOUT" });
  expect(onDelta.mock.calls).toEqual([["first"]]);
  expect(requests).toHaveLength(1);
  expect(audits.map((e) => e.type)).toEqual(["llm.egress", "llm.started", "llm.failed"]);
});

it.each([
  [503, "text/event-stream", chatDelta("SECRET") + done, "E_SERVER"],
  [307, "text/event-stream", chatDelta("SECRET") + done, "E_SERVER"],
  [
    200,
    "application/json",
    JSON.stringify({ error: "SECRET", choices: [{ message: { content: "SECRET" } }] }),
    "E_SERVER",
  ],
  [
    200,
    "text/event-stream",
    frame({ choices: [{ delta: { content: "SECRET" } }] }, "error"),
    "E_SERVER",
  ],
  [
    200,
    "text/event-stream",
    frame({ error: { message: "SECRET" }, choices: [{ delta: { content: "SECRET" } }] }),
    "E_SERVER",
  ],
  [200, "text/plain", chatDelta("SECRET") + done, "E_VALIDATION"],
  [200, "text/event-stream", "data: invalid SECRET\n\n", "E_VALIDATION"],
  [200, "text/event-stream", chatDelta("SECRET").slice(0, -1), "E_SERVER"],
] as const)(
  "rejects unsafe/truncated body (%s, %s) before calling onDelta",
  async (status, type, body, code) => {
    handle = (res) =>
      res
        .writeHead(status, {
          "content-type": type,
          location: `${baseUrl}/redirect`,
          "x-private": "SECRET_HEADER",
        })
        .end(body);
    const onDelta = vi.fn();
    const error = await client()
      .streamChat(messages, { onDelta, retries: 4 })
      .catch((failure: unknown) => failure);
    expect(error).toMatchObject({ code });
    expect(JSON.stringify(error)).not.toContain("SECRET");
    expect(String(error)).not.toContain("SECRET");
    expect(onDelta).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  },
);

it.each([
  [
    "invalid UTF-8",
    Buffer.concat([
      Buffer.from('data: {"choices":[{"delta":{"content":"'),
      Buffer.from([0xc0, 0xaf]),
      Buffer.from('"}}]}\n\n'),
    ]),
  ],
  ["oversized SSE data", Buffer.from(("data: " + "x".repeat(600_000) + "\n").repeat(2) + "\n")],
  ["oversized body", Buffer.from((":" + "x".repeat(64 * 1024) + "\n").repeat(129))],
] as const)("bounds %s", async (_label, body) => {
  handle = (res) => sse(res).end(body);
  const onDelta = vi.fn();
  await expect(client().streamChat(messages, { onDelta })).rejects.toMatchObject({
    code: "E_VALIDATION",
  });
  expect(onDelta).not.toHaveBeenCalled();
});

it("does not invoke a CLI or bypass external egress policy", async () => {
  const onDelta = vi.fn();
  const resolveVault = vi.fn(async () => "resolved-key");
  const cli = { id: "cli", kind: "cli", command: "untrusted" } as const;
  await expect(
    client(undefined, { providers: [cli] }).streamChat(messages, { onDelta }),
  ).rejects.toMatchObject({ code: "E_VALIDATION" });
  await expect(
    client(undefined, {
      providers: [{ ...provider(), baseUrl: "https://example.com" }],
      resolveVault,
    }).streamChat(messages, { onDelta }),
  ).rejects.toMatchObject({ code: "E_PERMISSION" });
  expect(resolveVault).not.toHaveBeenCalled();
  expect(onDelta).not.toHaveBeenCalled();
  expect(requests).toHaveLength(0);
});

it("resolves at the terminal event without waiting for the server to close", async () => {
  handle = (res) => sse(res).write(chatDelta("first") + done + chatDelta("ignored"));
  const onDelta = vi.fn();
  await expect(client().streamChat(messages, { onDelta, timeoutMs: 500 })).resolves.toMatchObject({
    content: "first",
  });
  expect(onDelta.mock.calls).toEqual([["first"]]);
});

it.each([
  ["openai-responses", { type: "response.failed", response: { error: "SECRET" }, delta: "SECRET" }],
  [
    "anthropic",
    { type: "error", error: { message: "SECRET" }, delta: { type: "text_delta", text: "SECRET" } },
  ],
] as const)("does not emit text from a %s failure frame", async (protocol, failure) => {
  handle = (res) => sse(res).end(frame(failure));
  const onDelta = vi.fn();
  await expect(client(protocol).streamChat(messages, { onDelta })).rejects.toMatchObject({
    code: "E_SERVER",
    message: "LLM provider returned a stream error",
  });
  expect(onDelta).not.toHaveBeenCalled();
});
