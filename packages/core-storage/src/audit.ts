// 审计写入器（主设计 §14.3）：只增不改（无更新/删除接口）、先脱敏再落库、按范围导出。
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as path from "node:path";
import { createLogger, redactObject } from "@jira/shared-telemetry";
import type { SQLInputValue } from "node:sqlite";
import type { AuditRow } from "./entities";
import type { Db } from "./db";
import {
  summarizeLogicalLifecycleInventory,
  type LogicalLifecycleInventory,
} from "./lifecycle-inventory";

const log = createLogger("core.storage.audit");

export type ExternalAuditActor = "cli" | "mcp" | "desktop";
const auditActor = new AsyncLocalStorage<ExternalAuditActor>();

/** Set only by a trusted host transport, never by request payload fields. */
export function runWithAuditActor<T>(actor: ExternalAuditActor, fn: () => T): T {
  return auditActor.run(actor, fn);
}

export function currentAuditActor(): ExternalAuditActor | undefined {
  return auditActor.getStore();
}

export interface AuditInput {
  actor: string;
  action: string;
  taskId?: string;
  traceId?: string;
  payload?: unknown;
  result?: unknown;
}

export interface AuditTimelinePage {
  /** Chronological durable rows. */
  rows: AuditRow[];
  /** Cursor for a following incremental read. */
  nextCursor: number;
  /** Largest task-local audit id observed in this read. */
  highWatermark: number;
}

export interface AuditLifecycleArchiveSnapshot extends LogicalLifecycleInventory {
  highWatermark: number;
}

export interface AuditLifecycleArchiveResult {
  archivedCount: number;
  archiveFile: string;
  alreadyCompleted: boolean;
}

export class AuditWriter {
  private readonly listeners = new Set<(row: AuditRow) => void>();
  private lifecycleRevision = 0;
  private lifecycleCache?: { revision: number; value: LogicalLifecycleInventory | null };
  private lifecycleScan?: { revision: number; value: Promise<LogicalLifecycleInventory | null> };

  constructor(private readonly db: Db) {}

