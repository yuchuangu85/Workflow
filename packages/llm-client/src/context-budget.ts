import { LlmTransportError } from "./errors";
import type { ChatMessage, LlmToolDefinition, ToolChatMessage } from "./types";

/**
 * Compatibility window used only when no provider/model-specific budget map is configured.
 * Configure a shared `modelWindowTokens` or a provider/model map for heterogeneous fallbacks.
 */
export const DEFAULT_MODEL_WINDOW_TOKENS = 128_000;
export const DEFAULT_MAX_INPUT_RATIO = 0.8;

export interface LlmContextBudgetOptions {
  /** Shared known-safe model window, used for every provider not matched by a more specific map. */
  modelWindowTokens?: number;
  /** Exact provider-id overrides for heterogeneous fallback chains. */
  modelWindowTokensByProvider?: Record<string, number>;
  /** Exact configured-model overrides, after provider-id overrides. */
  modelWindowTokensByModel?: Record<string, number>;
  /** Maximum input share of the resolved model window. Defaults to 0.8. */
  maxInputRatio?: number;
}

export interface LlmContextBudgetTarget {
  providerId: string;
  model: string | null;
}

export interface LlmContextBudgetEvidence {
  inputKind: "chat" | "tool";
  modelWindowTokens: number;
  modelWindowSource: "default" | "configured-default" | "provider" | "model";
  maxInputRatio: number;
  hardLimitTokens: number;
  reservedOutputTokens: number;
  measuredInputTokens: number;
  finalInputTokens: number;
  trimmedInputTokens: number;
  trimmedMessageCount: number;
  /** Redacted count proving tool definitions participated in the measurement. */
  toolSchemaInputTokens?: number;
}

type BudgetMessage = ChatMessage | ToolChatMessage;
type Prepared<T extends BudgetMessage> = {
  messages: T[];
  evidence: LlmContextBudgetEvidence;
};

type Removal = { indexes: number[]; priority: number; oldestIndex: number };
type Limits = Pick<
  LlmContextBudgetEvidence,
  "modelWindowTokens" | "modelWindowSource" | "maxInputRatio" | "hardLimitTokens" | "reservedOutputTokens"
>;

const REQUEST_ENVELOPE_TOKENS = 64;
const MESSAGE_FRAMING_TOKENS = 16;
const TOOL_FRAMING_TOKENS = 32;
export const DEFAULT_OUTPUT_RESERVATION_TOKENS = 4_096;

/**
 * A conservative upper bound, not a tokenizer approximation:
 * every byte of the UTF-8 JSON envelope counts as one input token, plus protocol framing.
 *
 * No encoded CJK character, emoji byte, JSON delimiter, escape, schema key, or schema value can
 * contribute more input tokens than its own UTF-8 byte count. The fixed framing reserve covers
 * provider message/tool delimiters that are not represented in the provider-neutral envelope.
 */
function conservativeInputTokenUpperBound(
  value: unknown,
  messageCount: number,
  toolCount: number,
): number {
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new LlmTransportError("E_VALIDATION", "LLM input cannot be measured safely");
  }
  return (
    Buffer.byteLength(serialized, "utf8") +
    REQUEST_ENVELOPE_TOKENS +
    messageCount * MESSAGE_FRAMING_TOKENS +
    toolCount * TOOL_FRAMING_TOKENS
  );
}

function validWindow(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new LlmTransportError("E_VALIDATION", `${label} must be a positive integer`);
  return value;
}

function validateWindowMap(value: Record<string, number> | undefined, label: string): void {
  for (const [key, window] of Object.entries(value ?? {})) {
    if (!key.trim()) throw new LlmTransportError("E_VALIDATION", `${label} key must be nonempty`);
    validWindow(window, label);
  }
}

function hasSpecificWindows(options: LlmContextBudgetOptions | undefined): boolean {
  return Boolean(
    Object.keys(options?.modelWindowTokensByProvider ?? {}).length ||
    Object.keys(options?.modelWindowTokensByModel ?? {}).length,
  );
}

