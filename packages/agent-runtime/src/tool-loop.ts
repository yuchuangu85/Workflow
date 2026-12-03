/**
 * Provider-neutral Agent Tool Loop.
 *
 * Providers may request tools and receive normalized results, but they never
 * receive an executor or a local filesystem capability. The host owns every
 * execution, retry, limit, cancellation, and durable trace decision.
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
  | "provider_error"
  | "cancelled"
  | "recovery_confirmation_required"
  | "recovery_invalid";

export interface AgentToolCall {
  callId: string;
  name: string;
  input: unknown;
}

export interface AgentTurn {
  assistantText: string;
  toolCalls: AgentToolCall[];
  finishReason: AgentTurnFinishReason;
  /** Actual transport selected after an explicit fallback chain. */
  providerId?: string;
  /** Providers attempted before the actual provider, without request contents. */
  fallbackUsed?: string[];
}

/** The normalized result that is returned to the Provider on the next Turn. */
export interface AgentToolResult {
  callId: string;
  toolName: string;
  ok: boolean;
  /** Host-provided data for the next Provider Turn. It is never part of the renderer-safe trace. */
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
  /** Script retries are fail-closed unless the declared Tool explicitly sets this to true. */
  idempotent?: boolean;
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
  /** Task-owned cancellation signal; never serialized into AgentContext or trace data. */
  signal?: AbortSignal;
}

/**
 * The Provider port intentionally has no reference to ToolLoopExecutor. That
 * makes direct local-tool execution impossible at this boundary.
 */
export interface ToolLoopProvider {
  /** Configured primary provider, used for preflight audit events. */
  providerId?: string;
  nextTurn(input: ToolLoopProviderInput): Promise<AgentTurn>;
}

export interface ToolLoopExecutionContext {
  runId: string;
  taskId?: string;
}

/** Metadata is resolved before execution so the durable call record can fail closed. */
export interface ToolLoopCallPolicy {
  kind: AgentToolExecutionKind;
  idempotent: boolean;
}

