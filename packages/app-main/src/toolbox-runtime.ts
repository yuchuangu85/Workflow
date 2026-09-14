/** Host-owned production adapters for the read-only Agent Toolbox. */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  AuditWriter,
  CaseDao,
  TaskLogDao,
  TaskLogEvidenceQuery,
} from "@jira/core-storage";
import type { JiraRestClient } from "@jira/jira-client";
import type { JiraTicketSource } from "./jira-mcp-source";
import type {
  ToolboxAuditSink,
  ToolboxPortContext,
  ToolboxPortResult,
  ToolboxPorts,
  ToolboxResultStore,
} from "@jira/toolbox";
import { TypedError } from "@jira/shared-ipc";

/** Read-only persistence seam. The DAO implementation deliberately keeps host paths private. */
export interface ToolboxLogStore {
  query(
    taskId: string,
    query: Record<string, unknown>,
    maxResults: number,
  ): Promise<{ evidence: unknown[]; truncated?: boolean; nextCursor?: string }> | {
    evidence: unknown[];
    truncated?: boolean;
    nextCursor?: string;
  };
  raw(
    taskId: string,
    sourceFile: string,
    offset: number,
    limit: number,
  ): Promise<{ lines: unknown[]; totalLines: number; truncated?: boolean }> | {
    lines: unknown[];
    totalLines: number;
    truncated?: boolean;
  };
  timeline(
    taskId: string,
    windowSeconds: number,
  ): Promise<{ events: unknown[]; truncated?: boolean; nextCursor?: string }> | {
    events: unknown[];
    truncated?: boolean;
    nextCursor?: string;
  };
}

/** Case summaries are already de-identified at write time; this port must never query ticket/log bodies. */
export interface ToolboxCaseStore {
  search(
    query: string,
    topK: number,
  ): Promise<unknown[]> | unknown[];
}

export interface ToolboxRuntimeOptions {
  /** Preferred for issue/search so Jira MCP remains the first configured read route. */
  jiraMcp?: Pick<JiraTicketSource, "getIssue" | "search">;
  /** Required for the REST-only comments, attachment metadata, and transition endpoints. */
  jira?: Pick<
    JiraRestClient,
    "getIssue" | "search" | "listComments" | "listAttachments" | "getTransitions"
  >;
  sourceAndGit: Pick<ToolboxPorts, "source" | "git">;
  logs: ToolboxLogStore;
  cases: ToolboxCaseStore;
  audit: AuditWriter;
  /** Private task-artifact root; paths are never returned to models or renderers. */
  resultRoot: string;
}

function record(input: Record<string, unknown>, name: string): string {
  const value = input[name];
  if (typeof value !== "string" || !value) throw new TypedError("E_VALIDATION", `${name} 不合法`);
  return value;
}
function positive(input: Record<string, unknown>, name: string, fallback: number, maximum: number): number {
  const value = input[name] ?? fallback;
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > maximum)
    throw new TypedError("E_VALIDATION", `${name} 不合法`);
  return value as number;
}
function nonNegative(input: Record<string, unknown>, name: string, fallback: number): number {
  const value = input[name] ?? fallback;
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw new TypedError("E_VALIDATION", `${name} 不合法`);
  return value as number;
}
function unavailable(message: string): never {
  throw new TypedError("E_SERVER", message);
}
function fallbackUsed(route: string, data: unknown): ToolboxPortResult<unknown> {
  return { data, fallbackUsed: [route] };
}


function stringArray(value: unknown, name: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string" || !item))
    throw new TypedError("E_VALIDATION", `${name} 不合法`);
  return value as string[];
}
function logQuery(value: Record<string, unknown>): TaskLogEvidenceQuery {
  const timeRange = value.timeRange;
  if (timeRange !== undefined && (!timeRange || typeof timeRange !== "object" || Array.isArray(timeRange)))
    throw new TypedError("E_VALIDATION", "timeRange 不合法");
  const range = timeRange as { from?: unknown; to?: unknown } | undefined;
  if (
    range &&
    ((range.from !== undefined && typeof range.from !== "string") ||
      (range.to !== undefined && typeof range.to !== "string"))
  )
    throw new TypedError("E_VALIDATION", "timeRange 不合法");
  return {
    ...(value.keyword === undefined ? {} : { keyword: stringArray(value.keyword, "evidenceQuery.keyword")! }),
    ...(value.errorCode === undefined ? {} : { errorCode: stringArray(value.errorCode, "evidenceQuery.errorCode")! }),
    ...(value.exceptionType === undefined
      ? {}
      : { exceptionType: stringArray(value.exceptionType, "evidenceQuery.exceptionType")! }),
    ...(range ? { timeRange: { ...(typeof range.from === "string" ? { from: range.from } : {}), ...(typeof range.to === "string" ? { to: range.to } : {}) } } : {}),
  };
}