function resolveWindow(
  options: LlmContextBudgetOptions | undefined,
  target?: LlmContextBudgetTarget,
): {
  modelWindowTokens: number;
  modelWindowSource: LlmContextBudgetEvidence["modelWindowSource"];
} {
  const fromProvider = target
    ? options?.modelWindowTokensByProvider?.[target.providerId]
    : undefined;
  if (fromProvider !== undefined)
    return {
      modelWindowTokens: validWindow(fromProvider, "LLM provider model window")!,
      modelWindowSource: "provider",
    };

  const fromModel = target?.model ? options?.modelWindowTokensByModel?.[target.model] : undefined;
  if (fromModel !== undefined)
    return {
      modelWindowTokens: validWindow(fromModel, "LLM model window")!,
      modelWindowSource: "model",
    };

  const configuredDefault = validWindow(options?.modelWindowTokens, "LLM model window");
  if (configuredDefault !== undefined)
    return { modelWindowTokens: configuredDefault, modelWindowSource: "configured-default" };

  if (hasSpecificWindows(options)) {
    throw new LlmTransportError(
      "E_VALIDATION",
      "LLM context budget has no provider-safe model window for this provider",
    );
  }
  return { modelWindowTokens: DEFAULT_MODEL_WINDOW_TOKENS, modelWindowSource: "default" };
}

function hardLimit(
  options: LlmContextBudgetOptions | undefined,
  target?: LlmContextBudgetTarget,
  reservedOutputTokens = 0,
): Limits {
  const { modelWindowTokens, modelWindowSource } = resolveWindow(options, target);
  const maxInputRatio = options?.maxInputRatio ?? DEFAULT_MAX_INPUT_RATIO;
  if (!Number.isFinite(maxInputRatio) || maxInputRatio <= 0 || maxInputRatio > 1)
    throw new LlmTransportError("E_VALIDATION", "LLM max input ratio must be in (0, 1]");
  if (!Number.isSafeInteger(reservedOutputTokens) || reservedOutputTokens < 0)
    throw new LlmTransportError("E_VALIDATION", "LLM output token reservation must be a nonnegative integer");
  const inputShareLimit = Math.floor(modelWindowTokens * maxInputRatio);
  const outputSafeLimit = modelWindowTokens - reservedOutputTokens;
  return {
    modelWindowTokens,
    modelWindowSource,
    maxInputRatio,
    reservedOutputTokens,
    hardLimitTokens: Math.max(0, Math.min(inputShareLimit, outputSafeLimit)),
  };
}

export function validateContextBudgetOptions(options?: LlmContextBudgetOptions): void {
  validWindow(options?.modelWindowTokens, "LLM model window");
  validateWindowMap(options?.modelWindowTokensByProvider, "LLM provider model window");
  validateWindowMap(options?.modelWindowTokensByModel, "LLM model window");
  if (
    options?.maxInputRatio !== undefined &&
    (!Number.isFinite(options.maxInputRatio) ||
      options.maxInputRatio <= 0 ||
      options.maxInputRatio > 1)
  )
    throw new LlmTransportError("E_VALIDATION", "LLM max input ratio must be in (0, 1]");
}

function latestRequiredIndex(messages: readonly BudgetMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "user") return index;
  }
  return Math.max(0, messages.length - 1);
}

function historicalTurn(
  messages: readonly BudgetMessage[],
  index: number,
  requiredFrom: number,
): number[] {
  const end = (() => {
    for (let cursor = index + 1; cursor < requiredFrom; cursor++) {
      if (messages[cursor]?.role === "user") return cursor;
    }
    return requiredFrom;
  })();
  const indexes: number[] = [];
  for (let cursor = index; cursor < end; cursor++) {
    if (messages[cursor]?.role !== "system") indexes.push(cursor);
  }
  return indexes;
}

function toolExchange(
  messages: readonly BudgetMessage[],
  index: number,
  requiredFrom: number,
): number[] {
  const message = messages[index];
  if (message?.role !== "assistant" || !("toolCalls" in message) || !message.toolCalls?.length)
    return [];
  const callIds = new Set(message.toolCalls.map((call) => call.callId));
  const seenResults = new Set<string>();
  const indexes = [index];
  for (let cursor = index + 1; cursor < requiredFrom; cursor++) {
    const next = messages[cursor];
    if (next?.role !== "tool") break;
    if (
      !next.toolResult ||
      !callIds.has(next.toolResult.callId) ||
      seenResults.has(next.toolResult.callId)
    )
      return [];
    seenResults.add(next.toolResult.callId);
    indexes.push(cursor);
  }
  return seenResults.size === callIds.size ? indexes : [];
}

