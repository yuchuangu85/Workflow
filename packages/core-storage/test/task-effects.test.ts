import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskDao, TicketDao } from "../src/daos";
import { openDatabase, schemaVersion } from "../src/db";
import { MIGRATIONS } from "../src/migrations";

const resources: Array<{ db: DatabaseSync; directory?: string }> = [];
afterEach(() => {
  vi.useRealTimers();
  const current = resources.splice(0);
  for (const { db } of current) db.close();
  for (const { directory } of current)
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
});
function fixture(version?: number) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "task-effect-storage-"));
  const file = path.join(directory, "effects.db");
  if (version !== undefined) {
    const legacy = new DatabaseSync(file);
    for (const migration of MIGRATIONS.slice(0, version)) legacy.exec(migration);
    legacy.exec(`PRAGMA user_version = ${version}`);
    legacy.close();
  }
  const db = version === undefined ? openDatabase(file) : new DatabaseSync(file);
  resources.push({ db, directory });
  const tasks = new TaskDao(db);
  new TicketDao(db).upsert({
    key: "EFFECT-1",
    title: "Effect fixture",
    type: null,
    status: "Open",
    priority: null,
    assignee: null,
    reporter: null,
    project: null,
    components: "[]",
    labels: "[]",
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: null,
    environment: null,
    url: null,
    created_at: null,
    updated_at: "2026-10-30T00:00:00.000Z",
  });
  for (const id of ["owned", "other"])
    tasks.upsert({
      id,
      ticket_key: "EFFECT-1",
      phase: "QUERYING",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      created_at: "2026-10-30T00:00:00.000Z",
      updated_at: "2026-10-30T00:00:00.000Z",
    });
  return { db, tasks, file };
}
function claim(attempt = 0, kind = "jira.comment", taskId = "owned") {
  return {
    task_id: taskId,
    attempt,
    kind,
    operation_key: `${taskId}:${attempt}:${kind}`,
    request_json: JSON.stringify({ text: "approved literal request" }),
    checkpoint_json: "{}",
  };
}

