// 业务表 DAO（主设计 §5）。JSON 列以字符串存储；node:sqlite 位置参数绑定。
import type { SQLInputValue, StatementSync } from "node:sqlite";
import { encodeJson } from "./entities";
import type {
  ApprovalRow,
  CaseSummary,
  CaseSummaryInput,
  FilterPresetRow,
  PullStateRow,
  TaskLogEvidence,
  TaskLogEvidenceInput,
  TaskLogEvidencePage,
  TaskLogEvidenceQuery,
  TaskLogFileInput,
  TaskLogFileMetadata,
  TaskLogRawWindow,
  TaskSessionRow,
  TicketRow,
} from "./entities";
import { compileFilterSql } from "./filter";
import type { FilterCondition, FilterLogic } from "@jira/shared-ipc";
import type { Db } from "./db";

export class TicketDao {
  private readonly upsertStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly listStmt: StatementSync;

  constructor(private readonly db: Db) {
    this.upsertStmt = db.prepare(
      `INSERT INTO ticket (key, title, type, status, priority, assignee, reporter, project,
        components, labels, fix_versions, affects_versions, description_md, environment, url,
        created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
        title=excluded.title, type=excluded.type, status=excluded.status, priority=excluded.priority,
        assignee=excluded.assignee, reporter=excluded.reporter, project=excluded.project,
        components=excluded.components, labels=excluded.labels, fix_versions=excluded.fix_versions,
        affects_versions=excluded.affects_versions, description_md=excluded.description_md,
        environment=excluded.environment, url=excluded.url,
        created_at=COALESCE(excluded.created_at, ticket.created_at), updated_at=excluded.updated_at`,
    );
    this.getStmt = db.prepare("SELECT * FROM ticket WHERE key = ?");
    this.listStmt = db.prepare("SELECT * FROM ticket ORDER BY updated_at DESC LIMIT ?");
  }

  upsert(t: TicketRow): void {
    this.upsertStmt.run(
      t.key,
      t.title,
      t.type,
      t.status,
      t.priority,
      t.assignee,
      t.reporter,
      t.project,
      t.components,
      t.labels,
      t.fix_versions,
      t.affects_versions,
      t.description_md,
      t.environment,
      t.url,
      t.created_at,
      t.updated_at,
    );
  }

  get(key: string): TicketRow | undefined {
    return this.getStmt.get(key) as unknown as TicketRow | undefined;
  }

  list(limit = 100): TicketRow[] {
    return this.listStmt.all(limit) as unknown as TicketRow[];
  }

  // 多条件过滤（UI 分册 §5.1 本地域）：SQL 编译 + 位置绑定，返回分页结果与总数。
  filter(
    conditions: FilterCondition[],
    logic: FilterLogic,
    opts: { limit?: number; offset?: number } = {},
  ): { rows: TicketRow[]; total: number } {
    const { where, params } = compileFilterSql(conditions, logic);
    const limit = opts.limit ?? 100;
    const offset = opts.offset ?? 0;
    const totalRow = this.db
      .prepare("SELECT COUNT(*) AS n FROM ticket " + where)
      .get(...(params as SQLInputValue[])) as { n: number };
    const rows = this.db
      .prepare("SELECT * FROM ticket " + where + " ORDER BY updated_at DESC LIMIT ? OFFSET ?")
      .all(...(params as SQLInputValue[]), limit, offset) as unknown as TicketRow[];
    return { rows, total: Number(totalRow.n ?? 0) };
  }
}

// —— S16 收藏筛选器（IPC 契约 §5.5 filter.*）——
export class FilterDao {
  private readonly upsertStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly deleteStmt: StatementSync;

  constructor(private readonly db: Db) {
    this.upsertStmt = db.prepare(
      `INSERT INTO filter_preset (id, name, logic, conditions, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
        name=excluded.name, logic=excluded.logic, conditions=excluded.conditions,
        updated_at=excluded.updated_at`,
    );
    this.getStmt = db.prepare("SELECT * FROM filter_preset WHERE id = ?");
    this.deleteStmt = db.prepare("DELETE FROM filter_preset WHERE id = ?");
  }

