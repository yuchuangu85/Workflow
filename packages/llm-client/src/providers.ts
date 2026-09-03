// 协议适配：OpenAI 兼容 / Anthropic Messages（HTTP，与官方 SDK 语义等价）。
import { createLogger } from "@mx/shared-telemetry";
import type {
  ChatMessage,
  ChatUsage,
  LlmToolCall,
  LlmToolDefinition,
  LlmToolResult,
  ToolChatMessage,
} from "./types";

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

export interface ProviderToolCallInput {
  provider: { baseUrl?: string; apiKey?: string; model?: string; timeoutMs?: number };
  messages: readonly ToolChatMessage[];
  tools: readonly LlmToolDefinition[];
  temperature?: number;
  maxTokens?: number;
}

export interface ProviderToolCallOutput {
  assistantText: string;
  toolCalls: LlmToolCall[];
  finishReason: string;
  model: string | null;
  usage: ChatUsage;
}

function object(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function stringField(value: Record<string, unknown>, field: string, message: string): string {
  const candidate = value[field];
  if (typeof candidate !== "string") throw new Error(message);
  return candidate;
}

function usageFrom(value: unknown, promptField: string, completionField: string): ChatUsage {
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  const prompt = record[promptField];
  const completion = record[completionField];
  return {
    promptTokens: typeof prompt === "number" && Number.isFinite(prompt) ? prompt : 0,
    completionTokens: typeof completion === "number" && Number.isFinite(completion) ? completion : 0,
  };
}

function json(value: unknown, message: string): string {
  try {
    return JSON.stringify(value);
  } catch {
    throw new Error(message);
  }
}

function toolResultPayload(result: LlmToolResult): Record<string, unknown> {
  return {
    callId: result.callId,
    toolName: result.toolName,
    ok: result.ok,
    ...(result.output === undefined ? {} : { output: result.output }),
    summary: result.summary,
    ...(result.errorCode ? { errorCode: result.errorCode } : {}),
    ...(result.retryable === undefined ? {} : { retryable: result.retryable }),
    attempts: result.attempts,
  };
}

function validToolCall(raw: unknown, prefix: string): LlmToolCall {
  const call = object(raw, `${prefix} Tool Call 格式无效`);
  const callId = stringField(call, "callId", `${prefix} Tool Call 缺少 callId`).trim();
  const name = stringField(call, "name", `${prefix} Tool Call 缺少 name`).trim();
  if (!callId || !name || !("input" in call)) throw new Error(`${prefix} Tool Call 格式无效`);
  return { callId, name, input: call.input };
}

function validateToolCalls(calls: LlmToolCall[], prefix: string): LlmToolCall[] {
  const seen = new Set<string>();
  for (const call of calls) {
    if (seen.has(call.callId)) throw new Error(`${prefix} Tool Call callId 重复: ${call.callId}`);
    seen.add(call.callId);
  }
  return calls;
}

function openAiToolCalls(raw: unknown): LlmToolCall[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error("OpenAI Tool Calls 格式无效");
  return validateToolCalls(
    raw.map((item) => {
      const call = object(item, "OpenAI Tool Call 格式无效");
      const callId = stringField(call, "id", "OpenAI Tool Call 缺少 id").trim();
      const functionCall = object(call.function, "OpenAI Tool Call 缺少 function");
      const name = stringField(functionCall, "name", "OpenAI Tool Call 缺少 function.name").trim();
      const argumentsText = stringField(functionCall, "arguments", "OpenAI Tool Call 缺少 function.arguments");
      if (!callId || !name) throw new Error("OpenAI Tool Call 格式无效");
      let input: unknown;
      try {
        input = JSON.parse(argumentsText);
      } catch {
        throw new Error(`OpenAI Tool Call 参数不是合法 JSON: ${callId}`);
      }
      return { callId, name, input };
    }),
    "OpenAI",
  );
}

function anthropicToolCalls(blocks: unknown): LlmToolCall[] {
  if (blocks === undefined) return [];
  if (!Array.isArray(blocks)) throw new Error("Anthropic content 格式无效");
  return validateToolCalls(
    blocks.flatMap((raw) => {
      const block = object(raw, "Anthropic content block 格式无效");
      if (block.type !== "tool_use") return [];
      const callId = stringField(block, "id", "Anthropic tool_use 缺少 id").trim();
      const name = stringField(block, "name", "Anthropic tool_use 缺少 name").trim();
      if (!callId || !name || !("input" in block)) throw new Error("Anthropic tool_use 格式无效");
      return [{ callId, name, input: block.input }];
    }),
    "Anthropic",
  );
}

function textFromAnthropicBlocks(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((raw) => {
      const block = raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
      return block.type === "text" && typeof block.text === "string" ? block.text : "";
    })
    .join("");
}

function openAiMessages(messages: readonly ToolChatMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    if (message.role === "tool") {
      if (!message.toolResult) throw new Error("OpenAI Tool Result 缺失");
      return {
        role: "tool",
        tool_call_id: message.toolResult.callId,
        content: json(toolResultPayload(message.toolResult), "OpenAI Tool Result 无法序列化"),
      };
    }
    if (message.role === "assistant") {
      return {
        role: "assistant",
        content: message.content ?? "",
        ...(message.toolCalls?.length
          ? {
              tool_calls: message.toolCalls.map((call) => {
                const normalized = validToolCall(call, "OpenAI");
                return {
                  id: normalized.callId,
                  type: "function",
                  function: { name: normalized.name, arguments: json(normalized.input, "OpenAI Tool Call 参数无法序列化") },
                };
              }),
            }
          : {}),
      };
    }
    return { role: message.role, content: message.content ?? "" };
  });
}