  /**
   * Observes rows only after their insert commits. A failed listener cannot affect the durable audit
   * write or other listeners, so timeline broadcasting stays strictly downstream of persistence.
   */
  onAppended(listener: (row: AuditRow) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // 只增：对外不提供 update/delete（主设计 §14.3 只增不改）。
  append(input: AuditInput): AuditRow {
    const row = {
      ts: new Date().toISOString(),
      actor: input.actor === "human" ? (currentAuditActor() ?? input.actor) : input.actor,
      action: input.action,
      task_id: input.taskId ?? null,
      trace_id: input.traceId ?? null,
      payload: JSON.stringify(redactObject(input.payload ?? {})),
      result: JSON.stringify(redactObject(input.result ?? {})),
    };
    const result = this.db
      .prepare(
        "INSERT INTO audit_event (ts, actor, action, task_id, trace_id, payload, result) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(row.ts, row.actor, row.action, row.task_id, row.trace_id, row.payload, row.result);
    const stored: AuditRow = { id: Number(result.lastInsertRowid), ...row };
    this.invalidateLifecycleInventory();
    log.debug({ action: input.action, taskId: input.taskId }, "audit.append");
    for (const listener of this.listeners) {
      try {
        listener(stored);
      } catch (error) {
        log.warn(
          { action: input.action, taskId: input.taskId, error },
          "audit.append.listener_failed",
        );
      }
    }
    return stored;
  }

  invalidateLifecycleInventory(): void {
    this.lifecycleRevision += 1;
    this.lifecycleCache = undefined;
  }

  async lifecycleInventory(): Promise<LogicalLifecycleInventory | null> {
    const revision = this.lifecycleRevision;
    if (this.lifecycleCache?.revision === revision) return this.lifecycleCache.value;
    if (this.lifecycleScan?.revision === revision) return this.lifecycleScan.value;
    const statement = this.db.prepare(
      "SELECT * FROM audit_event WHERE id > ? ORDER BY id ASC LIMIT 512",
    );
    const scan = summarizeLogicalLifecycleInventory(
      (async function* () {
        let afterId = 0;
        while (true) {
          const rows = statement.all(afterId) as unknown as AuditRow[];
          if (rows.length === 0) return;
          for (const row of rows) {
            yield {
              identity: String(row.id),
              createdAt: row.ts,
              updatedAt: row.ts,
              canonical: JSON.stringify(row),
            };
          }
          afterId = rows.at(-1)!.id;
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

  async lifecycleArchiveSnapshot(): Promise<AuditLifecycleArchiveSnapshot | null> {
    const inventory = await this.lifecycleInventory();
    if (!inventory) return null;
    const row = this.db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM audit_event").get() as {
      id: number | bigint;
    };
    return { ...inventory, highWatermark: Number(row.id) };
  }

  archiveLifecycleInventory(input: {
    highWatermark: number;
    inventoryDigest: string;
    archiveRoot: string;
    idempotencyKey: string;
    now?: string;
  }): AuditLifecycleArchiveResult {
    if (!Number.isSafeInteger(input.highWatermark) || input.highWatermark < 1)
      throw new TypeError("audit highWatermark is invalid");
    const completedAt = new Date(input.now ?? new Date().toISOString()).toISOString();
    const existing = this.db
      .prepare(
        "SELECT archive_file, archived_count FROM audit_archive_receipt WHERE idempotency_key = ?",
      )
      .get(input.idempotencyKey) as { archive_file: string; archived_count: number } | undefined;
    if (existing)
      return {
        archiveFile: existing.archive_file,
        archivedCount: existing.archived_count,
        alreadyCompleted: true,
      };
    fs.mkdirSync(input.archiveRoot, { recursive: true, mode: 0o700 });
    const rootStat = fs.lstatSync(input.archiveRoot);
    const root = fs.realpathSync(input.archiveRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
      throw new Error("audit archive root is invalid");
    const rows = this.db
      .prepare("SELECT * FROM audit_event WHERE id <= ? ORDER BY id ASC")
      .all(input.highWatermark) as unknown as AuditRow[];
    const digest = createHash("sha256")
      .update(rows.map((row) => JSON.stringify([String(row.id), JSON.stringify(row)])).join("\n"))
      .digest("hex");
    if (digest !== input.inventoryDigest) throw new Error("audit lifecycle inventory changed");
    const archiveFile = path.join(
      root,
      `audit-${input.highWatermark}-${input.inventoryDigest}.jsonl`,
    );
    const temporary = `${archiveFile}.${process.pid}.tmp`;
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      for (const row of rows) fs.writeSync(fd, JSON.stringify(row) + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (fs.existsSync(archiveFile)) fs.rmSync(archiveFile);
    fs.renameSync(temporary, archiveFile);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.db
        .prepare("SELECT * FROM audit_event WHERE id <= ? ORDER BY id ASC")
        .all(input.highWatermark) as unknown as AuditRow[];
      const currentDigest = createHash("sha256")
        .update(
          current.map((row) => JSON.stringify([String(row.id), JSON.stringify(row)])).join("\n"),
        )
        .digest("hex");
      if (currentDigest !== input.inventoryDigest)
        throw new Error("audit lifecycle inventory changed");
      const deleted = Number(
        this.db.prepare("DELETE FROM audit_event WHERE id <= ?").run(input.highWatermark).changes,
      );
      if (deleted !== rows.length) throw new Error("audit lifecycle delete count changed");
      this.db
        .prepare(
          "INSERT INTO audit_archive_receipt (idempotency_key, inventory_digest, high_watermark, archive_file, archived_count, completed_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          input.idempotencyKey,
          input.inventoryDigest,
          input.highWatermark,
          archiveFile,
          deleted,
          completedAt,
        );
      this.db.exec("COMMIT");
      this.invalidateLifecycleInventory();
      return { archiveFile, archivedCount: deleted, alreadyCompleted: false };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  query(where: { taskId?: string; actor?: string; action?: string; limit?: number }): AuditRow[] {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (where.taskId) {
      conds.push("task_id = ?");
      params.push(where.taskId);
    }
    if (where.actor) {
      conds.push("actor = ?");
      params.push(where.actor);
    }
    if (where.action) {
      conds.push("action = ?");
      params.push(where.action);
    }
    const whereSql = conds.length > 0 ? " WHERE " + conds.join(" AND ") : "";
    params.push(where.limit ?? 500);
    return this.db
      .prepare("SELECT * FROM audit_event" + whereSql + " ORDER BY id DESC LIMIT ?")
      .all(...(params as SQLInputValue[])) as unknown as AuditRow[];
  }

  /**
   * Cursor read for task detail. The first page returns the latest `limit` records in chronological
   * order. Incremental reads use `afterId` and only return later rows, never synthetic events.
   */
  timeline(taskId: string, options: { afterId?: number; limit?: number } = {}): AuditTimelinePage {
    const limit = Math.max(1, Math.min(options.limit ?? 500, 500));
    const highWatermark = Number(
      (
        this.db
          .prepare("SELECT COALESCE(MAX(id), 0) AS max_id FROM audit_event WHERE task_id = ?")
          .get(taskId) as { max_id: number | bigint }
      ).max_id,
    );
    const rows =
      options.afterId === undefined
        ? (this.db
            .prepare(
              "SELECT * FROM (SELECT * FROM audit_event WHERE task_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC",
            )
            .all(taskId, limit) as unknown as AuditRow[])
        : (this.db
            .prepare(
              "SELECT * FROM audit_event WHERE task_id = ? AND id > ? AND id <= ? ORDER BY id ASC LIMIT ?",
            )
            .all(taskId, options.afterId, highWatermark, limit) as unknown as AuditRow[]);
    return {
      rows,
      nextCursor: rows.at(-1)?.id ?? options.afterId ?? highWatermark,
      highWatermark,
    };
  }

  export(where: { taskId?: string }): string {
    const rows = this.query({ taskId: where.taskId, limit: 100000 });
    return rows.map((r) => JSON.stringify(r)).join("\n");
  }
}