  upsert(p: FilterPresetRow): void {
    this.upsertStmt.run(p.id, p.name, p.logic, p.conditions, p.updated_at);
  }

  list(): FilterPresetRow[] {
    return this.db
      .prepare("SELECT * FROM filter_preset ORDER BY updated_at DESC")
      .all() as unknown as FilterPresetRow[];
  }

  get(id: string): FilterPresetRow | undefined {
    return this.getStmt.get(id) as unknown as FilterPresetRow | undefined;
  }

  delete(id: string): void {
    this.deleteStmt.run(id);
  }
}

// —— S16 增量拉取状态（UI §5.2：条件指纹 → 游标/进度）——
export class PullStateDao {
  private readonly upsertStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly deleteStmt: StatementSync;

  constructor(db: Db) {
    this.upsertStmt = db.prepare(
      `INSERT INTO pull_state (fingerprint, cursor, last_updated_at, total_fetched, finished)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(fingerprint) DO UPDATE SET
        cursor=excluded.cursor, last_updated_at=excluded.last_updated_at,
        total_fetched=excluded.total_fetched, finished=excluded.finished`,
    );
    this.getStmt = db.prepare("SELECT * FROM pull_state WHERE fingerprint = ?");
    this.deleteStmt = db.prepare("DELETE FROM pull_state WHERE fingerprint = ?");
  }

  upsert(p: PullStateRow): void {
    this.upsertStmt.run(p.fingerprint, p.cursor, p.last_updated_at, p.total_fetched, p.finished);
  }

  get(fingerprint: string): PullStateRow | undefined {
    return this.getStmt.get(fingerprint) as unknown as PullStateRow | undefined;
  }

  delete(fingerprint: string): void {
    this.deleteStmt.run(fingerprint);
  }
}

export interface TaskEffectRow {
  task_id: string;
  attempt: number;
  kind: string;
  operation_key: string;
  request_json: string;
  checkpoint_json: string;
  status: "pending" | "completed";
  result_json: string | null;
}

export interface TaskQueueMetadata {
  order: number | null;
  queuedAt: string | null;
  waitingResource: string | null;
}

export class TaskDao {
  private readonly upsertStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly byTicketStmt: StatementSync;
  private readonly queueMetadataStmt: StatementSync;
  private readonly setQueueMetadataStmt: StatementSync;
  private readonly nextQueueOrderStmt: StatementSync;
  private readonly listRecoverableStmt: StatementSync;
  private readonly getQueuePausedStmt: StatementSync;
  private readonly setQueuePausedStmt: StatementSync;

  constructor(private readonly db: Db) {
    this.upsertStmt = db.prepare(
      `INSERT INTO task_session (
         id, ticket_key, phase, queue_state, workspace, source_repos, branch,
         node_index, output_json, pending_json, last_error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
        phase=excluded.phase, queue_state=excluded.queue_state, workspace=excluded.workspace,
        source_repos=excluded.source_repos, branch=excluded.branch, node_index=excluded.node_index,
        output_json=excluded.output_json, pending_json=excluded.pending_json,
        last_error=excluded.last_error, updated_at=excluded.updated_at`,
    );
    this.getStmt = db.prepare("SELECT * FROM task_session WHERE id = ?");
    this.byTicketStmt = db.prepare(
      "SELECT * FROM task_session WHERE ticket_key = ? ORDER BY created_at DESC LIMIT 1",
    );
    this.queueMetadataStmt = db.prepare(
      "SELECT queue_order, queued_at, waiting_resource FROM task_session WHERE id = ?",
    );
    this.setQueueMetadataStmt = db.prepare(
      `UPDATE task_session
       SET queue_order = ?, queued_at = ?, waiting_resource = ?
       WHERE id = ?`,
    );
    this.nextQueueOrderStmt = db.prepare(
      "SELECT COALESCE(MAX(queue_order), 0) + 1 AS next_order FROM task_session",
    );
    this.listRecoverableStmt = db.prepare(
      `SELECT * FROM task_session
       WHERE phase <> 'DONE'
       ORDER BY queue_order IS NULL, queue_order, created_at, id`,
    );
    this.getQueuePausedStmt = db.prepare(
      "SELECT paused FROM task_queue_control WHERE singleton = 1",
    );
    this.setQueuePausedStmt = db.prepare(
      "UPDATE task_queue_control SET paused = ? WHERE singleton = 1",
    );
  }

