/** Maps the provider-neutral Tool Loop DTO to llm-client without exposing an executor. */
import type {
  LlmToolDefinition,
  LlmToolResult,
  LlmToolTurnClient,
  ToolChatMessage,
} from "@jira/llm-client";
import type {
  AgentToolCall,
  AgentToolResult,
  AgentTurn,
  ToolLoopMessage,
  ToolLoopProvider,
  ToolLoopProviderInput,
} from "./tool-loop";

export interface LlmToolLoopProviderOptions {
  client: LlmToolTurnClient;
  tools: readonly LlmToolDefinition[];
  providerId?: string;
}

function toToolCall(call: AgentToolCall): { callId: string; name: string; input: unknown } {
  return { callId: call.callId, name: call.name, input: call.input };
}

function toToolResult(result: AgentToolResult): LlmToolResult {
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

function toProviderMessage(message: ToolLoopMessage): ToolChatMessage {
  if (message.role === "tool") {
    if (!message.toolResult) throw new Error("Tool Loop tool message 缺少 result");
    return { role: "tool", toolResult: toToolResult(message.toolResult) };
  }
  return {
    role: message.role,
    ...(message.content === undefined ? {} : { content: message.content }),
    ...(message.toolCalls?.length ? { toolCalls: message.toolCalls.map(toToolCall) } : {}),
  };
}

function toAgentTurn(result: {
  assistantText: string;
  toolCalls: readonly { callId: string; name: string; input: unknown }[];
  finishReason: string;
  providerId?: string;
  fallbackUsed?: readonly string[];
}): AgentTurn {
  return {
    assistantText: result.assistantText,
    toolCalls: result.toolCalls.map(toToolCall),
    finishReason: result.finishReason,
    ...(result.providerId ? { providerId: result.providerId } : {}),
    ...(result.fallbackUsed ? { fallbackUsed: [...result.fallbackUsed] } : {}),
  };
}

/**
 * Provider adapter only serializes host-owned trace data. It deliberately has
 * no ToolLoopExecutor reference, so an LLM Provider cannot execute local code.
 */
export function createLlmToolLoopProvider(options: LlmToolLoopProviderOptions): ToolLoopProvider {
  return {
    ...(options.providerId ? { providerId: options.providerId } : {}),
    async nextTurn(input: ToolLoopProviderInput): Promise<AgentTurn> {
      const result = await options.client.nextToolTurn(
        input.messages.map(toProviderMessage),
        options.tools,
        {
          runId: input.runId,
          turn: input.turn,
          ...(options.providerId ? { providerId: options.providerId } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        },
      );
      return toAgentTurn(result);
    },
  };
}
