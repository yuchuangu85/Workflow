// 协议适配：OpenAI Chat Completions / Responses / Anthropic Messages。
import { createHash } from "node:crypto";
import { assertLoopbackBearerEndpoint, assertResolvedBearerToken } from "./anthropic-bearer";
import { LlmTransportError, throwIfAborted } from "./errors";
import { responseChunks, sseEvents } from "./stream";
import type {
  ChatMessage,
  ChatUsage,
  LlmProvider,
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

type HttpProvider = Pick<LlmProvider, "baseUrl" | "apiKey" | "credentialScheme" | "model" | "timeoutMs">;

export interface ProviderCallInput {
  provider: HttpProvider;
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
}

export interface ProviderCallOutput {
  content: string;
  model: string | null;
  usage: ChatUsage;
}

export interface ProviderToolCallInput {
  provider: HttpProvider;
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

async function postHttp<T>(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  read: (response: Response, signal: AbortSignal) => Promise<T>,
): Promise<T> {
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
    throwIfAborted(controller.signal);
    if (!resp.ok) {
      void resp.body?.cancel().catch(() => {});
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
    const result = await read(resp, controller.signal);
    throwIfAborted(controller.signal);
    return result;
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

async function readJson(
  response: Response,
  signal: AbortSignal,
  strictUtf8 = false,
): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of responseChunks(response, signal)) chunks.push(chunk);
  try {
    const bytes = Buffer.concat(chunks);
    const text = strictUtf8
      ? new TextDecoder("utf-8", { fatal: true }).decode(bytes)
      : bytes.toString("utf8");
    return JSON.parse(text) as unknown;
  } catch {
    throw new LlmTransportError("E_VALIDATION", "LLM response is not valid JSON");
  }
}

function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  return postHttp(url, headers, body, timeoutMs, signal, readJson);
}

type ChatProtocol = "chat-completions" | "responses" | "anthropic";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isStreamError(type: string): boolean {
  return type === "error" || type === "response.failed" || type === "response.incomplete";
}

function streamFailure(): LlmTransportError {
  return new LlmTransportError("E_SERVER", "LLM provider returned a stream error");
}

function emitDelta(onDelta: (delta: string) => void, delta: string, signal: AbortSignal): void {
  throwIfAborted(signal);
  try {
    onDelta(delta);
  } catch {
    throw new LlmTransportError("E_VALIDATION", "LLM stream callback failed");
  }
  throwIfAborted(signal);
}

async function readChatStream(
  response: Response,
  protocol: ChatProtocol,
  onDelta: (delta: string) => void,
  parseJson: (raw: unknown) => ProviderCallOutput,
  signal: AbortSignal,
): Promise<ProviderCallOutput> {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (mediaType === "application/json" || mediaType?.endsWith("+json")) {
    const raw = await readJson(response, signal, true);
    const envelope = record(raw);
    if (
      envelope?.error != null ||
      envelope?.type === "error" ||
      mediaType === "application/problem+json"
    )
      throw streamFailure();
    let result: ProviderCallOutput;
    try {
      result = parseJson(raw);
    } catch {
      throw new LlmTransportError("E_VALIDATION", "LLM stream JSON response invalid");
    }
    emitDelta(onDelta, result.content, signal);
    return result;
  }
  if (mediaType !== "text/event-stream") {
    void response.body?.cancel().catch(() => {});
    throw new LlmTransportError("E_VALIDATION", "LLM stream response content type invalid");
  }

  const text: string[] = [];
  let model: string | null = null;
  let usage = usageFrom(undefined, "input_tokens", "output_tokens");
  let inputTokens: unknown;
  let outputTokens: unknown;
  let stopped = false;
  for await (const { event, data } of sseEvents(response, signal)) {
    throwIfAborted(signal);
    if (isStreamError(event)) throw streamFailure();
    if (protocol === "chat-completions" && data.trim() === "[DONE]") {
      stopped = true;
      break;
    }
    let payload: Record<string, unknown> | undefined;
    try {
      payload = record(JSON.parse(data));
    } catch {
      // Fall through to the transport-owned error below.
    }
    if (!payload)
      throw new LlmTransportError("E_VALIDATION", "LLM stream data is not a JSON object");
    if (payload.error != null || (typeof payload.type === "string" && isStreamError(payload.type)))
      throw streamFailure();
    if (event && event !== "message" && typeof payload.type === "string" && event !== payload.type)
      throw new LlmTransportError("E_VALIDATION", "LLM stream event type mismatch");
    const type = payload.type ?? event;
    let delta: unknown;
    if (protocol === "chat-completions") {
      if (payload.model != null) model = responseModel(payload.model);
      if (payload.usage != null)
        usage = usageFrom(payload.usage, "prompt_tokens", "completion_tokens");
      const choices = Array.isArray(payload.choices) ? payload.choices : [];
      const choice = choices.find((raw, i) => (record(raw)?.index ?? i) === 0);
      delta = record(record(choice)?.delta)?.content;
    } else if (protocol === "responses") {
      if (type === "response.output_text.delta") delta = payload.delta;
      if (type === "response.completed") {
        const completed = record(payload.response);
        if (
          completed?.error != null ||
          (completed?.status != null && completed.status !== "completed")
        )
          throw streamFailure();
        model = responseModel(completed?.model);
        usage = usageFrom(completed?.usage, "input_tokens", "output_tokens");
        stopped = true;
        break;
      }
    } else {
      if (type === "message_start") {
        const message = record(payload.message);
        if (message?.error != null) throw streamFailure();
        model = responseModel(message?.model);
        const counts = record(message?.usage);
        inputTokens = counts?.input_tokens;
        outputTokens = counts?.output_tokens;
      } else if (type === "message_delta") {
        const counts = record(payload.usage);
        inputTokens = counts?.input_tokens ?? inputTokens;
        outputTokens = counts?.output_tokens ?? outputTokens;
      } else if (type === "content_block_delta" && record(payload.delta)?.type === "text_delta") {
        delta = record(payload.delta)?.text;
      } else if (type === "message_stop") {
        if (inputTokens !== undefined && outputTokens !== undefined)
          usage = usageFrom({ inputTokens, outputTokens }, "inputTokens", "outputTokens");
        stopped = true;
        break;
      }
    }
    if (typeof delta === "string" && delta) {
      emitDelta(onDelta, delta, signal);
      text.push(delta);
    }
  }
  if (!stopped) throw new LlmTransportError("E_SERVER", "LLM stream ended before completion");
  return { content: text.join(""), model, usage };
}

function postChatStream(
  url: string,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  input: ProviderCallInput,
  onDelta: (delta: string) => void,
  protocol: ChatProtocol,
  parseJson: (raw: unknown) => ProviderCallOutput,
): Promise<ProviderCallOutput> {
  return postHttp(
    url,
    { ...headers, accept: "text/event-stream, application/json" },
    { ...body, stream: true },
    input.provider.timeoutMs ?? 60000,
    input.signal,
    (response, signal) => readChatStream(response, protocol, onDelta, parseJson, signal),
  );
}

export async function callOpenAiCompatible(input: ProviderCallInput): Promise<ProviderCallOutput> {
  const base = (input.provider.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const url = base.includes("/chat/completions") ? base : base + "/chat/completions";
  const headers = { authorization: "Bearer " + (input.provider.apiKey ?? "") };
  const body = {
    model: input.provider.model ?? "gpt-4o-mini",
    messages: input.messages,
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.maxTokens ? { max_tokens: input.maxTokens } : {}),
  };
  if (input.onDelta)
    return postChatStream(
      url,
      headers,
      body,
      input,
      input.onDelta,
      "chat-completions",
      parseOpenAiChat,
    );
  return parseOpenAiChat(
    await postJson(url, headers, body, input.provider.timeoutMs ?? 60000, input.signal),
  );
}

function parseOpenAiChat(raw: unknown): ProviderCallOutput {
  const resp = raw as {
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

// Host tools may use dotted names. Keep supported names intact and alias the rest on the wire only.
export function portableToolAliases(tools: readonly LlmToolDefinition[]): Map<string, string> {
  const names = new Set(tools.map((tool) => tool.name));
  const aliases = new Map<string, string>();
  for (const { name } of tools) {
    if (aliases.has(name) || /^[A-Za-z0-9_-]{1,64}$/.test(name)) continue;
    const prefix = name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40);
    const hash = createHash("sha256").update(name).digest("hex").slice(0, 16);
    const candidate = `${prefix}_${hash}`;
    let alias = candidate;
    for (let i = 1; names.has(alias); i++) alias = `${candidate}_${i}`;
    aliases.set(name, alias);
    names.add(alias);
  }
  return aliases;
}

function openAiResponsesRequest(input: ProviderCallInput | ProviderToolCallInput) {
  const url = new URL(input.provider.baseUrl ?? "https://api.openai.com/v1");
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = basePath.endsWith("/responses") ? basePath : basePath + "/responses";
  const tools = "tools" in input ? input.tools : [];
  const aliases = portableToolAliases(tools);
  const hostNames = new Map([...aliases].map(([name, alias]) => [alias, name]));
  const messages: Record<string, unknown>[] = [];
  for (const message of input.messages) {
    if (message.role === "tool") {
      if (!message.toolResult) throw new Error("OpenAI Responses Tool Result 缺失");
      messages.push({
        type: "function_call_output",
        call_id: message.toolResult.callId,
        output: json(
          toolResultPayload(message.toolResult),
          "OpenAI Responses Tool Result 无法序列化",
        ),
      });
      continue;
    }
    const toolCalls =
      "toolCalls" in message && message.role === "assistant" ? message.toolCalls : undefined;
    if (message.content || !toolCalls?.length)
      messages.push({ role: message.role, content: message.content ?? "" });
    for (const rawCall of toolCalls ?? []) {
      const call = validToolCall(rawCall, "OpenAI Responses");
      messages.push({
        type: "function_call",
        call_id: call.callId,
        name: aliases.get(call.name) ?? call.name,
        arguments: json(call.input, "OpenAI Responses Tool Call 参数无法序列化"),
      });
    }
  }

  const headers = { authorization: "Bearer " + (input.provider.apiKey ?? "") };
  const body = {
    model: input.provider.model ?? "gpt-4o-mini",
    input: messages,
    store: false,
    ...(tools.length
      ? {
          tools: tools.map((tool) => ({
            type: "function",
            name: aliases.get(tool.name) ?? tool.name,
            description: tool.description,
            parameters: tool.inputSchema,
            strict: false,
          })),
        }
      : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    ...(input.maxTokens ? { max_output_tokens: input.maxTokens } : {}),
  };
  return { url: url.href, headers, body, hostNames };
}

async function requestOpenAiResponses(
  input: ProviderCallInput | ProviderToolCallInput,
): Promise<ProviderToolCallOutput> {
  const { url, headers, body, hostNames } = openAiResponsesRequest(input);
  const raw = await postJson(url, headers, body, input.provider.timeoutMs ?? 60000, input.signal);
  return parseOpenAiResponses(raw, hostNames);
}

function parseOpenAiResponses(
  raw: unknown,
  hostNames: Map<string, string>,
): ProviderToolCallOutput {
  const response = object(raw, "OpenAI Responses 响应格式无效");
  if (
    (response.status !== undefined && response.status !== "completed") ||
    response.error != null ||
    !Array.isArray(response.output)
  )
    throw new Error("OpenAI Responses 未返回完整输出");

  const text: string[] = [];
  const calls: LlmToolCall[] = [];
  for (const rawItem of response.output) {
    const item = object(rawItem, "OpenAI Responses output item 格式无效");
    if (item.type === "message") {
      if (!Array.isArray(item.content))
        throw new Error("OpenAI Responses message.content 格式无效");
      for (const rawPart of item.content) {
        const part = object(rawPart, "OpenAI Responses content part 格式无效");
        if (part.type === "output_text")
          text.push(stringField(part, "text", "OpenAI Responses 缺少 output_text.text"));
      }
    } else if (item.type === "function_call") {
      if (item.status !== undefined && item.status !== "completed")
        throw new Error("OpenAI Responses Tool Call 未完成");
      const argumentsText = stringField(
        item,
        "arguments",
        "OpenAI Responses Tool Call 缺少 arguments",
      );
      const call = validToolCall(
        { callId: item.call_id, name: item.name, input: JSON.parse(argumentsText) as unknown },
        "OpenAI Responses",
      );
      calls.push({ ...call, name: hostNames.get(call.name) ?? call.name });
    }
  }
  if (!text.length && !calls.length) throw new Error("OpenAI Responses 缺少文本或 Tool Call");
  return {
    assistantText: text.join(""),
    toolCalls: validateToolCalls(calls, "OpenAI Responses"),
    finishReason: calls.length ? "tool_calls" : "stop",
    model: responseModel(response.model),
    usage: usageFrom(response.usage, "input_tokens", "output_tokens"),
  };
}

export async function callOpenAiResponses(input: ProviderCallInput): Promise<ProviderCallOutput> {
  if (!input.onDelta) return responsesChatOutput(await requestOpenAiResponses(input));
  const { url, headers, body, hostNames } = openAiResponsesRequest(input);
  return postChatStream(url, headers, body, input, input.onDelta, "responses", (raw) =>
    responsesChatOutput(parseOpenAiResponses(raw, hostNames)),
  );
}

function responsesChatOutput({
  assistantText,
  toolCalls,
  model,
  usage,
}: ProviderToolCallOutput): ProviderCallOutput {
  if (toolCalls.length) throw new Error("OpenAI Responses chat returned an unexpected Tool Call");
  return { content: assistantText, model, usage };
}

export async function callOpenAiResponsesToolTurn(
  input: ProviderToolCallInput,
): Promise<ProviderToolCallOutput> {
  return requestOpenAiResponses(input);
}

function anthropicHeaders(url: string, provider: HttpProvider): Record<string, string> {
  const version = { "anthropic-version": "2023-06-01" };
  if (provider.credentialScheme !== "bearer")
    return { ...version, "x-api-key": provider.apiKey ?? "" };
  // Also guard callers of the exported adapter and validate the actual request URL.
  assertLoopbackBearerEndpoint(url);
  assertResolvedBearerToken(provider.apiKey);
  return { ...version, Authorization: `Bearer ${provider.apiKey}` };
}

export async function callAnthropic(input: ProviderCallInput): Promise<ProviderCallOutput> {
  const base = (input.provider.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
  const url = base.endsWith("/v1/messages")
    ? base
    : base + (base.endsWith("/v1") ? "/messages" : "/v1/messages");
  const system = input.messages
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");
  const others = input.messages.filter((m) => m.role !== "system");
  const headers = anthropicHeaders(url, input.provider);
  const body = {
    model: input.provider.model ?? "claude-sonnet-4-5",
    max_tokens: input.maxTokens ?? 4096,
    ...(system ? { system } : {}),
    ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
    messages: others.map((m) => ({ role: m.role, content: m.content })),
  };
  if (input.onDelta)
    return postChatStream(url, headers, body, input, input.onDelta, "anthropic", (raw) =>
      parseAnthropicChat(raw, true),
    );
  return parseAnthropicChat(
    await postJson(url, headers, body, input.provider.timeoutMs ?? 60000, input.signal),
  );
}

function parseAnthropicChat(raw: unknown, strictText = false): ProviderCallOutput {
  const resp = raw as {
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
  const content = strictText
    ? textFromAnthropicBlocks(resp.content)
    : resp.content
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
  const url = base.endsWith("/v1/messages")
    ? base
    : base + (base.endsWith("/v1") ? "/messages" : "/v1/messages");
  const system = input.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content ?? "")
    .filter(Boolean)
    .join("\n");
  const raw = await postJson(
    url,
    anthropicHeaders(url, input.provider),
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
