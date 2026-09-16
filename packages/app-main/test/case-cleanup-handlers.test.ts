import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, CaseDao, openDatabase } from "@jira/core-storage";
import type { Db } from "@jira/core-storage";
import type { TypedError } from "@jira/shared-ipc";
import { createCaseCleanupHandlers } from "../src/handlers";

const NOW = "2026-09-16T12:00:00.000Z";
const OLD = "2025-01-01T00:00:00.000Z";
const BACKUP_PATH = "/protected/backups/case-cleanup";

const databases: Db[] = [];
const roots: string[] = [];

afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

function databaseFile(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-case-cleanup-main-"));
  roots.push(root);
  return path.join(root, "storage.db");
}

function open(file = databaseFile()): Db {
  const db = openDatabase(file);
  databases.push(db);
  return db;
}

function addEligibleCase(cases: CaseDao, id = "eligible-case"): void {
  cases.upsert({
    id,
    summary: id,
    rootCause: "root cause",
    solution: "solution",
    outcome: "verified",
    tags: ["cleanup"],
    source: "manual",
    status: "needs_review",
    createdAt: OLD,
    updatedAt: OLD,
  });
}

function successfulBackup() {
  return {
    export: vi.fn(async () => ({
      canceled: false,
      path: BACKUP_PATH,
      fileCount: 3,
      excluded: [],
    })),
  };
}

