import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CaseDao, openDatabase, type Db } from "@jira/core-storage";
import * as lifecycleCore from "../../data-lifecycle/src";
import {
  composeLifecycleHosts,
  createCasesLifecycleAdapter,
  createDataLifecycleRuntime,
  type HostLifecycleResource,
  type LifecycleExecutionPorts,
} from "../src/data-lifecycle-runtime";

const NOW = new Date("2026-09-17T00:00:00.000Z");
const OLD = "2025-01-01T00:00:00.000Z";
const RECENT = "2026-09-16T00:00:00.000Z";
const roots: string[] = [];
const databases: Db[] = [];

afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

function createCases(): CaseDao {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-cases-lifecycle-"));
  roots.push(root);
  const db = openDatabase(path.join(root, "storage.db"));
  databases.push(db);
  return new CaseDao(db);
}

function addCase(
  cases: CaseDao,
  id: string,
  options: {
    source?: "auto" | "manual" | "builtin";
    status?: "active" | "needs_review" | "excluded";
    updatedAt?: string;
  } = {},
): void {
  cases.upsert({
    id,
    summary: `private summary ${id}`,
    rootCause: `private root cause ${id}`,
    solution: `private solution ${id}`,
    outcome: "verified",
    tags: ["private-tag"],
    source: options.source ?? "auto",
    status: options.status ?? "active",
    createdAt: OLD,
    updatedAt: options.updatedAt ?? OLD,
  });
}

