/**
 * Provider-neutral Agent Tool Loop.
 *
 * Providers may request tools and receive normalized results, but they never
 * receive an executor or a local filesystem capability. The host owns every
 * execution, retry, limit, and durable trace decision.
 */
export type AgentToolExecutionKind = "read" | "script";
export type AgentTurnFinishReason =
  "tool_calls" | "stop" | "length" | "cancelled" | "error" | string;
export type ToolLoopState = "running" | "completed" | "partial" | "failed";
export type ToolLoopStopReason =
  | "provider_stop"
  | "provider_finished"
  | "max_turns"
  | "tool_call_limit"
  | "invalid_turn"
  | "provider_error";

export interface AgentToolCall {
  callId: string;
  name: string;
  input: unknown;
}

export interface AgentTurn {
  assistantText: string;
  toolCalls: AgentToolCall[];
  finishReason: AgentTurnFinishReason;
}

/** The normalized result that is returned to the Provider on the next Turn. */
export interface AgentToolResult {
  callId: string;
  toolName: string;
  ok: boolean;
  /** Host-provided data for the next Provider Turn. It is not written to the trace. */
  output?: unknown;
  /** Bounded, non-secret audit/display summary. */
  summary: string;
  errorCode?: string;
  retryable?: boolean;
  attempts: number;
}

/** A local executor result; only the host may assign the execution kind. */
export interface AgentToolExecution extends Omit<AgentToolResult, "attempts"> {
  kind: AgentToolExecutionKind;
}

export interface ToolLoopMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string;
  turn?: number;
  /** Complete assistant requests are retained so provider protocol histories stay lossless. */
  toolCalls?: AgentToolCall[];
  toolCall?: AgentToolCall;
  toolResult?: AgentToolResult;
}

export interface ToolLoopProviderInput {
  runId: string;
  turn: number;
  messages: readonly ToolLoopMessage[];
  /** Results produced after the immediately preceding assistant Turn. */
  toolResults: readonly AgentToolResult[];
}

/**
 * The Provider port intentionally has no reference to ToolLoopExecutor. That
 * makes direct local-tool execution impossible at this boundary.
 */
export interface ToolLoopProvider {
  nextTurn(input: ToolLoopProviderInput): Promise<AgentTurn>;
}

export interface ToolLoopExecutionContext {
  runId: string;
  taskId?: string;
}

export interface ToolLoopExecutor {
  execute(call: AgentToolCall, context: ToolLoopExecutionContext): Promise<AgentToolExecution>;
}

export interface ToolLoopSnapshot {
  runId: string;
  state: ToolLoopState;
  turns: number;
  toolCalls: number;
  stopReason?: ToolLoopStopReason;
  stopDetail?: Record<string, unknown>;
}

export interface PersistedToolCall {
  callId: string;
  name: string;
  inputSummary: string;
}

/** Renderer-safe record of a successful Script Tool invocation; no stderr, args, or local paths. */
export interface PersistedScriptToolRun {
  runId: string;
  skillId: string;
  toolName: string;
  durationMs: number;
  backend: string;
  artifacts: Array<{ handle: string; path: string; bytes: number }>;
}

export type ToolLoopEvent =
  | { type: "started"; at: string; runId: string; snapshot: ToolLoopSnapshot }
  | {
      type: "turn";
      at: string;
      runId: string;
      turn: number;
      assistantText: string;
      finishReason: AgentTurnFinishReason;
      toolCalls: PersistedToolCall[];
      snapshot: ToolLoopSnapshot;
    }
  | {
      type: "tool-result";
      at: string;
      runId: string;
      turn: number;
      callId: string;
      toolName: string;
      ok: boolean;
      summary: string;
      errorCode?: string;
      attempts: number;
      scriptRun?: PersistedScriptToolRun;
      snapshot: ToolLoopSnapshot;
    }
  | {
      type: "stopped";
      at: string;
      runId: string;
      stopReason: ToolLoopStopReason;
      stopDetail?: Record<string, unknown>;
      snapshot: ToolLoopSnapshot;
    };