function removals(messages: readonly BudgetMessage[], removed: ReadonlySet<number>): Removal[] {
  const requiredFrom = latestRequiredIndex(messages);
  const candidates: Removal[] = [];
  for (let index = 0; index < requiredFrom; index++) {
    if (removed.has(index)) continue;
    const message = messages[index];
    if (!message || message.role === "system") continue;

    if (message.role === "assistant") {
      const hasToolCalls = "toolCalls" in message && Boolean(message.toolCalls?.length);
      const exchange = toolExchange(messages, index, requiredFrom).filter(
        (item) => !removed.has(item),
      );
      if (!hasToolCalls || exchange.length > 0) {
        candidates.push({
          indexes: exchange.length ? exchange : [index],
          priority: 0,
          oldestIndex: index,
        });
      }
      continue;
    }
    if (message.role === "tool") continue;
    if (message.role === "user") {
      const turn = historicalTurn(messages, index, requiredFrom).filter(
        (item) => !removed.has(item),
      );
      if (turn.length) candidates.push({ indexes: turn, priority: 1, oldestIndex: index });
    }
  }
  return candidates.sort(
    (left, right) => left.priority - right.priority || left.oldestIndex - right.oldestIndex,
  );
}

function prepare<T extends BudgetMessage>(
  inputKind: "chat" | "tool",
  messages: readonly T[],
  tools: readonly LlmToolDefinition[] | undefined,
  options: LlmContextBudgetOptions | undefined,
  target: LlmContextBudgetTarget | undefined,
  reservedOutputTokens: number | undefined,
): Prepared<T> {
  const limits = hardLimit(options, target, reservedOutputTokens);
  const measure = (value: readonly T[]) =>
    conservativeInputTokenUpperBound(
      inputKind === "tool" ? { messages: value, tools: tools ?? [] } : { messages: value },
      value.length,
      tools?.length ?? 0,
    );
  const toolSchemaInputTokens =
    inputKind === "tool"
      ? conservativeInputTokenUpperBound({ tools: tools ?? [] }, 0, tools?.length ?? 0)
      : undefined;
  const measuredInputTokens = measure(messages);
  const removed = new Set<number>();
  let retained = [...messages];
  let finalInputTokens = measuredInputTokens;

  while (finalInputTokens > limits.hardLimitTokens) {
    const candidate = removals(messages, removed)[0];
    if (!candidate) break;
    for (const index of candidate.indexes) removed.add(index);
    retained = messages.filter((_message, index) => !removed.has(index));
    finalInputTokens = measure(retained);
  }

  const evidence: LlmContextBudgetEvidence = Object.freeze({
    inputKind,
    ...limits,
    measuredInputTokens,
    finalInputTokens,
    trimmedInputTokens: Math.max(0, measuredInputTokens - finalInputTokens),
    trimmedMessageCount: removed.size,
    ...(toolSchemaInputTokens === undefined ? {} : { toolSchemaInputTokens }),
  });
  if (finalInputTokens > limits.hardLimitTokens) {
    throw new ContextBudgetError(evidence);
  }
  return { messages: retained, evidence };
}

export class ContextBudgetError extends LlmTransportError {
  constructor(readonly evidence: LlmContextBudgetEvidence) {
    super("E_VALIDATION", "LLM input exceeds the context budget and cannot be trimmed safely");
    this.name = "ContextBudgetError";
  }
}

export function prepareChatContext(
  messages: readonly ChatMessage[],
  options?: LlmContextBudgetOptions,
  target?: LlmContextBudgetTarget,
  reservedOutputTokens?: number,
): Prepared<ChatMessage> {
  return prepare("chat", messages, undefined, options, target, reservedOutputTokens);
}

export function prepareToolContext(
  messages: readonly ToolChatMessage[],
  tools: readonly LlmToolDefinition[],
  options?: LlmContextBudgetOptions,
  target?: LlmContextBudgetTarget,
  reservedOutputTokens?: number,
): Prepared<ToolChatMessage> {
  return prepare("tool", messages, tools, options, target, reservedOutputTokens);
}
