// 协议适配：OpenAI 兼容 / Anthropic Messages（HTTP，与官方 SDK 语义等价）。
import { LlmTransportError, throwIfAborted } from "./errors";
import type {
  ChatMessage,
  ChatUsage,
  LlmToolCall,
  LlmToolDefinition,
  LlmToolResult,
  ToolChatMessage,
} from "./types";

function responseModel(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > 1024)
    throw new LlmTransportError("E_VALIDATION", "LLM model metadata invalid");
  return value;
}

export interface ProviderCallInput {
  provider: { baseUrl?: string; apiKey?: string; model?: string; timeoutMs?: number };
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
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
  signal?: AbortSignal;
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
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const prompt = record[promptField];
  const completion = record[completionField];
  if (prompt === undefined && completion === undefined)
    return { promptTokens: 0, completionTokens: 0, usageKnown: false };
  if (
    typeof prompt !== "number" ||
    !Number.isFinite(prompt) ||
    prompt < 0 ||
    typeof completion !== "number" ||
    !Number.isFinite(completion) ||
    completion < 0
  )
    throw new LlmTransportError("E_VALIDATION", "LLM usage invalid");
  return { promptTokens: prompt, completionTokens: completion };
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
      const argumentsText = stringField(
        functionCall,
        "arguments",
        "OpenAI Tool Call 缺少 function.arguments",
      );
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
      const block =
        raw && typeof raw === "object" && !Array.isArray(raw)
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
                  function: {
                    name: normalized.name,
                    arguments: json(normalized.input, "OpenAI Tool Call 参数无法序列化"),
                  },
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
  signal?: AbortSignal,
): Promise<unknown> {
  throwIfAborted(signal);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const serialized = JSON.stringify(body);
    if (Buffer.byteLength(serialized) > 10 * 1024 * 1024)
      throw new LlmTransportError("E_VALIDATION", "LLM request exceeds size limit");
    const resp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: serialized,
      signal: controller.signal,
      redirect: "manual",
    });
    if (!resp.ok) {
      await resp.body?.cancel();
      // Never include remote error text: servers may echo secrets or the full prompt.
      const retry = resp.status === 429 || resp.status >= 500;
      const retryAfter = resp.headers.get("retry-after");
      const parsedDelay =
        retryAfter && /^\d+(?:\.\d+)?$/.test(retryAfter)
          ? Number(retryAfter) * 1000
          : retryAfter
            ? Date.parse(retryAfter) - Date.now()
            : undefined;
      throw new LlmTransportError("E_SERVER", `LLM HTTP ${resp.status}`, {
        retryable: retry,
        ...(parsedDelay !== undefined && Number.isFinite(parsedDelay)
          ? { retryAfterMs: Math.max(0, parsedDelay) }
          : {}),
      });
    }
    const reader = resp.body?.getReader();
    if (!reader) throw new LlmTransportError("E_VALIDATION", "LLM response has no body");
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new LlmTransportError("E_VALIDATION", "LLM response exceeds size limit");
      }
      chunks.push(next.value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      throw new LlmTransportError("E_VALIDATION", "LLM response is not valid JSON");
    }
  } catch (error) {
    throwIfAborted(signal);
    if (timedOut)
      throw new LlmTransportError("E_TIMEOUT", "LLM HTTP timed out", { retryable: true });
    if (error instanceof LlmTransportError) throw error;
    throw new LlmTransportError("E_SERVER", "LLM HTTP transport failed", { retryable: true });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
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
    input.signal,
  )) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
    model?: string;
  };
  if (!resp || typeof resp !== "object" || typeof resp.choices?.[0]?.message?.content !== "string")
    throw new LlmTransportError("E_VALIDATION", "OpenAI response missing message content");
  const content = resp.choices[0].message!.content!;
  return {
    content,
    model: responseModel(resp.model),
    usage: usageFrom(resp.usage, "prompt_tokens", "completion_tokens"),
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
    input.signal,
  );
  const response = object(raw, "OpenAI Tool Turn 响应格式无效");
  const choices = response.choices;
  if (!Array.isArray(choices) || choices.length === 0)
    throw new Error("OpenAI Tool Turn 缺少 choices");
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
  return {
    assistantText: typeof content === "string" ? content : "",
    toolCalls: openAiToolCalls(message.tool_calls),
    finishReason,
    model: responseModel(response.model),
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
    input.signal,
  )) as {
    content?: Array<{ type: string; text?: string }>;
    usage?: { input_tokens?: number; output_tokens?: number };
    model?: string;
  };
  if (
    !resp ||
    !Array.isArray(resp.content) ||
    !resp.content.every((c) => c && typeof c === "object") ||
    !resp.content.some((c) => c.type === "text" && typeof c.text === "string")
  )
    throw new LlmTransportError("E_VALIDATION", "Anthropic response missing text content");
  const content = resp.content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("");
  return {
    content,
    model: responseModel(resp.model),
    usage: usageFrom(resp.usage, "input_tokens", "output_tokens"),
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
    input.signal,
  );
  const response = object(raw, "Anthropic Tool Turn 响应格式无效");
  const stopReason = response.stop_reason;
  if (typeof stopReason !== "string" || !stopReason) {
    throw new Error("Anthropic Tool Turn 缺少 stop_reason");
  }
  const toolCalls = anthropicToolCalls(response.content);
  return {
    assistantText: textFromAnthropicBlocks(response.content),
    toolCalls,
    finishReason: stopReason === "tool_use" ? "tool_calls" : stopReason,
    model: responseModel(response.model),
    usage: usageFrom(response.usage, "input_tokens", "output_tokens"),
  };
}
