import { describe, expect, it } from "vitest";
import {
  createDataLifecyclePolicy,
  createErasurePlan,
  createErasurePreview,
  ErasureExecutionError,
  executeErasurePlan,
} from "../src";
import type {
  ErasureExecutionPorts,
  ErasureJournal,
  ErasurePlan,
  ErasureTarget,
  LifecycleAuditEvent,
  LifecycleResource,
} from "../src";

const REQUESTED_AT = "2026-09-15T01:00:00.000Z";

function resource(id: string, managed = true): LifecycleResource {
  return {
    id,
    kind: id.startsWith("report") ? "reports" : "logs",
    bytes: 100,
    createdAt: "2026-09-01T00:00:00.000Z",
    managed,
  };
}

class MemoryJournal {
  value?: ErasureJournal;
  saves = 0;

  async load(planId: string): Promise<ErasureJournal | undefined> {
    return this.value?.planId === planId ? structuredClone(this.value) : undefined;
  }

  async save(journal: ErasureJournal): Promise<void> {
    this.saves += 1;
    this.value = structuredClone(journal);
  }
}

function ports(failEraseId?: string): {
  ports: ErasureExecutionPorts;
  journal: MemoryJournal;
  backups: string[];
  erasures: Array<[string, string]>;
  audits: Array<[LifecycleAuditEvent, string]>;
} {
  const journal = new MemoryJournal();
  const backups: string[] = [];
  const erasures: Array<[string, string]> = [];
  const audits: Array<[LifecycleAuditEvent, string]> = [];
  let failed = false;
  return {
    journal,
    backups,
    erasures,
    audits,
    ports: {
      journal,
      backup: {
        createBackup: async (_plan: ErasurePlan, key: string) => {
          backups.push(key);
        },
      },
      erasure: {
        erase: async (target: ErasureTarget, key: string) => {
          erasures.push([target.id, key]);
          if (target.id === failEraseId && !failed) {
            failed = true;
            throw new Error("disk busy");
          }
        },
      },
      audit: {
        record: async (event: LifecycleAuditEvent, key: string) => {
          audits.push([event, key]);
        },
      },
      clock: { now: () => new Date("2026-09-15T02:00:00.000Z") },
    },
  };
}

describe("erasure planning", () => {
  it("requires confirmation and the exact phrase for erase-all", () => {
    const policy = createDataLifecyclePolicy();
    expect(() =>
      createErasurePlan(
        { mode: "all", resources: [resource("log")], confirmed: false, requestedAt: REQUESTED_AT },
        policy,
      ),
    ).toThrow("explicit confirmation");
    expect(() =>
      createErasurePlan(
        {
          mode: "all",
          resources: [resource("log")],
          confirmed: true,
          confirmationPhrase: "wrong",
          requestedAt: REQUESTED_AT,
        },
        policy,
      ),
    ).toThrow("does not match");
  });

  it("previews managed targets and excluded source/remote objects before confirmation", () => {
    const preview = createErasurePreview({
      mode: "all",
      resources: [resource("log"), resource("external", false)],
    });
    expect(preview.targets.map((target) => target.id)).toEqual(["log"]);
    expect(preview.excluded.map((target) => target.id)).toEqual(["external"]);
    expect(preview.totalBytes).toBe(100);
  });

  it("skips backup and backup-created audit for rebuildable-only cleanup", () => {
    const index: LifecycleResource = {
      ...resource("index"),
      kind: "source-index",
      recovery: "rebuildable",
    };
    const plan = createErasurePlan(
      {
        mode: "selected",
        resources: [index],
        selectedIds: [index.id],
        confirmed: true,
        backupBeforeErase: true,
        requestedAt: REQUESTED_AT,
      },
      createDataLifecyclePolicy(),
    );
    expect(plan.backupTargets).toEqual([]);
    expect(plan.steps.map((step) => [step.kind, step.auditEvent])).toEqual([
      ["erase", undefined],
      ["audit", "resource-erased"],
      ["audit", "erasure-completed"],
    ]);
  });

  it("uses lifecycle policy recovery and rejects conflicting resource declarations", () => {
    const index: LifecycleResource = {
      ...resource("index"),
      kind: "source-index",
      recovery: "backup",
    };
    expect(() =>
      createErasurePlan(
        {
          mode: "selected",
          resources: [index],
          selectedIds: [index.id],
          confirmed: true,
          backupBeforeErase: true,
          requestedAt: REQUESTED_AT,
        },
        createDataLifecyclePolicy(),
      ),
    ).toThrow("recovery declaration conflicts with lifecycle policy");

    const undeclared: LifecycleResource = { ...resource("index"), kind: "source-index" };
    const plan = createErasurePlan(
      {
        mode: "selected",
        resources: [undeclared],
        selectedIds: [undeclared.id],
        confirmed: true,
        backupBeforeErase: true,
        requestedAt: REQUESTED_AT,
      },
      createDataLifecyclePolicy(),
    );
    expect(plan.targets).toMatchObject([{ id: "index", recovery: "rebuildable" }]);
    expect(plan.backupTargets).toEqual([]);
  });

  it("backs up only file resources in a mixed rebuildable cleanup", async () => {
    const report = resource("report-a");
    const index: LifecycleResource = {
      ...resource("index"),
      kind: "source-index",
      recovery: "rebuildable",
    };
    const plan = createErasurePlan(
      {
        mode: "selected",
        resources: [report, index],
        selectedIds: [report.id, index.id],
        confirmed: true,
        backupBeforeErase: true,
        requestedAt: REQUESTED_AT,
      },
      createDataLifecyclePolicy(),
    );
    expect(plan.backupTargets.map((target) => target.id)).toEqual([report.id]);
    const fixture = ports();
    await executeErasurePlan(plan, fixture.ports);
    expect(fixture.backups).toHaveLength(1);
    expect(fixture.audits.filter(([event]) => event.type === "backup-created")).toHaveLength(1);
    expect(fixture.erasures.map(([id]) => id).sort()).toEqual(["index", "report-a"]);
  });

  it("excludes unmanaged source/remote objects and puts backup before destructive steps", () => {
    const plan = createErasurePlan(
      {
        mode: "all",
        resources: [resource("log"), resource("external", false), resource("report-a")],
        confirmed: true,
        confirmationPhrase: "ERASE ALL DATA",
        requestedAt: REQUESTED_AT,
      },
      createDataLifecyclePolicy(),
    );
    expect(plan.targets.map((target) => target.id).sort()).toEqual(["log", "report-a"]);
    expect(plan.steps.map((step) => step.kind)).toEqual([
      "backup",
      "audit",
      "erase",
      "audit",
      "erase",
      "audit",
      "audit",
    ]);
    expect(plan.steps[0].kind).toBe("backup");
    expect(new Set(plan.steps.map((step) => step.idempotencyKey)).size).toBe(plan.steps.length);
  });

  it("can back up an explicitly selected exact set without using erase-all confirmation", () => {
    const plan = createErasurePlan(
      {
        mode: "selected",
        resources: [resource("log"), resource("report-a")],
        selectedIds: ["report-a"],
        confirmed: true,
        backupBeforeErase: true,
        requestedAt: REQUESTED_AT,
      },
      createDataLifecyclePolicy(),
    );
    expect(plan.targets.map((target) => target.id)).toEqual(["report-a"]);
    expect(plan.steps.map((step) => step.kind)).toEqual(["backup", "audit", "erase", "audit", "audit"]);
  });

  it("rejects unknown selected ids instead of silently broadening or narrowing scope", () => {
    expect(() =>
      createErasurePlan(
        {
          mode: "selected",
          resources: [resource("a")],
          selectedIds: ["a", "missing"],
          confirmed: true,
          requestedAt: REQUESTED_AT,
        },
        createDataLifecyclePolicy(),
      ),
    ).toThrow("unknown resource ids");
  });
});