function anthropicMessages(messages: readonly ToolChatMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  let pendingToolResults: Array<Record<string, unknown>> = [];
  const flushToolResults = () => {
    if (pendingToolResults.length === 0) return;
    out.push({ role: "user", content: pendingToolResults });
    pendingToolResults = [];
  };

  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "tool") {
      if (!message.toolResult) throw new Error("Anthropic Tool Result 缺失");
      pendingToolResults.push({
        type: "tool_result",
        tool_use_id: message.toolResult.callId,
        content: json(toolResultPayload(message.toolResult), "Anthropic Tool Result 无法序列化"),
        is_error: !message.toolResult.ok,
      });
      continue;
    }
    flushToolResults();
    if (message.role === "assistant") {
      const content: Array<Record<string, unknown>> = [];
      if (message.content) content.push({ type: "text", text: message.content });
      for (const rawCall of message.toolCalls ?? []) {
        const call = validToolCall(rawCall, "Anthropic");
        content.push({ type: "tool_use", id: call.callId, name: call.name, input: call.input });
      }
      out.push({ role: "assistant", content: content.length > 0 ? content : "" });
      continue;
    }
    out.push({ role: "user", content: message.content ?? "" });
  }
  flushToolResults();
  return out;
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

export async function callOpenAiCompatibleToolTurn(
  input: ProviderToolCallInput,
): Promise<ProviderToolCallOutput> {
  const base = (input.provider.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const url = base.includes("/chat/completions") ? base : base + "/chat/completions";
  const raw = await postJson(
    url,
    { authorization: "Bearer " + (input.provider.apiKey ?? "") },
    {
      model: input.provider.model ?? "gpt-4o-mini",
      messages: openAiMessages(input.messages),
      tools: input.tools.map((tool) => ({
        type: "function",
        function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
      })),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.maxTokens ? { max_tokens: input.maxTokens } : {}),
    },
    input.provider.timeoutMs ?? 60000,
  );
  const response = object(raw, "OpenAI Tool Turn 响应格式无效");
  const choices = response.choices;
  if (!Array.isArray(choices) || choices.length === 0) throw new Error("OpenAI Tool Turn 缺少 choices");
  const choice = object(choices[0], "OpenAI Tool Turn choice 格式无效");
  const message = object(choice.message, "OpenAI Tool Turn 缺少 message");
  const content = message.content;
  if (content !== undefined && typeof content !== "string" && content !== null) {
    throw new Error("OpenAI Tool Turn message.content 格式无效");
  }
  const finishReason = choice.finish_reason;
  if (typeof finishReason !== "string" || !finishReason) {
    throw new Error("OpenAI Tool Turn 缺少 finish_reason");
  }
  log.debug({ model: response.model }, "openai tool turn ok");
  return {
    assistantText: typeof content === "string" ? content : "",
    toolCalls: openAiToolCalls(message.tool_calls),
    finishReason,
    model: typeof response.model === "string" ? response.model : null,
    usage: usageFrom(response.usage, "prompt_tokens", "completion_tokens"),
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

export async function callAnthropicToolTurn(
  input: ProviderToolCallInput,
): Promise<ProviderToolCallOutput> {
  const base = (input.provider.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
  const url = base.includes("/v1/messages") ? base : base + "/v1/messages";
  const system = input.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content ?? "")
    .filter(Boolean)
    .join("\n");
  const raw = await postJson(
    url,
    { "x-api-key": input.provider.apiKey ?? "", "anthropic-version": "2023-06-01" },
    {
      model: input.provider.model ?? "claude-sonnet-4-5",
      max_tokens: input.maxTokens ?? 4096,
      ...(system ? { system } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      messages: anthropicMessages(input.messages),
      tools: input.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      })),
    },
    input.provider.timeoutMs ?? 60000,
  );
  const response = object(raw, "Anthropic Tool Turn 响应格式无效");
  const stopReason = response.stop_reason;
  if (typeof stopReason !== "string" || !stopReason) {
    throw new Error("Anthropic Tool Turn 缺少 stop_reason");
  }
  const toolCalls = anthropicToolCalls(response.content);
  log.debug({ model: response.model }, "anthropic tool turn ok");
  return {
    assistantText: textFromAnthropicBlocks(response.content),
    toolCalls,
    finishReason: stopReason === "tool_use" ? "tool_calls" : stopReason,
    model: typeof response.model === "string" ? response.model : null,
    usage: usageFrom(response.usage, "input_tokens", "output_tokens"),
  };
}
