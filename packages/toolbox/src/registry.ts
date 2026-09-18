import { randomUUID } from "node:crypto";
import Ajv2020 from "ajv/dist/2020";
import type {
  AgentToolCall,
  ToolLoopCallPolicy,
  ToolLoopExecutionContext,
  ToolLoopExecutor,
} from "@jira/agent-runtime";
import {
  TOOLBOX_TOOL_NAMES,
  type ToolboxAuditEvent,
  type ToolboxCallResult,
  type ToolboxErrorCode,
  type ToolboxExecutionScope,
  type ToolboxPortResult,
  type ToolboxPortContext,
  type ToolboxPorts,
  type ToolboxToolDefinition,
  type ToolboxToolName,
  type ToolResult,
} from "./types";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_RESULT_BYTES = 8 * 1024;
const MAX_PAGE_SIZE = 50;
const ALL = ["crash", "anr", "memory", "network", "perf", "business", "general"] as const;
const READ_ONLY_RESULT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["ok", "truncated", "latencyMs"],
  properties: {
    ok: { type: "boolean" },
    data: {},
    truncated: { type: "boolean" },
    nextCursor: { type: "string", minLength: 1 },
    fallbackUsed: { type: "array", items: { type: "string" } },
    latencyMs: { type: "integer", minimum: 0 },
    error: {
      type: "object",
      additionalProperties: false,
      required: ["code", "message"],
      properties: {
        code: { type: "string", enum: ["NOT_FOUND", "VALIDATION", "TIMEOUT", "CIRCUIT_OPEN", "UNAVAILABLE", "DENIED"] },
        message: { type: "string", minLength: 1 },
      },
    },
  },
};
const object = (properties: Record<string, unknown>, required: readonly string[] = []) => ({
  type: "object",
  additionalProperties: false,
  properties,
  ...(required.length ? { required } : {}),
});
const string = (extra: Record<string, unknown> = {}) => ({ type: "string", ...extra });
const integer = (extra: Record<string, unknown> = {}) => ({ type: "integer", ...extra });
const array = (items: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: "array",
  items,
  ...extra,
});

const key = string({ pattern: "^[A-Z]+-\\d+$" });
const repoId = string({ minLength: 1, maxLength: 128 });
const page = integer({ minimum: 1, maximum: MAX_PAGE_SIZE, default: 20 });

