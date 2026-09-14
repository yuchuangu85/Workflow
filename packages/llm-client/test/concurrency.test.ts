import { afterEach, describe, expect, it, vi } from "vitest";
import { LlmClient } from "../src/client";

const messages = [{ role: "user" as const, content: "hello" }];
const endpoint = "http://127.0.0.1:43123/v1";

function response(content: string): Response {
  return new Response(
    JSON.stringify({
      model: "mock-model",
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function client(id: string): LlmClient {
  return new LlmClient({
    providers: [
      {
        id,
        provider: "shared-gateway",
        kind: "api",
        protocol: "openai-compatible",
        baseUrl: endpoint,
      },
    ],
  });
}

afterEach(() => vi.restoreAllMocks());

describe("LlmClient provider semaphore", () => {
  it("shares the default four-slot cap across clients with the same stable provider identity", async () => {
    const completions: Array<(value: Response) => void> = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          completions.push(resolve);
        }),
    );
    const clients = [client("one"), client("two")];
    const calls = Array.from({ length: 5 }, (_, index) =>
      clients[index % clients.length]!.chat(messages, { retries: 0 }),
    );

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    completions.shift()!(response("0"));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));
    for (let index = 1; index < 5; index += 1) completions.shift()!(response(String(index)));
    await expect(Promise.all(calls)).resolves.toHaveLength(5);
  });

  it("cancels while waiting without dispatch and failure releases capacity", async () => {
    const completions: Array<{ resolve(value: Response): void; reject(error: unknown): void }> = [];
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve, reject) => {
          completions.push({ resolve, reject });
        }),
    );
    const shared = client("shared");
    const active = Array.from({ length: 4 }, () => shared.chat(messages, { retries: 0 }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));

    const controller = new AbortController();
    const cancelled = shared.chat(messages, { retries: 0, signal: controller.signal });
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ code: "E_ABORTED" });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const follower = shared.chat(messages, { retries: 0 });
    completions.shift()!.reject(new Error("transport failed"));
    await expect(active[0]).rejects.toMatchObject({ code: "E_SERVER" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));

    for (const pending of completions.splice(0)) pending.resolve(response("ok"));
    await expect(Promise.all([...active.slice(1), follower])).resolves.toHaveLength(4);
  });
});