describe("case cleanup main-process handlers", () => {
  it("requires a completed full backup before creating a plan and keeps its path audit-only", async () => {
    const db = open();
    const cases = new CaseDao(db);
    const audit = new AuditWriter(db);
    addEligibleCase(cases);
    const dataBackup = successfulBackup();
    dataBackup.export.mockImplementationOnce(async () => {
      expect(cases.getPendingCleanupPlan()).toBeUndefined();
      return { canceled: false, path: BACKUP_PATH, fileCount: 3, excluded: [] };
    });
    const handlers = createCaseCleanupHandlers({
      cases,
      audit,
      dataBackup,
      createPlanId: () => "case-cleanup-fixed",
      now: () => NOW,
    });

    const result = await handlers.create({ staleDays: 180 });

    expect(dataBackup.export).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      status: "created",
      plan: { id: "case-cleanup-fixed", status: "pending", eligibleCount: 1 },
    });
    expect(JSON.stringify(result)).not.toContain(BACKUP_PATH);
    expect(cases.getPendingCleanupPlan()?.id).toBe("case-cleanup-fixed");
    const [row] = audit.query({ action: "case.cleanup.create" });
    expect(JSON.parse(row!.result)).toMatchObject({
      status: "created",
      planId: "case-cleanup-fixed",
      backup: { location: BACKUP_PATH },
    });
  });

  it("creates no plan when backup is cancelled or fails", async () => {
    const db = open();
    const cases = new CaseDao(db);
    const audit = new AuditWriter(db);
    addEligibleCase(cases);
    const cancelled = createCaseCleanupHandlers({
      cases,
      audit,
      dataBackup: {
        export: async () => ({ canceled: true, path: "", fileCount: 0, excluded: [] }),
      },
      createPlanId: () => "must-not-exist-cancelled",
      now: () => NOW,
    });

    await expect(cancelled.create({})).resolves.toEqual({ status: "backup_cancelled" });
    expect(cases.getCleanupPlan("must-not-exist-cancelled")).toBeUndefined();

    const failed = createCaseCleanupHandlers({
      cases,
      audit,
      dataBackup: { export: async () => Promise.reject(new Error("backup failed")) },
      createPlanId: () => "must-not-exist-failed",
      now: () => NOW,
    });
    await expect(failed.create({})).rejects.toThrow("backup failed");
    expect(cases.getCleanupPlan("must-not-exist-failed")).toBeUndefined();

    const outcomes = audit
      .query({ action: "case.cleanup.create" })
      .map((row) => JSON.parse(row.result) as { status: string });
    expect(outcomes.map((item) => item.status).sort()).toEqual(["backup_cancelled", "failed"]);
  });

  it("loads the durable pending plan after the database is reopened", async () => {
    const file = databaseFile();
    const firstDb = open(file);
    const firstCases = new CaseDao(firstDb);
    addEligibleCase(firstCases);
    const first = createCaseCleanupHandlers({
      cases: firstCases,
      audit: new AuditWriter(firstDb),
      dataBackup: successfulBackup(),
      createPlanId: () => "durable-plan",
      now: () => NOW,
    });
    await first.create({ staleDays: 180 });
    databases.pop()!.close();

    const secondDb = open(file);
    const second = createCaseCleanupHandlers({
      cases: new CaseDao(secondDb),
      audit: new AuditWriter(secondDb),
      dataBackup: successfulBackup(),
      now: () => NOW,
    });

    expect(second.pending()).toMatchObject({
      id: "durable-plan",
      status: "pending",
      inventory: [{ id: "eligible-case" }],
    });
  });

  it("validates exact confirmation and reports confirmation/cancellation errors without mutation", async () => {
    const db = open();
    const cases = new CaseDao(db);
    const audit = new AuditWriter(db);
    addEligibleCase(cases);
    const plan = cases.createCleanupPlan({ id: "pending-plan", now: NOW });
    const handlers = createCaseCleanupHandlers({
      cases,
      audit,
      dataBackup: successfulBackup(),
      now: () => "2026-09-16T12:10:00.000Z",
    });

    await expect(
      Promise.resolve().then(() =>
        handlers.confirm({
          planId: plan.id,
          inventoryDigest: plan.inventoryDigest,
          confirmed: false,
        }),
      ),
    ).rejects.toMatchObject({ code: "E_VALIDATION" } satisfies Partial<TypedError>);
    await expect(
      Promise.resolve().then(() =>
        handlers.confirm({
          planId: plan.id,
          inventoryDigest: "0".repeat(64),
          confirmed: true,
        }),
      ),
    ).rejects.toMatchObject({ code: "E_CONFLICT" } satisfies Partial<TypedError>);
    await expect(
      Promise.resolve().then(() => handlers.cancel({ planId: "missing-plan" })),
    ).rejects.toMatchObject({ code: "E_NOT_FOUND" } satisfies Partial<TypedError>);

    expect(cases.get("eligible-case")).toBeDefined();
    expect(cases.getCleanupPlan(plan.id)?.status).toBe("pending");
    expect(
      audit.query({ action: "case.cleanup.confirm" }).map((row) => JSON.parse(row.result)),
    ).toEqual([
      expect.objectContaining({
        status: "failed",
        error: expect.objectContaining({ code: "E_CONFLICT" }),
      }),
      expect.objectContaining({
        status: "failed",
        error: expect.objectContaining({ code: "E_VALIDATION" }),
      }),
    ]);
    expect(JSON.parse(audit.query({ action: "case.cleanup.cancel" })[0]!.result)).toMatchObject({
      status: "failed",
      error: { code: "E_NOT_FOUND" },
    });
  });

  it("audits preview success and validation failure", () => {
    const db = open();
    const cases = new CaseDao(db);
    const audit = new AuditWriter(db);
    addEligibleCase(cases);
    const handlers = createCaseCleanupHandlers({
      cases,
      audit,
      dataBackup: successfulBackup(),
      now: () => NOW,
    });

    expect(handlers.preview({ staleDays: 180 }).eligibleCount).toBe(1);
    expect(() => handlers.preview({ staleDays: 0 })).toThrowError(
      expect.objectContaining({ code: "E_VALIDATION" }),
    );
    expect(
      audit.query({ action: "case.cleanup.preview" }).map((row) => JSON.parse(row.result).status),
    ).toEqual(["failed", "previewed"]);
  });
});