export interface ToolLoopPersistence {
  append(event: ToolLoopEvent): void | Promise<void>;
}

export interface ToolLoopRunOptions {
  runId: string;
  taskId?: string;
  provider: ToolLoopProvider;
  executor: ToolLoopExecutor;
  persistence?: ToolLoopPersistence;
  initialMessages?: readonly ToolLoopMessage[];
  maxTurns?: number;
  maxCallsPerTool?: number;
}

export interface ToolLoopRunResult {
  runId: string;
  status: Extract<ToolLoopState, "completed" | "partial" | "failed">;
  turns: number;
  stopReason: ToolLoopStopReason;
  stopDetail?: Record<string, unknown>;
  lastAssistantText: string;
  toolResults: AgentToolResult[];
  snapshot: ToolLoopSnapshot;
}

const DEFAULT_MAX_TURNS = 8;
const DEFAULT_MAX_CALLS_PER_TOOL = 3;
const MAX_SUMMARY_CHARS = 1_000;
const NON_RETRYABLE_ERROR_MARKERS = [
  "PERMISSION",
  "GRANT",
  "SCHEMA",
  "VALIDATION",
  "HASH",
  "BUNDLE_CHANGED",
  "SOURCE_CHANGED",
  "ENVIRONMENT",
  "INPUT_INVALID",
  "OUTPUT_INVALID",
];

function now(): string {
  return new Date().toISOString();
}

