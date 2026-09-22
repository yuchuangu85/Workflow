import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  LlmClient,
  type LlmAuditEvent,
  type LlmClientOptions,
  type LlmUsageEvent,
} from "../src/client";
import { LlmTransportError } from "../src/errors";
import type { ChatMessage, LlmToolDefinition, ToolChatMessage } from "../src/types";

type RequestRecord = {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
};

type TurnKind = "chat" | "tool";

type RouteHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  record: RequestRecord,
) => void;

const routes = new Map<string, RouteHandler>();
const requests: RequestRecord[] = [];
const redirectedRequests: RequestRecord[] = [];
let server: http.Server;
let redirectServer: http.Server;
let baseUrl = "";
let redirectBaseUrl = "";

const chatMessages: ChatMessage[] = [
  { role: "system", content: "system prompt SECRET_PROMPT" },
  { role: "user", content: "user prompt SECRET_OUTPUT" },
];
const toolMessages: ToolChatMessage[] = [
  { role: "system", content: "tool system SECRET_PROMPT" },
  { role: "user", content: "tool user SECRET_OUTPUT" },
];
const tools: LlmToolDefinition[] = [
  {
    name: "lookup_ticket",
    description: "Looks up a ticket.",
    inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  },
];

function readRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sink: RequestRecord[],
  onRecord: (record: RequestRecord) => void,
): void {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (chunk: string) => {
    body += chunk;
  });
  req.on("end", () => {
    const record = { url: req.url ?? "", headers: req.headers, body };
    sink.push(record);
    onRecord(record);
  });
  req.on("error", () => {
    if (!res.headersSent) res.destroy();
  });
}

function json(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  headers: http.OutgoingHttpHeaders = {},
): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function validResponse(
  kind: TurnKind,
  options: { usage?: boolean; content?: string } = {},
): Record<string, unknown> {
  const content = options.content ?? "safe response";
  return {
    model: "local-model",
    choices: [
      {
        finish_reason: "stop",
        message: kind === "tool" ? { content, tool_calls: [] } : { content },
      },
    ],
    ...(options.usage === false ? {} : { usage: { prompt_tokens: 10, completion_tokens: 4 } }),
  };
}

function route(pathname: string, handler: RouteHandler): void {
  routes.set(pathname + "/chat/completions", handler);
}

function provider(id: string, pathname: string, apiKey = "SECRET_API_KEY") {
  return {
    id,
    kind: "api" as const,
    protocol: "openai-compatible" as const,
    baseUrl: baseUrl + pathname,
    apiKey,
    model: "local-model",
  };
}

function invocation(
  kind: TurnKind,
  client: LlmClient,
  options: { signal?: AbortSignal; retries?: number; timeoutMs?: number } = {},
) {
  if (kind === "chat") return client.chat(chatMessages, options);
  return client.nextToolTurn(toolMessages, tools, { runId: "run-lifecycle", turn: 1, ...options });
}

function requestCount(pathname: string): number {
  return requests.filter((request) => request.url === pathname + "/chat/completions").length;
}

async function captureFailure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    throw new Error("expected promise to reject");
  } catch (error) {
    return error;
  }
}