/** Bridges the durable DAO to the Provider-neutral Toolbox contract without host paths. */
export function createTaskLogToolboxStore(logs: TaskLogDao): ToolboxLogStore {
  return {
    query(taskId, query, maxResults) {
      const page = logs.queryEvidence(taskId, { ...logQuery(query), limit: maxResults });
      return {
        evidence: page.rows.map(({ type, ref, line, sourceFile, ts, excerpt }) => ({
          type,
          ref,
          line,
          file: sourceFile,
          ts,
          excerpt,
        })),
        truncated: page.total > page.offset + page.rows.length,
        ...(page.total > page.offset + page.rows.length
          ? { nextCursor: `toolbox-log://${taskId}/${page.offset + page.rows.length}` }
          : {}),
      };
    },
    raw(taskId, sourceFile, offset, limit) {
      const window = logs.rawLines(taskId, sourceFile, { offset, limit });
      if (!window) throw new TypedError("E_NOT_FOUND", "请求的任务日志不存在");
      return {
        lines: window.lines.map((line) => ({ no: line.line, text: line.text })),
        totalLines: window.totalLines,
        truncated: window.offset + window.lines.length < window.totalLines,
      };
    },
    timeline(taskId, windowSeconds) {
      const page = logs.queryEvidence(taskId, { limit: 100 });
      const latest = page.rows[0]?.ts;
      if (!latest) return { events: [] };
      const since = new Date(new Date(latest).getTime() - windowSeconds * 1000).toISOString();
      const events = page.rows
        .filter((row) => row.ts >= since)
        .sort((a, b) => a.ts.localeCompare(b.ts) || a.id - b.id)
        .map((row) => ({ ts: row.ts, level: row.type, source: row.sourceFile, message: row.excerpt }));
      return { events, truncated: page.total > page.rows.length };
    },
  };
}

export function createCaseToolboxStore(cases: CaseDao): ToolboxCaseStore {
  return {
    search(query, topK) {
      return cases.search(query, topK).map(({ id, rootCause, solution, outcome, tags }) => ({
        id,
        evidenceSignature: tags.join(","),
        rootCause,
        planSummary: solution,
        outcome,
      }));
    },
  };
}

/**
 * Only a random opaque reference leaves this object. Full values are atomically persisted below
 * the application data root to support host-side evidence export without leaking files to LLMs.
 */