function configFile(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-cases-config-"));
  roots.push(root);
  const file = path.join(root, "config.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1 }));
  return file;
}

function host(resources: readonly HostLifecycleResource[] = []): LifecycleExecutionPorts & {
  erased: string[];
  effects: { journal: number; backup: number; audit: number; erase: number };
} {
  const journals = new Map<string, Record<string, unknown>>();
  const erased: string[] = [];
  const effects = { journal: 0, backup: 0, audit: 0, erase: 0 };
  return {
    erased,
    effects,
    inventory: { listResources: async () => resources },
    journal: {
      load: async (planId) => {
        effects.journal += 1;
        return journals.get(planId) as never;
      },
      save: async (journal) => {
        effects.journal += 1;
        journals.set(journal.planId, structuredClone(journal));
      },
      remove: async (planId) => {
        effects.journal += 1;
        journals.delete(planId);
      },
    },
    backup: {
      createBackup: async () => {
        effects.backup += 1;
      },
    },
    erasure: {
      erase: async (target) => {
        effects.erase += 1;
        erased.push(target.id);
      },
    },
    audit: {
      record: async () => {
        effects.audit += 1;
      },
    },
    clock: { now: () => NOW },
  };
}

function runtime(
  cases: CaseDao,
  resources: readonly HostLifecycleResource[] = [],
  core: typeof lifecycleCore = lifecycleCore,
) {
  const base = host(resources);
  return {
    base,
    lifecycle: createDataLifecycleRuntime({
      configFile: configFile(),
      ...composeLifecycleHosts(base, [
        createCasesLifecycleAdapter({
          inventory: (now, staleDays) => cases.lifecycleInventory(now, staleDays),
          now: () => NOW,
        }),
      ]),
      core: core as never,
    }),
  };
}

describe("cases lifecycle adapter", () => {
  it("adds aggregate logical-byte storage without exposing case identity or content", async () => {
    const cases = createCases();
    addCase(cases, "builtin-private", { source: "builtin", status: "excluded" });
    addCase(cases, "active-private", { status: "active" });
    addCase(cases, "eligible-private", { status: "needs_review" });
    addCase(cases, "recent-private", { status: "excluded", updatedAt: RECENT });
    const { lifecycle } = runtime(cases);

    const summary = await lifecycle.storageSummary(NOW);
    const category = summary.categories.find((item) => item.kind === "cases");

    expect(category).toMatchObject({
      itemCount: 4,
      byteEstimateBasis: "logical-bytes",
      automaticDeletableByteEstimateBasis: "filesystem-bytes",
      retainedOrProtectedByteEstimateBasis: "logical-bytes",
      unknownByteItemCount: 0,
      automaticDeletableBytes: 0,
    });
    expect(category!.totalBytes).toBeGreaterThan(0);
    expect(category!.retainedBytes).toBeGreaterThan(0);
    expect(category!.protectedBytes).toBeGreaterThan(0);
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("builtin-private");
    expect(serialized).not.toContain("active-private");
    expect(serialized).not.toContain("private summary");
    expect(serialized).not.toContain("private-tag");
  });

  it("binds inventory to a stable generation and classifies all cleanup-ineligible cases as protected", async () => {
    const cases = createCases();
    addCase(cases, "builtin", { source: "builtin", status: "excluded" });
    addCase(cases, "active", { status: "active" });
    addCase(cases, "eligible", { status: "excluded" });
    addCase(cases, "recent", { status: "needs_review", updatedAt: RECENT });
    const { lifecycle } = runtime(cases);

    const first = (await lifecycle.inventory()).filter((item) => item.kind === "cases");
    const second = (await lifecycle.inventory()).filter((item) => item.kind === "cases");
    expect(second).toEqual(first);
    expect(new Set(first.map((item) => item.metadata?.lifecycleGeneration)).size).toBe(1);
    expect(first.map((item) => item.id)).not.toContain("builtin");
    expect(first.find((item) => item.metadata?.protection === "cleanup-eligible")?.managed).toBe(
      true,
    );
    for (const protection of ["builtin", "active", "other-protected"]) {
      expect(first.find((item) => item.metadata?.protection === protection)?.managed).toBe(false);
    }

    const preview = await lifecycle.retentionPreview(NOW);
    expect(
      preview.items.find((item) => item.resource.metadata?.protection === "cleanup-eligible"),
    ).toMatchObject({ decision: "retain", automatic: false, reason: "manual-only" });
    expect(
      preview.items
        .filter((item) => item.resource.metadata?.protection !== "cleanup-eligible")
        .every((item) => item.decision === "protected"),
    ).toBe(true);

    addCase(cases, "new-generation", { status: "active" });
    const drifted = (await lifecycle.inventory()).filter((item) => item.kind === "cases");
    expect(drifted[0]!.metadata?.lifecycleGeneration).not.toBe(
      first[0]!.metadata?.lifecycleGeneration,
    );
  });

  it("does not expose cases as a generic manual candidate", async () => {
    const cases = createCases();
    addCase(cases, "eligible", { status: "excluded" });
    const { lifecycle } = runtime(cases);

    const manual = await lifecycle.manualCleanupPreview();
    expect(manual.inventory.some((item) => item.kind === ("cases" as never))).toBe(false);
  });

  it.each([
    ["cleanup-eligible", { status: "excluded" as const, updatedAt: OLD }],
    ["builtin", { source: "builtin" as const, status: "excluded" as const, updatedAt: OLD }],
    ["active", { status: "active" as const, updatedAt: OLD }],
    ["other-protected", { status: "excluded" as const, updatedAt: RECENT }],
  ])(
    "fails mixed selected erasure closed before side effects for a %s case group",
    async (protection, caseOptions) => {
      const cases = createCases();
      addCase(cases, `case-${protection}`, caseOptions);
      const createErasurePlan = vi.fn(lifecycleCore.createErasurePlan);
      const core = { ...lifecycleCore, createErasurePlan };
      const log: HostLifecycleResource = {
        id: "managed-log",
        kind: "logs",
        bytes: 12,
        createdAt: OLD,
        managed: true,
      };
      const { lifecycle, base } = runtime(cases, [log], core);
      const caseTarget = (await lifecycle.inventory()).find(
        (item) => item.kind === "cases" && item.metadata?.protection === protection,
      )!;

      await expect(
        lifecycle.executeErasure({
          mode: "selected",
          selectedIds: [caseTarget.id, log.id],
          confirmed: true,
          requestedAt: NOW.toISOString(),
        }),
      ).rejects.toThrow("inventory-only");

      expect(createErasurePlan).not.toHaveBeenCalled();
      expect(base.effects).toEqual({ journal: 0, backup: 0, audit: 0, erase: 0 });
      expect(base.erased).toEqual([]);
      expect(cases.get(`case-${protection}`)).toBeDefined();
    },
  );

  it.each([
    ["cleanup-eligible", { status: "excluded" as const, updatedAt: OLD }],
    ["builtin", { source: "builtin" as const, status: "excluded" as const, updatedAt: OLD }],
    ["active", { status: "active" as const, updatedAt: OLD }],
    ["other-protected", { status: "excluded" as const, updatedAt: RECENT }],
  ])(
    "fails erase-all closed before plan or execution side effects for a %s-only case library",
    async (_protection, caseOptions) => {
      const cases = createCases();
      addCase(cases, `case-${_protection}`, caseOptions);
      const createErasurePlan = vi.fn(lifecycleCore.createErasurePlan);
      const core = { ...lifecycleCore, createErasurePlan };
      const log: HostLifecycleResource = {
        id: "managed-log",
        kind: "logs",
        bytes: 12,
        createdAt: OLD,
        managed: true,
      };
      const { lifecycle, base } = runtime(cases, [log], core);

      await expect(
        lifecycle.executeErasure({
          mode: "all",
          confirmed: true,
          confirmationPhrase: "ERASE ALL DATA",
          requestedAt: NOW.toISOString(),
        }),
      ).rejects.toThrow("inventory-only");

      expect(createErasurePlan).not.toHaveBeenCalled();
      expect(base.effects).toEqual({ journal: 0, backup: 0, audit: 0, erase: 0 });
      expect(base.erased).toEqual([]);
      expect(cases.get(`case-${_protection}`)).toBeDefined();
    },
  );

  it("bridges selected cleanup-eligible cases through backup and the CaseDao exact plan", async () => {
    const cases = createCases();
    addCase(cases, "bridge-delete", { status: "excluded" });
    const base = host();
    const backup = vi.fn(async () => undefined);
    const adapter = createCasesLifecycleAdapter({
      inventory: (now, staleDays) => cases.lifecycleInventory(now, staleDays),
      now: () => NOW,
      backup: { createBackup: backup },
      erasure: {
        assertErasable: async (targets) => {
          if (targets.some((target) => target.metadata?.protection !== "cleanup-eligible"))
            throw new Error("protected case group");
        },
        erase: async (_target, idempotencyKey) => {
          const id = `bridge-${idempotencyKey.replace(/[^A-Za-z0-9_-]/g, "-").slice(-120)}`;
          const plan =
            cases.getCleanupPlan(id) ?? cases.createCleanupPlan({ id, now: NOW.toISOString() });
          const result = cases.confirmCleanupPlan(plan.id, NOW.toISOString());
          if (result.status !== "completed" && result.status !== "already_completed")
            throw new Error(result.status);
        },
      },
    });
    const lifecycle = createDataLifecycleRuntime({
      configFile: configFile(),
      ...composeLifecycleHosts(base, [adapter]),
      core: lifecycleCore as never,
    });
    const target = (await lifecycle.inventory()).find(
      (item) => item.kind === "cases" && item.metadata?.protection === "cleanup-eligible",
    )!;

    await expect(
      lifecycle.executeErasure({
        mode: "selected",
        selectedIds: [target.id],
        confirmed: true,
        requestedAt: NOW.toISOString(),
      }),
    ).resolves.toMatchObject({ status: "completed" });
    expect(backup).toHaveBeenCalledTimes(1);
    expect(cases.get("bridge-delete")).toBeUndefined();
  });

  it("leaves the existing exact-plan case cleanup path authoritative", async () => {
    const cases = createCases();
    addCase(cases, "delete-through-case-cleanup", { status: "excluded" });
    const { lifecycle } = runtime(cases);
    await lifecycle.storageSummary(NOW);

    const plan = cases.createCleanupPlan({ id: "case-plan", now: NOW.toISOString() });
    expect(cases.confirmCleanupPlan(plan.id, NOW.toISOString())).toMatchObject({
      status: "completed",
      deletedIds: ["delete-through-case-cleanup"],
      inventoryDigest: plan.inventoryDigest,
    });
    expect(cases.get("delete-through-case-cleanup")).toBeUndefined();
  });
});
