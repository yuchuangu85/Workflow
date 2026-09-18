import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao, type Db, type TicketRow } from "../src";

const roots: string[] = [];
const databases: Db[] = [];

function database(): Db {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-lifecycle-inventory-"));
  roots.push(root);
  const db = openDatabase(path.join(root, "storage.db"));
  databases.push(db);
  return db;
}

function ticket(key: string, updatedAt: string, title = `private ${key}`): TicketRow {
  return {
    key,
    title,
    type: "Bug",
    status: "Open",
    priority: "High",
    assignee: "private-assignee",
    reporter: "private-reporter",
    project: "MX",
    components: "[]",
    labels: "[]",
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: "private-description",
    environment: "private-environment",
    url: `https://jira.invalid/browse/${key}`,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: updatedAt,
  };
}

afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("logical lifecycle inventories", () => {
  it("returns lifecycle artifact checkpoints with task terminal state", () => {
    const db = database();
    const tasks = new TaskDao(db);
    new TicketDao(db).upsert(ticket("MX-ARTIFACT", "2026-09-18T00:00:00.000Z"));
    const base = {
      ticket_key: "MX-ARTIFACT",
      workspace: null,
      source_repos: "[]",
      branch: null,
      node_index: 0,
      pending_json: null,
      last_error: null,
      created_at: "2026-09-18T00:00:00.000Z",
      updated_at: "2026-09-18T00:00:00.000Z",
    };
    tasks.upsert({
      ...base,
      id: "artifact-running",
      phase: "ANALYZING",
      queue_state: "RUNNING",
      output_json: JSON.stringify({ _logArtifact: { directory: "/private/running" } }),
    });
    tasks.upsert({
      ...base,
      id: "artifact-done",
      phase: "DONE",
      queue_state: "RUNNING",
      output_json: JSON.stringify({ _logArtifact: { directory: "/private/done" } }),
    });
    tasks.upsert({
      ...base,
      id: "artifact-aborted",
      phase: "ANALYZING",
      queue_state: "ABORTED",
      output_json: JSON.stringify({ _logArtifact: { directory: "/private/aborted" } }),
    });

    expect(tasks.lifecycleArtifactOutputs()).toEqual([
      {
        id: "artifact-aborted",
        phase: "ANALYZING",
        queue_state: "ABORTED",
        output_json: JSON.stringify({ _logArtifact: { directory: "/private/aborted" } }),
      },
      {
        id: "artifact-done",
        phase: "DONE",
        queue_state: "RUNNING",
        output_json: JSON.stringify({ _logArtifact: { directory: "/private/done" } }),
      },
      {
        id: "artifact-running",
        phase: "ANALYZING",
        queue_state: "RUNNING",
        output_json: JSON.stringify({ _logArtifact: { directory: "/private/running" } }),
      },
    ]);
  });

  it("summarizes tickets without returning ticket identity or content", async () => {
    const tickets = new TicketDao(database());
    tickets.upsert(ticket("MX-PRIVATE-1", "2026-09-01T00:00:00.000Z"));
    tickets.upsert(ticket("MX-PRIVATE-2", "2026-09-02T00:00:00.000Z"));

    const first = await tickets.lifecycleInventory();
    const second = await tickets.lifecycleInventory();

    expect(second).toBe(first);
    expect(first).toMatchObject({
      itemCount: 2,
      oldestCreatedAt: "2026-01-01T00:00:00.000Z",
      newestUpdatedAt: "2026-09-02T00:00:00.000Z",
    });
    expect(first!.logicalBytes).toBeGreaterThan(0);
    expect(first!.generationDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(first)).not.toMatch(/MX-PRIVATE|private-description|private-assignee/);

    tickets.upsert(ticket("MX-PRIVATE-2", "2026-09-03T00:00:00.000Z", "changed"));
    expect((await tickets.lifecycleInventory())!.generationDigest).not.toBe(
      first!.generationDigest,
    );
  });

  it("deletes only stale unreferenced tickets with exact inventory and a transactional receipt", () => {
    const db = database();
    const tickets = new TicketDao(db);
    tickets.upsert(ticket("MX-OLD", "2025-01-01T00:00:00.000Z"));
    tickets.upsert(ticket("MX-RECENT", "2026-09-16T00:00:00.000Z"));
    tickets.upsert(ticket("MX-REFERENCED", "2025-01-01T00:00:00.000Z"));
    new TaskDao(db).upsert({
      id: "task-ref",
      ticket_key: "MX-REFERENCED",
      phase: "DONE",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      node_index: 18,
      output_json: "{}",
      pending_json: null,
      last_error: null,
      created_at: "2025-01-01T00:00:00.000Z",
      updated_at: "2025-01-02T00:00:00.000Z",
    });
    const inventory = tickets.lifecycleCleanupInventory("2026-09-17T00:00:00.000Z", 180);
    const eligible = inventory.groups.find((group) => group.protection === "cleanup-eligible")!;
    expect(eligible.keys).toEqual(["MX-OLD"]);
    expect(inventory.groups.find((group) => group.protection === "protected")?.keys).toEqual([
      "MX-RECENT",
      "MX-REFERENCED",
    ]);

    expect(
      tickets.deleteLifecycleInventory({
        keys: eligible.keys,
        inventoryDigest: eligible.generationDigest,
        cutoffAt: inventory.cutoffAt,
        idempotencyKey: "ticket-cleanup-1",
        now: "2026-09-17T00:01:00.000Z",
      }),
    ).toEqual({ deletedCount: 1, alreadyCompleted: false });
    expect(tickets.get("MX-OLD")).toBeUndefined();
    expect(tickets.get("MX-REFERENCED")).toBeDefined();
    expect(
      tickets.deleteLifecycleInventory({
        keys: eligible.keys,
        inventoryDigest: eligible.generationDigest,
        cutoffAt: inventory.cutoffAt,
        idempotencyKey: "ticket-cleanup-1",
        now: "2026-09-17T00:02:00.000Z",
      }),
    ).toEqual({ deletedCount: 1, alreadyCompleted: true });
  });

  it("rejects ticket cleanup when a new eligible ticket appears after inventory", () => {
    const tickets = new TicketDao(database());
    tickets.upsert(ticket("MX-OLD", "2025-01-01T00:00:00.000Z"));
    const inventory = tickets.lifecycleCleanupInventory("2026-09-17T00:00:00.000Z", 180);
    const eligible = inventory.groups.find((group) => group.protection === "cleanup-eligible")!;
    tickets.upsert(ticket("MX-DRIFT", "2025-01-02T00:00:00.000Z"));
    expect(() =>
      tickets.deleteLifecycleInventory({
        keys: eligible.keys,
        inventoryDigest: eligible.generationDigest,
        cutoffAt: inventory.cutoffAt,
        idempotencyKey: "ticket-cleanup-drift",
        now: "2026-09-17T00:01:00.000Z",
      }),
    ).toThrow("inventory changed");
    expect(tickets.get("MX-OLD")).toBeDefined();
  });

  it("summarizes append-only audit rows without returning payload or trace identity", async () => {
    const audit = new AuditWriter(database());
    audit.append({
      actor: "system",
      action: "private.action",
      taskId: "private-task",
      traceId: "private-trace",
      payload: { secret: "private-payload" },
    });

    const first = await audit.lifecycleInventory();
    expect(first).toMatchObject({ itemCount: 1 });
    expect(first!.logicalBytes).toBeGreaterThan(0);
    expect(first!.generationDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(first)).not.toMatch(/private-task|private-trace|private-payload/);

    audit.append({ actor: "system", action: "second.action" });
    const second = await audit.lifecycleInventory();
    expect(second).toMatchObject({ itemCount: 2 });
    expect(second!.generationDigest).not.toBe(first!.generationDigest);
  });

  it("archives an exact audit prefix while preserving later rows and retrying idempotently", async () => {
    const audit = new AuditWriter(database());
    audit.append({ actor: "system", action: "first", payload: { value: 1 } });
    audit.append({ actor: "system", action: "second", payload: { value: 2 } });
    const snapshot = (await audit.lifecycleArchiveSnapshot())!;
    audit.append({ actor: "system", action: "later", payload: { value: 3 } });
    const archiveRoot = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-audit-archive-"));
    roots.push(archiveRoot);
    const first = audit.archiveLifecycleInventory({
      highWatermark: snapshot.highWatermark, inventoryDigest: snapshot.generationDigest,
      archiveRoot, idempotencyKey: "audit-archive-1", now: "2026-09-17T00:00:00.000Z",
    });
    expect(first).toMatchObject({ archivedCount: 2, alreadyCompleted: false });
    expect(fs.readFileSync(first.archiveFile, "utf8").trim().split("\n")).toHaveLength(2);
    expect(audit.query({ limit: 10 }).map((row) => row.action)).toEqual(["later"]);
    expect(audit.archiveLifecycleInventory({
      highWatermark: snapshot.highWatermark, inventoryDigest: snapshot.generationDigest,
      archiveRoot, idempotencyKey: "audit-archive-1", now: "2026-09-17T00:01:00.000Z",
    })).toMatchObject({ archivedCount: 2, alreadyCompleted: true, archiveFile: first.archiveFile });
  });

  it("supports explicit cache invalidation after an external database merge", async () => {
    const db = database();
    const tickets = new TicketDao(db);
    const audit = new AuditWriter(db);
    tickets.upsert(ticket("MX-1", "2026-09-01T00:00:00.000Z"));
    audit.append({ actor: "system", action: "first" });
    expect((await tickets.lifecycleInventory())!.itemCount).toBe(1);
    expect((await audit.lifecycleInventory())!.itemCount).toBe(1);

    db.prepare(
      "INSERT INTO ticket (key, title, components, labels, fix_versions, affects_versions, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("MX-2", "external", "[]", "[]", "[]", "[]", "2026-09-02T00:00:00.000Z");
    db.prepare(
      "INSERT INTO audit_event (ts, actor, action, payload, result) VALUES (?, ?, ?, ?, ?)",
    ).run("2026-09-02T00:00:00.000Z", "system", "external", "{}", "{}");
    tickets.invalidateLifecycleInventory();
    audit.invalidateLifecycleInventory();

    expect((await tickets.lifecycleInventory())!.itemCount).toBe(2);
    expect((await audit.lifecycleInventory())!.itemCount).toBe(2);
  });

  it("restarts an audit scan when an append lands between bounded batches", async () => {
    const audit = new AuditWriter(database());
    for (let index = 0; index < 512; index += 1) {
      audit.append({ actor: "system", action: `seed.${index}` });
    }
    const appended = new Promise<void>((resolve) => {
      setImmediate(() => {
        audit.append({ actor: "system", action: "concurrent.append" });
        resolve();
      });
    });

    const inventoryPromise = audit.lifecycleInventory();
    await appended;
    const inventory = await inventoryPromise;

    expect(inventory).toMatchObject({ itemCount: 513 });
    expect(await audit.lifecycleInventory()).toBe(inventory);
  });

  it("returns no aggregate for empty ticket and audit stores", async () => {
    const db = database();
    await expect(new TicketDao(db).lifecycleInventory()).resolves.toBeNull();
    await expect(new AuditWriter(db).lifecycleInventory()).resolves.toBeNull();
  });
});