  upsert(t: TaskSessionRow): void {
    this.upsertStmt.run(
      t.id,
      t.ticket_key,
      t.phase,
      t.queue_state,
      t.workspace,
      t.source_repos,
      t.branch,
      t.node_index ?? 0,
      t.output_json ?? "{}",
      t.pending_json ?? null,
      t.last_error ?? null,
      t.created_at,
      t.updated_at,
    );
  }

  get(id: string): TaskSessionRow | undefined {
    return this.getStmt.get(id) as unknown as TaskSessionRow | undefined;
  }

  queueMetadata(id: string): TaskQueueMetadata | undefined {
    const row = this.queueMetadataStmt.get(id) as
      | { queue_order: number | null; queued_at: string | null; waiting_resource: string | null }
      | undefined;
    if (!row) return undefined;
    return {
      order: row.queue_order,
      queuedAt: row.queued_at,
      waitingResource: row.waiting_resource,
    };
  }

  setQueueMetadata(id: string, metadata: TaskQueueMetadata): void {
    this.setQueueMetadataStmt.run(metadata.order, metadata.queuedAt, metadata.waitingResource, id);
  }

  nextQueueOrder(): number {
    const row = this.nextQueueOrderStmt.get() as { next_order: number };
    return Number(row.next_order);
  }

  reorderQueue(ids: string[]): void {
    this.db.exec("SAVEPOINT task_queue_reorder");
    try {
      const clear = this.db.prepare(
        "UPDATE task_session SET queue_order = NULL WHERE queue_order IS NOT NULL",
      );
      const assign = this.db.prepare("UPDATE task_session SET queue_order = ? WHERE id = ?");
      clear.run();
      ids.forEach((id, index) => assign.run(index + 1, id));
      this.db.exec("RELEASE SAVEPOINT task_queue_reorder");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT task_queue_reorder");
      this.db.exec("RELEASE SAVEPOINT task_queue_reorder");
      throw error;
    }
  }

  listRecoverable(): TaskSessionRow[] {
    return this.listRecoverableStmt.all() as unknown as TaskSessionRow[];
  }

  getQueuePaused(): boolean {
    const row = this.getQueuePausedStmt.get() as { paused: number } | undefined;
    return row?.paused === 1;
  }

  setQueuePaused(paused: boolean): void {
    this.setQueuePausedStmt.run(paused ? 1 : 0);
  }

  /** Atomic insert is the send permit, not the mutable task checkpoint. Never delete on retry. */
  claimEffect(row: Omit<TaskEffectRow, "status" | "result_json">): boolean {
    return (
      this.db
        .prepare(
          `INSERT INTO task_effect
      (task_id, attempt, kind, operation_key, request_json, checkpoint_json, status)
      VALUES (?, ?, ?, ?, ?, ?, 'pending') ON CONFLICT(task_id, attempt, kind) DO NOTHING`,
        )
        .run(
          row.task_id,
          row.attempt,
          row.kind,
          row.operation_key,
          row.request_json,
          row.checkpoint_json,
        ).changes === 1
    );
  }

  effect(taskId: string, kind: string, attempt = 0): TaskEffectRow | undefined {
    return this.db
      .prepare("SELECT * FROM task_effect WHERE task_id = ? AND attempt = ? AND kind = ?")
      .get(taskId, attempt, kind) as unknown as TaskEffectRow | undefined;
  }

  effects(taskId: string, attempt = 0): TaskEffectRow[] {
    return this.db
      .prepare("SELECT * FROM task_effect WHERE task_id = ? AND attempt = ? ORDER BY rowid")
      .all(taskId, attempt) as unknown as TaskEffectRow[];
  }