function bounded(value: string): string {
  return value.length <= MAX_SUMMARY_CHARS ? value : `${value.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

function summarize(value: unknown): string {
  if (typeof value === "string") return bounded(value);
  try {
    return bounded(JSON.stringify(value));
  } catch {
    return "[unserializable input]";
  }
}

function normalizeLimit(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value) || value === undefined) return fallback;
  return Math.max(1, Math.floor(value));
}

function validTurn(turn: AgentTurn): string | undefined {
  if (!turn || typeof turn !== "object") return "Provider 未返回 Agent Turn";
  if (typeof turn.assistantText !== "string") return "Agent Turn 缺少 assistantText";
  if (!Array.isArray(turn.toolCalls)) return "Agent Turn 缺少 toolCalls";
  if (typeof turn.finishReason !== "string" || !turn.finishReason)
    return "Agent Turn 缺少 finishReason";
  const callIds = new Set<string>();
  for (const call of turn.toolCalls) {
    if (!call || typeof call.callId !== "string" || !call.callId.trim())
      return "Tool Call 缺少 callId";
    if (!call || typeof call.name !== "string" || !call.name.trim()) return "Tool Call 缺少 name";
    if (callIds.has(call.callId)) return `Tool Call callId 重复: ${call.callId}`;
    callIds.add(call.callId);
  }
  return undefined;
}

function canRetry(execution: AgentToolExecution): boolean {
  if (!execution.retryable || execution.kind !== "script" || execution.ok) return false;
  const code = execution.errorCode?.toUpperCase() ?? "";
  return !NON_RETRYABLE_ERROR_MARKERS.some((marker) => code.includes(marker));
}

function toResult(execution: AgentToolExecution, attempts: number): AgentToolResult {
  return {
    callId: execution.callId,
    toolName: execution.toolName,
    ok: execution.ok,
    ...(execution.output === undefined ? {} : { output: execution.output }),
    summary: bounded(execution.summary),
    ...(execution.errorCode ? { errorCode: execution.errorCode } : {}),
    ...(execution.retryable === undefined ? {} : { retryable: execution.retryable }),
    attempts,
  };
}

function persistedScriptRun(result: AgentToolResult): PersistedScriptToolRun | undefined {
  if (!result.ok || result.toolName !== "run_skill_script") return undefined;
  const output = result.output;
  if (!output || typeof output !== "object" || Array.isArray(output)) return undefined;
  const value = output as Record<string, unknown>;
  if (
    typeof value.runId !== "string" ||
    typeof value.skillId !== "string" ||
    typeof value.toolName !== "string" ||
    typeof value.durationMs !== "number" ||
    !Number.isFinite(value.durationMs) ||
    typeof value.backend !== "string" ||
    !Array.isArray(value.artifacts)
  ) {
    return undefined;
  }
  const artifacts = value.artifacts.flatMap((artifact) => {
    if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) return [];
    const item = artifact as Record<string, unknown>;
    return typeof item.handle === "string" && typeof item.path === "string" && typeof item.bytes === "number" && Number.isFinite(item.bytes)
      ? [{ handle: item.handle, path: item.path, bytes: item.bytes }]
      : [];
  }).slice(0, 20);
  return {
    runId: value.runId,
    skillId: value.skillId,
    toolName: value.toolName,
    durationMs: Math.max(0, Math.trunc(value.durationMs)),
    backend: value.backend,
    artifacts,
  };
}

function limitResult(
  call: AgentToolCall,
  errorCode: "E_TOOL_CALL_LIMIT" | "E_TOOL_LOOP_STOPPED",
  summary: string,
): AgentToolResult {
  return {
    callId: call.callId,
    toolName: call.name,
    ok: false,
    summary,
    errorCode,
    retryable: false,
    attempts: 0,
  };
}

/**
 * Runs a Provider-neutral conversation. Every returned Turn, each Tool Call
 * result, and the terminal decision are awaited through persistence before a
 * subsequent Provider request can occur.
 */
export async function runToolLoop(options: ToolLoopRunOptions): Promise<ToolLoopRunResult> {
  const maxTurns = normalizeLimit(options.maxTurns, DEFAULT_MAX_TURNS);
  const maxCallsPerTool = normalizeLimit(options.maxCallsPerTool, DEFAULT_MAX_CALLS_PER_TOOL);
  const messages: ToolLoopMessage[] = [...(options.initialMessages ?? [])];
  const toolResults: AgentToolResult[] = [];
  let nextTurnResults: AgentToolResult[] = [];
  const toolCallsByName = new Map<string, number>();
  let turns = 0;
  let totalToolCalls = 0;
  let lastAssistantText = "";

  const snapshot = (
    state: ToolLoopState,
    stopReason?: ToolLoopStopReason,
    stopDetail?: Record<string, unknown>,
  ): ToolLoopSnapshot => ({
    runId: options.runId,
    state,
    turns,
    toolCalls: totalToolCalls,
    ...(stopReason ? { stopReason } : {}),
    ...(stopDetail ? { stopDetail } : {}),
  });
  const append = async (event: ToolLoopEvent): Promise<void> => {
    await options.persistence?.append(event);
  };
  const appendResult = async (turn: number, result: AgentToolResult): Promise<void> => {
    await append({
      type: "tool-result",
      at: now(),
      runId: options.runId,
      turn,
      callId: result.callId,
      toolName: result.toolName,
      ok: result.ok,
      summary: result.summary,
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      attempts: result.attempts,
      ...(persistedScriptRun(result) ? { scriptRun: persistedScriptRun(result) } : {}),
      snapshot: snapshot("running"),
    });
  };
  const stop = async (
    status: Extract<ToolLoopState, "completed" | "partial" | "failed">,
    stopReason: ToolLoopStopReason,
    stopDetail?: Record<string, unknown>,
  ): Promise<ToolLoopRunResult> => {
    const finalSnapshot = snapshot(status, stopReason, stopDetail);
    await append({
      type: "stopped",
      at: now(),
      runId: options.runId,
      stopReason,
      ...(stopDetail ? { stopDetail } : {}),
      snapshot: finalSnapshot,
    });
    return {
      runId: options.runId,
      status,
      turns,
      stopReason,
      ...(stopDetail ? { stopDetail } : {}),
      lastAssistantText,
      toolResults,
      snapshot: finalSnapshot,
    };
  };

  await append({ type: "started", at: now(), runId: options.runId, snapshot: snapshot("running") });

  while (turns < maxTurns) {
    let turn: AgentTurn;
    try {
      turn = await options.provider.nextTurn({
        runId: options.runId,
        turn: turns + 1,
        messages,
        toolResults: nextTurnResults,
      });
    } catch (error) {
      return stop("failed", "provider_error", {
        message: error instanceof Error ? error.message : String(error),
      });
    }

    const issue = validTurn(turn);
    if (issue) return stop("failed", "invalid_turn", { message: issue });

    turns += 1;
    lastAssistantText = turn.assistantText;
    messages.push({
      role: "assistant",
      turn: turns,
      content: turn.assistantText,
      ...(turn.toolCalls.length ? { toolCalls: turn.toolCalls.map((call) => ({ ...call })) } : {}),
    });
    await append({
      type: "turn",
      at: now(),
      runId: options.runId,
      turn: turns,
      assistantText: turn.assistantText,
      finishReason: turn.finishReason,
      toolCalls: turn.toolCalls.map((call) => ({
        callId: call.callId,
        name: call.name,
        inputSummary: summarize(call.input),
      })),
      snapshot: snapshot("running"),
    });

    if (turn.toolCalls.length === 0) {
      return stop(
        turn.finishReason === "stop" ? "completed" : "partial",
        turn.finishReason === "stop" ? "provider_stop" : "provider_finished",
        {
          finishReason: turn.finishReason,
        },
      );
    }

    const turnResults: AgentToolResult[] = [];
    let limitDetail: Record<string, unknown> | undefined;
    for (let index = 0; index < turn.toolCalls.length; index += 1) {
      const call = turn.toolCalls[index]!;
      if (limitDetail) {
        const result = limitResult(
          call,
          "E_TOOL_LOOP_STOPPED",
          "Tool Loop 已因调用上限停止，未执行该请求",
        );
        await appendResult(turns, result);
        turnResults.push(result);
        continue;
      }
      const calls = toolCallsByName.get(call.name) ?? 0;
      if (calls >= maxCallsPerTool) {
        limitDetail = { toolName: call.name, maxCalls: maxCallsPerTool };
        const result = limitResult(
          call,
          "E_TOOL_CALL_LIMIT",
          `工具 ${call.name} 已达到每次运行 ${maxCallsPerTool} 次调用上限`,
        );
        await appendResult(turns, result);
        turnResults.push(result);
        continue;
      }

      toolCallsByName.set(call.name, calls + 1);
      totalToolCalls += 1;
      let execution: AgentToolExecution;
      try {
        execution = await options.executor.execute(call, {
          runId: options.runId,
          taskId: options.taskId,
        });
      } catch {
        execution = {
          kind: "read",
          callId: call.callId,
          toolName: call.name,
          ok: false,
          summary: "本地 Tool Executor 失败",
          errorCode: "E_TOOL_EXECUTION",
          retryable: false,
        };
      }
      let result = toResult(execution, 1);
      await appendResult(turns, result);

      if (canRetry(execution)) {
        try {
          execution = await options.executor.execute(call, {
            runId: options.runId,
            taskId: options.taskId,
          });
        } catch {
          execution = {
            kind: "script",
            callId: call.callId,
            toolName: call.name,
            ok: false,
            summary: "本地 Script Tool Executor 重试失败",
            errorCode: "E_TOOL_EXECUTION",
            retryable: false,
          };
        }
        result = toResult(execution, 2);
        await appendResult(turns, result);
      }
      turnResults.push(result);
    }

    for (const result of turnResults) {
      toolResults.push(result);
      messages.push({ role: "tool", turn: turns, toolResult: result });
    }
    nextTurnResults = turnResults;

    if (limitDetail) return stop("partial", "tool_call_limit", limitDetail);
    if (turns >= maxTurns) return stop("partial", "max_turns", { maxTurns });
  }

  return stop("partial", "max_turns", { maxTurns });
}