describe("recoverable erasure journal", () => {
  it("persists failure and resumes without replaying successful steps", async () => {
    const plan = createErasurePlan(
      {
        mode: "all",
        resources: [resource("a"), resource("b")],
        confirmed: true,
        confirmationPhrase: "ERASE ALL DATA",
        requestedAt: REQUESTED_AT,
      },
      createDataLifecyclePolicy(),
    );
    const fixture = ports("b");
    let failure: ErasureExecutionError | undefined;
    try {
      await executeErasurePlan(plan, fixture.ports);
    } catch (error) {
      failure = error as ErasureExecutionError;
    }
    expect(failure).toBeInstanceOf(ErasureExecutionError);
    expect(failure?.journal.status).toBe("failed");
    expect(fixture.journal.value?.steps.some((step) => step.status === "failed")).toBe(true);
    const backupCallsAfterFailure = fixture.backups.length;
    const aCallsAfterFailure = fixture.erasures.filter(([id]) => id === "a").length;

    const completed = await executeErasurePlan(plan, fixture.ports);
    expect(completed.status).toBe("completed");
    expect(completed.steps.every((step) => step.status === "succeeded")).toBe(true);
    expect(
      fixture.audits.find(
        ([event]) => event.type === "resource-erased" && event.targetId === "a",
      )?.[0].target,
    ).toMatchObject({ id: "a", kind: "logs", bytes: 100 });
    expect(fixture.backups).toHaveLength(backupCallsAfterFailure);
    expect(fixture.erasures.filter(([id]) => id === "a")).toHaveLength(aCallsAfterFailure);
    expect(fixture.erasures.filter(([id]) => id === "b")).toHaveLength(2);
    const bKeys = fixture.erasures.filter(([id]) => id === "b").map(([, key]) => key);
    expect(new Set(bKeys).size).toBe(1);
  });

  it("returns a completed journal without invoking ports again", async () => {
    const plan = createErasurePlan(
      {
        mode: "selected",
        resources: [resource("a")],
        selectedIds: ["a"],
        confirmed: true,
        requestedAt: REQUESTED_AT,
      },
      createDataLifecyclePolicy(),
    );
    const fixture = ports();
    await executeErasurePlan(plan, fixture.ports);
    const eraseCalls = fixture.erasures.length;
    const auditCalls = fixture.audits.length;
    await executeErasurePlan(plan, fixture.ports);
    expect(fixture.erasures).toHaveLength(eraseCalls);
    expect(fixture.audits).toHaveLength(auditCalls);
  });
});
