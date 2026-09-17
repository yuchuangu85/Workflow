import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, describe, expect, it } from "vitest";
import { CaseDao } from "../src/daos";
import { openDatabase } from "../src/db";
import type { Db } from "../src/db";

const NOW = "2026-09-16T12:00:00.000Z";
const OLD = "2025-01-01T00:00:00.000Z";
const RECENT = "2026-09-15T00:00:00.000Z";

const databases: Db[] = [];

afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
});

function createCases(): CaseDao {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-case-lifecycle-"));
  const db = openDatabase(path.join(dir, "cases.db"));
  databases.push(db);
  return new CaseDao(db);
}

function addCase(
  cases: CaseDao,
  id: string,
  input: {
    source?: "auto" | "manual" | "builtin";
    status?: "active" | "needs_review" | "excluded";
    createdAt?: string;
    updatedAt?: string;
    outcome?: string;
    quality?: number;
    hitCount?: number;
    lastHitAt?: string | null;
    reviewRequired?: boolean;
  } = {},
): void {
  cases.upsert({
    id,
    summary: id,
    rootCause: "root cause",
    solution: "solution",
    outcome: input.outcome ?? "verified",
    tags: ["lifecycle"],
    source: input.source ?? "auto",
    status: input.status ?? "active",
    quality: input.quality,
    hitCount: input.hitCount,
    lastHitAt: input.lastHitAt,
    reviewRequired: input.reviewRequired,
    createdAt: input.createdAt ?? OLD,
    updatedAt: input.updatedAt ?? OLD,
  });
}

