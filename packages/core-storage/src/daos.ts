// 业务表 DAO（主设计 §5）。JSON 列以字符串存储；node:sqlite 位置参数绑定。
import type { SQLInputValue, StatementSync } from "node:sqlite";
import { encodeJson } from "./entities";
import type {
  ApprovalRow,
  FilterPresetRow,
  PullStateRow,
  TaskSessionRow,
  TicketRow,
} from "./entities";
import { compileFilterSql } from "./filter";
import type { FilterCondition, FilterLogic } from "@mx/shared-ipc";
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

export class TaskDao {
  private readonly upsertStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly byTicketStmt: StatementSync;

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

  latestByTicket(key: string): TaskSessionRow | undefined {
    return this.byTicketStmt.get(key) as unknown as TaskSessionRow | undefined;
  }

  list(limit = 100): TaskSessionRow[] {
    return this.db
      .prepare("SELECT * FROM task_session ORDER BY updated_at DESC LIMIT ?")
      .all(limit) as unknown as TaskSessionRow[];
  }
}

export class ApprovalDao {
  private readonly upsertStmt: StatementSync;
  private readonly getStmt: StatementSync;

  constructor(db: Db) {
    this.upsertStmt = db.prepare(
      `INSERT INTO approval (id, task_id, kind, status, approver_note, created_at, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
        status=excluded.status, approver_note=excluded.approver_note, decided_at=excluded.decided_at`,
    );
    this.getStmt = db.prepare("SELECT * FROM approval WHERE id = ?");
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
    );
  }

  get(id: string): ApprovalRow | undefined {
    return this.getStmt.get(id) as unknown as ApprovalRow | undefined;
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
