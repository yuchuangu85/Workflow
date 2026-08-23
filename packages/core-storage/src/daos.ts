// 业务表 DAO（主设计 §5）。JSON 列以字符串存储；node:sqlite 位置参数绑定。
import type { SQLInputValue, StatementSync } from "node:sqlite";
import { encodeJson } from "./entities";
import type { ApprovalRow, TaskSessionRow, TicketRow } from "./entities";
import type { Db } from "./db";

export class TicketDao {
  private readonly upsertStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly listStmt: StatementSync;

  constructor(db: Db) {
    this.upsertStmt = db.prepare(
      `INSERT INTO ticket (key, title, type, status, priority, assignee, reporter, project,
        components, labels, fix_versions, affects_versions, description_md, environment, url, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
        title=excluded.title, type=excluded.type, status=excluded.status, priority=excluded.priority,
        assignee=excluded.assignee, reporter=excluded.reporter, project=excluded.project,
        components=excluded.components, labels=excluded.labels, fix_versions=excluded.fix_versions,
        affects_versions=excluded.affects_versions, description_md=excluded.description_md,
        environment=excluded.environment, url=excluded.url, updated_at=excluded.updated_at`,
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
      t.updated_at,
    );
  }

  get(key: string): TicketRow | undefined {
    return this.getStmt.get(key) as unknown as TicketRow | undefined;
  }

  list(limit = 100): TicketRow[] {
    return this.listStmt.all(limit) as unknown as TicketRow[];
  }
}

export class TaskDao {
  private readonly upsertStmt: StatementSync;
  private readonly getStmt: StatementSync;
  private readonly byTicketStmt: StatementSync;

  constructor(db: Db) {
    this.upsertStmt = db.prepare(
      `INSERT INTO task_session (id, ticket_key, phase, queue_state, workspace, source_repos, branch, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
        phase=excluded.phase, queue_state=excluded.queue_state, workspace=excluded.workspace,
        source_repos=excluded.source_repos, branch=excluded.branch, updated_at=excluded.updated_at`,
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