  completeEffect(taskId: string, kind: string, resultJson: string, attempt = 0): void {
    this.db
      .prepare(
        "UPDATE task_effect SET status = 'completed', result_json = ? WHERE task_id = ? AND attempt = ? AND kind = ? AND status = 'pending'",
      )
      .run(resultJson, taskId, attempt, kind);
  }

  latestByTicket(key: string): TaskSessionRow | undefined {
    return this.byTicketStmt.get(key) as unknown as TaskSessionRow | undefined;
  }

  list(limit = 100): TaskSessionRow[] {
    return this.db
      .prepare("SELECT * FROM task_session ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as unknown as TaskSessionRow[];
  }
}

const MAX_TASK_LOG_QUERY_LIMIT = 100;
const MAX_TASK_LOG_TIMELINE_LIMIT = 200;
const MAX_TASK_LOG_RAW_LIMIT = 500;
const MAX_TASK_LOG_FILE_BYTES = 16 * 1024 * 1024;
const MAX_TASK_LOG_LINES = 200_000;
const MAX_CASE_RESULTS = 10;

function requireString(value: string, name: string, maxLength: number, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.trim().length === 0)) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  if (value.length > maxLength || value.includes("\0")) {
    throw new RangeError(`${name} is invalid or too long`);
  }
  return value;
}

function requireTimestamp(value: string, name: string): string {
  requireString(value, name, 64);
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value) {
    throw new TypeError(`${name} must be an ISO-8601 UTC timestamp`);
  }
  return value;
}

function requireInteger(value: number, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function requireOptionalString(
  value: string | null | undefined,
  name: string,
  maxLength: number,
): string | null {
  if (value === undefined || value === null) return null;
  return requireString(value, name, maxLength);
}

function requireStringList(
  value: string | string[] | undefined,
  name: string,
  maxLength: number,
): string[] {
  if (value === undefined) return [];
  const values = Array.isArray(value) ? value : [value];
  if (values.length === 0 || values.length > 50) {
    throw new RangeError(`${name} must contain between 1 and 50 values`);
  }
  return values.map((item, index) => requireString(item, `${name}[${index}]`, maxLength));
}

function requireTaskId(taskId: string): string {
  return requireString(taskId, "taskId", 200);
}

function requireSourceFile(sourceFile: string): string {
  requireString(sourceFile, "sourceFile", 240);
  if (
    sourceFile.startsWith("/") ||
    sourceFile.startsWith("\\") ||
    /^[A-Za-z]:/.test(sourceFile) ||
    sourceFile.includes("\\") ||
    sourceFile.split("/").some((part) => part === "" || part === "." || part === "..") ||
    [...sourceFile].some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    })
  ) {
    throw new TypeError("sourceFile must be a safe relative path using forward slashes");
  }
  return sourceFile;
}