async function closeServer(target: http.Server): Promise<void> {
  target.closeAllConnections?.();
  await new Promise<void>((resolve) => target.close(() => resolve()));
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    readRequest(req, res, requests, (record) => {
      const handler = routes.get(record.url);
      if (!handler) {
        res.writeHead(404).end();
        return;
      }
      handler(req, res, record);
    });
  });
  redirectServer = http.createServer((req, res) => {
    readRequest(req, res, redirectedRequests, () => json(res, 200, validResponse("chat")));
  });
  await Promise.all([
    new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
    new Promise<void>((resolve) => redirectServer.listen(0, "127.0.0.1", resolve)),
  ]);
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  redirectBaseUrl = `http://127.0.0.1:${(redirectServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await Promise.all([closeServer(server), closeServer(redirectServer)]);
});

beforeEach(() => {
  routes.clear();
  requests.length = 0;
  redirectedRequests.length = 0;
});

describe.each<TurnKind>(["chat", "tool"])("%s abort lifecycle", (kind) => {
  it("rejects a pre-aborted signal before audit or HTTP dispatch", async () => {
    const audits: LlmAuditEvent[] = [];
    const controller = new AbortController();
    controller.abort();
    const client = new LlmClient({
      providers: [provider("primary", "/preabort")],
      onAudit: (event) => audits.push(event),
    });

    const error = await captureFailure(
      invocation(kind, client, { signal: controller.signal, retries: 2 }),
    );

    expect(error).toMatchObject({ code: "E_ABORTED" });
    expect(requests).toHaveLength(0);
    expect(audits).toEqual([]);
  });

  it("aborts an in-flight request without retrying or falling back", async () => {
    let markReceived!: () => void;
    const received = new Promise<void>((resolve) => {
      markReceived = resolve;
    });
    route("/inflight", () => markReceived());
    route("/abort-fallback", (req, res) => json(res, 200, validResponse(kind)));
    const controller = new AbortController();
    const client = new LlmClient({
      providers: [provider("primary", "/inflight"), provider("fallback", "/abort-fallback")],
      defaultProviderId: "primary",
      fallback: { enabled: true, providerIds: ["fallback"], requireExplicitApproval: true },
    });

    const pending = invocation(kind, client, { signal: controller.signal, retries: 2 });
    await received;
    controller.abort();
    const error = await captureFailure(pending);

    expect(error).toMatchObject({ code: "E_ABORTED" });
    expect(requestCount("/inflight")).toBe(1);
    expect(requestCount("/abort-fallback")).toBe(0);
  });

  it("cancels retry backoff without another attempt or fallback", async () => {
    const controller = new AbortController();
    const audits: LlmAuditEvent[] = [];
    route("/backoff", (req, res) => json(res, 500, { error: "retry me" }, { "retry-after": "30" }));
    route("/backoff-fallback", (req, res) => json(res, 200, validResponse(kind)));
    const client = new LlmClient({
      providers: [provider("primary", "/backoff"), provider("fallback", "/backoff-fallback")],
      defaultProviderId: "primary",
      fallback: { enabled: true, providerIds: ["fallback"], requireExplicitApproval: true },
      onAudit: (event) => {
        audits.push(event);
        if (event.type === "llm.retry") controller.abort();
      },
    });

    const error = await captureFailure(
      invocation(kind, client, { signal: controller.signal, retries: 2 }),
    );

    expect(error).toMatchObject({ code: "E_ABORTED" });
    expect(requestCount("/backoff")).toBe(1);
    expect(requestCount("/backoff-fallback")).toBe(0);
    expect(audits.filter((event) => event.type === "llm.retry")).toHaveLength(1);
  });
});

describe.each<TurnKind>(["chat", "tool"])("%s retry and fallback policy", (kind) => {
  it("retries a timed-out provider before considering fallback", async () => {
    let hits = 0;
    route("/timeout-retry", (req, res) => {
      hits += 1;
      if (hits === 1) return;
      json(res, 200, validResponse(kind));
    });
    route("/timeout-retry-fallback", (req, res) => json(res, 200, validResponse(kind)));
    const client = new LlmClient({
      providers: [
        provider("primary", "/timeout-retry"),
        provider("fallback", "/timeout-retry-fallback"),
      ],
      fallback: { enabled: true, providerIds: ["fallback"], requireExplicitApproval: true },
    });

    // Keep enough headroom for a loaded CI/event-loop while still forcing the first
    // intentionally unresponsive request to time out.
    const result = await invocation(kind, client, { timeoutMs: 100, retries: 1 });

    expect(result).toMatchObject({ providerId: "primary", fallbackUsed: [] });
    expect(requestCount("/timeout-retry")).toBe(2);
    expect(requestCount("/timeout-retry-fallback")).toBe(0);
  });

  it("allows a timeout to fall back to an explicitly approved provider", async () => {
    route("/timeout", () => undefined);
    route("/timeout-fallback", (req, res) => json(res, 200, validResponse(kind)));
    const client = new LlmClient({
      providers: [provider("slow", "/timeout"), provider("fallback", "/timeout-fallback")],
      defaultProviderId: "slow",
      fallback: { enabled: true, providerIds: ["fallback"], requireExplicitApproval: true },
    });

    const result = await invocation(kind, client, { timeoutMs: 20, retries: 0 });

    expect(result).toMatchObject({ providerId: "fallback", fallbackUsed: ["slow"] });
    expect(requestCount("/timeout")).toBe(1);
    expect(requestCount("/timeout-fallback")).toBe(1);
  });

  it.each([400, 401])("does not retry or fall back after HTTP %s", async (status) => {
    route(`/status-${status}`, (req, res) => json(res, status, { error: "SECRET_REMOTE_ECHO" }));
    route(`/status-${status}-fallback`, (req, res) => json(res, 200, validResponse(kind)));
    const client = new LlmClient({
      providers: [
        provider("primary", `/status-${status}`),
        provider("fallback", `/status-${status}-fallback`),
      ],
      fallback: { enabled: true, providerIds: ["fallback"], requireExplicitApproval: true },
    });

    const error = await captureFailure(invocation(kind, client, { retries: 2 }));

    expect(error).toBeInstanceOf(LlmTransportError);
    expect(error).toMatchObject({ code: "E_SERVER", policy: { retryable: false } });
    expect(requestCount(`/status-${status}`)).toBe(1);
    expect(requestCount(`/status-${status}-fallback`)).toBe(0);
  });

  it.each([
    ["malformed-json", "{"],
    ["malformed-content", JSON.stringify({ choices: [{ message: {} }] })],
  ])("does not retry or fall back after %s", async (pathname, body) => {
    route(`/${pathname}`, (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
    });
    route(`/${pathname}-fallback`, (req, res) => json(res, 200, validResponse(kind)));
    const client = new LlmClient({
      providers: [
        provider("primary", `/${pathname}`),
        provider("fallback", `/${pathname}-fallback`),
      ],
      fallback: { enabled: true, providerIds: ["fallback"], requireExplicitApproval: true },
    });

    const error = await captureFailure(invocation(kind, client, { retries: 2 }));

    expect(error).toMatchObject({ code: "E_VALIDATION" });
    expect(requestCount(`/${pathname}`)).toBe(1);
    expect(requestCount(`/${pathname}-fallback`)).toBe(0);
  });

  it.each([500, 429])("retries HTTP %s and honors Retry-After", async (status) => {
    let hits = 0;
    const audits: LlmAuditEvent[] = [];
    route(`/retry-${status}`, (req, res) => {
      hits += 1;
      if (hits === 1) {
        json(res, status, { error: "transient" }, { "retry-after": "0.01" });
        return;
      }
      json(res, 200, validResponse(kind));
    });
    const client = new LlmClient({
      providers: [provider("primary", `/retry-${status}`)],
      onAudit: (event) => audits.push(event),
    });

    await expect(invocation(kind, client, { retries: 1 })).resolves.toMatchObject({
      providerId: "primary",
    });
    expect(hits).toBe(2);
    expect(audits.filter((event) => event.type === "llm.retry")).toEqual([
      expect.objectContaining({ errorCode: "E_SERVER", attempt: 0 }),
    ]);
  });
});

describe("redirect, audit, usage and accounting boundaries", () => {
  it.each<TurnKind>(["chat", "tool"])(
    "does not follow a redirect or disclose prompt/auth for %s",
    async (kind) => {
      route(`/redirect-${kind}`, (req, res) => {
        res.writeHead(307, { location: redirectBaseUrl + "/receiver" });
        res.end();
      });
      const client = new LlmClient({ providers: [provider("primary", `/redirect-${kind}`)] });

      const error = await captureFailure(invocation(kind, client, { retries: 0 }));

      expect(error).toMatchObject({ code: "E_SERVER", policy: { retryable: false } });
      expect(requestCount(`/redirect-${kind}`)).toBe(1);
      expect(redirectedRequests).toEqual([]);
    },
  );

  it("emits allowlisted audit/usage metadata without raw prompt, output, keys or remote error echo", async () => {
    const audits: LlmAuditEvent[] = [];
    const usageEvents: LlmUsageEvent[] = [];
    route("/metadata-success", (req, res) =>
      json(res, 200, validResponse("chat", { content: "SECRET_MODEL_OUTPUT" })),
    );
    const successClient = new LlmClient({
      providers: [provider("success", "/metadata-success")],
      onAudit: (event) => audits.push(event),
      onUsage: (event) => usageEvents.push(event),
    });
    await successClient.chat(chatMessages, { requestId: "host-request-id" });

    route("/metadata-error", (req, res) =>
      json(res, 400, {
        error: "SECRET_REMOTE_ECHO SECRET_PROMPT SECRET_API_KEY SECRET_MODEL_OUTPUT",
      }),
    );
    const failureClient = new LlmClient({
      providers: [provider("failure", "/metadata-error")],
      onAudit: (event) => audits.push(event),
      onUsage: (event) => usageEvents.push(event),
    });
    const error = await captureFailure(failureClient.chat(chatMessages, { retries: 0 }));

    const serializedMetadata = JSON.stringify({ audits, usageEvents });
    for (const secret of [
      "SECRET_PROMPT",
      "SECRET_OUTPUT",
      "SECRET_API_KEY",
      "SECRET_MODEL_OUTPUT",
      "SECRET_REMOTE_ECHO",
    ]) {
      expect(serializedMetadata).not.toContain(secret);
      expect(String(error)).not.toContain(secret);
    }
    expect(audits).toContainEqual(
      expect.objectContaining({ type: "llm.completed", requestId: "host-request-id" }),
    );
    expect(usageEvents).toEqual([
      expect.objectContaining({
        providerId: "success",
        model: "local-model",
        usage: { promptTokens: 10, completionTokens: 4 },
      }),
    ]);
  });

  it.each<TurnKind>(["chat", "tool"])(
    "does not resend %s when completed-audit persistence throws",
    async (kind) => {
      route(`/audit-throws-${kind}`, (req, res) => json(res, 200, validResponse(kind)));
      const client = new LlmClient({
        providers: [provider("primary", `/audit-throws-${kind}`)],
        onAudit: (event) => {
          if (event.type === "llm.completed") throw new Error("audit persistence unavailable");
        },
      });

      await expect(invocation(kind, client, { retries: 2 })).rejects.toThrow(
        "audit persistence unavailable",
      );
      expect(requestCount(`/audit-throws-${kind}`)).toBe(1);
    },
  );

  it("estimates known usage but does not manufacture zero cost when usage is missing", async () => {
    const usageEvents: LlmUsageEvent[] = [];
    route("/usage-known", (req, res) => json(res, 200, validResponse("chat")));
    route("/usage-missing", (req, res) => json(res, 200, validResponse("chat", { usage: false })));
    const client = new LlmClient({
      providers: [provider("known", "/usage-known"), provider("missing", "/usage-missing")],
      pricingUsdPerMillionTokens: { "local-model": { prompt: 2, completion: 3 } },
      onUsage: (event) => usageEvents.push(event),
    });

    const known = await client.chat(chatMessages, { providerId: "known" });
    const missing = await client.chat(chatMessages, { providerId: "missing" });

    expect(known.usage).toEqual({
      promptTokens: 10,
      completionTokens: 4,
      estimatedCostUsd: 0.000032,
    });
    expect(missing.usage).toEqual({ promptTokens: 0, completionTokens: 0, usageKnown: false });
    expect(missing.usage).not.toHaveProperty("estimatedCostUsd");
    expect(usageEvents[1]?.usage).not.toHaveProperty("estimatedCostUsd");
  });
});

describe("egress policy fails closed before launch or fallback", () => {
  it.each([
    ["untrusted CLI", undefined],
    ["trusted CLI without external approval", [process.execPath]],
  ])("does not launch %s", async (_label, allowedCliCommands) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-llm-policy-"));
    const marker = path.join(directory, "launched");
    const client = new LlmClient({
      ...(allowedCliCommands ? { allowedCliCommands } : {}),
      providers: [
        {
          id: "cli",
          kind: "cli",
          command: process.execPath,
          args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "launched")`],
        },
      ],
    });

    await expect(client.chat(chatMessages)).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(fs.existsSync(marker)).toBe(false);
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("denies an unknown public API and cannot fall through to an approved local fallback", async () => {
    route("/policy-fallback", (req, res) => json(res, 200, validResponse("chat")));
    const audits: LlmAuditEvent[] = [];
    const client = new LlmClient({
      providers: [
        {
          id: "unknown-public",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: "https://unknown-public.invalid/v1",
          apiKey: "SECRET_API_KEY",
        },
        provider("approved-fallback", "/policy-fallback"),
      ],
      fallback: {
        enabled: true,
        providerIds: ["approved-fallback"],
        requireExplicitApproval: true,
      },
      onAudit: (event) => audits.push(event),
    });

    await expect(client.chat(chatMessages, { retries: 2 })).rejects.toMatchObject({
      code: "E_PERMISSION",
    });
    expect(requestCount("/policy-fallback")).toBe(0);
    expect(audits).toEqual([
      expect.objectContaining({
        type: "llm.egress",
        providerId: "unknown-public",
        target: "https://unknown-public.invalid",
        permitted: false,
        errorCode: "E_PERMISSION",
      }),
    ]);
  });
});

