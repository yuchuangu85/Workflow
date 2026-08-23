// 协议适配：OpenAI 兼容 / Anthropic Messages（HTTP，与官方 SDK 语义等价）。
import { createLogger } from "@mx/shared-telemetry";
import type { ChatMessage, ChatUsage } from "./types";

const log = createLogger("llm.provider");

export interface ProviderCallInput {
  provider: { baseUrl?: string; apiKey?: string; model?: string; timeoutMs?: number };
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
}

export interface ProviderCallOutput {
  content: string;
  model: string | null;
  usage: ChatUsage;
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error("HTTP " + resp.status + " " + text.slice(0, 200));
    }
    return (await resp.json()) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

export async function callOpenAiCompatible(input: ProviderCallInput): Promise<ProviderCallOutput> {
  const base = (input.provider.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const url = base.includes("/chat/completions") ? base : base + "/chat/completions";
  const resp = (await postJson(
    url,
    { authorization: "Bearer " + (input.provider.apiKey ?? "") },
    {
      model: input.provider.model ?? "gpt-4o-mini",
      messages: input.messages,
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.maxTokens ? { max_tokens: input.maxTokens } : {}),
    },
    input.provider.timeoutMs ?? 60000,
  )) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
    model?: string;
  };
  const content = resp.choices?.[0]?.message?.content ?? "";
  log.debug({ model: resp.model }, "openai chat ok");
  return {
    content,
    model: resp.model ?? null,
    usage: {
      promptTokens: resp.usage?.prompt_tokens ?? 0,
      completionTokens: resp.usage?.completion_tokens ?? 0,
    },
  };
}

export async function callAnthropic(input: ProviderCallInput): Promise<ProviderCallOutput> {
  const base = (input.provider.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
  const url = base.includes("/v1/messages") ? base : base + "/v1/messages";
  const system = input.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
  const others = input.messages.filter((m) => m.role !== "system");
  const resp = (await postJson(
    url,
    { "x-api-key": input.provider.apiKey ?? "", "anthropic-version": "2023-06-01" },
    {
      model: input.provider.model ?? "claude-sonnet-4-5",
      max_tokens: input.maxTokens ?? 4096,
      ...(system ? { system } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      messages: others.map((m) => ({ role: m.role, content: m.content })),
    },
    input.provider.timeoutMs ?? 60000,
  )) as {
    content?: Array<{ type: string; text?: string }>;
    usage?: { input_tokens?: number; output_tokens?: number };
    model?: string;
  };
  const content = (resp.content ?? []).map((c) => c.text ?? "").join("");
  log.debug({ model: resp.model }, "anthropic chat ok");
  return {
    content,
    model: resp.model ?? null,
    usage: {
      promptTokens: resp.usage?.input_tokens ?? 0,
      completionTokens: resp.usage?.output_tokens ?? 0,
    },
  };
}