function boundedPage(
  limit: number | undefined,
  offset: number | undefined,
): { limit: number; offset: number } {
  return {
    limit: requireInteger(limit ?? 50, "limit", 1, MAX_TASK_LOG_QUERY_LIMIT),
    offset: requireInteger(offset ?? 0, "offset", 0, 1_000_000),
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function splitLogLines(content: string): string[] {
  requireString(content, "content", MAX_TASK_LOG_FILE_BYTES, true);
  const normalized = content.replace(/\r\n?/g, "\n");
  if (normalized.length === 0) return [];
  const lines = normalized.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length > MAX_TASK_LOG_LINES) {
    throw new RangeError(`content must contain at most ${MAX_TASK_LOG_LINES} lines`);
  }
  return lines;
}

function validateEvidence(input: TaskLogEvidenceInput): TaskLogEvidenceInput {
  return {
    type: requireString(input.type, "type", 100),
    ref: requireString(input.ref, "ref", 300),
    line: requireInteger(input.line, "line", 1, 10_000_000),
    sourceFile: requireSourceFile(input.sourceFile),
    ts: requireTimestamp(input.ts, "ts"),
    excerpt: requireString(input.excerpt, "excerpt", 4_000, true),
    errorCode: requireOptionalString(input.errorCode, "errorCode", 200),
    exceptionType: requireOptionalString(input.exceptionType, "exceptionType", 300),
  };
}

interface TaskLogEvidenceDbRow {
  id: number | bigint;
  task_id: string;
  type: string;
  ref: string;
  line: number;
  source_file: string;
  ts: string;
  excerpt: string;
  error_code: string | null;
  exception_type: string | null;
}

function toTaskLogEvidence(row: TaskLogEvidenceDbRow): TaskLogEvidence {
  return {
    id: Number(row.id),
    taskId: row.task_id,
    type: row.type,
    ref: row.ref,
    line: row.line,
    sourceFile: row.source_file,
    ts: row.ts,
    excerpt: row.excerpt,
    errorCode: row.error_code,
    exceptionType: row.exception_type,
  };
}

export class TaskLogDao {
  constructor(private readonly db: Db) {}

  replaceTaskFiles(taskId: string, files: TaskLogFileInput[]): void {
    requireTaskId(taskId);
    this.withSavepoint("task_log_replace_files", () => {
      this.db.prepare("DELETE FROM task_log_file WHERE task_id = ?").run(taskId);
      this.writeFiles(taskId, files);
    });
  }

  upsertTaskFiles(taskId: string, files: TaskLogFileInput[]): void {
    requireTaskId(taskId);
    this.withSavepoint("task_log_upsert_files", () => this.writeFiles(taskId, files));
  }

  listTaskFiles(taskId: string): TaskLogFileMetadata[] {
    requireTaskId(taskId);
    const rows = this.db
      .prepare(
        "SELECT source_file, line_count, updated_at FROM task_log_file WHERE task_id = ? ORDER BY source_file ASC",
      )
      .all(taskId) as Array<{ source_file: string; line_count: number; updated_at: string }>;
    return rows.map((row) => ({
      sourceFile: row.source_file,
      lineCount: row.line_count,
      updatedAt: row.updated_at,
    }));
  }

  replaceTaskEvidence(taskId: string, evidence: TaskLogEvidenceInput[]): void {
    requireTaskId(taskId);
    this.withSavepoint("task_log_replace_evidence", () => {
      this.db.prepare("DELETE FROM task_log_evidence WHERE task_id = ?").run(taskId);
      this.writeEvidence(taskId, evidence);
    });
  }

  upsertTaskEvidence(taskId: string, evidence: TaskLogEvidenceInput[]): void {
    requireTaskId(taskId);
    this.withSavepoint("task_log_upsert_evidence", () => this.writeEvidence(taskId, evidence));
  }

  queryEvidence(taskId: string, query: TaskLogEvidenceQuery = {}): TaskLogEvidencePage {
    requireTaskId(taskId);
    const { limit, offset } = boundedPage(query.limit, query.offset);
    const conditions = ["task_id = ?"];
    const params: SQLInputValue[] = [taskId];
    for (const keyword of requireStringList(query.keyword, "keyword", 200)) {
      const pattern = `%${escapeLike(keyword)}%`;
      conditions.push(
        `(excerpt LIKE ? ESCAPE '\\' OR ref LIKE ? ESCAPE '\\'
          OR type LIKE ? ESCAPE '\\' OR source_file LIKE ? ESCAPE '\\'
          OR error_code LIKE ? ESCAPE '\\' OR exception_type LIKE ? ESCAPE '\\')`,
      );
      params.push(pattern, pattern, pattern, pattern, pattern, pattern);
    }
    const errorCodes = requireStringList(query.errorCode, "errorCode", 200);
    if (errorCodes.length > 0) {
      conditions.push(`error_code IN (${errorCodes.map(() => "?").join(", ")})`);
      params.push(...errorCodes);
    }
    const exceptionTypes = requireStringList(query.exceptionType, "exceptionType", 300);
    if (exceptionTypes.length > 0) {
      conditions.push(`exception_type IN (${exceptionTypes.map(() => "?").join(", ")})`);
      params.push(...exceptionTypes);
    }
    const from = query.timeRange?.from;
    const to = query.timeRange?.to;
    if (from !== undefined) {
      conditions.push("ts >= ?");
      params.push(requireTimestamp(from, "timeRange.from"));
    }
    if (to !== undefined) {
      conditions.push("ts <= ?");
      params.push(requireTimestamp(to, "timeRange.to"));
    }
    if (from !== undefined && to !== undefined && from > to) {
      throw new RangeError("timeRange.from must not be after timeRange.to");
    }
    const where = conditions.join(" AND ");
    const totalRow = this.db
      .prepare(`SELECT COUNT(*) AS total FROM task_log_evidence WHERE ${where}`)
      .get(...params) as { total: number | bigint };
    const rows = this.db
      .prepare(
        `SELECT * FROM task_log_evidence WHERE ${where} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as TaskLogEvidenceDbRow[];
    return { rows: rows.map(toTaskLogEvidence), total: Number(totalRow.total), limit, offset };
  }

  rawLines(
    taskId: string,
    sourceFile: string,
    options: { offset?: number; limit?: number } = {},
  ): TaskLogRawWindow | undefined {
    requireTaskId(taskId);
    requireSourceFile(sourceFile);
    const offset = requireInteger(options.offset ?? 0, "offset", 0, 1_000_000);
    const limit = requireInteger(options.limit ?? 100, "limit", 1, MAX_TASK_LOG_RAW_LIMIT);
    const file = this.db
      .prepare(
        "SELECT line_count FROM task_log_file WHERE task_id = ? AND source_file = ?",
      )
      .get(taskId, sourceFile) as { line_count: number } | undefined;
    if (!file) return undefined;
    const rows = this.db
      .prepare(
        `SELECT line_no, content FROM task_log_line
         WHERE task_id = ? AND source_file = ? AND line_no > ?
         ORDER BY line_no ASC LIMIT ?`,
      )
      .all(taskId, sourceFile, offset, limit) as Array<{ line_no: number; content: string }>;
    return {
      sourceFile,
      offset,
      limit,
      totalLines: file.line_count,
      lines: rows.map((row) => ({ line: row.line_no, text: row.content })),
    };
  }

  timeline(
    taskId: string,
    options: { afterId?: number; limit?: number } = {},
  ): TaskLogEvidence[] {
    requireTaskId(taskId);
    const afterId = requireInteger(options.afterId ?? 0, "afterId", 0, Number.MAX_SAFE_INTEGER);
    const limit = requireInteger(
      options.limit ?? 100,
      "limit",
      1,
      MAX_TASK_LOG_TIMELINE_LIMIT,
    );
    const rows = this.db
      .prepare(
        `SELECT * FROM task_log_evidence
         WHERE task_id = ? AND id > ? ORDER BY id ASC LIMIT ?`,
      )
      .all(taskId, afterId, limit) as unknown as TaskLogEvidenceDbRow[];
    return rows.map(toTaskLogEvidence);
  }

  private writeFiles(taskId: string, files: TaskLogFileInput[]): void {
    if (!Array.isArray(files) || files.length > 1_000) {
      throw new RangeError("files must contain at most 1000 entries");
    }
    const seen = new Set<string>();
    const upsertFile = this.db.prepare(
      `INSERT INTO task_log_file (task_id, source_file, line_count, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(task_id, source_file) DO UPDATE SET
         line_count=excluded.line_count, updated_at=excluded.updated_at`,
    );
    const deleteLines = this.db.prepare(
      "DELETE FROM task_log_line WHERE task_id = ? AND source_file = ?",
    );
    const insertLine = this.db.prepare(
      "INSERT INTO task_log_line (task_id, source_file, line_no, content) VALUES (?, ?, ?, ?)",
    );
    for (const file of files) {
      const sourceFile = requireSourceFile(file.sourceFile);
      if (seen.has(sourceFile)) throw new RangeError(`duplicate sourceFile: ${sourceFile}`);
      seen.add(sourceFile);
      const lines = splitLogLines(file.content);
      const updatedAt = requireTimestamp(file.updatedAt, "updatedAt");
      upsertFile.run(taskId, sourceFile, lines.length, updatedAt);
      deleteLines.run(taskId, sourceFile);
      lines.forEach((line, index) => insertLine.run(taskId, sourceFile, index + 1, line));
    }
  }

  private writeEvidence(taskId: string, evidence: TaskLogEvidenceInput[]): void {
    if (!Array.isArray(evidence) || evidence.length > 10_000) {
      throw new RangeError("evidence must contain at most 10000 entries");
    }
    const seen = new Set<string>();
    const upsert = this.db.prepare(
      `INSERT INTO task_log_evidence
       (task_id, type, ref, line, source_file, ts, excerpt, error_code, exception_type)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(task_id, ref) DO UPDATE SET
         type=excluded.type, line=excluded.line, source_file=excluded.source_file,
         ts=excluded.ts, excerpt=excluded.excerpt, error_code=excluded.error_code,
         exception_type=excluded.exception_type`,
    );
    for (const item of evidence) {
      const row = validateEvidence(item);
      if (seen.has(row.ref)) throw new RangeError(`duplicate evidence ref: ${row.ref}`);
      seen.add(row.ref);
      upsert.run(
        taskId,
        row.type,
        row.ref,
        row.line,
        row.sourceFile,
        row.ts,
        row.excerpt,
        row.errorCode ?? null,
        row.exceptionType ?? null,
      );
    }
  }

  private withSavepoint(name: string, action: () => void): void {
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      action();
      this.db.exec(`RELEASE SAVEPOINT ${name}`);
    } catch (error) {
      this.db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
      this.db.exec(`RELEASE SAVEPOINT ${name}`);
      throw error;
    }
  }
}

interface CaseSummaryDbRow {
  id: string;
  summary: string;
  root_cause: string;
  solution: string;
  outcome: string;
  tags: string;
  created_at: string;
  updated_at: string;
}

function toCaseSummary(row: CaseSummaryDbRow): CaseSummary {
  const tags: unknown = JSON.parse(row.tags);
  if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")) {
    throw new TypeError("stored case tags are invalid");
  }
  return {
    id: row.id,
    summary: row.summary,
    rootCause: row.root_cause,
    solution: row.solution,
    outcome: row.outcome,
    tags,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class CaseDao {
  constructor(private readonly db: Db) {}

  upsert(input: CaseSummaryInput): void {
    const id = requireString(input.id, "id", 200);
    const summary = requireString(input.summary, "summary", 1_000);
    const rootCause = requireString(input.rootCause, "rootCause", 4_000);
    const solution = requireString(input.solution, "solution", 4_000);
    const outcome = requireString(input.outcome, "outcome", 1_000);
    if (!Array.isArray(input.tags) || input.tags.length > 20) {
      throw new RangeError("tags must contain at most 20 strings");
    }
    const tags = input.tags.map((tag, index) => requireString(tag, `tags[${index}]`, 100));
    const createdAt = requireTimestamp(input.createdAt, "createdAt");
    const updatedAt = requireTimestamp(input.updatedAt ?? input.createdAt, "updatedAt");
    this.db
      .prepare(
        `INSERT INTO case_summary
         (id, summary, root_cause, solution, outcome, tags, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           summary=excluded.summary, root_cause=excluded.root_cause,
           solution=excluded.solution, outcome=excluded.outcome, tags=excluded.tags,
           updated_at=excluded.updated_at`,
      )
      .run(id, summary, rootCause, solution, outcome, JSON.stringify(tags), createdAt, updatedAt);
  }

  search(query: string, topK = 5): CaseSummary[] {
    requireString(query, "query", 200, true);
    requireInteger(topK, "topK", 1, MAX_CASE_RESULTS);
    const trimmed = query.trim();
    const rows =
      trimmed.length === 0
        ? (this.db
            .prepare("SELECT * FROM case_summary ORDER BY created_at DESC, id ASC LIMIT ?")
            .all(topK) as unknown as CaseSummaryDbRow[])
        : (this.db
            .prepare(
              `SELECT * FROM case_summary
               WHERE summary LIKE ? ESCAPE '\\' OR root_cause LIKE ? ESCAPE '\\'
                 OR solution LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\'
               ORDER BY created_at DESC, id ASC LIMIT ?`,
            )
            .all(...Array(4).fill(`%${escapeLike(trimmed)}%`), topK) as unknown as CaseSummaryDbRow[]);
    return rows.map(toCaseSummary);
  }
}

export class ApprovalDao {
  private readonly upsertStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly consumeStmt: StatementSync;

  constructor(db: Db) {
    this.upsertStmt = db.prepare(
      `INSERT INTO approval (id, task_id, kind, status, approver_note, created_at, decided_at,
        payload_json, payload_hash, ticket_key, transition_id, expires_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
        task_id=excluded.task_id, kind=excluded.kind, status=excluded.status,
        approver_note=excluded.approver_note, decided_at=excluded.decided_at,
        payload_json=excluded.payload_json, payload_hash=excluded.payload_hash,
        ticket_key=excluded.ticket_key, transition_id=excluded.transition_id,
        expires_at=excluded.expires_at, consumed_at=excluded.consumed_at`,
    );
    this.getStmt = db.prepare("SELECT * FROM approval WHERE id = ?");
    this.consumeStmt = db.prepare(
      `UPDATE approval
       SET status = 'consumed', consumed_at = ?
       WHERE id = ? AND status = 'approved' AND task_id = ? AND kind = ?
         AND (ticket_key IS ? OR ticket_key = ?)
         AND (transition_id IS ? OR transition_id = ?)
         AND payload_hash = ? AND (expires_at IS NULL OR CAST(expires_at AS INTEGER) > ?)`,
    );
  }

  upsert(a: ApprovalRow): void {
    this.upsertStmt.run(
      a.id,
      a.task_id,
      a.kind,
      a.status,
      a.approver_note,
      a.created_at,
      a.decided_at,
      a.payload_json ?? null,
      a.payload_hash ?? null,
      a.ticket_key ?? null,
      a.transition_id ?? null,
      a.expires_at ?? null,
      a.consumed_at ?? null,
    );
  }

  get(id: string): ApprovalRow | undefined {
    return this.getStmt.get(id) as unknown as ApprovalRow | undefined;
  }

  /** 条件 UPDATE 保证同一凭证只有一个并发消费者。 */
  consume(
    id: string,
    expected: {
      taskId: string;
      kind: string;
      ticketKey?: string;
      transitionId?: string;
      payloadHash?: string;
    },
    now: number,
  ): boolean {
    const result = this.consumeStmt.run(
      new Date(now).toISOString(),
      id,
      expected.taskId,
      expected.kind,
      expected.ticketKey ?? null,
      expected.ticketKey ?? null,
      expected.transitionId ?? null,
      expected.transitionId ?? null,
      expected.payloadHash ?? null,
      now,
    ) as { changes?: number };
    return Number(result.changes ?? 0) === 1;
  }
}

export class JsonDao {
  private readonly jsonCols = new Set([
    "hypotheses",
    "file_changes",
    "checklist",
    "source_repos",
    "components",
    "labels",
    "fix_versions",
    "affects_versions",
  ]);

  constructor(
    private readonly db: Db,
    private readonly table: string,
  ) {}

  upsert(id: string, row: Record<string, unknown>): void {
    const cols = Object.keys(row).filter((k) => k !== "id");
    const values = cols.map((k) => {
      const v = row[k];
      if (v === undefined) return null;
      return this.jsonCols.has(k) && typeof v !== "string" ? encodeJson(v) : v;
    });
    const setClause = cols.map((k) => k + " = excluded." + k).join(", ");
    const colNames = ["id", ...cols].join(", ");
    const placeholders = cols.map(() => "?").join(", ");
    const stmt = this.db.prepare(
      `INSERT INTO ${this.table} (${colNames}) VALUES (?, ${placeholders})
       ON CONFLICT(id) DO UPDATE SET ${setClause}`,
    );
    stmt.run(id, ...(values as SQLInputValue[]));
  }

  get(id: string): Record<string, unknown> | undefined {
    return this.db.prepare("SELECT * FROM " + this.table + " WHERE id = ?").get(id) as unknown as
      Record<string, unknown> | undefined;
  }
}
