import type { AgentToolExecution, ToolLoopExecutionContext } from "@jira/agent-runtime";

export const TOOLBOX_TOOL_NAMES = [
  "jira.getIssue",
  "jira.search",
  "jira.listComments",
  "jira.listAttachments",
  "jira.getTransitions",
  "source.locate",
  "source.readFile",
  "source.symbols",
  "logs.query",
  "logs.raw",
  "logs.timeline",
  "git.blame",
  "git.log",
  "git.show",
  "git.diff",
  "memory.caseSearch",
] as const;

export type ToolboxToolName = (typeof TOOLBOX_TOOL_NAMES)[number];
export type ToolboxErrorCode =
  "NOT_FOUND" | "VALIDATION" | "TIMEOUT" | "CIRCUIT_OPEN" | "UNAVAILABLE" | "DENIED";
export type ToolboxAgentCategory =
  "crash" | "anr" | "memory" | "network" | "perf" | "business" | "general";

export interface ToolError {
  code: ToolboxErrorCode;
  message: string;
}
export interface ToolResult<T> {
  ok: boolean;
  data?: T;
  truncated: boolean;
  nextCursor?: string;
  fallbackUsed?: string[];
  latencyMs: number;
  error?: ToolError;
}

export interface ToolboxPortContext {
  taskId?: string;
  traceId: string;
  signal: AbortSignal;
  /** Host-attested, run-scoped approval for exceptional read tools such as git.diff. */
  approvedTools?: readonly ToolboxToolName[];
}
export interface ToolboxPortResult<T> {
  data: T;
  truncated?: boolean;
  nextCursor?: string;
  fallbackUsed?: string[];
}

export interface ToolboxPorts {
  jira: Record<
    "getIssue" | "search" | "listComments" | "listAttachments" | "getTransitions",
    (
      input: Record<string, unknown>,
      context: ToolboxPortContext,
    ) => Promise<ToolboxPortResult<unknown>>
  >;
  source: Record<
    "locate" | "readFile" | "symbols",
    (
      input: Record<string, unknown>,
      context: ToolboxPortContext,
    ) => Promise<ToolboxPortResult<unknown>>
  >;
  logs: Record<
    "query" | "raw" | "timeline",
    (
      input: Record<string, unknown>,
      context: ToolboxPortContext,
    ) => Promise<ToolboxPortResult<unknown>>
  >;
  git: Record<
    "blame" | "log" | "show" | "diff",
    (
      input: Record<string, unknown>,
      context: ToolboxPortContext,
    ) => Promise<ToolboxPortResult<unknown>>
  >;
  memory: Record<
    "caseSearch",
    (
      input: Record<string, unknown>,
      context: ToolboxPortContext,
    ) => Promise<ToolboxPortResult<unknown>>
  >;
}

export interface ToolboxAuditEvent {
  action: "tool.call";
  toolName: ToolboxToolName;
  taskId?: string;
  traceId: string;
  agentId?: string;
  input: Record<string, unknown>;
  ok: boolean;
  errorCode?: ToolboxErrorCode;
  truncated: boolean;
  fallbackUsed?: string[];
  latencyMs: number;
  resultRef?: string;
}
export interface ToolboxAuditSink {
  append(event: ToolboxAuditEvent): void | Promise<void>;
}
export interface ToolboxResultStore {
  put(input: {
    toolName: ToolboxToolName;
    taskId?: string;
    traceId: string;
    value: unknown;
  }): Promise<{ ref: string }> | { ref: string };
}

export interface ToolboxExecutionScope {
  agentId?: string;
  agentCategories: readonly string[];
  taskId?: string;
  traceId?: string;
  timeoutMs?: number;
  /** Host-attested run-scoped approval. It never enters the Provider request. */
  approvedTools?: readonly ToolboxToolName[];
  audit?: ToolboxAuditSink;
  resultStore?: ToolboxResultStore;
  /** Host-owned result byte ceiling, normally derived from toolResultTokens. */
  maxResultBytes?: number;
}

export interface ToolboxToolDefinition {
  name: ToolboxToolName;
  description: string;
  inputSchema: Record<string, unknown>;
  resultSchema: Record<string, unknown>;
  allowedCategories: readonly ToolboxAgentCategory[];
}

export interface ToolboxCallResult extends AgentToolExecution {
  output?: ToolResult<unknown>;
}
export type ToolboxExecutorContext = ToolLoopExecutionContext;