export const TOOLBOX_DEFINITIONS: readonly ToolboxToolDefinition[] = [
  {
    name: "jira.getIssue",
    description: "Read one Jira issue through the configured fallback chain.",
    inputSchema: object({ key }, ["key"]),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
  {
    name: "jira.search",
    description: "Search Jira using a restricted read-only JQL expression.",
    inputSchema: object({ jql: string({ minLength: 1, maxLength: 4096 }), maxResults: page }, [
      "jql",
    ]),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ["network", "business", "general"],
  },
  {
    name: "jira.listComments",
    description: "List Jira comments for one issue.",
    inputSchema: object({ key, maxResults: page }, ["key"]),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
  {
    name: "jira.listAttachments",
    description: "List Jira attachment metadata for one issue.",
    inputSchema: object({ key }, ["key"]),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
  {
    name: "jira.getTransitions",
    description: "Read reachable Jira workflow transitions.",
    inputSchema: object({ key }, ["key"]),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ["business"],
  },
  {
    name: "source.locate",
    description: "Locate source symbols or semantic matches across configured repositories.",
    inputSchema: object(
      {
        query: string({ minLength: 1, maxLength: 4096 }),
        kind: { type: "string", enum: ["symbol", "semantic"] },
        topK: integer({ minimum: 1, maximum: 20, default: 10 }),
        repos: array(string({ minLength: 1, maxLength: 128 }), { maxItems: 50 }),
      },
      ["query", "kind"],
    ),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
  {
    name: "source.readFile",
    description: "Read a bounded line window from a repository-relative source file.",
    inputSchema: object(
      {
        repoId,
        path: string({ minLength: 1, maxLength: 4096 }),
        fromLine: integer({ minimum: 1 }),
        toLine: integer({ minimum: 1 }),
      },
      ["repoId", "path"],
    ),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
  {
    name: "source.symbols",
    description: "Find source symbol definitions.",
    inputSchema: object(
      {
        repoId,
        symbol: string({ minLength: 1, maxLength: 1024 }),
        kind: { type: "string", enum: ["class", "method", "field", "any"], default: "any" },
      },
      ["repoId", "symbol"],
    ),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
  {
    name: "logs.query",
    description: "Query structured evidence extracted from task logs.",
    inputSchema: object(
      {
        taskId: string({ minLength: 1, maxLength: 128 }),
        evidenceQuery: object({
          keyword: array(string(), { maxItems: 50 }),
          errorCode: array(string(), { maxItems: 50 }),
          exceptionType: array(string(), { maxItems: 50 }),
          timeRange: object({
            from: string({ minLength: 1, maxLength: 64 }),
            to: string({ minLength: 1, maxLength: 64 }),
          }),
        }),
        maxResults: page,
      },
      ["taskId", "evidenceQuery"],
    ),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
  {
    name: "logs.raw",
    description: "Read a bounded raw log line window.",
    inputSchema: object(
      {
        taskId: string({ minLength: 1, maxLength: 128 }),
        sourceFile: string({ minLength: 1, maxLength: 4096 }),
        offset: integer({ minimum: 0 }),
        limit: page,
      },
      ["taskId", "sourceFile"],
    ),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
  {
    name: "logs.timeline",
    description: "Read the bounded task log timeline around the latest evidence.",
    inputSchema: object(
      {
        taskId: string({ minLength: 1, maxLength: 128 }),
        windowSeconds: integer({ minimum: 1, maximum: 600, default: 60 }),
      },
      ["taskId"],
    ),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
  {
    name: "git.blame",
    description: "Read blame metadata for one repository line.",
    inputSchema: object(
      { repoId, path: string({ minLength: 1, maxLength: 4096 }), line: integer({ minimum: 1 }) },
      ["repoId", "path", "line"],
    ),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
  {
    name: "git.log",
    description: "Read a bounded Git commit history.",
    inputSchema: object(
      {
        repoId,
        path: string({ minLength: 1, maxLength: 4096 }),
        maxCount: page,
      },
      ["repoId"],
    ),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
  {
    name: "git.show",
    description: "Read one Git commit or repository file revision.",
    inputSchema: object(
      {
        repoId,
        ref: string({ minLength: 1, maxLength: 1024 }),
        path: string({ minLength: 1, maxLength: 4096 }),
      },
      ["repoId", "ref"],
    ),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
  {
    name: "git.diff",
    description: "Read the current working-tree diff only when dynamically authorized.",
    inputSchema: object({ repoId, path: string({ minLength: 1, maxLength: 4096 }) }, ["repoId"]),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: [],
  },
  {
    name: "memory.caseSearch",
    description: "Search redacted historical case summaries.",
    inputSchema: object(
      {
        query: string({ minLength: 1, maxLength: 4096 }),
        topK: integer({ minimum: 1, maximum: 10, default: 5 }),
      },
      ["query"],
    ),
    resultSchema: READ_ONLY_RESULT_SCHEMA,
    allowedCategories: ALL,
  },
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function redact(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) =>
      /secret|token|password|authorization/i.test(key) ? [key, "[REDACTED]"] : [key, entry],
    ),
  );
}
function resultBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
function preview(value: unknown, maxBytes: number): string {
  const text = JSON.stringify(value);
  return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
}
function mapError(error: unknown): { code: ToolboxErrorCode; message: string } {
  const source = error as { code?: unknown; name?: unknown; message?: unknown };
  const code = typeof source?.code === "string" ? source.code : "";
  if (code.includes("VALIDATION")) return { code: "VALIDATION", message: "工具参数或请求无效" };
  if (code.includes("NOT_FOUND")) return { code: "NOT_FOUND", message: "请求的只读资源不存在" };
  if (code.includes("CIRCUIT")) return { code: "CIRCUIT_OPEN", message: "上游服务当前不可用" };
  if (code.includes("TIMEOUT") || code.includes("ABORTED") || source?.name === "AbortError")
    return { code: "TIMEOUT", message: "工具调用超时" };
  if (code.includes("PERMISSION") || code.includes("DENIED"))
    return { code: "DENIED", message: "当前 Agent 无权调用该工具" };
  return { code: "UNAVAILABLE", message: "只读工具当前不可用" };
}
function jqlAllowed(jql: string): boolean {
  const allowed = new Set([
    "project",
    "issuetype",
    "status",
    "priority",
    "assignee",
    "reporter",
    "component",
    "labels",
    "fixversion",
    "created",
    "updated",
    "text",
  ]);
  const operatorFields = [
    ...jql.matchAll(
      /\b([A-Za-z][A-Za-z0-9_]*)\s*(?:=|!=|~|!~|>=|<=|>|<|\bin\b|\bnot\s+in\b|\bis\b)/gi,
    ),
  ].map((match) => match[1]!.toLowerCase());
  const orderBy =
    jql
      .match(/\border\s+by\s+(.+)$/i)?.[1]
      ?.split(",")
      .map((part) => part.trim().split(/\s+/)[0]!.toLowerCase()) ?? [];
  return [...operatorFields, ...orderBy].every((field) => allowed.has(field));
}
async function within<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parent: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (parent.aborted) {
    controller.abort();
    throw Object.assign(new Error("aborted"), { name: "AbortError", code: "E_ABORTED" });
  }
  parent.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([
      operation(controller.signal),
      new Promise<T>((_resolve, reject) => {
        const rejectAbort = () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError", code: "E_ABORTED" }));
        if (controller.signal.aborted) rejectAbort();
        else controller.signal.addEventListener("abort", rejectAbort, { once: true });
      }),
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Object.assign(new Error("timeout"), { code: "E_TIMEOUT" }));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    parent.removeEventListener("abort", abort);
  }
}

export class ToolboxRegistry implements ToolLoopExecutor {
  private readonly definitions = new Map<ToolboxToolName, ToolboxToolDefinition>(
    TOOLBOX_DEFINITIONS.map((definition) => [definition.name, definition]),
  );
  /** One registry belongs to one Agent run; cancellation never crosses that run boundary. */
  private readonly active = new Set<AbortController>();
  private readonly validators = new Map<ToolboxToolName, ReturnType<Ajv2020["compile"]>>();
  private readonly ajv = new Ajv2020({ allErrors: true, strict: true });

  constructor(
    private readonly ports: ToolboxPorts,
    private readonly scope: ToolboxExecutionScope,
  ) {
    for (const definition of TOOLBOX_DEFINITIONS)
      this.validators.set(definition.name, this.ajv.compile(definition.inputSchema));
  }
  list(): readonly ToolboxToolDefinition[] {
    return TOOLBOX_DEFINITIONS;
  }
  describeCall(): ToolLoopCallPolicy {
    return { kind: "read", idempotent: true };
  }
  cancel(): boolean {
    const hadActiveCalls = this.active.size > 0;
    for (const controller of this.active) controller.abort();
    return hadActiveCalls;
  }
  async execute(
    call: AgentToolCall,
    context: ToolLoopExecutionContext,
  ): Promise<ToolboxCallResult> {
    const started = performance.now();
    const name = TOOLBOX_TOOL_NAMES.find((candidate) => candidate === call.name);
    if (!name) return this.failure(call, started, "VALIDATION", "未知 Toolbox 工具");
    const definition = this.definitions.get(name)!;
    const input = isRecord(call.input) ? call.input : undefined;
    const validator = this.validators.get(name)!;
    if (
      !input ||
      !validator(input) ||
      (name === "jira.search" && !jqlAllowed(String(input.jql ?? "")))
    )
      return this.failure(
        call,
        started,
        "VALIDATION",
        "工具参数不符合受支持的只读契约",
        name,
        input,
      );
    const categories = new Set(this.scope.agentCategories);
    const dynamicallyApproved =
      name === "git.diff" && this.scope.approvedTools?.includes("git.diff") === true;
    if (!definition.allowedCategories.some((category) => categories.has(category)) && !dynamicallyApproved)
      return this.failure(call, started, "DENIED", "当前 Agent 无权调用该只读工具", name, input);
    const traceId = this.scope.traceId ?? context.runId ?? randomUUID();
    const controller = new AbortController();
    this.active.add(controller);
    try {
      const portResult = await within(
        (signal) =>
          this.callPort(name, input, {
            taskId: this.scope.taskId ?? context.taskId,
            traceId,
            signal,
            approvedTools: this.scope.approvedTools,
          }),
        this.scope.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        controller.signal,
      );
      const result = await this.success(call, started, name, input, portResult, traceId);
      return result;
    } catch (error) {
      const mapped = mapError(error);
      return this.failure(call, started, mapped.code, mapped.message, name, input, traceId);
    } finally {
      this.active.delete(controller);
    }
  }
  private async callPort(
    name: ToolboxToolName,
    input: Record<string, unknown>,
    context: ToolboxPortContext,
  ): Promise<ToolboxPortResult<unknown>> {
    const [domain, action] = name.split(".") as [keyof ToolboxPorts, string];
    const port = this.ports[domain][action as never] as (
      input: Record<string, unknown>,
      context: ToolboxPortContext,
    ) => Promise<ToolboxPortResult<unknown>>;
    return port(input, context);
  }
  private async success(
    call: AgentToolCall,
    started: number,
    name: ToolboxToolName,
    input: Record<string, unknown>,
    portResult: ToolboxPortResult<unknown>,
    traceId: string,
  ): Promise<ToolboxCallResult> {
    const latencyMs = Math.round(performance.now() - started);
    let data = portResult.data;
    let truncated = portResult.truncated === true;
    let nextCursor = portResult.nextCursor;
    let resultRef: string | undefined;
    const maxResultBytes =
      this.scope.maxResultBytes === undefined
        ? MAX_RESULT_BYTES
        : Math.max(1, Math.floor(this.scope.maxResultBytes));
    if (resultBytes(data) > maxResultBytes) {
      truncated = true;
      const stored = this.scope.resultStore
        ? await this.scope.resultStore.put({
            toolName: name,
            taskId: this.scope.taskId,
            traceId,
            value: data,
          })
        : undefined;
      resultRef = stored?.ref;
      data = { preview: preview(data, maxResultBytes), ...(resultRef ? { resultRef } : {}) };
      nextCursor ??= resultRef;
    }
    const output: ToolResult<unknown> = {
      ok: true,
      data,
      truncated,
      ...(nextCursor ? { nextCursor } : {}),
      ...(portResult.fallbackUsed?.length ? { fallbackUsed: [...portResult.fallbackUsed] } : {}),
      latencyMs,
    };
    await this.audit({
      action: "tool.call",
      toolName: name,
      taskId: this.scope.taskId,
      traceId,
      agentId: this.scope.agentId,
      input: redact(input),
      ok: true,
      truncated,
      ...(output.fallbackUsed ? { fallbackUsed: output.fallbackUsed } : {}),
      latencyMs,
      ...(resultRef ? { resultRef } : {}),
    });
    return {
      callId: call.callId,
      toolName: name,
      ok: true,
      output,
      summary: truncated ? "只读结果已截断" : "只读工具调用成功",
      kind: "read",
      idempotent: true,
    };
  }
  private async failure(
    call: AgentToolCall,
    started: number,
    code: ToolboxErrorCode,
    message: string,
    name?: ToolboxToolName,
    input?: Record<string, unknown>,
    traceId = this.scope.traceId ?? randomUUID(),
  ): Promise<ToolboxCallResult> {
    const latencyMs = Math.round(performance.now() - started);
    const output: ToolResult<never> = {
      ok: false,
      truncated: false,
      latencyMs,
      error: { code, message },
    };
    if (name)
      await this.audit({
        action: "tool.call",
        toolName: name,
        taskId: this.scope.taskId,
        traceId,
        agentId: this.scope.agentId,
        input: redact(input),
        ok: false,
        errorCode: code,
        truncated: false,
        latencyMs,
      });
    return {
      callId: call.callId,
      toolName: call.name,
      ok: false,
      output,
      summary: message,
      errorCode: `E_TOOL_${code}`,
      retryable: code === "UNAVAILABLE" || code === "TIMEOUT" || code === "CIRCUIT_OPEN",
      kind: "read",
      idempotent: true,
    };
  }
  private async audit(event: ToolboxAuditEvent): Promise<void> {
    await this.scope.audit?.append(event);
  }
}

/** Routes a registered Toolbox call to the unified read-only registry and all other calls to the existing host executor. */
export class CompositeToolExecutor implements ToolLoopExecutor {
  constructor(
    private readonly toolbox: ToolboxRegistry,
    private readonly fallback: ToolLoopExecutor,
  ) {}

  execute(call: AgentToolCall, context: ToolLoopExecutionContext) {
    return TOOLBOX_TOOL_NAMES.includes(call.name as ToolboxToolName)
      ? this.toolbox.execute(call, context)
      : this.fallback.execute(call, context);
  }

  describeCall(
    call: AgentToolCall,
    context: ToolLoopExecutionContext,
  ): ToolLoopCallPolicy | Promise<ToolLoopCallPolicy> {
    return TOOLBOX_TOOL_NAMES.includes(call.name as ToolboxToolName)
      ? this.toolbox.describeCall()
      : (this.fallback.describeCall?.(call, context) ?? { kind: "read", idempotent: false });
  }

  cancel(context: ToolLoopExecutionContext): boolean {
    const toolboxCancelled = this.toolbox.cancel();
    const fallbackCancelled = this.fallback.cancel?.(context) === true;
    return toolboxCancelled || fallbackCancelled;
  }
}