describe("durable task effect approval receipts", () => {
  it("upgrades v12 additively without authorizing or resending pending/completed legacy effects", () => {
    const legacy = fixture(12);
    const insert = legacy.db.prepare(`INSERT INTO task_effect
      (task_id, attempt, kind, operation_key, request_json, checkpoint_json, status, result_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const [kind, status, result] of [
      ["pending", "pending", null],
      ["completed", "completed", '{"remote":"ack"}'],
    ] as const) {
      const row = claim(0, kind);
      insert.run(
        row.task_id,
        row.attempt,
        row.kind,
        row.operation_key,
        row.request_json,
        row.checkpoint_json,
        status,
        result,
      );
    }
    const upgraded = openDatabase(legacy.file);
    resources.push({ db: upgraded });
    expect(schemaVersion(upgraded)).toBe(13);
    const columns = upgraded.prepare("PRAGMA table_info(task_effect)").all() as Array<{
      name: string;
      notnull: number;
      dflt_value: string | null;
    }>;
    for (const name of ["approval_json", "created_at", "updated_at"])
      expect(columns.find((column) => column.name === name)).toMatchObject({
        notnull: 0,
        dflt_value: null,
      });
    const tasks = new TaskDao(upgraded);
    for (const kind of ["pending", "completed"]) {
      expect(tasks.effect("owned", kind)).toMatchObject({
        status: kind,
        approval_json: null,
        created_at: null,
        updated_at: null,
        result_json: kind === "completed" ? '{"remote":"ack"}' : null,
      });
      expect(tasks.claimEffect(claim(0, kind))).toBe(false);
    }
    expect(tasks.effectPage("owned").effects).toHaveLength(2);
  });

  it("stamps new claims/completions without changing the old call shape or overwriting terminal receipts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-30T01:00:00.000Z"));
    const { tasks } = fixture();
    expect(tasks.claimEffect(claim())).toBe(true);
    expect(tasks.effect("owned", "jira.comment")).toMatchObject({
      approval_json: null,
      created_at: "2026-10-30T01:00:00.000Z",
      updated_at: "2026-10-30T01:00:00.000Z",
    });
    vi.setSystemTime(new Date("2026-10-30T01:01:00.000Z"));
    expect(tasks.claimEffect(claim())).toBe(false);
    expect(tasks.effect("owned", "jira.comment")?.updated_at).toBe("2026-10-30T01:00:00.000Z");
    tasks.completeEffect("owned", "jira.comment", '{"remote":"ack"}');
    vi.setSystemTime(new Date("2026-10-30T01:02:00.000Z"));
    tasks.completeEffect("owned", "jira.comment", '{"remote":"replacement"}');
    expect(tasks.effect("owned", "jira.comment")).toMatchObject({
      status: "completed",
      result_json: '{"remote":"ack"}',
      created_at: "2026-10-30T01:00:00.000Z",
      updated_at: "2026-10-30T01:01:00.000Z",
    });
  });

  it("atomically binds an immutable exact-request approval within one pending task/attempt/kind only", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-30T02:00:00.000Z"));
    const { tasks } = fixture();
    for (const row of [claim(), claim(1), claim(0, "git.push"), claim(0, "jira.comment", "other")])
      tasks.claimEffect(row);
    const request = claim().request_json;
    const approval = '{"approvalRef":"human-proof-1","attempt":0}';
    expect(tasks.bindEffectApproval("owned", "jira.comment", 0, request + " ", approval)).toBe(
      false,
    );
    expect(tasks.bindEffectApproval("owned", "jira.comment", 2, request, approval)).toBe(false);
    expect(tasks.bindEffectApproval("missing", "jira.comment", 0, request, approval)).toBe(false);
    vi.setSystemTime(new Date("2026-10-30T02:01:00.000Z"));
    expect(tasks.bindEffectApproval("owned", "jira.comment", 0, request, approval)).toBe(true);
    expect(tasks.effect("owned", "jira.comment")?.updated_at).toBe("2026-10-30T02:01:00.000Z");
    expect(
      tasks.bindEffectApproval("owned", "jira.comment", 0, request, '{"id":"different"}'),
    ).toBe(false);
    expect(tasks.bindEffectApproval("owned", "jira.comment", 0, request, approval)).toBe(true);
    expect(tasks.effect("owned", "jira.comment")?.approval_json).toBe(approval);
    for (const [taskId, kind, attempt] of [
      ["owned", "jira.comment", 1],
      ["owned", "git.push", 0],
      ["other", "jira.comment", 0],
    ] as const)
      expect(tasks.effect(taskId, kind, attempt)?.approval_json).toBeNull();
    tasks.completeEffect("owned", "jira.comment", "{}");
    expect(tasks.bindEffectApproval("owned", "jira.comment", 0, request, approval)).toBe(false);
  });

  it("never associates a consumed approvalRef with a second task, attempt or kind", () => {
    const { tasks } = fixture();
    for (const row of [claim(), claim(1), claim(0, "git.push"), claim(0, "jira.comment", "other")])
      tasks.claimEffect(row);
    const request = claim().request_json;
    const proof = JSON.stringify({ approvalRef: "consumed-human-proof", attempt: 0 });
    expect(tasks.bindEffectApproval("owned", "jira.comment", 0, request, proof)).toBe(true);
    tasks.completeEffect("owned", "jira.comment", "{}");
    for (const [taskId, kind, attempt] of [
      ["owned", "jira.comment", 1],
      ["owned", "git.push", 0],
      ["other", "jira.comment", 0],
    ] as const) {
      const rebound = JSON.stringify({ approvalRef: "consumed-human-proof", attempt });
      expect(tasks.bindEffectApproval(taskId, kind, attempt, request, rebound)).toBe(false);
      expect(tasks.effect(taskId, kind, attempt)?.approval_json).toBeNull();
    }
    expect(tasks.effect("owned", "jira.comment")?.approval_json).toBe(proof);
  });

  it("enforces approvalRef ownership across independently opened database connections", () => {
    const { tasks, file } = fixture();
    tasks.claimEffect(claim());
    tasks.claimEffect(claim(1));
    const otherConnection = openDatabase(file);
    resources.push({ db: otherConnection });
    const otherTasks = new TaskDao(otherConnection);
    const request = claim().request_json;
    const proof = JSON.stringify({ approvalRef: "single-owner", attempt: 0 });
    expect(tasks.bindEffectApproval("owned", "jira.comment", 0, request, proof)).toBe(true);
    expect(
      otherTasks.bindEffectApproval(
        "owned",
        "jira.comment",
        1,
        request,
        JSON.stringify({ approvalRef: "single-owner", attempt: 1 }),
      ),
    ).toBe(false);
    expect(otherTasks.effect("owned", "jira.comment")?.approval_json).toBe(proof);
    expect(otherTasks.effect("owned", "jira.comment", 1)?.approval_json).toBeNull();
  });

  it("paginates all attempts by task-scoped rowid without repeats or a hidden global cursor", () => {
    const { tasks } = fixture();
    for (let index = 0; index < 205; index++) {
      tasks.claimEffect(claim(index, "jira.comment", "other"));
      tasks.claimEffect(claim(index));
      if (index % 2 === 0)
        tasks.completeEffect("owned", "jira.comment", JSON.stringify({ index }), index);
    }
    const first = tasks.effectPage("owned");
    expect(first.effects).toHaveLength(50);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBe(100);
    expect(first.effects.map(({ attempt }) => attempt)).toEqual(
      Array.from({ length: 50 }, (_, index) => index),
    );
    const second = tasks.effectPage("owned", first.nextCursor, 100);
    expect(second.effects).toHaveLength(100);
    expect(second.nextCursor).toBe(300);
    expect(second.hasMore).toBe(true);
    const last = tasks.effectPage("owned", second.nextCursor, 100);
    expect(last.effects).toHaveLength(55);
    expect(last.hasMore).toBe(false);
    expect(last.nextCursor).toBe(410);
    expect(
      [...first.effects, ...second.effects, ...last.effects].map(({ attempt }) => attempt),
    ).toEqual(Array.from({ length: 205 }, (_, index) => index));
    expect(first.effects[0]).not.toHaveProperty("rowid");
    expect(tasks.effectPage("owned", last.nextCursor, 1)).toEqual({
      effects: [],
      nextCursor: last.nextCursor,
      hasMore: false,
    });
    expect(tasks.effectPage("missing")).toEqual({ effects: [], nextCursor: 0, hasMore: false });
  });

  it.each([0, -1, 101, 1.5, NaN, Infinity])("rejects invalid effect page limits (%s)", (limit) => {
    expect(() => fixture().tasks.effectPage("owned", 0, limit)).toThrow(RangeError);
  });
  it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid effect cursors (%s)",
    (cursor) => {
      expect(() => fixture().tasks.effectPage("owned", cursor)).toThrow(RangeError);
    },
  );
});
