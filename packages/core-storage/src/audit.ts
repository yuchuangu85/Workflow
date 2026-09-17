// 审计写入器（主设计 §14.3）：只增不改（无更新/删除接口）、先脱敏再落库、按范围导出。
import { createLogger, redactObject } from "@jira/shared-telemetry";
import type { SQLInputValue } from "node:sqlite";
import type { AuditRow } from "./entities";
import type { Db } from "./db";
import {
  summarizeLogicalLifecycleInventory,
  type LogicalLifecycleInventory,
} from "./lifecycle-inventory";

const log = createLogger("core.storage.audit");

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
      actor: input.actor,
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
