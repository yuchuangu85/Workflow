export type { LlmProvider } from "@jira/core-config";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  retries?: number;
  providerId?: string;
  signal?: AbortSignal;
  /** Host correlation id only; never model-authored. */
  requestId?: string;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd?: number;
  reportedCostUsd?: number;
  usageKnown?: boolean;
}

export interface ChatResult {
  providerId: string;
  model: string | null;
  content: string;
  usage: ChatUsage;
  latencyMs: number;
  fallbackUsed: string[];
}

/** Provider-neutral function declaration used exclusively for a Tool Loop turn. */
export interface LlmToolDefinition {
  name: string;
  description: string;
  /** JSON Schema supplied by the host; it is forwarded without lossy translation. */
  inputSchema: unknown;
}

export interface LlmToolCall {
  callId: string;
  name: string;
  input: unknown;
}

/** Host-owned result that is sent back to a Provider on the next Tool Loop turn. */
export interface LlmToolResult {
  callId: string;
  toolName: string;
  ok: boolean;
  output?: unknown;
  summary: string;
  errorCode?: string;
  retryable?: boolean;
  attempts: number;
}

export interface ToolChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string;
  /** Complete assistant requests must remain in history for protocol follow-up turns. */
  toolCalls?: LlmToolCall[];
  toolResult?: LlmToolResult;
}

export interface ToolChatOptions extends ChatOptions {
  /** Host-generated identifier used by the strict CLI Tool Loop envelope. */
  runId: string;
  /** 1-based Tool Loop turn number used by the strict CLI Tool Loop envelope. */
  turn: number;
  signal?: AbortSignal;
}

export interface LlmToolTurnResult {
  providerId: string;
  model: string | null;
  assistantText: string;
  toolCalls: LlmToolCall[];
  /** `tool_use` is normalized to `tool_calls` for Anthropic. Other provider values are preserved. */
  finishReason: string;
  usage: ChatUsage;
  latencyMs: number;
  fallbackUsed: string[];
}

/** Narrow port used by agent-runtime; it keeps llm-client independent of Agent Tool Loop types. */
export interface LlmToolTurnClient {
  nextToolTurn(
    messages: readonly ToolChatMessage[],
    tools: readonly LlmToolDefinition[],
    options: ToolChatOptions,
  ): Promise<LlmToolTurnResult>;
}

export type ProviderKind = "api" | "cli";