export interface ToolLoopExecutor {
  execute(call: AgentToolCall, context: ToolLoopExecutionContext): Promise<AgentToolExecution>;
  /** Host-side declaration lookup. Omission means non-idempotent. */
  describeCall?(
    call: AgentToolCall,
    context: ToolLoopExecutionContext,
  ): ToolLoopCallPolicy | Promise<ToolLoopCallPolicy>;
  /** Best-effort cancellation of only executions this executor owns. */
  cancel?(context: ToolLoopExecutionContext): boolean | void;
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

export type ToolCallLifecycle =
  "prepared" | "running" | "completed" | "interrupted" | "awaiting_confirmation" | "abandoned";

export interface PersistedToolCallLifecycle {
  type: "tool-call";
  at: string;
  runId: string;
  turn: number;
  callId: string;
  toolName: string;
  kind: AgentToolExecutionKind;
  /** Default false: only an explicit Tool declaration enables automatic retry. */
  idempotent: boolean;
  status: ToolCallLifecycle;
  attempts: number;
  recoveryReason?: "application_restart" | "task_cancelled";
  pendingAction?: "retry" | "abandon";
  recoveryDecision?: "retry" | "abandon";
  snapshot: ToolLoopSnapshot;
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
  | PersistedToolCallLifecycle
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

/**
 * Host-private recovery data. Implementations must never forward it to audit
 * or renderer state: it can contain Provider-visible Tool input/output.
 */
export type ToolLoopPrivateEvent =
  | { type: "turn"; runId: string; turn: number; toolCalls: AgentToolCall[] }
  | { type: "tool-result"; runId: string; turn: number; callId: string; result: AgentToolResult };

export interface ToolLoopPersistence {
  /**
   * Persist the public trace and optional private recovery payload atomically.
   * The Tool Loop awaits this operation before executing or asking the Provider
   * for another Turn.
   */
  append(event: ToolLoopEvent, privateEvent?: ToolLoopPrivateEvent): void | Promise<void>;
}

/** Durable host-only state supplied when continuing a previously interrupted run. */
export interface ToolLoopRecoveryState {
  runId: string;
  events: ToolLoopEvent[];
  privateEvents: ToolLoopPrivateEvent[];
}

export interface ToolLoopRecoveredCall {
  turn: number;
  call: AgentToolCall;
  kind: AgentToolExecutionKind;
  idempotent: boolean;
  attempts: number;
  status: ToolCallLifecycle | undefined;
  /** Set only after a human selected retry for a non-idempotent interrupted call. */
  recoveryDecision?: "retry";
}

export interface ToolLoopRecoveryPlan {
  runId: string;
  /** False when a completed durable stop exists or required private state is missing. */
  resumable: boolean;
  invalidReason?: string;
  messages: ToolLoopMessage[];
  nextTurnResults: AgentToolResult[];
  turns: number;
  toolCalls: number;
  callsByName: Record<string, number>;
  lastAssistantText: string;
  /** The sole partially completed assistant Turn, if the process stopped mid-Turn. */
  pendingTurn?: {
    turn: number;
    calls: ToolLoopRecoveredCall[];
    completedResults: AgentToolResult[];
  };
}

export interface ToolLoopProviderTurnEvent {
  phase: "requested" | "sent" | "completed" | "failed";
  turn: number;
  /** Present when the adapter knows the configured or actual provider. */
  providerId?: string;
  /** Present on completed turns when the client used the explicit fallback chain. */
  fallbackUsed?: string[];
}

export interface ToolLoopRunOptions {
  runId: string;
  taskId?: string;
  provider: ToolLoopProvider;
  /** Host hook for egress audit; it receives no tool executor or secret payload. */
  onProviderTurn?: (event: ToolLoopProviderTurnEvent) => void | Promise<void>;
  executor: ToolLoopExecutor;
  persistence?: ToolLoopPersistence;
  initialMessages?: readonly ToolLoopMessage[];
  maxTurns?: number;
  maxCallsPerTool?: number;
  /** Recovery plans are host-only; callers must not construct them from renderer state. */
  recovery?: ToolLoopRecoveryPlan;
  /** A task-owned cancellation signal checked before and after every execution. */
  isCancelled?: () => boolean;
  /** Transport cancellation signal, kept outside serialized messages. */
  signal?: AbortSignal;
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

/** Shared effective limits for execution and host-visible budget guidance. */
export function resolveToolLoopLimits(options: Pick<ToolLoopRunOptions, "maxTurns" | "maxCallsPerTool">) {
  return {
    maxTurns: normalizeLimit(options.maxTurns, DEFAULT_MAX_TURNS),
    maxCallsPerTool: normalizeLimit(options.maxCallsPerTool, DEFAULT_MAX_CALLS_PER_TOOL),
  };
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

function canRetry(execution: AgentToolExecution, policy: ToolLoopCallPolicy): boolean {
  if (!policy.idempotent || !execution.retryable || execution.kind !== "script" || execution.ok)
    return false;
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
    return typeof item.handle === "string" &&
      typeof item.path === "string" &&
      typeof item.bytes === "number"
      ? [{ handle: item.handle, path: item.path, bytes: item.bytes }]
      : [];
  });
  return {
    runId: value.runId,
    skillId: value.skillId,
    toolName: value.toolName,
    durationMs: value.durationMs,
    backend: value.backend,
    artifacts,
  };
}

function limitResult(call: AgentToolCall, errorCode: string, summary: string): AgentToolResult {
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

function failedExecution(
  call: AgentToolCall,
  kind: AgentToolExecutionKind,
  summary: string,
): AgentToolExecution {
  return {
    kind,
    callId: call.callId,
    toolName: call.name,
    ok: false,
    summary,
    errorCode: "E_TOOL_EXECUTION",
    retryable: false,
  };
}

function abandonedResult(call: AgentToolCall, attempts: number): AgentToolResult {
  return {
    callId: call.callId,
    toolName: call.name,
    ok: false,
    summary: "Tool 调用已由人工放弃，未重新执行",
    errorCode: "E_TOOL_ABANDONED",
    retryable: false,
    attempts,
  };
}

function safePolicy(
  value: ToolLoopCallPolicy | undefined,
  fallbackKind: AgentToolExecutionKind,
): ToolLoopCallPolicy {
  return {
    kind: value?.kind === "script" ? "script" : fallbackKind,
    idempotent: value?.idempotent === true,
  };
}

async function callPolicy(
  executor: ToolLoopExecutor,
  call: AgentToolCall,
  context: ToolLoopExecutionContext,
): Promise<ToolLoopCallPolicy> {
  try {
    return safePolicy(
      await executor.describeCall?.(call, context),
      call.name === "run_skill_script" ? "script" : "read",
    );
  } catch {
    return { kind: call.name === "run_skill_script" ? "script" : "read", idempotent: false };
  }
}

function stopped(events: readonly ToolLoopEvent[]): boolean {
  return events.some((event) => event.type === "stopped");
}

function lifecycleEvents(
  events: readonly ToolLoopEvent[],
): Map<string, PersistedToolCallLifecycle> {
  const states = new Map<string, PersistedToolCallLifecycle>();
  for (const event of events) {
    if (event.type === "tool-call") states.set(event.callId, event);
  }
  return states;
}

function cloneCall(call: AgentToolCall): AgentToolCall {
  return { callId: call.callId, name: call.name, input: call.input };
}

/**
 * Reconstructs only the fully durable Provider history. A lifecycle without a
 * terminal `completed`/`abandoned` record remains pending; it is never inferred
 * to have succeeded merely because a process disappeared.
 */
export function recoverToolLoop(state: ToolLoopRecoveryState): ToolLoopRecoveryPlan {
  const events = state.events.filter((event) => event.runId === state.runId);
  const privateEvents = state.privateEvents.filter((event) => event.runId === state.runId);
  const invalid = (invalidReason: string): ToolLoopRecoveryPlan => ({
    runId: state.runId,
    resumable: false,
    invalidReason,
    messages: [],
    nextTurnResults: [],
    turns: 0,
    toolCalls: 0,
    callsByName: {},
    lastAssistantText: "",
  });
  if (!events.length) return invalid("缺少 Tool Loop 持久化记录");
  if (stopped(events)) return invalid("Tool Loop 已持久化停止状态");

  const privateTurns = new Map<number, AgentToolCall[]>();
  const privateResults = new Map<string, AgentToolResult>();
  for (const event of privateEvents) {
    if (event.type === "turn") privateTurns.set(event.turn, event.toolCalls.map(cloneCall));
    if (event.type === "tool-result") privateResults.set(event.callId, event.result);
  }
  const lifecycles = lifecycleEvents(events);
  const turns = events
    .filter((event): event is Extract<ToolLoopEvent, { type: "turn" }> => event.type === "turn")
    .sort((a, b) => a.turn - b.turn);
  const messages: ToolLoopMessage[] = [];
  const callsByName: Record<string, number> = {};
  const seenStartedCalls = new Set<string>();
  for (const event of events) {
    if (event.type !== "tool-call" || seenStartedCalls.has(event.callId)) continue;
    seenStartedCalls.add(event.callId);
    callsByName[event.toolName] = (callsByName[event.toolName] ?? 0) + 1;
  }

  let lastAssistantText = "";
  let nextTurnResults: AgentToolResult[] = [];
  let pendingTurn: ToolLoopRecoveryPlan["pendingTurn"];
  for (const turn of turns) {
    const calls = privateTurns.get(turn.turn);
    if (!calls || calls.length !== turn.toolCalls.length) {
      return invalid(`Turn ${turn.turn} 缺少私有 Tool Call 记录`);
    }
    lastAssistantText = turn.assistantText;
    const completedResults: AgentToolResult[] = [];
    const pending: ToolLoopRecoveredCall[] = [];
    for (const call of calls) {
      const lifecycle = lifecycles.get(call.callId);
      const result = privateResults.get(call.callId);
      if (lifecycle?.status === "completed" && result) {
        completedResults.push(result);
        continue;
      }
      if (lifecycle?.status === "abandoned") {
        completedResults.push(abandonedResult(call, lifecycle.attempts));
        continue;
      }
      pending.push({
        turn: turn.turn,
        call,
        kind: lifecycle?.kind ?? (call.name === "run_skill_script" ? "script" : "read"),
        idempotent: lifecycle?.idempotent === true,
        attempts: lifecycle?.attempts ?? 0,
        status: lifecycle?.status,
        ...(lifecycle?.recoveryDecision === "retry" ? { recoveryDecision: "retry" as const } : {}),
      });
    }

    messages.push({
      role: "assistant",
      turn: turn.turn,
      content: turn.assistantText,
      ...(calls.length ? { toolCalls: calls.map(cloneCall) } : {}),
    });
    for (const result of completedResults)
      messages.push({ role: "tool", turn: turn.turn, toolResult: result });

    if (pending.length) {
      pendingTurn = { turn: turn.turn, calls: pending, completedResults };
      break;
    }
    nextTurnResults = completedResults;
  }

  const turnCount = turns.length ? turns.at(-1)!.turn : 0;
  return {
    runId: state.runId,
    resumable: true,
    messages,
    nextTurnResults,
    turns: turnCount,
    toolCalls: seenStartedCalls.size,
    callsByName,
    lastAssistantText,
    ...(pendingTurn ? { pendingTurn } : {}),
  };
}

/** Public, idempotent lifecycle update used by application-start and task-cancel recovery. */
export function interruptedToolCallEvents(
  recovery: ToolLoopRecoveryPlan,
  reason: "application_restart" | "task_cancelled",
): PersistedToolCallLifecycle[] {
  if (!recovery.resumable || !recovery.pendingTurn) return [];
  return recovery.pendingTurn.calls
    .filter(
      (call) =>
        call.status !== "interrupted" &&
        call.status !== "awaiting_confirmation" &&
        call.status !== "abandoned",
    )
    .map((call) => ({
      type: "tool-call",
      at: now(),
      runId: recovery.runId,
      turn: call.turn,
      callId: call.call.callId,
      toolName: call.call.name,
      kind: call.kind,
      idempotent: call.idempotent,
      status: "interrupted",
      attempts: call.attempts,
      recoveryReason: reason,
      pendingAction: call.idempotent ? "retry" : "abandon",
      snapshot: {
        runId: recovery.runId,
        state: "partial",
        turns: recovery.turns,
        toolCalls: recovery.toolCalls,
        stopReason: "cancelled",
      },
    }));
}

export async function runToolLoop(options: ToolLoopRunOptions): Promise<ToolLoopRunResult> {
  const { maxTurns, maxCallsPerTool } = resolveToolLoopLimits(options);
  const context: ToolLoopExecutionContext = {
    runId: options.runId,
    ...(options.taskId ? { taskId: options.taskId } : {}),
  };
  const recovery = options.recovery;
  const messages: ToolLoopMessage[] = [
    ...(options.initialMessages ?? []),
    ...(recovery?.messages ?? []),
  ];
  const toolResults: AgentToolResult[] = [];
  let nextTurnResults: AgentToolResult[] = recovery?.nextTurnResults ?? [];
  const toolCallsByName = new Map<string, number>(Object.entries(recovery?.callsByName ?? {}));
  let turns = recovery?.turns ?? 0;
  let totalToolCalls = recovery?.toolCalls ?? 0;
  let lastAssistantText = recovery?.lastAssistantText ?? "";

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
  const append = async (
    event: ToolLoopEvent,
    privateEvent?: ToolLoopPrivateEvent,
  ): Promise<void> => {
    await options.persistence?.append(event, privateEvent);
  };
  const appendResult = async (turn: number, result: AgentToolResult): Promise<void> => {
    await append(
      {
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
      },
      { type: "tool-result", runId: options.runId, turn, callId: result.callId, result },
    );
  };
  const appendLifecycle = async (
    turn: number,
    call: AgentToolCall,
    policy: ToolLoopCallPolicy,
    status: ToolCallLifecycle,
    attempts: number,
    details: Partial<
      Pick<PersistedToolCallLifecycle, "recoveryReason" | "pendingAction" | "recoveryDecision">
    > = {},
  ): Promise<void> => {
    await append({
      type: "tool-call",
      at: now(),
      runId: options.runId,
      turn,
      callId: call.callId,
      toolName: call.name,
      kind: policy.kind,
      idempotent: policy.idempotent,
      status,
      attempts,
      ...details,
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
  const cancelled = (): boolean => options.isCancelled?.() === true;

  if (recovery && (!recovery.resumable || recovery.runId !== options.runId)) {
    return stop("failed", "recovery_invalid", {
      reason: recovery.invalidReason ?? "恢复检查点无效",
    });
  }
  if (!recovery)
    await append({
      type: "started",
      at: now(),
      runId: options.runId,
      snapshot: snapshot("running"),
    });

  const executeOne = async (
    turn: number,
    call: AgentToolCall,
    policy: ToolLoopCallPolicy,
    startingAttempts: number,
    alreadyPersisted: boolean,
    recoveryDecision?: "retry",
  ): Promise<{ result?: AgentToolResult; cancelled?: true }> => {
    let attempts = startingAttempts;
    if (!alreadyPersisted) {
      await appendLifecycle(turn, call, policy, "prepared", attempts);
    }
    if (cancelled()) {
      await appendLifecycle(turn, call, policy, "interrupted", attempts, {
        recoveryReason: "task_cancelled",
      });
      return { cancelled: true };
    }
    attempts += 1;
    await appendLifecycle(
      turn,
      call,
      policy,
      "running",
      attempts,
      recoveryDecision ? { recoveryDecision } : {},
    );
    let execution: AgentToolExecution;
    try {
      execution = await options.executor.execute(call, context);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "E_SKILL_TOOL_TERMINATION_UNCONFIRMED") {
        await appendLifecycle(turn, call, { ...policy, idempotent: false }, "interrupted", attempts, { pendingAction: "abandon" });
        throw error;
      }
      execution = failedExecution(call, policy.kind, "本地 Tool Executor 失败");
    }
    if (cancelled()) {
      await appendLifecycle(turn, call, policy, "interrupted", attempts, {
        recoveryReason: "task_cancelled",
      });
      return { cancelled: true };
    }
    if (canRetry(execution, policy)) {
      attempts += 1;
      await appendLifecycle(turn, call, policy, "running", attempts);
      try {
        execution = await options.executor.execute(call, context);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "E_SKILL_TOOL_TERMINATION_UNCONFIRMED") {
          await appendLifecycle(turn, call, { ...policy, idempotent: false }, "interrupted", attempts, { pendingAction: "abandon" });
          throw error;
        }
        execution = failedExecution(call, policy.kind, "本地 Script Tool Executor 重试失败");
      }
      if (cancelled()) {
        await appendLifecycle(turn, call, policy, "interrupted", attempts, {
          recoveryReason: "task_cancelled",
        });
        return { cancelled: true };
      }
    }
    const result = toResult(execution, attempts);
    // A terminal lifecycle update is durable before the result can be sent to a later Provider Turn.
    await appendLifecycle(turn, call, policy, "completed", attempts);
    await appendResult(turn, result);
    return { result };
  };

  if (recovery?.pendingTurn) {
    const replayResults = new Map(
      recovery.pendingTurn.completedResults.map((result) => [result.callId, result]),
    );
    for (const pending of recovery.pendingTurn.calls) {
      if (pending.status === "abandoned") {
        const result = abandonedResult(pending.call, pending.attempts);
        replayResults.set(result.callId, result);
        await appendResult(pending.turn, result);
        continue;
      }
      if (!pending.idempotent && pending.recoveryDecision !== "retry") {
        await appendLifecycle(
          pending.turn,
          pending.call,
          { kind: pending.kind, idempotent: false },
          "awaiting_confirmation",
          pending.attempts,
          { recoveryReason: "application_restart", pendingAction: "retry" },
        );
        return stop("partial", "recovery_confirmation_required", {
          callId: pending.call.callId,
          toolName: pending.call.name,
        });
      }
      const executed = await executeOne(
        pending.turn,
        pending.call,
        { kind: pending.kind, idempotent: pending.idempotent },
        pending.attempts,
        true,
        pending.recoveryDecision,
      );
      if (executed.cancelled) return stop("partial", "cancelled");
      if (executed.result) replayResults.set(executed.result.callId, executed.result);
    }
    const ordered = [
      ...recovery.pendingTurn.completedResults,
      ...recovery.pendingTurn.calls.flatMap((pending) => {
        const result = replayResults.get(pending.call.callId);
        return result ? [result] : [];
      }),
    ].filter(
      (result, index, all) =>
        all.findIndex((candidate) => candidate.callId === result.callId) === index,
    );
    for (const result of ordered) {
      if (
        !messages.some(
          (message) => message.role === "tool" && message.toolResult?.callId === result.callId,
        )
      ) {
        messages.push({ role: "tool", turn: recovery.pendingTurn.turn, toolResult: result });
      }
      toolResults.push(result);
    }
    nextTurnResults = ordered;
  }

  while (turns < maxTurns) {
    if (cancelled()) return stop("partial", "cancelled");
    let turn: AgentTurn;
    const providerTurn = turns + 1;
    try {
      await options.onProviderTurn?.({
        phase: "requested",
        turn: providerTurn,
        ...(options.provider.providerId ? { providerId: options.provider.providerId } : {}),
      });
      await options.onProviderTurn?.({
        phase: "sent",
        turn: providerTurn,
        ...(options.provider.providerId ? { providerId: options.provider.providerId } : {}),
      });
      turn = await options.provider.nextTurn({
        runId: options.runId,
        turn: providerTurn,
        messages,
        toolResults: nextTurnResults,
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (cancelled()) return stop("partial", "cancelled");
      await options.onProviderTurn?.({
        phase: "completed",
        turn: providerTurn,
        ...(turn.providerId ? { providerId: turn.providerId } : {}),
        ...(turn.fallbackUsed ? { fallbackUsed: [...turn.fallbackUsed] } : {}),
      });
    } catch (error) {
      if (cancelled()) return stop("partial", "cancelled");
      await options.onProviderTurn?.({ phase: "failed", turn: providerTurn });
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
      ...(turn.toolCalls.length ? { toolCalls: turn.toolCalls.map(cloneCall) } : {}),
    });
    await append(
      {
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
      },
      { type: "turn", runId: options.runId, turn: turns, toolCalls: turn.toolCalls.map(cloneCall) },
    );

    if (turn.toolCalls.length === 0) {
      return stop(
        turn.finishReason === "stop" ? "completed" : "partial",
        turn.finishReason === "stop" ? "provider_stop" : "provider_finished",
        { finishReason: turn.finishReason },
      );
    }

    const turnResults: AgentToolResult[] = [];
    let limitDetail: Record<string, unknown> | undefined;
    for (const call of turn.toolCalls) {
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

      const policy = await callPolicy(options.executor, call, context);
      toolCallsByName.set(call.name, calls + 1);
      totalToolCalls += 1;
      const executed = await executeOne(turns, call, policy, 0, false);
      if (executed.cancelled) return stop("partial", "cancelled");
      if (executed.result) turnResults.push(executed.result);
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