export function createToolboxResultStore(resultRoot: string): ToolboxResultStore {
  return {
    put(input) {
      const id = randomUUID();
      const directory = path.join(resultRoot, "toolbox-results");
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = path.join(directory, `${id}.json`);
      const temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
      const serialized = JSON.stringify({
        toolName: input.toolName,
        taskId: input.taskId ?? null,
        traceId: input.traceId,
        value: input.value,
      });
      fs.writeFileSync(temporary, serialized, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(temporary, file);
      return { ref: `toolbox-result://${id}` };
    },
  };
}

/** Audit structural metadata only: never persist prompt/tool values, file paths, raw logs, or outputs. */
export function createToolboxAuditSink(audit: AuditWriter): ToolboxAuditSink {
  return {
    append(event) {
      audit.append({
        actor: "agent",
        action: event.action,
        taskId: event.taskId,
        traceId: event.traceId,
        payload: {
          toolName: event.toolName,
          agentId: event.agentId,
          inputFields: Object.keys(event.input).sort(),
          ok: event.ok,
          errorCode: event.errorCode,
          truncated: event.truncated,
          fallbackUsed: event.fallbackUsed,
          latencyMs: event.latencyMs,
          resultRef: event.resultRef,
        },
      });
    },
  };
}

/** Builds the production-only Toolbox ports. Providers receive only definitions and ToolResults. */
export function createToolboxRuntime(options: ToolboxRuntimeOptions): {
  ports: ToolboxPorts;
  audit: ToolboxAuditSink;
  resultStore: ToolboxResultStore;
} {
  const jiraRead = async (
    input: Record<string, unknown>,
    context: ToolboxPortContext,
    operation: "getIssue" | "search",
  ): Promise<ToolboxPortResult<unknown>> => {
    if (context.signal.aborted) throw new DOMException("Aborted", "AbortError");
    const keyOrJql = operation === "getIssue" ? record(input, "key") : record(input, "jql");
    const maxResults = positive(input, "maxResults", 20, 50);
    try {
      if (operation === "getIssue" && options.jiraMcp)
        return fallbackUsed("jira-mcp", await options.jiraMcp.getIssue(keyOrJql));
      if (operation === "search" && options.jiraMcp)
        return fallbackUsed("jira-mcp", {
          issues: await options.jiraMcp.search(keyOrJql, maxResults),
        });
    } catch (error) {
      if (!options.jira) throw error;
      if (context.signal.aborted) throw new DOMException("Aborted", "AbortError");
      if (operation === "getIssue")
        return fallbackUsed("jira-mcp>rest", await options.jira.getIssue(keyOrJql, { signal: context.signal }));
      return fallbackUsed("jira-mcp>rest", {
        issues: await options.jira.search(keyOrJql, maxResults, { signal: context.signal }),
      });
    }
    if (!options.jira) unavailable("Jira 只读客户端未配置");
    if (operation === "getIssue")
      return fallbackUsed("rest", await options.jira.getIssue(keyOrJql, { signal: context.signal }));
    return fallbackUsed("rest", {
      issues: await options.jira.search(keyOrJql, maxResults, { signal: context.signal }),
    });
  };

  const jira: ToolboxPorts["jira"] = {
    getIssue: (input, context) => jiraRead(input, context, "getIssue"),
    search: (input, context) => jiraRead(input, context, "search"),
    async listComments(input, context) {
      if (!options.jira) unavailable("Jira REST 评论读取未配置");
      const comments = await options.jira.listComments(record(input, "key"), {
        maxResults: positive(input, "maxResults", 20, 50),
        signal: context.signal,
      });
      return fallbackUsed("rest", { comments });
    },
    async listAttachments(input, context) {
      if (!options.jira) unavailable("Jira REST 附件读取未配置");
      return fallbackUsed("rest", {
        attachments: await options.jira.listAttachments(record(input, "key"), { signal: context.signal }),
      });
    },
    async getTransitions(input, context) {
      if (!options.jira) unavailable("Jira REST 流转读取未配置");
      return fallbackUsed("rest", {
        transitions: await options.jira.getTransitions(record(input, "key"), { signal: context.signal }),
      });
    },
  };

  const logs: ToolboxPorts["logs"] = {
    async query(input) {
      const taskId = record(input, "taskId");
      const value = await options.logs.query(
        taskId,
        (input.evidenceQuery ?? {}) as Record<string, unknown>,
        positive(input, "maxResults", 20, 50),
      );
      return { data: { evidence: value.evidence }, truncated: value.truncated, nextCursor: value.nextCursor };
    },
    async raw(input) {
      const value = await options.logs.raw(
        record(input, "taskId"),
        record(input, "sourceFile"),
        nonNegative(input, "offset", 0),
        positive(input, "limit", 100, 200),
      );
      return { data: { lines: value.lines, totalLines: value.totalLines }, truncated: value.truncated };
    },
    async timeline(input) {
      const value = await options.logs.timeline(
        record(input, "taskId"),
        positive(input, "windowSeconds", 60, 600),
      );
      return { data: { events: value.events }, truncated: value.truncated, nextCursor: value.nextCursor };
    },
  };

  const memory: ToolboxPorts["memory"] = {
    async caseSearch(input) {
      return { data: { cases: await options.cases.search(record(input, "query"), positive(input, "topK", 5, 10)) } };
    },
  };

  return {
    ports: { jira, source: options.sourceAndGit.source, logs, git: options.sourceAndGit.git, memory },
    audit: createToolboxAuditSink(options.audit),
    resultStore: createToolboxResultStore(options.resultRoot),
  };
}