describe("constructor policy and option snapshots", () => {
  it("does not re-read mutated providers, fallback policy, pricing or allowlists", async () => {
    route("/snapshot-primary", (req, res) => json(res, 500, { error: "transient" }));
    route("/snapshot-approved", (req, res) => json(res, 200, validResponse("chat")));
    route("/snapshot-mutated", (req, res) =>
      json(res, 200, validResponse("chat", { content: "mutated" })),
    );
    const providers = [
      provider("primary", "/snapshot-primary", "ORIGINAL_KEY"),
      provider("approved", "/snapshot-approved"),
      provider("mutated", "/snapshot-mutated"),
    ];
    const fallback: LlmClientOptions["fallback"] = {
      enabled: true,
      providerIds: ["approved"],
      requireExplicitApproval: true,
    };
    const pricing = { "local-model": { prompt: 2, completion: 3 } };
    const options: LlmClientOptions = {
      providers,
      defaultProviderId: "primary",
      fallback,
      pricingUsdPerMillionTokens: pricing,
    };
    const client = new LlmClient(options);

    providers[0]!.baseUrl = baseUrl + "/snapshot-mutated";
    providers[0]!.apiKey = "MUTATED_KEY";
    fallback.providerIds[0] = "mutated";
    pricing["local-model"].prompt = 999;
    options.defaultProviderId = "mutated";
    options.allowExternalApi = true;

    const result = await client.chat(chatMessages, { retries: 0 });

    expect(result).toMatchObject({
      providerId: "approved",
      fallbackUsed: ["primary"],
      content: "safe response",
    });
    expect(result.usage.estimatedCostUsd).toBe(0.000032);
    expect(requestCount("/snapshot-primary")).toBe(1);
    expect(requestCount("/snapshot-approved")).toBe(1);
    expect(requestCount("/snapshot-mutated")).toBe(0);
    expect(requests[0]?.headers.authorization).toBe("Bearer ORIGINAL_KEY");
  });

  it("keeps a denied external-egress snapshot denied after caller mutation", async () => {
    const options: LlmClientOptions = {
      providers: [
        {
          id: "public",
          kind: "api",
          protocol: "openai-compatible",
          baseUrl: "https://snapshot-public.invalid/v1",
        },
      ],
      allowExternalApi: false,
    };
    const client = new LlmClient(options);
    options.allowExternalApi = true;
    options.allowedExternalOrigins = ["https://snapshot-public.invalid"];

    await expect(client.chat(chatMessages)).rejects.toMatchObject({ code: "E_PERMISSION" });
  });
});

it.each<TurnKind>(["chat", "tool"])(
  "excludes provider-authored model text from persisted %s metadata",
  async (kind) => {
    const rawModel = "SECRET_PROMPT SECRET_API_KEY " + "secret-output".repeat(30);
    route(`/forged-model-${kind}`, (_req, res) =>
      json(res, 200, { ...validResponse(kind), model: rawModel }),
    );
    const audits: LlmAuditEvent[] = [];
    const usage: LlmUsageEvent[] = [];
    const client = new LlmClient({
      providers: [provider("host-provider", `/forged-model-${kind}`)],
      onAudit: (event) => audits.push(event),
      onUsage: (event) => usage.push(event),
    });
    await invocation(kind, client);
    expect(usage[0].model).toBe("local-model");
    expect(JSON.stringify({ audits, usage })).not.toContain(rawModel);
    expect(JSON.stringify({ audits, usage })).not.toContain("SECRET_API_KEY");
  },
);