describe("CaseDao case-library metrics", () => {
  it("returns aggregate-only governance and usage metrics with an inclusive 30-day hit window", () => {
    const cases = createCases();
    addCase(cases, "builtin-positive", {
      source: "builtin",
      quality: 3,
      hitCount: 4,
      lastHitAt: "2026-09-01T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-09-01T00:00:00.000Z",
    });
    addCase(cases, "auto-neutral", {
      outcome: "rejected",
      hitCount: 2,
      lastHitAt: "2026-07-01T00:00:00.000Z",
      createdAt: "2026-02-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
    addCase(cases, "manual-negative", {
      source: "manual",
      outcome: "aborted",
      quality: -1,
      reviewRequired: true,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-04-01T00:00:00.000Z",
    });
    addCase(cases, "auto-positive-review", {
      status: "needs_review",
      outcome: "custom-outcome",
      quality: 1,
      hitCount: 3,
      lastHitAt: "2026-08-17T12:00:00.000Z",
      reviewRequired: true,
      createdAt: "2026-04-01T00:00:00.000Z",
      updatedAt: "2026-09-10T00:00:00.000Z",
    });
    addCase(cases, "manual-boundary-hit", {
      source: "manual",
      hitCount: 0,
      lastHitAt: "2026-08-17T12:00:00.000Z",
      createdAt: "2026-05-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
    });

    expect(cases.metrics(NOW)).toEqual({
      generatedAt: NOW,
      recentHitWindowDays: 30,
      recentHitSince: "2026-08-17T12:00:00.000Z",
      totalCount: 5,
      builtinCount: 1,
      nonBuiltinCount: 4,
      bySource: { builtin: 1, auto: 2, manual: 2 },
      byStatus: { active: 3, needsReview: 1, excluded: 1 },
      byOutcome: { verified: 2, rejected: 1, aborted: 1, other: 1 },
      quality: { negative: 1, neutral: 2, positive: 2 },
      reviewRequiredCount: 2,
      totalHitCount: 9,
      recentlyHitCount: 3,
      timestamps: {
        oldestCreatedAt: "2026-01-01T00:00:00.000Z",
        newestCreatedAt: "2026-05-01T00:00:00.000Z",
        oldestUpdatedAt: "2026-04-01T00:00:00.000Z",
        newestUpdatedAt: "2026-09-10T00:00:00.000Z",
        oldestHitAt: "2026-07-01T00:00:00.000Z",
        newestHitAt: "2026-09-01T00:00:00.000Z",
      },
    });
  });

  it("counts recent hits only inside the inclusive cutoff-to-generatedAt window", () => {
    const cases = createCases();
    addCase(cases, "lower-bound", {
      lastHitAt: "2026-08-17T12:00:00.000Z",
      hitCount: 1,
    });
    addCase(cases, "upper-bound", {
      lastHitAt: NOW,
      hitCount: 1,
    });
    addCase(cases, "future-hit", {
      lastHitAt: "2026-09-17T12:00:00.001Z",
      hitCount: 1,
    });

    expect(cases.metrics(NOW).recentlyHitCount).toBe(2);
  });

  it("returns zero counts and null timestamp bounds for an empty library", () => {
    expect(createCases().metrics(NOW, 7)).toMatchObject({
      generatedAt: NOW,
      recentHitWindowDays: 7,
      recentHitSince: "2026-09-09T12:00:00.000Z",
      totalCount: 0,
      totalHitCount: 0,
      recentlyHitCount: 0,
      timestamps: {
        oldestCreatedAt: null,
        newestCreatedAt: null,
        oldestUpdatedAt: null,
        newestUpdatedAt: null,
        oldestHitAt: null,
        newestHitAt: null,
      },
    });
  });
});

describe("CaseDao cleanup lifecycle", () => {
  it("previews only stale non-builtin needs_review and excluded cases", () => {
    const cases = createCases();
    addCase(cases, "eligible-excluded", { status: "excluded" });
    addCase(cases, "eligible-review", { source: "manual", status: "needs_review" });
    addCase(cases, "active-old", { status: "active" });
    addCase(cases, "recent-excluded", { status: "excluded", updatedAt: RECENT });
    addCase(cases, "builtin-excluded", { source: "builtin", status: "excluded" });
    addCase(cases, "builtin-review", { source: "builtin", status: "needs_review" });

    const preview = cases.previewCleanup(NOW, 180);

    expect(preview.inventory).toEqual([
      { id: "eligible-excluded", source: "auto", status: "excluded", updatedAt: OLD },
      { id: "eligible-review", source: "manual", status: "needs_review", updatedAt: OLD },
    ]);
    expect(preview.eligibleCount).toBe(2);
    expect(preview.inventoryDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(cases.previewCleanup(NOW, 180).inventoryDigest).toBe(preview.inventoryDigest);
  });

  it("persists an exact plan and rejects confirmation after inventory drift", () => {
    const cases = createCases();
    addCase(cases, "planned", { status: "excluded" });
    const plan = cases.createCleanupPlan({ id: "plan-drift", now: NOW, staleDays: 180 });
    expect(plan).toMatchObject({
      id: "plan-drift",
      status: "pending",
      eligibleCount: 1,
      inventory: [{ id: "planned" }],
    });

    addCase(cases, "newly-eligible", { status: "needs_review" });
    const result = cases.confirmCleanupPlan("plan-drift", "2026-09-16T12:05:00.000Z");

    expect(result).toMatchObject({
      planId: "plan-drift",
      status: "inventory_changed",
      expectedDigest: plan.inventoryDigest,
      currentInventory: [{ id: "newly-eligible" }, { id: "planned" }],
    });
    expect(cases.get("planned")).toBeDefined();
    expect(cases.get("newly-eligible")).toBeDefined();
    expect(cases.getCleanupPlan("plan-drift")).toMatchObject({
      status: "pending",
      lastCheckedAt: "2026-09-16T12:05:00.000Z",
      lastObservedDigest: result.status === "inventory_changed" ? result.currentDigest : undefined,
    });
  });

  it("cancels without deletion and makes cancellation idempotent", () => {
    const cases = createCases();
    addCase(cases, "cancelled-case", { status: "excluded" });
    cases.createCleanupPlan({ id: "plan-cancel", now: NOW });

    expect(cases.cancelCleanupPlan("plan-cancel", "2026-09-16T12:10:00.000Z")).toEqual({
      planId: "plan-cancel",
      status: "cancelled",
      cancelledAt: "2026-09-16T12:10:00.000Z",
    });
    expect(cases.cancelCleanupPlan("plan-cancel", "2026-09-16T12:11:00.000Z")).toEqual({
      planId: "plan-cancel",
      status: "already_cancelled",
      cancelledAt: "2026-09-16T12:10:00.000Z",
    });
    expect(cases.confirmCleanupPlan("plan-cancel", "2026-09-16T12:12:00.000Z")).toEqual({
      planId: "plan-cancel",
      status: "cancelled",
      cancelledAt: "2026-09-16T12:10:00.000Z",
    });
    expect(cases.get("cancelled-case")).toBeDefined();
  });

  it("confirms exact inventory once, preserves active and builtin cases, and is idempotent", () => {
    const cases = createCases();
    addCase(cases, "delete-excluded", { status: "excluded" });
    addCase(cases, "delete-review", { status: "needs_review" });
    addCase(cases, "keep-active", { status: "active" });
    addCase(cases, "keep-builtin", { source: "builtin", status: "excluded" });
    const plan = cases.createCleanupPlan({ id: "plan-confirm", now: NOW });

    const completed = cases.confirmCleanupPlan("plan-confirm", "2026-09-16T12:20:00.000Z");
    expect(completed).toEqual({
      planId: "plan-confirm",
      status: "completed",
      confirmedAt: "2026-09-16T12:20:00.000Z",
      deletedIds: ["delete-excluded", "delete-review"],
      deletedCount: 2,
      inventoryDigest: plan.inventoryDigest,
    });
    expect(cases.get("delete-excluded")).toBeUndefined();
    expect(cases.get("delete-review")).toBeUndefined();
    expect(cases.get("keep-active")).toBeDefined();
    expect(cases.get("keep-builtin")).toBeDefined();

    expect(cases.confirmCleanupPlan("plan-confirm", "2026-09-16T12:21:00.000Z")).toEqual({
      ...completed,
      status: "already_completed",
    });
    expect(cases.cancelCleanupPlan("plan-confirm", "2026-09-16T12:22:00.000Z")).toEqual({
      planId: "plan-confirm",
      status: "already_completed",
      confirmedAt: "2026-09-16T12:20:00.000Z",
      deletedIds: ["delete-excluded", "delete-review"],
    });
    expect(cases.getCleanupPlan("plan-confirm")).toMatchObject({
      status: "completed",
      deletedCount: 2,
      deletedIds: ["delete-excluded", "delete-review"],
      lastObservedDigest: plan.inventoryDigest,
    });
  });
});
