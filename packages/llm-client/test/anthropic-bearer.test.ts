import { afterEach, expect, it, vi } from "vitest";
import { LlmClient } from "../src/client";
import { callAnthropic } from "../src/providers";
import type { ChatMessage, LlmProvider } from "../src/types";

const token = "test-only.opaque+token/=";
const ref = "vault://test-only-anthropic";
const messages: ChatMessage[] = [{ role: "user", content: "hi" }];
const provider = {
  id: "local-anthropic",
  kind: "api",
  protocol: "anthropic",
  baseUrl: "http://127.0.0.1:54321",
  apiKey: ref,
} as const;
const bearer: LlmProvider = { ...provider, credentialScheme: "bearer" };

const modes = {
  chat: (client: LlmClient) => client.chat(messages, { retries: 0 }),
  stream: (client: LlmClient) => client.streamChat(messages, { onDelta: vi.fn() }),
  tool: (client: LlmClient) =>
    client.nextToolTurn(messages, [], { runId: "test", turn: 1, retries: 0 }),
};

function stubFetch(response: () => Response) {
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() =>
    Promise.resolve(response()),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => vi.unstubAllGlobals());

it.each(Object.entries(modes))(
  "selects exactly one Anthropic credential header for %s",
  async (mode, run) => {
    for (const runtimeProvider of [bearer, provider]) {
      const fetch = stubFetch(() =>
        mode === "stream"
          ? new Response(
              'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}\n\n' +
                'data: {"type":"message_stop"}\n\n',
              { headers: { "content-type": "text/event-stream" } },
            )
          : Response.json({ content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" }),
      );
      const resolveVault = vi.fn(async () => token);
      await expect(
        run(new LlmClient({ providers: [runtimeProvider], resolveVault })),
      ).resolves.toMatchObject(mode === "tool" ? { assistantText: "ok" } : { content: "ok" });
      expect(resolveVault).toHaveBeenCalledExactlyOnceWith(ref);
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0];
      expect(url).toBe(`${provider.baseUrl}/v1/messages`);
      expect(init.redirect).toBe("manual");
      const headers = new Headers(init.headers);
      expect(headers.get("anthropic-version")).toBe("2023-06-01");
      expect(headers.get("authorization")).toBe(
        runtimeProvider === bearer ? `Bearer ${token}` : null,
      );
      expect(headers.get("x-api-key")).toBe(runtimeProvider === bearer ? null : token);
    }
  },
);

it.each<[string, Partial<LlmProvider>, string]>([
  ["external origin", { baseUrl: "https://example.invalid" }, "E_PERMISSION"],
  ["private but non-loopback origin", { baseUrl: "http://192.168.1.2" }, "E_PERMISSION"],
  ["implicit public origin", { baseUrl: undefined }, "E_PERMISSION"],
  ["embedded credentials", { baseUrl: `http://user:${token}@localhost` }, "E_VALIDATION"],
  ["non-Anthropic API", { protocol: "openai-compatible" }, "E_VALIDATION"],
  ["CLI", { kind: "cli" }, "E_VALIDATION"],
  ["missing credential", { apiKey: undefined }, "E_AUTH"],
])("rejects %s before dispatch without leaking credentials", async (_label, overrides, code) => {
  const fetch = stubFetch(() => Response.json({}));
  const resolveVault = vi.fn(async () => token);
  const client = new LlmClient({
    providers: [{ ...bearer, ...overrides }],
    allowExternalApi: true,
    resolveVault,
  });
  await expect(modes.chat(client)).rejects.toMatchObject({
    code,
    message: expect.not.stringContaining(token),
  });
  expect(resolveVault).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  async () => " ",
  async () => `${token}\r\n`,
  async () => {
    throw new Error(`Could not resolve ${ref} to ${token}`);
  },
])(
  "rejects unavailable resolved credentials without exposing the value or reference",
  async (resolveVault) => {
    const fetch = stubFetch(() => Response.json({}));
    const client = new LlmClient({ providers: [bearer], resolveVault });
    const result = modes.tool(client);
    await expect(result).rejects.toMatchObject({
      code: "E_AUTH",
      message: "LLM credential unavailable",
    });
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("does not surface an HTTP error body that echoes the resolved token", async () => {
  stubFetch(() => Response.json({ error: token }, { status: 401 }));
  const client = new LlmClient({ providers: [bearer], resolveVault: async () => token });
  await expect(modes.stream(client)).rejects.toMatchObject({
    code: "E_SERVER",
    message: "LLM HTTP 401",
  });
});

it("checks the actual request URL even when the Anthropic adapter is called directly", async () => {
  const fetch = stubFetch(() => Response.json({}));
  await expect(
    callAnthropic({
      provider: { ...bearer, baseUrl: "https://localhost.example.invalid", apiKey: token },
      messages,
    }),
  ).rejects.toMatchObject({ code: "E_PERMISSION", message: expect.not.stringContaining(token) });
  expect(fetch).not.toHaveBeenCalled();
});
