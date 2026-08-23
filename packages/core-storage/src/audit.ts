// 审计写入器（主设计 §14.3）：只增不改（无更新/删除接口）、先脱敏再落库、按范围导出。
import { createLogger, redactObject } from "@mx/shared-telemetry";
import type { SQLInputValue } from "node:sqlite";
import type { AuditRow } from "./entities";
import type { Db } from "./db";

const log = createLogger("core.storage.audit");

export interface AuditInput {
  actor: string;
  action: string;
  taskId?: string;
  traceId?: string;
  payload?: unknown;
  result?: unknown;
}

export class AuditWriter {
  constructor(private readonly db: Db) {}

  // 只增：对外不提供 update/delete（主设计 §14.3 只增不改）。
  append(input: AuditInput): void {
    const row = {
      ts: new Date().toISOString(),
      actor: input.actor,
      action: input.action,
      task_id: input.taskId ?? null,
      trace_id: input.traceId ?? null,
      payload: JSON.stringify(redactObject(input.payload ?? {})),
      result: JSON.stringify(redactObject(input.result ?? {})),
    };
    this.db
      .prepare(
        "INSERT INTO audit_event (ts, actor, action, task_id, trace_id, payload, result) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(row.ts, row.actor, row.action, row.task_id, row.trace_id, row.payload, row.result);
    log.debug({ action: input.action, taskId: input.taskId }, "audit.append");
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

  export(where: { taskId?: string }): string {
    const rows = this.query({ taskId: where.taskId, limit: 100000 });
    return rows.map((r) => JSON.stringify(r)).join("\n");
  }
}
