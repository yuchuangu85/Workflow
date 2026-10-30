// 业务表 DAO（主设计 §5）。JSON 列以字符串存储；node:sqlite 位置参数绑定。
import { createHash } from "node:crypto";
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
import {
  summarizeLogicalLifecycleInventory,
  type LogicalLifecycleInventory,
} from "./lifecycle-inventory";
import type { CaseLibraryMetrics, FilterCondition, FilterLogic } from "@jira/shared-ipc";
import type { Db } from "./db";

export type TicketLifecycleProtection = "cleanup-eligible" | "protected";

export interface TicketLifecycleInventoryGroup {
  protection: TicketLifecycleProtection;
  itemCount: number;
  logicalBytes: number;
  oldestCreatedAt: string;
  newestUpdatedAt: string;
  generationDigest: string;
  keys: string[];
}

export interface TicketLifecycleInventory {
  cutoffAt: string;
  generationDigest: string;
  groups: TicketLifecycleInventoryGroup[];
}

export class TicketDao {
  private readonly upsertStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly listStmt: StatementSync;
  private lifecycleRevision = 0;
  private lifecycleCache?: { revision: number; value: LogicalLifecycleInventory | null };
  private lifecycleScan?: { revision: number; value: Promise<LogicalLifecycleInventory | null> };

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
    this.invalidateLifecycleInventory();
  }

  invalidateLifecycleInventory(): void {
    this.lifecycleRevision += 1;
    this.lifecycleCache = undefined;
  }

  get(key: string): TicketRow | undefined {
    return this.getStmt.get(key) as unknown as TicketRow | undefined;
  }

  list(limit = 100): TicketRow[] {
    return this.listStmt.all(limit) as unknown as TicketRow[];
  }

  async lifecycleInventory(): Promise<LogicalLifecycleInventory | null> {
    const revision = this.lifecycleRevision;
    if (this.lifecycleCache?.revision === revision) return this.lifecycleCache.value;
    if (this.lifecycleScan?.revision === revision) return this.lifecycleScan.value;
    const statement = this.db.prepare(
      "SELECT * FROM ticket WHERE key > ? ORDER BY key ASC LIMIT 512",
    );
    const scan = summarizeLogicalLifecycleInventory(
      (async function* () {
        let afterKey = "";
        while (true) {
          const rows = statement.all(afterKey) as unknown as TicketRow[];
          if (rows.length === 0) return;
          for (const row of rows) {
            yield {
              identity: row.key,
              createdAt: row.created_at ?? row.updated_at,
              updatedAt: row.updated_at,
              canonical: JSON.stringify(row),
            };
          }
          afterKey = rows.at(-1)!.key;
        }
      })(),
    );
    this.lifecycleScan = { revision, value: scan };
    try {
      const value = await scan;
      if (this.lifecycleRevision !== revision) return this.lifecycleInventory();
      this.lifecycleCache = { revision, value };
      return value;
    } finally {
      if (this.lifecycleScan?.revision === revision) this.lifecycleScan = undefined;
    }
  }

  lifecycleCleanupInventory(
    now = new Date().toISOString(),
    retentionDays = 0,
  ): TicketLifecycleInventory {
    const checkedNow = requireTimestamp(now, "now");
    requireInteger(retentionDays, "retentionDays", 0, 3650);
    const cutoffAt = new Date(Date.parse(checkedNow) - retentionDays * 86400000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT t.*, EXISTS(SELECT 1 FROM task_session ts WHERE ts.ticket_key = t.key) AS referenced FROM ticket t ORDER BY t.key ASC`,
      )
      .all() as unknown as Array<TicketRow & { referenced: number }>;
    const entries = rows.map((row) => {
      const { referenced, ...ticket } = row;
      const canonical = JSON.stringify(ticket);
      return {
        key: ticket.key,
        canonical,
        logicalBytes: Buffer.byteLength(canonical, "utf8"),
        createdAt: ticket.created_at ?? ticket.updated_at,
        updatedAt: ticket.updated_at,
        protection:
          retentionDays > 0 && referenced === 0 && ticket.updated_at < cutoffAt
            ? ("cleanup-eligible" as const)
            : ("protected" as const),
      };
    });
    const generationDigest = createHash("sha256")
      .update(
        entries
          .map((entry) => JSON.stringify([entry.protection, entry.key, entry.canonical]))
          .join("\n"),
      )
      .digest("hex");
    const groups: TicketLifecycleInventoryGroup[] = [];
    for (const protection of ["cleanup-eligible", "protected"] as const) {
      const group = entries.filter((entry) => entry.protection === protection);
      if (group.length === 0) continue;
      groups.push({
        protection,
        itemCount: group.length,
        keys: group.map((entry) => entry.key),
        logicalBytes: group.reduce((total, entry) => total + entry.logicalBytes, 0),
        oldestCreatedAt: group.reduce(
          (value, entry) => (entry.createdAt < value ? entry.createdAt : value),
          group[0]!.createdAt,
        ),
        newestUpdatedAt: group.reduce(
          (value, entry) => (entry.updatedAt > value ? entry.updatedAt : value),
          group[0]!.updatedAt,
        ),
        generationDigest: createHash("sha256")
          .update(group.map((entry) => JSON.stringify([entry.key, entry.canonical])).join("\n"))
          .digest("hex"),
      });
    }
    return { cutoffAt, generationDigest, groups };
  }

  deleteLifecycleInventory(input: {
    keys: readonly string[];
    inventoryDigest: string;
    cutoffAt: string;
    idempotencyKey: string;
    now?: string;
  }): { deletedCount: number; alreadyCompleted: boolean } {
    const completedAt = requireTimestamp(input.now ?? new Date().toISOString(), "now");
    const cutoffAt = requireTimestamp(input.cutoffAt, "cutoffAt");
    const keys = [...input.keys].sort();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const receipt = this.db
        .prepare("SELECT deleted_count FROM ticket_cleanup_receipt WHERE idempotency_key = ?")
        .get(input.idempotencyKey) as { deleted_count: number } | undefined;
      if (receipt) {
        this.db.exec("COMMIT");
        return { deletedCount: receipt.deleted_count, alreadyCompleted: true };
      }
      const rows = this.db
        .prepare(
          `SELECT t.* FROM ticket t WHERE t.updated_at < ? AND NOT EXISTS(SELECT 1 FROM task_session ts WHERE ts.ticket_key = t.key) ORDER BY t.key ASC`,
        )
        .all(cutoffAt) as unknown as TicketRow[];
      const digest = createHash("sha256")
        .update(rows.map((row) => JSON.stringify([row.key, JSON.stringify(row)])).join("\n"))
        .digest("hex");
      if (
        digest !== input.inventoryDigest ||
        JSON.stringify(rows.map((row) => row.key)) !== JSON.stringify(keys)
      )
        throw new Error("ticket lifecycle inventory changed");
      const deletion = this.db.prepare(
        "DELETE FROM ticket WHERE key = ? AND updated_at < ? AND NOT EXISTS(SELECT 1 FROM task_session ts WHERE ts.ticket_key = ticket.key)",
      );
      for (const key of keys)
        if (Number(deletion.run(key, cutoffAt).changes) !== 1)
          throw new Error(`ticket lifecycle inventory changed: ${key}`);
      this.db
        .prepare(
          "INSERT INTO ticket_cleanup_receipt (idempotency_key, inventory_digest, cutoff_at, deleted_count, completed_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(input.idempotencyKey, input.inventoryDigest, cutoffAt, keys.length, completedAt);
      this.db.exec("COMMIT");
      this.invalidateLifecycleInventory();
      return { deletedCount: keys.length, alreadyCompleted: false };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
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
  approval_json?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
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
  claimEffect(
    row: Omit<
      TaskEffectRow,
      "status" | "result_json" | "approval_json" | "created_at" | "updated_at"
    >,
  ): boolean {
    const now = new Date().toISOString();
    return (
      this.db
        .prepare(
          `INSERT INTO task_effect
      (task_id, attempt, kind, operation_key, request_json, checkpoint_json, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT(task_id, attempt, kind) DO NOTHING`,
        )
        .run(
          row.task_id,
          row.attempt,
          row.kind,
          row.operation_key,
          row.request_json,
          row.checkpoint_json,
          now,
          now,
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

  /** Bind only caller-validated proof; exact bytes and scope cannot be replaced. */
  bindEffectApproval(
    taskId: string,
    kind: string,
    attempt: number,
    requestJson: string,
    approvalJson: string,
  ): boolean {
    // The unique index also prevents reuse of an approvalRef by another effect.
    // OR IGNORE rejects that conflict without mutating either existing receipt.
    return (
      this.db
        .prepare(
          `UPDATE OR IGNORE task_effect SET approval_json = ?, updated_at = ?
       WHERE task_id = ? AND attempt = ? AND kind = ? AND status = 'pending'
         AND request_json = ? AND (approval_json IS NULL OR approval_json = ?)`,
        )
        .run(
          approvalJson,
          new Date().toISOString(),
          taskId,
          attempt,
          kind,
          requestJson,
          approvalJson,
        ).changes === 1
    );
  }

  /** Rowid keyset spans all attempts; page reads never claim or execute effects. */
  effectPage(
    taskId: string,
    cursor = 0,
    limit = 50,
  ): {
    effects: TaskEffectRow[];
    nextCursor: number;
    hasMore: boolean;
  } {
    if (!Number.isSafeInteger(cursor) || cursor < 0)
      throw new RangeError("Effect cursor must be a nonnegative safe integer");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new RangeError("Effect page limit must be an integer from 1 to 100");
    const rows = this.db
      .prepare(
        "SELECT rowid AS effect_cursor, * FROM task_effect WHERE task_id = ? AND rowid > ? ORDER BY rowid LIMIT ?",
      )
      .all(taskId, cursor, limit + 1) as unknown as Array<
      TaskEffectRow & { effect_cursor: number }
    >;
    const selected = rows.slice(0, limit);
    return {
      effects: selected.map((row) => {
        const effect = { ...row } as TaskEffectRow & { effect_cursor?: number };
        delete effect.effect_cursor;
        return effect;
      }),
      nextCursor: selected.at(-1)?.effect_cursor ?? cursor,
      hasMore: rows.length > limit,
    };
  }

  completeEffect(taskId: string, kind: string, resultJson: string, attempt = 0): void {
    this.db
      .prepare(
        "UPDATE task_effect SET status = 'completed', result_json = ?, updated_at = ? WHERE task_id = ? AND attempt = ? AND kind = ? AND status = 'pending'",
      )
      .run(resultJson, new Date().toISOString(), taskId, attempt, kind);
  }

  latestByTicket(key: string): TaskSessionRow | undefined {
    return this.byTicketStmt.get(key) as unknown as TaskSessionRow | undefined;
  }

  list(limit = 100): TaskSessionRow[] {
    return this.db
      .prepare("SELECT * FROM task_session ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as unknown as TaskSessionRow[];
  }

  lifecycleArtifactOutputs(): Array<
    Pick<TaskSessionRow, "id" | "phase" | "queue_state" | "output_json">
  > {
    return this.db
      .prepare(
        "SELECT id, phase, queue_state, output_json FROM task_session WHERE output_json LIKE '%_logArtifact%' ORDER BY id",
      )
      .all() as unknown as Array<
      Pick<TaskSessionRow, "id" | "phase" | "queue_state" | "output_json">
    >;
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
      .prepare("SELECT line_count FROM task_log_file WHERE task_id = ? AND source_file = ?")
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

  timeline(taskId: string, options: { afterId?: number; limit?: number } = {}): TaskLogEvidence[] {
    requireTaskId(taskId);
    const afterId = requireInteger(options.afterId ?? 0, "afterId", 0, Number.MAX_SAFE_INTEGER);
    const limit = requireInteger(options.limit ?? 100, "limit", 1, MAX_TASK_LOG_TIMELINE_LIMIT);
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
  evidence_signature?: string;
  category?: string;
  route_decision?: string;
  quality?: number;
  source?: string;
  status?: string;
  hit_count?: number;
  last_hit_at?: string | null;
  weight?: number;
  review_required?: number;
  embedding?: string | null;
}

function parseVector(value: string | null | undefined): number[] | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) &&
      parsed.length > 0 &&
      parsed.every((item) => typeof item === "number" && Number.isFinite(item))
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function parseObject(value: string | null | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toCaseSummary(row: CaseSummaryDbRow): CaseSummary {
  const tags: unknown = JSON.parse(row.tags);
  if (!Array.isArray(tags) || !tags.every((tag) => typeof tag === "string")) {
    throw new TypeError("stored case tags are invalid");
  }
  const source = row.source === "builtin" || row.source === "manual" ? row.source : "auto";
  const status = row.status === "excluded" || row.status === "needs_review" ? row.status : "active";
  return {
    id: row.id,
    summary: row.summary,
    rootCause: row.root_cause,
    solution: row.solution,
    outcome: row.outcome,
    tags,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    evidenceSignature: row.evidence_signature ?? "",
    category: row.category ?? "unknown",
    routeDecision: parseObject(row.route_decision),
    quality: Number.isFinite(row.quality) ? Number(row.quality) : 0,
    source,
    status,
    hitCount: Number.isSafeInteger(row.hit_count) ? Number(row.hit_count) : 0,
    lastHitAt: row.last_hit_at ?? null,
    weight: Number.isFinite(row.weight) ? Number(row.weight) : 1,
    reviewRequired: row.review_required === 1,
    embedding: parseVector(row.embedding),
  };
}

export interface CaseSearchOptions {
  topK?: number;
  threshold?: number;
  embedding?: number[];
  now?: string;
}

export interface CaseDistillationInput {
  id: string;
  evidenceSignature: string;
  category: string;
  summary: string;
  rootCause: string;
  solution: string;
  outcome: string;
  tags: string[];
  routeDecision?: Record<string, unknown>;
  embedding?: number[];
  createdAt: string;
}

export interface CaseGovernanceResult {
  downgraded: string[];
  excluded: string[];
  reviewRequired: string[];
  contradictions: string[];
}

export interface CaseCleanupInventoryItem {
  id: string;
  source: "auto" | "manual";
  status: "excluded" | "needs_review";
  updatedAt: string;
}

export interface CaseCleanupPreview {
  staleDays: number;
  cutoffAt: string;
  inventory: CaseCleanupInventoryItem[];
  inventoryDigest: string;
  eligibleCount: number;
}

export type CaseLifecycleProtection = "cleanup-eligible" | "builtin" | "active" | "other-protected";

export interface CaseLifecycleInventoryGroup {
  protection: CaseLifecycleProtection;
  itemCount: number;
  logicalBytes: number;
  oldestCreatedAt: string;
  newestUpdatedAt: string;
  generationDigest: string;
}

export interface CaseLifecycleInventory {
  generationDigest: string;
  groups: CaseLifecycleInventoryGroup[];
}

export interface CaseCleanupPlan extends CaseCleanupPreview {
  id: string;
  status: "pending" | "cancelled" | "completed";
  createdAt: string;
  cancelledAt: string | null;
  confirmedAt: string | null;
  deletedIds: string[];
  deletedCount: number;
  lastCheckedAt: string | null;
  lastObservedDigest: string | null;
}

export type CaseCleanupCancellationResult =
  | { planId: string; status: "cancelled"; cancelledAt: string }
  | { planId: string; status: "already_cancelled"; cancelledAt: string }
  | { planId: string; status: "already_completed"; confirmedAt: string; deletedIds: string[] };

export type CaseCleanupConfirmationResult =
  | {
      planId: string;
      status: "completed" | "already_completed";
      confirmedAt: string;
      deletedIds: string[];
      deletedCount: number;
      inventoryDigest: string;
    }
  | { planId: string; status: "cancelled"; cancelledAt: string }
  | {
      planId: string;
      status: "inventory_changed";
      expectedDigest: string;
      currentDigest: string;
      currentInventory: CaseCleanupInventoryItem[];
      checkedAt: string;
    };

interface CaseCleanupPlanDbRow {
  id: string;
  status: "pending" | "cancelled" | "completed";
  stale_days: number;
  cutoff_at: string;
  inventory_json: string;
  inventory_digest: string;
  created_at: string;
  cancelled_at: string | null;
  confirmed_at: string | null;
  deleted_ids_json: string;
  deleted_count: number;
  last_checked_at: string | null;
  last_observed_digest: string | null;
}

function caseCleanupDigest(inventory: readonly CaseCleanupInventoryItem[]): string {
  return createHash("sha256").update(JSON.stringify(inventory)).digest("hex");
}

function parseCaseCleanupInventory(serialized: string): CaseCleanupInventoryItem[] {
  const parsed: unknown = JSON.parse(serialized);
  if (!Array.isArray(parsed)) throw new TypeError("stored case cleanup inventory is invalid");
  return parsed.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new TypeError("stored case cleanup inventory is invalid");
    const value = item as Record<string, unknown>;
    if (
      typeof value.id !== "string" ||
      (value.source !== "auto" && value.source !== "manual") ||
      (value.status !== "excluded" && value.status !== "needs_review") ||
      typeof value.updatedAt !== "string"
    ) {
      throw new TypeError("stored case cleanup inventory is invalid");
    }
    return {
      id: value.id,
      source: value.source,
      status: value.status,
      updatedAt: value.updatedAt,
    };
  });
}

function parseCaseCleanupDeletedIds(serialized: string): string[] {
  const parsed: unknown = JSON.parse(serialized);
  if (!Array.isArray(parsed) || !parsed.every((id) => typeof id === "string"))
    throw new TypeError("stored case cleanup result is invalid");
  return parsed;
}

function toCaseCleanupPlan(row: CaseCleanupPlanDbRow): CaseCleanupPlan {
  const inventory = parseCaseCleanupInventory(row.inventory_json);
  const deletedIds = parseCaseCleanupDeletedIds(row.deleted_ids_json);
  return {
    id: row.id,
    status: row.status,
    staleDays: row.stale_days,
    cutoffAt: row.cutoff_at,
    inventory,
    inventoryDigest: row.inventory_digest,
    eligibleCount: inventory.length,
    createdAt: row.created_at,
    cancelledAt: row.cancelled_at,
    confirmedAt: row.confirmed_at,
    deletedIds,
    deletedCount: row.deleted_count,
    lastCheckedAt: row.last_checked_at,
    lastObservedDigest: row.last_observed_digest,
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
    const quality = input.quality ?? 0;
    if (!Number.isSafeInteger(quality) || quality < -100 || quality > 100)
      throw new RangeError("quality must be an integer between -100 and 100");
    const weight = input.weight ?? 1;
    if (!Number.isFinite(weight) || weight < 0 || weight > 1)
      throw new RangeError("weight must be between 0 and 1");
    const source = input.source ?? "auto";
    if (source !== "builtin" && source !== "auto" && source !== "manual")
      throw new RangeError("invalid case source");
    const status = quality < 0 ? "excluded" : (input.status ?? "active");
    if (status !== "active" && status !== "excluded" && status !== "needs_review")
      throw new RangeError("invalid case status");
    const embedding = input.embedding ?? null;
    if (
      embedding !== null &&
      (!Array.isArray(embedding) ||
        embedding.length > 2_048 ||
        !embedding.every((value) => typeof value === "number" && Number.isFinite(value)))
    ) {
      throw new RangeError("embedding must contain at most 2048 finite numbers");
    }
    this.db
      .prepare(
        `INSERT INTO case_summary
       (id, summary, root_cause, solution, outcome, tags, created_at, updated_at,
        evidence_signature, category, route_decision, quality, source, status, hit_count,
        last_hit_at, weight, review_required, embedding)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         summary=excluded.summary, root_cause=excluded.root_cause,
         solution=excluded.solution, outcome=excluded.outcome, tags=excluded.tags,
         updated_at=excluded.updated_at, evidence_signature=excluded.evidence_signature,
         category=excluded.category, route_decision=excluded.route_decision,
         quality=excluded.quality, source=excluded.source, status=excluded.status,
         weight=excluded.weight, review_required=excluded.review_required, embedding=excluded.embedding`,
      )
      .run(
        id,
        summary,
        rootCause,
        solution,
        outcome,
        JSON.stringify(tags),
        createdAt,
        updatedAt,
        input.evidenceSignature ?? "",
        input.category ?? "unknown",
        JSON.stringify(input.routeDecision ?? {}),
        quality,
        source,
        status,
        input.hitCount ?? 0,
        input.lastHitAt ?? null,
        weight,
        input.reviewRequired ? 1 : 0,
        embedding === null ? null : JSON.stringify(embedding),
      );
  }

  seed(cases: readonly CaseSummaryInput[]): number {
    let inserted = 0;
    for (const input of cases) {
      const existing = this.db.prepare("SELECT id FROM case_summary WHERE id = ?").get(input.id) as
        { id: string } | undefined;
      if (existing) continue;
      this.upsert({ ...input, source: "builtin" });
      inserted += 1;
    }
    return inserted;
  }

  distill(input: CaseDistillationInput): string {
    if (
      input.outcome !== "verified" &&
      input.outcome !== "rejected" &&
      input.outcome !== "aborted"
    ) {
      throw new RangeError("invalid distilled case outcome");
    }
    const signature = requireString(input.evidenceSignature, "evidenceSignature", 1_000);
    const normalizedRootCause = input.rootCause.trim().toLowerCase();
    const candidates = this.db
      .prepare(
        "SELECT * FROM case_summary WHERE evidence_signature = ? AND status != 'excluded' ORDER BY quality DESC, updated_at DESC",
      )
      .all(signature) as unknown as CaseSummaryDbRow[];
    const duplicate = candidates
      .map(toCaseSummary)
      .find((item) => item.rootCause.trim().toLowerCase() === normalizedRootCause);
    if (duplicate) {
      this.upsert({
        ...input,
        id: duplicate.id,
        createdAt: duplicate.createdAt,
        updatedAt: input.createdAt,
        source: "auto",
        quality: Math.max(0, duplicate.quality),
        status: "active",
        hitCount: duplicate.hitCount,
        lastHitAt: duplicate.lastHitAt,
        weight: Math.max(duplicate.weight, 0.5),
        reviewRequired: false,
      });
      return duplicate.id;
    }
    this.upsert({ ...input, source: "auto", quality: 0, status: "active" });
    return input.id;
  }

  adjustQuality(
    id: string,
    delta: number,
    now = new Date().toISOString(),
  ): CaseSummary | undefined {
    if (!Number.isSafeInteger(delta) || delta < -10 || delta > 10)
      throw new RangeError("quality delta must be an integer between -10 and 10");
    requireTimestamp(now, "now");
    this.db
      .prepare(
        "UPDATE case_summary SET quality = quality + ?, status = CASE WHEN quality + ? < 0 THEN 'excluded' ELSE status END, updated_at = ? WHERE id = ?",
      )
      .run(delta, delta, now, id);
    return this.get(id);
  }

  markExcluded(id: string, now = new Date().toISOString()): boolean {
    requireTimestamp(now, "now");
    const result = this.db
      .prepare(
        "UPDATE case_summary SET status = 'excluded', weight = 0, review_required = 1, updated_at = ? WHERE id = ?",
      )
      .run(now, id);
    return Number(result.changes) === 1;
  }

  markPolluted(id: string, now = new Date().toISOString()): boolean {
    requireTimestamp(now, "now");
    const result = this.db
      .prepare(
        "UPDATE case_summary SET quality = MIN(quality, -1), status = 'excluded', weight = 0, review_required = 1, updated_at = ? WHERE id = ?",
      )
      .run(now, id);
    return Number(result.changes) === 1;
  }

  markSourceChanged(id: string, now = new Date().toISOString()): boolean {
    requireTimestamp(now, "now");
    const result = this.db
      .prepare(
        "UPDATE case_summary SET weight = weight * 0.5, status = 'needs_review', review_required = 1, updated_at = ? WHERE id = ? AND status != 'excluded'",
      )
      .run(now, id);
    return Number(result.changes) === 1;
  }

  recordHit(id: string, now = new Date().toISOString()): void {
    requireTimestamp(now, "now");
    this.db
      .prepare(
        "UPDATE case_summary SET hit_count = hit_count + 1, last_hit_at = ?, updated_at = ? WHERE id = ? AND status = 'active'",
      )
      .run(now, now, id);
  }

  /**
   * Returns aggregate-only case-library operations metrics. The recent-hit window is inclusive:
   * a case is recent when its last_hit_at is greater than or equal to the generated cutoff.
   */
  metrics(now = new Date().toISOString(), recentHitWindowDays = 30): CaseLibraryMetrics {
    const generatedAt = requireTimestamp(now, "now");
    requireInteger(recentHitWindowDays, "recentHitWindowDays", 1, 3650);
    const recentHitSince = new Date(
      Date.parse(generatedAt) - recentHitWindowDays * 24 * 60 * 60 * 1000,
    ).toISOString();
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_count,
           SUM(CASE WHEN source = 'builtin' THEN 1 ELSE 0 END) AS builtin_count,
           SUM(CASE WHEN source != 'builtin' THEN 1 ELSE 0 END) AS non_builtin_count,
           SUM(CASE WHEN source = 'auto' THEN 1 ELSE 0 END) AS source_auto_count,
           SUM(CASE WHEN source = 'manual' THEN 1 ELSE 0 END) AS source_manual_count,
           SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS status_active_count,
           SUM(CASE WHEN status = 'needs_review' THEN 1 ELSE 0 END) AS status_needs_review_count,
           SUM(CASE WHEN status = 'excluded' THEN 1 ELSE 0 END) AS status_excluded_count,
           SUM(CASE WHEN outcome = 'verified' THEN 1 ELSE 0 END) AS outcome_verified_count,
           SUM(CASE WHEN outcome = 'rejected' THEN 1 ELSE 0 END) AS outcome_rejected_count,
           SUM(CASE WHEN outcome = 'aborted' THEN 1 ELSE 0 END) AS outcome_aborted_count,
           SUM(CASE WHEN outcome NOT IN ('verified', 'rejected', 'aborted') THEN 1 ELSE 0 END) AS outcome_other_count,
           SUM(CASE WHEN quality < 0 THEN 1 ELSE 0 END) AS quality_negative_count,
           SUM(CASE WHEN quality = 0 THEN 1 ELSE 0 END) AS quality_neutral_count,
           SUM(CASE WHEN quality > 0 THEN 1 ELSE 0 END) AS quality_positive_count,
           SUM(CASE WHEN review_required = 1 THEN 1 ELSE 0 END) AS review_required_count,
           COALESCE(SUM(hit_count), 0) AS total_hit_count,
           SUM(CASE WHEN last_hit_at >= ? AND last_hit_at <= ? THEN 1 ELSE 0 END) AS recently_hit_count,
           MIN(created_at) AS oldest_created_at,
           MAX(created_at) AS newest_created_at,
           MIN(updated_at) AS oldest_updated_at,
           MAX(updated_at) AS newest_updated_at,
           MIN(last_hit_at) AS oldest_hit_at,
           MAX(last_hit_at) AS newest_hit_at
         FROM case_summary`,
      )
      .get(recentHitSince, generatedAt) as Record<string, number | string | null>;
    const count = (key: string): number => Number(row[key] ?? 0);
    const timestamp = (key: string): string | null => {
      const value = row[key];
      return typeof value === "string" ? value : null;
    };
    return {
      generatedAt,
      recentHitWindowDays,
      recentHitSince,
      totalCount: count("total_count"),
      builtinCount: count("builtin_count"),
      nonBuiltinCount: count("non_builtin_count"),
      bySource: {
        builtin: count("builtin_count"),
        auto: count("source_auto_count"),
        manual: count("source_manual_count"),
      },
      byStatus: {
        active: count("status_active_count"),
        needsReview: count("status_needs_review_count"),
        excluded: count("status_excluded_count"),
      },
      byOutcome: {
        verified: count("outcome_verified_count"),
        rejected: count("outcome_rejected_count"),
        aborted: count("outcome_aborted_count"),
        other: count("outcome_other_count"),
      },
      quality: {
        negative: count("quality_negative_count"),
        neutral: count("quality_neutral_count"),
        positive: count("quality_positive_count"),
      },
      reviewRequiredCount: count("review_required_count"),
      totalHitCount: count("total_hit_count"),
      recentlyHitCount: count("recently_hit_count"),
      timestamps: {
        oldestCreatedAt: timestamp("oldest_created_at"),
        newestCreatedAt: timestamp("newest_created_at"),
        oldestUpdatedAt: timestamp("oldest_updated_at"),
        newestUpdatedAt: timestamp("newest_updated_at"),
        oldestHitAt: timestamp("oldest_hit_at"),
        newestHitAt: timestamp("newest_hit_at"),
      },
    };
  }

  get(id: string): CaseSummary | undefined {
    const row = this.db.prepare("SELECT * FROM case_summary WHERE id = ?").get(id) as
      CaseSummaryDbRow | undefined;
    return row ? toCaseSummary(row) : undefined;
  }

  search(query: string, topK = 5): CaseSummary[] {
    return this.searchRanked(query, { topK });
  }

  searchRanked(query: string, options: CaseSearchOptions = {}): CaseSummary[] {
    requireString(query, "query", 200, true);
    const topK = options.topK ?? 5;
    requireInteger(topK, "topK", 1, MAX_CASE_RESULTS);
    const threshold = options.threshold ?? 0;
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1)
      throw new RangeError("threshold must be between 0 and 1");
    const rows = this.db
      .prepare(
        "SELECT * FROM case_summary WHERE status != 'excluded' ORDER BY created_at DESC, id ASC",
      )
      .all() as unknown as CaseSummaryDbRow[];
    const trimmed = query.trim().toLowerCase();
    const queryTerms = new Set(trimmed.split(/[^\p{L}\p{N}]+/u).filter(Boolean));
    const queryVector = options.embedding;
    const cosine = (left: number[], right: number[]): number => {
      if (left.length !== right.length || left.length === 0) return 0;
      let dot = 0,
        a = 0,
        b = 0;
      for (let i = 0; i < left.length; i += 1) {
        dot += left[i] * right[i];
        a += left[i] ** 2;
        b += right[i] ** 2;
      }
      return a === 0 || b === 0 ? 0 : Math.max(0, Math.min(1, dot / Math.sqrt(a * b)));
    };
    return rows
      .map((row, index) => {
        const item = toCaseSummary(row);
        const haystack = [item.summary, item.rootCause, item.solution, ...item.tags]
          .join(" ")
          .toLowerCase();
        const terms = new Set(haystack.split(/[^\p{L}\p{N}]+/u).filter(Boolean));
        const lexical =
          queryTerms.size === 0
            ? 1
            : [...queryTerms].filter((term) => terms.has(term)).length / queryTerms.size;
        const semantic =
          queryVector && item.embedding ? cosine(queryVector, item.embedding) : lexical;
        return { item, score: Math.max(semantic, lexical) * item.weight, index };
      })
      .filter((entry) => entry.score >= threshold && (queryTerms.size === 0 || entry.score > 0))
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, topK)
      .map((entry) => entry.item);
  }

  govern(now = new Date().toISOString(), staleDays = 180): CaseGovernanceResult {
    requireTimestamp(now, "now");
    if (!Number.isSafeInteger(staleDays) || staleDays < 1 || staleDays > 3650)
      throw new RangeError("staleDays out of range");
    const cutoff = Date.parse(now) - staleDays * 24 * 60 * 60 * 1000;
    const rows = this.db
      .prepare("SELECT * FROM case_summary WHERE status != 'excluded'")
      .all() as unknown as CaseSummaryDbRow[];
    const result: CaseGovernanceResult = {
      downgraded: [],
      excluded: [],
      reviewRequired: [],
      contradictions: [],
    };
    const active = rows.map(toCaseSummary);
    for (const item of active) {
      if (item.quality < 0) {
        this.markExcluded(item.id, now);
        result.excluded.push(item.id);
        continue;
      }
      const stale = item.lastHitAt
        ? Date.parse(item.lastHitAt) < cutoff
        : Date.parse(item.createdAt) < cutoff;
      if (stale && item.status === "active" && item.weight > 0) {
        this.markSourceChanged(item.id, now);
        result.downgraded.push(item.id);
        result.reviewRequired.push(item.id);
      }
    }

    const bySignature = new Map<string, CaseSummary[]>();
    for (const item of active) {
      if (!item.evidenceSignature || result.excluded.includes(item.id)) continue;
      const group = bySignature.get(item.evidenceSignature) ?? [];
      group.push(item);
      bySignature.set(item.evidenceSignature, group);
    }
    for (const group of bySignature.values()) {
      const rootCauses = new Set(group.map((item) => item.rootCause.trim().toLowerCase()));
      if (group.length < 2 || rootCauses.size < 2) continue;
      for (const item of group) {
        this.db
          .prepare(
            "UPDATE case_summary SET weight = CASE WHEN status = 'active' THEN weight * 0.5 ELSE weight END, status = 'needs_review', review_required = 1, updated_at = ? WHERE id = ? AND status != 'excluded'",
          )
          .run(now, item.id);
        if (!result.downgraded.includes(item.id)) result.downgraded.push(item.id);
        if (!result.reviewRequired.includes(item.id)) result.reviewRequired.push(item.id);
        result.contradictions.push(item.id);
      }
    }
    return result;
  }

  previewCleanup(now = new Date().toISOString(), staleDays = 180): CaseCleanupPreview {
    const checkedNow = requireTimestamp(now, "now");
    requireInteger(staleDays, "staleDays", 1, 3650);
    const cutoffAt = new Date(
      Date.parse(checkedNow) - staleDays * 24 * 60 * 60 * 1000,
    ).toISOString();
    return this.cleanupPreviewAtCutoff(cutoffAt, staleDays);
  }

  /**
   * Returns an aggregate lifecycle snapshot without exposing case IDs or case content. Logical
   * bytes are the UTF-8 size of the canonical CaseSummary JSON, not SQLite file or reclaimable
   * disk bytes. Cleanup eligibility is delegated to the same exact preview used by case.cleanup.
   */
  lifecycleInventory(now = new Date().toISOString(), staleDays = 180): CaseLifecycleInventory {
    const checkedNow = requireTimestamp(now, "now");
    requireInteger(staleDays, "staleDays", 1, 3650);
    const eligible = new Set(
      this.previewCleanup(checkedNow, staleDays).inventory.map((item) => item.id),
    );
    const rows = this.db
      .prepare("SELECT * FROM case_summary ORDER BY id ASC")
      .all() as unknown as CaseSummaryDbRow[];
    const entries = rows.map((row) => {
      const item = toCaseSummary(row);
      const protection: CaseLifecycleProtection =
        item.source === "builtin"
          ? "builtin"
          : item.status === "active"
            ? "active"
            : eligible.has(item.id)
              ? "cleanup-eligible"
              : "other-protected";
      const canonical = JSON.stringify(item);
      return {
        id: item.id,
        protection,
        logicalBytes: Buffer.byteLength(canonical, "utf8"),
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        canonical,
      };
    });
    const generationDigest = createHash("sha256")
      .update(
        entries.map((entry) => `${entry.protection}\0${entry.id}\0${entry.canonical}`).join("\n"),
      )
      .digest("hex");
    const groups: CaseLifecycleInventoryGroup[] = [];
    for (const protection of [
      "cleanup-eligible",
      "builtin",
      "active",
      "other-protected",
    ] as const) {
      const group = entries.filter((entry) => entry.protection === protection);
      if (group.length === 0) continue;
      groups.push({
        protection,
        itemCount: group.length,
        logicalBytes: group.reduce((total, entry) => total + entry.logicalBytes, 0),
        oldestCreatedAt: group.reduce(
          (oldest, entry) => (entry.createdAt < oldest ? entry.createdAt : oldest),
          group[0]!.createdAt,
        ),
        newestUpdatedAt: group.reduce(
          (newest, entry) => (entry.updatedAt > newest ? entry.updatedAt : newest),
          group[0]!.updatedAt,
        ),
        generationDigest: createHash("sha256")
          .update(group.map((entry) => `${entry.id}\0${entry.canonical}`).join("\n"))
          .digest("hex"),
      });
    }
    return { generationDigest, groups };
  }

  createCleanupPlan(input: { id: string; now?: string; staleDays?: number }): CaseCleanupPlan {
    const id = requireString(input.id, "id", 200);
    const createdAt = requireTimestamp(input.now ?? new Date().toISOString(), "now");
    const preview = this.previewCleanup(createdAt, input.staleDays ?? 180);
    this.db
      .prepare(
        `INSERT INTO case_cleanup_plan
         (id, stale_days, cutoff_at, inventory_json, inventory_digest, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        preview.staleDays,
        preview.cutoffAt,
        JSON.stringify(preview.inventory),
        preview.inventoryDigest,
        createdAt,
      );
    return this.getCleanupPlan(id)!;
  }

  getCleanupPlan(id: string): CaseCleanupPlan | undefined {
    const planId = requireString(id, "id", 200);
    const row = this.db.prepare("SELECT * FROM case_cleanup_plan WHERE id = ?").get(planId) as
      CaseCleanupPlanDbRow | undefined;
    return row ? toCaseCleanupPlan(row) : undefined;
  }

  getPendingCleanupPlan(): CaseCleanupPlan | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM case_cleanup_plan WHERE status = 'pending' ORDER BY created_at DESC, id DESC LIMIT 1",
      )
      .get() as CaseCleanupPlanDbRow | undefined;
    return row ? toCaseCleanupPlan(row) : undefined;
  }

  cancelCleanupPlan(id: string, now = new Date().toISOString()): CaseCleanupCancellationResult {
    const planId = requireString(id, "id", 200);
    const cancelledAt = requireTimestamp(now, "now");
    const plan = this.requireCleanupPlan(planId);
    if (plan.status === "completed") {
      return {
        planId,
        status: "already_completed",
        confirmedAt: plan.confirmedAt!,
        deletedIds: plan.deletedIds,
      };
    }
    if (plan.status === "cancelled") {
      return { planId, status: "already_cancelled", cancelledAt: plan.cancelledAt! };
    }
    this.db
      .prepare(
        "UPDATE case_cleanup_plan SET status = 'cancelled', cancelled_at = ? WHERE id = ? AND status = 'pending'",
      )
      .run(cancelledAt, planId);
    return { planId, status: "cancelled", cancelledAt };
  }

  confirmCleanupPlan(id: string, now = new Date().toISOString()): CaseCleanupConfirmationResult {
    const planId = requireString(id, "id", 200);
    const checkedAt = requireTimestamp(now, "now");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const plan = this.requireCleanupPlan(planId);
      if (plan.status === "completed") {
        this.db.exec("COMMIT");
        return {
          planId,
          status: "already_completed",
          confirmedAt: plan.confirmedAt!,
          deletedIds: plan.deletedIds,
          deletedCount: plan.deletedCount,
          inventoryDigest: plan.inventoryDigest,
        };
      }
      if (plan.status === "cancelled") {
        this.db.exec("COMMIT");
        return { planId, status: "cancelled", cancelledAt: plan.cancelledAt! };
      }

      const current = this.cleanupPreviewAtCutoff(plan.cutoffAt, plan.staleDays);
      this.db
        .prepare(
          "UPDATE case_cleanup_plan SET last_checked_at = ?, last_observed_digest = ? WHERE id = ?",
        )
        .run(checkedAt, current.inventoryDigest, planId);
      if (current.inventoryDigest !== plan.inventoryDigest) {
        this.db.exec("COMMIT");
        return {
          planId,
          status: "inventory_changed",
          expectedDigest: plan.inventoryDigest,
          currentDigest: current.inventoryDigest,
          currentInventory: current.inventory,
          checkedAt,
        };
      }

      const deleteCase = this.db.prepare(
        "DELETE FROM case_summary WHERE id = ? AND source != 'builtin' AND status IN ('needs_review', 'excluded') AND updated_at < ?",
      );
      const deletedIds: string[] = [];
      for (const item of plan.inventory) {
        const result = deleteCase.run(item.id, plan.cutoffAt);
        if (Number(result.changes) !== 1)
          throw new Error(`case cleanup inventory changed: ${item.id}`);
        deletedIds.push(item.id);
      }
      this.db
        .prepare(
          `UPDATE case_cleanup_plan
           SET status = 'completed', confirmed_at = ?, deleted_ids_json = ?, deleted_count = ?,
               last_checked_at = ?, last_observed_digest = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .run(
          checkedAt,
          JSON.stringify(deletedIds),
          deletedIds.length,
          checkedAt,
          current.inventoryDigest,
          planId,
        );
      this.db.exec("COMMIT");
      return {
        planId,
        status: "completed",
        confirmedAt: checkedAt,
        deletedIds,
        deletedCount: deletedIds.length,
        inventoryDigest: plan.inventoryDigest,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private cleanupPreviewAtCutoff(cutoffAt: string, staleDays: number): CaseCleanupPreview {
    const inventory = this.db
      .prepare(
        `SELECT id, source, status, updated_at
         FROM case_summary
         WHERE source != 'builtin'
           AND status IN ('needs_review', 'excluded')
           AND updated_at < ?
         ORDER BY id ASC`,
      )
      .all(cutoffAt) as Array<{
      id: string;
      source: "auto" | "manual";
      status: "excluded" | "needs_review";
      updated_at: string;
    }>;
    const exactInventory = inventory.map((row) => ({
      id: row.id,
      source: row.source,
      status: row.status,
      updatedAt: row.updated_at,
    }));
    return {
      staleDays,
      cutoffAt,
      inventory: exactInventory,
      inventoryDigest: caseCleanupDigest(exactInventory),
      eligibleCount: exactInventory.length,
    };
  }

  private requireCleanupPlan(id: string): CaseCleanupPlan {
    const plan = this.getCleanupPlan(id);
    if (!plan) throw new Error(`case cleanup plan not found: ${id}`);
    return plan;
  }

  exportJson(): string {
    const rows = this.db
      .prepare("SELECT * FROM case_summary ORDER BY id ASC")
      .all() as unknown as CaseSummaryDbRow[];
    return JSON.stringify(rows.map(toCaseSummary));
  }

  importJson(serialized: string, now = new Date().toISOString()): number {
    requireTimestamp(now, "now");
    const parsed: unknown = JSON.parse(serialized);
    if (!Array.isArray(parsed) || parsed.length > 10_000)
      throw new RangeError("invalid case backup");
    let count = 0;
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item))
        throw new TypeError("invalid case backup entry");
      const value = item as CaseSummary;
      this.upsert({ ...value, updatedAt: now });
      count += 1;
    }
    return count;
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
