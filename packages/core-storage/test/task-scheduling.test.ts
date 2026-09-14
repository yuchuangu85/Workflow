import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { TaskDao, TicketDao } from "../src/daos";
import { openDatabase, schemaVersion } from "../src/db";
import type { TaskSessionRow } from "../src/entities";
import { MIGRATIONS } from "../src/migrations";

function temporaryDatabase(name: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `mx-${name}-`));
  return path.join(directory, "tasks.db");
}

function createTaskDao(db: ReturnType<typeof openDatabase>): TaskDao {
  new TicketDao(db).upsert({
    key: "MX-SCHEDULER",
    title: "Scheduler fixture",
    type: "Task",
    status: "Open",
    priority: null,
    assignee: null,
    reporter: null,
    project: "MX",
    components: "[]",
    labels: "[]",
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: null,
    environment: null,
    url: null,
    created_at: "2026-09-14T00:00:00.000Z",
    updated_at: "2026-09-14T00:00:00.000Z",
  });
  return new TaskDao(db);
}

function task(id: string, overrides: Partial<TaskSessionRow> = {}): TaskSessionRow {
  return {
    id,
    ticket_key: "MX-SCHEDULER",
    phase: "QUERYING",
    queue_state: "QUEUED",
    workspace: null,
    source_repos: "[]",
    branch: null,
    created_at: "2026-09-14T00:00:00.000Z",
    updated_at: "2026-09-14T00:00:00.000Z",
    ...overrides,
  };
}

describe("durable task scheduling storage", () => {
  it("migrates every prior schema version to the latest schema", () => {
    for (let version = 0; version < MIGRATIONS.length; version += 1) {
      const file = temporaryDatabase(`queue-v${version}`);
      const legacy = new DatabaseSync(file);
      for (let index = 0; index < version; index += 1) legacy.exec(MIGRATIONS[index]);
      legacy.exec(`PRAGMA user_version = ${version}`);
      legacy.close();

      const db = openDatabase(file);
      const columns = db.prepare("PRAGMA table_info(task_session)").all() as Array<{
        name: string;
      }>;
      expect(columns.map(({ name }) => name)).toEqual(
        expect.arrayContaining(["queue_order", "queued_at", "waiting_resource"]),
      );
      expect(db.prepare("SELECT paused FROM task_queue_control WHERE singleton = 1").get()).toEqual(
        { paused: 0 },
      );
      expect(schemaVersion(db)).toBe(MIGRATIONS.length);
      db.close();
    }
  });

  it("stores queue metadata separately and ordinary upserts preserve it", () => {
    const db = openDatabase(temporaryDatabase("queue-metadata"));
    const tasks = createTaskDao(db);
    tasks.upsert(task("metadata"));

    expect(tasks.queueMetadata("metadata")).toEqual({
      order: null,
      queuedAt: null,
      waitingResource: null,
    });
    expect(tasks.nextQueueOrder()).toBe(1);

    tasks.setQueueMetadata("metadata", {
      order: 4,
      queuedAt: "2026-09-14T01:00:00.000Z",
      waitingResource: "workspace:main",
    });
    tasks.upsert(
      task("metadata", {
        phase: "ANALYZING",
        updated_at: "2026-09-14T09:00:00.000Z",
      }),
    );

    expect(tasks.queueMetadata("metadata")).toEqual({
      order: 4,
      queuedAt: "2026-09-14T01:00:00.000Z",
      waitingResource: "workspace:main",
    });
    expect(tasks.nextQueueOrder()).toBe(5);

    tasks.setQueueMetadata("metadata", {
      order: null,
      queuedAt: null,
      waitingResource: null,
    });
    expect(tasks.queueMetadata("metadata")).toEqual({
      order: null,
      queuedAt: null,
      waitingResource: null,
    });
    expect(tasks.queueMetadata("missing")).toBeUndefined();
    db.close();
  });

  it("returns every non-DONE task in durable FIFO order without a 200-row cap", () => {
    const db = openDatabase(temporaryDatabase("recoverable"));
    const tasks = createTaskDao(db);

    for (let index = 0; index < 205; index += 1) {
      const id = `task-${String(index).padStart(3, "0")}`;
      tasks.upsert(
        task(id, {
          phase: index === 202 ? "FAILED" : "QUERYING",
          queue_state: index === 203 ? "ABORTED" : index === 204 ? "PAUSED_BY_USER" : "QUEUED",
          created_at: `2026-09-14T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
          updated_at: `2026-09-14T10:${String(59 - (index % 60)).padStart(2, "0")}:00.000Z`,
        }),
      );
    }
    tasks.upsert(task("done", { phase: "DONE", updated_at: "2099-01-01T00:00:00.000Z" }));
    tasks.setQueueMetadata("task-204", {
      order: 1,
      queuedAt: "2026-09-14T11:00:00.000Z",
      waitingResource: null,
    });
    tasks.setQueueMetadata("task-100", {
      order: 2,
      queuedAt: "2026-09-14T11:01:00.000Z",
      waitingResource: "repo:main",
    });

    const recoverable = tasks.listRecoverable();
    expect(recoverable).toHaveLength(205);
    expect(recoverable.slice(0, 4).map(({ id }) => id)).toEqual([
      "task-204",
      "task-100",
      "task-000",
      "task-001",
    ]);
    expect(recoverable.some(({ phase }) => phase === "FAILED")).toBe(true);
    expect(recoverable.some(({ queue_state }) => queue_state === "ABORTED")).toBe(true);
    expect(recoverable.some(({ queue_state }) => queue_state === "PAUSED_BY_USER")).toBe(true);
    expect(recoverable.some(({ id }) => id === "done")).toBe(false);
    db.close();
  });

  it("reorders atomically and persists queue order and pause state across reopen", () => {
    const file = temporaryDatabase("queue-reopen");
    const db = openDatabase(file);
    const tasks = createTaskDao(db);
    for (const id of ["a", "b", "c"]) tasks.upsert(task(id));
    tasks.reorderQueue(["c", "a", "b"]);
    tasks.setQueuePaused(true);

    expect(["a", "b", "c"].map((id) => tasks.queueMetadata(id)?.order)).toEqual([2, 3, 1]);
    expect(tasks.getQueuePaused()).toBe(true);
    db.close();

    const reopened = openDatabase(file);
    const restored = new TaskDao(reopened);
    expect(restored.listRecoverable().map(({ id }) => id)).toEqual(["c", "a", "b"]);
    expect(restored.getQueuePaused()).toBe(true);
    restored.setQueuePaused(false);
    expect(restored.getQueuePaused()).toBe(false);
    reopened.close();
  });

  it("rolls back the complete reorder when any assignment fails", () => {
    const db = openDatabase(temporaryDatabase("queue-atomic"));
    const tasks = createTaskDao(db);
    for (const id of ["a", "b", "c"]) tasks.upsert(task(id));
    tasks.reorderQueue(["a", "b", "c"]);
    db.exec(`CREATE TRIGGER reject_b_queue_order
      BEFORE UPDATE OF queue_order ON task_session
      WHEN NEW.id = 'b' AND NEW.queue_order = 1
      BEGIN SELECT RAISE(ABORT, 'reject b'); END`);

    expect(() => tasks.reorderQueue(["b", "c", "a"])).toThrow("reject b");
    expect(["a", "b", "c"].map((id) => tasks.queueMetadata(id)?.order)).toEqual([1, 2, 3]);
    db.close();
  });
});
