import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as lifecycleCore from "../../data-lifecycle/src";
import {
  createDataLifecycleRuntime,
  createFileLifecycleHost,
  resolveLifecycleConfiguration,
  type HostLifecycleResource,
  type LifecycleExecutionPorts,
} from "../src/data-lifecycle-runtime";
import { createApplicationScheduler } from "../src/scheduler-runtime";

const roots: string[] = [];
const NOW = new Date("2026-09-15T00:00:00.000Z");

function config(value: unknown = { version: 1 }): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-lifecycle-config-"));
  roots.push(root);
  const file = path.join(root, "config.json");
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

function automaticCleanupConfig(): string {
  return config({
    version: 1,
    dataLifecycle: {
      autoCleanup: true,
      workspaceRetentionDays: 30,
      backupsKeep: 3,
      ticketRetentionDays: 0,
    },
  });
}

function resource(
  id: string,
  kind: HostLifecycleResource["kind"],
  overrides: Partial<HostLifecycleResource> = {},
): HostLifecycleResource {
  return {
    id,
    kind,
    bytes: 10,
    createdAt: "2026-07-01T00:00:00.000Z",
    managed: true,
    ...overrides,
  };
}

function memoryPorts(resources: HostLifecycleResource[]): LifecycleExecutionPorts & {
  erased: string[];
  backups: string[];
  audits: string[];
  journals: Map<string, Record<string, unknown>>;
} {
  const journals = new Map<string, Record<string, unknown>>();
  const erased: string[] = [];
  const backups: string[] = [];
  const audits: string[] = [];
  return {
    erased,
    backups,
    audits,
    journals,
    inventory: { listResources: async () => resources },
    journal: {
      load: async (planId) => journals.get(planId) as never,
      save: async (journal) => {
        journals.set(journal.planId, structuredClone(journal));
      },
      remove: async (planId) => {
        journals.delete(planId);
      },
    },
    backup: {
      createBackup: async (_plan, key) => {
        if (!backups.includes(key)) backups.push(key);
      },
    },
    erasure: {
      erase: async (target) => {
        erased.push(target.id);
      },
    },
    audit: {
      record: async (event) => {
        audits.push(event.type);
      },
    },
    clock: { now: () => NOW },
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("data lifecycle runtime configuration", () => {
  it("uses deletion-safe defaults and package budget defaults", () => {
    const resolved = resolveLifecycleConfiguration(config(), lifecycleCore as never) as {
      policy: {
        autoCleanup: boolean;
        rules: {
          logs: { mode: string; retentionDays: number; maxBytes: number };
          workspaces: { retentionDays: number };
        };
      };
      budgets: { freeDiskBytes: { softLimit?: number; hardLimit?: number } };
    };
    expect(resolved.policy.autoCleanup).toBe(false);
    expect(resolved.policy.rules.logs).toMatchObject({
      mode: "automatic",
      retentionDays: 7,
      maxBytes: 500 * 1024 * 1024,
    });
    expect(resolved.policy.rules.workspaces.retentionDays).toBe(30);
    expect(resolved.budgets.freeDiskBytes).toMatchObject({
      softLimit: 2 * 1024 ** 3,
      hardLimit: 1024 ** 3,
    });
  });

  it("maps the logging retention settings into the explicit automatic log policy", () => {
    const resolved = resolveLifecycleConfiguration(
      config({
        version: 1,
        logging: { retentionDays: 14, maxDirMb: 250 },
        dataLifecycle: { autoCleanup: true },
      }),
      lifecycleCore as never,
    ) as {
      policy: {
        autoCleanup: boolean;
        rules: {
          logs: { mode: string; retentionDays: number; maxBytes: number };
          reports: { mode: string };
          cases: { mode: string };
          audit: { mode: string };
          tickets: { mode: string };
        };
      };
    };

    expect(resolved.policy.autoCleanup).toBe(true);
    expect(resolved.policy.rules.logs).toEqual({
      mode: "automatic",
      retentionDays: 14,
      maxBytes: 250 * 1024 * 1024,
    });
    expect(resolved.policy.rules.reports.mode).toBe("permanent");
    expect(resolved.policy.rules.cases.mode).toBe("manual");
    expect(resolved.policy.rules.audit.mode).toBe("manual");
    expect(resolved.policy.rules.tickets.mode).toBe("permanent");
  });

  it("applies explicit per-kind retention overrides across all lifecycle owners", () => {
    const resolved = resolveLifecycleConfiguration(
      config({
        version: 1,
        logging: { retentionDays: 14, maxDirMb: 250 },
        dataLifecycle: {
          autoCleanup: true,
          rules: {
            attachments: { mode: "automatic", retentionDays: 5, maxBytes: 1024 },
            diagnostics: { mode: "automatic", keepLatest: 2 },
            "repository-clones": { mode: "manual", recovery: "rebuildable" },
            preferences: { mode: "manual", retentionDays: 90 },
          },
        },
      }),
      lifecycleCore as never,
    ) as { policy: { rules: Record<string, Record<string, unknown>> } };

    expect(resolved.policy.rules.attachments).toMatchObject({
      mode: "automatic",
      retentionDays: 5,
      maxBytes: 1024,
    });
    expect(resolved.policy.rules.diagnostics).toMatchObject({ mode: "automatic", keepLatest: 2 });
    expect(resolved.policy.rules["repository-clones"]).toMatchObject({
      mode: "manual",
      recovery: "rebuildable",
    });
    expect(resolved.policy.rules.preferences).toMatchObject({ mode: "manual", retentionDays: 90 });
    expect(resolved.policy.rules.logs).toMatchObject({ retentionDays: 14, maxBytes: 250 * 1024 * 1024 });
  });

  it("rejects semantically inverted budget thresholds", () => {
    expect(() =>
      resolveLifecycleConfiguration(
        config({
          version: 1,
          budgets: {
            freeDiskBytes: {
              softLimit: 512 * 1024 ** 2,
              hardLimit: 1024 ** 3,
              softAction: "warn",
              hardAction: "reject",
            },
          },
        }),
        lifecycleCore as never,
      ),
    ).toThrow("out of order");
  });

  it("exposes the configured attachment throughput limit to host downloaders", () => {
    const runtime = createDataLifecycleRuntime({
      configFile: config({
        version: 1,
        budgets: {
          attachmentBytesPerSecond: { softLimit: 2_048, softAction: "throttle" },
        },
      }),
      ...memoryPorts([]),
      core: lifecycleCore as never,
    });

    expect(runtime.budgetLimits("attachmentBytesPerSecond")).toEqual({
      softLimit: 2_048,
      hardLimit: undefined,
    });
    expect(runtime.budgetLimits("attachmentBytes")).toMatchObject({
      softLimit: 100 * 1024 ** 2,
      hardLimit: 2 * 1024 ** 3,
    });
  });
});

describe("data lifecycle storage summary", () => {
  it("returns stable aggregate totals without resource identity or local metadata", async () => {
    const runtime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...memoryPorts([
        resource("secret-log-file", "logs", {
          bytes: 11,
          lastAccessedAt: "2026-07-01T00:00:00.000Z",
          metadata: { path: "/private/logs/secret-log-file" },
        }),
        resource("customer-report", "reports", {
          bytes: 13,
          metadata: { path: "/private/reports/customer-report" },
        }),
        resource("active-workspace", "workspaces", {
          bytes: 17,
          taskState: "RUNNING",
          terminalAt: undefined,
          metadata: { path: "/private/workspaces/active-workspace" },
        }),
      ]),
      core: lifecycleCore as never,
    });

    const summary = await runtime.storageSummary(NOW);
    const byKind = Object.fromEntries(
      summary.categories.map((category) => [category.kind, category]),
    );

    expect(summary.generatedAt).toBe(NOW.toISOString());
    expect((await runtime.storageSummary()).generatedAt).toBe(NOW.toISOString());
    expect((await runtime.retentionPreview()).generatedAt).toBe(NOW.toISOString());
    expect(summary.totals).toEqual({
      itemCount: 3,
      totalBytes: 41,
      retainedBytes: 13,
      protectedBytes: 17,
      automaticDeletableBytes: 11,
      byteEstimateBasis: "filesystem-bytes",
      automaticDeletableByteEstimateBasis: "filesystem-bytes",
      retainedOrProtectedByteEstimateBasis: "filesystem-bytes",
      unknownByteItemCount: 0,
    });
    expect(byKind.logs).toMatchObject({
      itemCount: 1,
      totalBytes: 11,
      automaticDeletableBytes: 11,
    });
    expect(byKind.reports).toMatchObject({ itemCount: 1, totalBytes: 13, retainedBytes: 13 });
    expect(byKind.workspaces).toMatchObject({ itemCount: 1, totalBytes: 17, protectedBytes: 17 });
    expect(byKind.tickets).toMatchObject({
      itemCount: 0,
      totalBytes: 0,
      byteEstimateBasis: "filesystem-bytes",
      automaticDeletableByteEstimateBasis: "filesystem-bytes",
      retainedOrProtectedByteEstimateBasis: "filesystem-bytes",
    });
    expect(summary.categories).toHaveLength(12);

    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("secret-log-file");
    expect(serialized).not.toContain("customer-report");
    expect(serialized).not.toContain("active-workspace");
    expect(serialized).not.toContain("/private/");
    expect(serialized).not.toContain("metadata");
  });
});

describe("manual application-owned cleanup", () => {
  it("returns opaque exact candidates only for managed cleanup kinds and requires the preview digest", async () => {
    const ports = memoryPorts([
      resource("clone-cache-private", "repository-clones", {
        bytes: 11,
        metadata: { path: "/private/repos/clone-cache-private" },
      }),
      resource("diagnostic-private", "diagnostics", {
        bytes: 13,
        metadata: { path: "/private/diagnostics/diagnostic-private" },
      }),
      resource("report-application-owned", "reports", {
        bytes: 17,
        metadata: { path: "/private/reports/report-application-owned" },
      }),
      resource("unmanaged-diagnostic", "diagnostics", {
        bytes: 19,
        managed: false,
        metadata: { path: "/outside/diagnostics/unmanaged-diagnostic" },
      }),
    ]);
    const runtime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...ports,
      core: lifecycleCore as never,
    });

    const preview = await runtime.manualCleanupPreview();
    expect(preview).toMatchObject({ candidateCount: 3, totalBytes: 41 });
    expect(preview.inventory.map((candidate) => candidate.kind).sort()).toEqual([
      "diagnostics",
      "reports",
      "repository-clones",
    ]);
    expect(preview.inventory.every((candidate) => /^[a-f0-9]{64}$/.test(candidate.handle))).toBe(
      true,
    );
    const serialized = JSON.stringify(preview);
    expect(serialized).not.toContain("clone-cache-private");
    expect(serialized).not.toContain("diagnostic-private");
    expect(serialized).not.toContain("report-application-owned");
    expect(serialized).not.toContain("/private/");

    await expect(
      runtime.confirmManualCleanup({
        inventoryDigest: "0".repeat(64),
        handles: [preview.inventory[0]!.handle],
        confirmed: true,
        requestedAt: NOW.toISOString(),
      }),
    ).rejects.toThrow("inventory changed");
    expect(ports.erased).toEqual([]);

    const selected = preview.inventory.find((candidate) => candidate.kind === "reports")!;
    await expect(
      runtime.confirmManualCleanup({
        inventoryDigest: preview.inventoryDigest,
        handles: [selected.handle],
        confirmed: true,
        requestedAt: NOW.toISOString(),
      }),
    ).resolves.toEqual({ status: "completed", erasedCount: 1, totalBytes: 17 });
    expect(ports.backups).toHaveLength(1);
    expect(ports.erased).toEqual(["report-application-owned"]);
    expect(ports.audits).toEqual(["backup-created", "resource-erased", "erasure-completed"]);
  });

  it("claims identical concurrent confirmations so only one backup and audit sequence succeeds", async () => {
    const ports = memoryPorts([resource("diagnostic", "diagnostics")]);
    let releaseBackup!: () => void;
    const backupReleased = new Promise<void>((resolve) => {
      releaseBackup = resolve;
    });
    let backupStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      backupStarted = resolve;
    });
    ports.backup.createBackup = async (_plan, key) => {
      ports.backups.push(key);
      backupStarted();
      await backupReleased;
    };
    const runtime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...ports,
      core: lifecycleCore as never,
    });
    const preview = await runtime.manualCleanupPreview();
    const request = {
      inventoryDigest: preview.inventoryDigest,
      handles: [preview.inventory[0]!.handle],
      confirmed: true,
      requestedAt: NOW.toISOString(),
    };

    const first = runtime.confirmManualCleanup(request);
    await started;
    await expect(runtime.confirmManualCleanup(request)).rejects.toThrow(
      "manual cleanup conflict: confirmation is already claimed",
    );
    releaseBackup();
    await expect(first).resolves.toEqual({ status: "completed", erasedCount: 1, totalBytes: 10 });

    expect(ports.backups).toHaveLength(1);
    expect(ports.erased).toEqual(["diagnostic"]);
    expect(ports.audits).toEqual(["backup-created", "resource-erased", "erasure-completed"]);
    await expect(runtime.confirmManualCleanup(request)).rejects.toThrow(
      "manual cleanup conflict: confirmation is already claimed",
    );
  });

  it("persists the exact manual cleanup plan and resumes it after a partial failure and restart", async () => {
    const ports = memoryPorts([
      resource("diagnostic-a", "diagnostics"),
      resource("diagnostic-b", "diagnostics"),
    ]);
    const erase = ports.erasure.erase;
    let failSecondTarget = true;
    ports.erasure.erase = vi.fn(async (target, key) => {
      if (target.id === "diagnostic-b" && failSecondTarget) {
        failSecondTarget = false;
        throw new Error("simulated process interruption");
      }
      await erase(target, key);
    });
    const firstRuntime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...ports,
      core: lifecycleCore as never,
    });
    const preview = await firstRuntime.manualCleanupPreview();
    const request = {
      inventoryDigest: preview.inventoryDigest,
      handles: preview.inventory.map((candidate) => candidate.handle),
      confirmed: true,
      requestedAt: "2026-09-15T01:02:03.000Z",
    };

    await expect(firstRuntime.confirmManualCleanup(request)).rejects.toThrow("erasure step");
    const durableClaim = ports.journals.get("manual-cleanup-current-claim-v1") as {
      status: string;
      inventoryDigest: string;
      selectedHandles: string[];
      requestedAt: string;
      erasurePlanId: string;
      erasurePlan: { id: string };
    };
    expect(durableClaim).toMatchObject({
      status: "failed",
      inventoryDigest: preview.inventoryDigest,
      selectedHandles: [...request.handles].sort(),
      requestedAt: request.requestedAt,
    });
    expect(durableClaim.erasurePlan.id).toBe(durableClaim.erasurePlanId);
    expect(ports.backups).toHaveLength(1);
    expect(ports.audits).toEqual(["backup-created", "resource-erased"]);

    const restartedRuntime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...ports,
      core: lifecycleCore as never,
    });
    await expect(
      restartedRuntime.confirmManualCleanup({
        ...request,
        inventoryDigest: "f".repeat(64),
      }),
    ).rejects.toThrow("manual cleanup conflict: confirmation differs from durable claim");
    await expect(
      restartedRuntime.confirmManualCleanup({
        ...request,
        handles: [request.handles[0]!],
      }),
    ).rejects.toThrow("manual cleanup conflict: confirmation differs from durable claim");

    await expect(
      restartedRuntime.confirmManualCleanup({
        ...request,
        requestedAt: "2026-09-16T09:09:09.000Z",
      }),
    ).resolves.toEqual({ status: "completed", erasedCount: 2, totalBytes: 20 });

    expect(ports.backups).toHaveLength(1);
    expect(ports.erased).toEqual(["diagnostic-a", "diagnostic-b"]);
    expect(ports.audits).toEqual([
      "backup-created",
      "resource-erased",
      "resource-erased",
      "erasure-completed",
    ]);
    expect(ports.journals.has("manual-cleanup-current-claim-v1")).toBe(false);
    expect(ports.journals.get(durableClaim.erasurePlanId)).toMatchObject({
      planId: durableClaim.erasurePlanId,
      status: "completed",
    });
  });

  it("resumes a file-backed manual cleanup claim from the lifecycle journal after restart", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-manual-cleanup-restart-"));
    roots.push(root);
    const diagnostics = path.join(root, "diagnostics");
    const backups = path.join(root, "backups");
    const firstDiagnostic = path.join(diagnostics, "a.zip");
    const secondDiagnostic = path.join(diagnostics, "b.zip");
    fs.mkdirSync(diagnostics, { recursive: true });
    fs.writeFileSync(firstDiagnostic, "first");
    fs.writeFileSync(secondDiagnostic, "second");
    const append = vi.fn();
    const hostOptions = {
      root,
      roots: { diagnostics, backups },
      audit: { append },
      clock: { now: () => NOW },
    };
    const firstHost = createFileLifecycleHost(hostOptions);
    const erase = firstHost.erasure.erase;
    let failSecondTarget = true;
    firstHost.erasure.erase = vi.fn(async (target, key) => {
      if (target.id === "diagnostics:b.zip" && failSecondTarget) {
        failSecondTarget = false;
        throw new Error("simulated crash after partial erasure");
      }
      await erase(target, key);
    });
    const configFile = automaticCleanupConfig();
    const firstRuntime = createDataLifecycleRuntime({
      configFile,
      ...firstHost,
      core: lifecycleCore as never,
    });
    const preview = await firstRuntime.manualCleanupPreview();
    const request = {
      inventoryDigest: preview.inventoryDigest,
      handles: preview.inventory.map((candidate) => candidate.handle),
      confirmed: true,
      requestedAt: "2026-09-15T02:03:04.000Z",
    };

    await expect(firstRuntime.confirmManualCleanup(request)).rejects.toThrow("erasure step");
    expect(fs.existsSync(firstDiagnostic)).toBe(false);
    expect(fs.existsSync(secondDiagnostic)).toBe(true);
    const journalRoot = path.join(root, "lifecycle-journal");
    const journalsAfterFailure = fs.readdirSync(journalRoot).map(
      (name) =>
        JSON.parse(fs.readFileSync(path.join(journalRoot, name), "utf8")) as {
          kind?: string;
          status: string;
          erasurePlanId?: string;
        },
    );
    const durableClaim = journalsAfterFailure.find(
      (journal) => journal.kind === "manual-cleanup-claim",
    );
    expect(durableClaim).toMatchObject({ status: "failed" });
    expect(journalsAfterFailure).toContainEqual(
      expect.objectContaining({ planId: durableClaim!.erasurePlanId, status: "failed" }),
    );

    const restartedRuntime = createDataLifecycleRuntime({
      configFile,
      ...createFileLifecycleHost(hostOptions),
      core: lifecycleCore as never,
    });
    await expect(
      restartedRuntime.confirmManualCleanup({
        ...request,
        requestedAt: "2026-09-17T00:00:00.000Z",
      }),
    ).resolves.toEqual({ status: "completed", erasedCount: 2, totalBytes: 11 });

    expect(fs.existsSync(secondDiagnostic)).toBe(false);
    expect(fs.readdirSync(path.join(backups, "lifecycle-erasure"))).toHaveLength(1);
    const actions = append.mock.calls.map(([entry]) => entry.action);
    expect(actions.filter((action) => action === "data.lifecycle.backup-created")).toHaveLength(1);
    expect(actions.filter((action) => action === "data.lifecycle.resource-erased")).toHaveLength(2);
    expect(actions.filter((action) => action === "data.lifecycle.erasure-completed")).toHaveLength(
      1,
    );
    const journalsAfterCompletion = fs.readdirSync(journalRoot).map(
      (name) =>
        JSON.parse(fs.readFileSync(path.join(journalRoot, name), "utf8")) as {
          kind?: string;
          status: string;
        },
    );
    expect(journalsAfterCompletion.some((journal) => journal.kind === "manual-cleanup-claim")).toBe(
      false,
    );
    expect(journalsAfterCompletion).toContainEqual(
      expect.objectContaining({ status: "completed" }),
    );
  });

  it("recovers a terminal manual cleanup claim after a crash before claim removal without replaying side effects", async () => {
    const ports = memoryPorts([resource("diagnostic", "diagnostics")]);
    const remove = ports.journal.remove;
    let failClaimRemoval = true;
    ports.journal.remove = vi.fn(async (planId) => {
      if (planId === "manual-cleanup-current-claim-v1" && failClaimRemoval) {
        failClaimRemoval = false;
        throw new Error("simulated crash before claim removal");
      }
      await remove(planId);
    });
    const firstRuntime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...ports,
      core: lifecycleCore as never,
    });
    const preview = await firstRuntime.manualCleanupPreview();
    const request = {
      inventoryDigest: preview.inventoryDigest,
      handles: [preview.inventory[0]!.handle],
      confirmed: true,
      requestedAt: NOW.toISOString(),
    };

    await expect(firstRuntime.confirmManualCleanup(request)).rejects.toThrow(
      "simulated crash before claim removal",
    );
    expect(ports.journals.get("manual-cleanup-current-claim-v1")).toMatchObject({
      status: "completed",
    });
    expect(ports.backups).toHaveLength(1);
    expect(ports.audits).toEqual(["backup-created", "resource-erased", "erasure-completed"]);

    const restartedRuntime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...ports,
      core: lifecycleCore as never,
    });
    await expect(restartedRuntime.confirmManualCleanup(request)).resolves.toEqual({
      status: "completed",
      erasedCount: 1,
      totalBytes: 10,
    });

    expect(ports.backups).toHaveLength(1);
    expect(ports.erased).toEqual(["diagnostic"]);
    expect(ports.audits).toEqual(["backup-created", "resource-erased", "erasure-completed"]);
    expect(ports.journals.has("manual-cleanup-current-claim-v1")).toBe(false);
  });

  it("treats a selected target disappearing during a new plan as a conflict and removes partial backup staging", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-lifecycle-backup-failure-"));
    roots.push(root);
    const diagnostics = path.join(root, "diagnostics");
    const backups = path.join(root, "backups");
    const firstDiagnostic = path.join(diagnostics, "a-first.zip");
    const missingDiagnostic = path.join(diagnostics, "z-missing.zip");
    fs.mkdirSync(diagnostics, { recursive: true });
    fs.writeFileSync(firstDiagnostic, "first");
    fs.writeFileSync(missingDiagnostic, "missing");
    const append = vi.fn();
    const host = createFileLifecycleHost({
      root,
      roots: { diagnostics, backups },
      audit: { append },
      clock: { now: () => NOW },
    });
    const cachedResources = [...(await host.inventory.listResources())];
    const runtime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...host,
      inventory: { listResources: async () => cachedResources },
      core: lifecycleCore as never,
    });
    const preview = await runtime.manualCleanupPreview();
    fs.rmSync(missingDiagnostic);

    await expect(
      runtime.confirmManualCleanup({
        inventoryDigest: preview.inventoryDigest,
        handles: preview.inventory.map((candidate) => candidate.handle),
        confirmed: true,
        requestedAt: NOW.toISOString(),
      }),
    ).rejects.toThrow("manual cleanup conflict: selected target is missing");

    const backupRoot = path.join(backups, "lifecycle-erasure");
    expect(fs.existsSync(firstDiagnostic)).toBe(true);
    expect(fs.existsSync(backupRoot) ? fs.readdirSync(backupRoot) : []).toEqual([]);
    expect(append).not.toHaveBeenCalled();
  });

  it("removes only a bounded batch of stale lifecycle staging directories", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-lifecycle-stale-staging-"));
    roots.push(root);
    const diagnostics = path.join(root, "diagnostics");
    const backups = path.join(root, "backups");
    const diagnostic = path.join(diagnostics, "diagnostic.zip");
    fs.mkdirSync(diagnostics, { recursive: true });
    fs.writeFileSync(diagnostic, "data");
    const host = createFileLifecycleHost({
      root,
      roots: { diagnostics, backups },
      audit: { append: vi.fn() },
      clock: { now: () => NOW },
    });
    const target = (await host.inventory.listResources())[0]!;
    const backupRoot = path.join(backups, "lifecycle-erasure");
    fs.mkdirSync(backupRoot, { recursive: true });
    const staleAt = new Date(NOW.getTime() - 2 * 24 * 60 * 60 * 1000);
    for (let index = 0; index < 20; index += 1) {
      const staging = path.join(
        backupRoot,
        `${index.toString(16).padStart(64, "0")}.staging-old-${index}`,
      );
      fs.mkdirSync(staging);
      fs.writeFileSync(path.join(staging, "partial"), "partial");
      fs.utimesSync(staging, staleAt, staleAt);
    }
    const recent = path.join(backupRoot, `${"f".repeat(64)}.staging-recent`);
    fs.mkdirSync(recent);
    fs.utimesSync(recent, NOW, NOW);

    await host.backup.createBackup(
      {
        id: "stale-staging-plan",
        createdAt: NOW.toISOString(),
        mode: "selected",
        totalBytes: target.bytes,
        targets: [target],
        steps: [],
      },
      "stale-staging-backup",
    );

    const remainingStale = fs
      .readdirSync(backupRoot)
      .filter((name) => name.includes(".staging-old-"));
    expect(remainingStale).toHaveLength(4);
    expect(fs.existsSync(recent)).toBe(true);
  });

  it("cleans only reports under the application-owned reports root", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-lifecycle-managed-reports-"));
    roots.push(root);
    const reports = path.join(root, "reports");
    const externalReports = path.join(root, "external-reports");
    const backups = path.join(root, "backups");
    const ownedReportDirectory = path.join(reports, "MX-100");
    const ownedReport = path.join(ownedReportDirectory, "report.md");
    const externalReport = path.join(externalReports, "customer-report.md");
    const directoryCreatedAt = new Date("2026-01-01T00:00:00.000Z");
    const reportUpdatedAt = new Date("2026-09-16T12:34:56.000Z");
    fs.mkdirSync(ownedReportDirectory, { recursive: true });
    fs.mkdirSync(externalReports, { recursive: true });
    fs.writeFileSync(ownedReport, "owned");
    fs.utimesSync(ownedReport, reportUpdatedAt, reportUpdatedAt);
    fs.utimesSync(ownedReportDirectory, directoryCreatedAt, directoryCreatedAt);
    fs.writeFileSync(externalReport, "external");
    const append = vi.fn();
    const host = createFileLifecycleHost({
      root,
      roots: { reports, backups },
      audit: { append },
      clock: { now: () => NOW },
    });
    const runtime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...host,
      core: lifecycleCore as never,
    });

    const preview = await runtime.manualCleanupPreview();
    expect(preview).toMatchObject({ candidateCount: 1, totalBytes: 5 });
    expect(preview.inventory).toMatchObject([
      { kind: "reports", bytes: 5, lastAccessedAt: reportUpdatedAt.toISOString() },
    ]);
    expect(JSON.stringify(preview)).not.toContain("MX-100");
    expect(JSON.stringify(preview)).not.toContain("customer-report");
    expect(JSON.stringify(preview)).not.toContain(root);

    await expect(
      runtime.confirmManualCleanup({
        inventoryDigest: preview.inventoryDigest,
        handles: [preview.inventory[0]!.handle],
        confirmed: true,
        requestedAt: NOW.toISOString(),
      }),
    ).resolves.toEqual({ status: "completed", erasedCount: 1, totalBytes: 5 });

    expect(fs.existsSync(ownedReportDirectory)).toBe(false);
    expect(fs.existsSync(externalReport)).toBe(true);
    expect(fs.readdirSync(path.join(backups, "lifecycle-erasure"))).toHaveLength(1);
    expect(JSON.stringify(append.mock.calls)).not.toContain(root);
  });

  it("rejects a preview confirmation when an application-owned tree changes without changing its total bytes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-lifecycle-manual-generation-"));
    roots.push(root);
    const repositories = path.join(root, "repository-clones");
    const backups = path.join(root, "backups");
    const clone = path.join(repositories, "repo-cache");
    const source = path.join(clone, "source.txt");
    fs.mkdirSync(clone, { recursive: true });
    fs.writeFileSync(source, "before");
    const host = createFileLifecycleHost({
      root,
      roots: { "repository-clones": repositories, backups },
      audit: { append: vi.fn() },
      clock: { now: () => NOW },
    });
    const runtime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...host,
      core: lifecycleCore as never,
    });

    const preview = await runtime.manualCleanupPreview();
    expect(preview.candidateCount).toBe(1);
    fs.writeFileSync(source, "after!");

    await expect(
      runtime.confirmManualCleanup({
        inventoryDigest: preview.inventoryDigest,
        handles: [preview.inventory[0]!.handle],
        confirmed: true,
        requestedAt: NOW.toISOString(),
      }),
    ).rejects.toThrow("inventory changed");
    expect(fs.existsSync(clone)).toBe(true);
  });

  it("excludes a symlinked managed root and refuses a crafted erase through it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-lifecycle-symlink-root-"));
    roots.push(root);
    const diagnostics = path.join(root, "diagnostics");
    const backups = path.join(root, "backups");
    const external = path.join(root, "external");
    const externalDiagnostic = path.join(external, "private.zip");
    fs.mkdirSync(external, { recursive: true });
    fs.writeFileSync(externalDiagnostic, "private");
    fs.symlinkSync(external, diagnostics, "dir");
    const host = createFileLifecycleHost({
      root,
      roots: { diagnostics, backups },
      audit: { append: vi.fn() },
      clock: { now: () => NOW },
    });

    await expect(host.inventory.listResources()).resolves.toEqual([]);
    await expect(
      host.erasure.erase(
        {
          id: "diagnostics:private.zip",
          kind: "diagnostics",
          bytes: 7,
          metadata: { path: path.join(diagnostics, "private.zip") },
        },
        "symlink-root",
      ),
    ).rejects.toThrow("managed root");
    expect(fs.existsSync(externalDiagnostic)).toBe(true);
  });

  it("refuses a changed file-host target and redacts paths from lifecycle audit payloads", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-lifecycle-manual-host-"));
    roots.push(root);
    const diagnostics = path.join(root, "diagnostics");
    const backups = path.join(root, "backups");
    const diagnostic = path.join(diagnostics, "private-diagnostic.zip");
    fs.mkdirSync(diagnostics, { recursive: true });
    fs.writeFileSync(diagnostic, "before");
    const append = vi.fn();
    const host = createFileLifecycleHost({
      root,
      roots: { diagnostics, backups },
      audit: { append },
      clock: { now: () => NOW },
    });
    const target = (await host.inventory.listResources())[0]!;
    fs.appendFileSync(diagnostic, "-after");

    await expect(
      host.erasure.erase(
        { id: target.id, kind: target.kind, bytes: target.bytes, metadata: target.metadata },
        "changed-target",
      ),
    ).rejects.toThrow("changed target");
    expect(fs.existsSync(diagnostic)).toBe(true);

    await host.audit.record(
      {
        type: "resource-erased",
        planId: "manual-plan",
        targetId: target.id,
        target: {
          id: target.id,
          kind: target.kind,
          bytes: target.bytes,
          metadata: target.metadata,
        },
        occurredAt: NOW.toISOString(),
      },
      "redacted-audit",
    );
    const payload = append.mock.calls[0]![0]!.payload;
    expect(JSON.stringify(payload)).not.toContain(root);
    expect(payload).toMatchObject({ target: { id: target.id, kind: "diagnostics", bytes: 6 } });
  });
});

describe("scheduler budget enforcement", () => {
  it("warns on a soft disk budget but only the hard budget blocks new ticket pulls", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-lifecycle-scheduler-"));
    roots.push(root);
    const configFile = path.join(root, "config.json");
    const observed = (() => {
      const stat = fs.statfsSync(root);
      return Number(stat.bavail) * Number(stat.bsize);
    })();
    const writeBudget = (hard: boolean): void => {
      fs.writeFileSync(
        configFile,
        JSON.stringify({
          version: 1,
          jira: { instanceUrl: "https://jira.example", defaultProject: "MX" },
          scheduler: { jobs: { "ticket.pullIncremental": { enabled: true } } },
          budgets: {
            freeDiskBytes: {
              softLimit: observed + 10 * 1024 ** 3,
              hardLimit: hard ? observed + 5 * 1024 ** 3 : Math.max(0, observed - 10 * 1024 ** 3),
              softAction: "warn-low-disk",
              hardAction: "reject-new-task",
            },
          },
        }),
      );
    };
    writeBudget(false);
    const ports = memoryPorts([]);
    const dataLifecycle = createDataLifecycleRuntime({
      configFile,
      ...ports,
      core: lifecycleCore as never,
    });
    const ticket = { pull: vi.fn(async () => undefined) };
    const scheduler = createApplicationScheduler({
      configFile,
      workspaceRoot: root,
      mcpManager: { runHealthCheck: vi.fn(async () => undefined) },
      ticket,
      sourceIndex: {
        scheduledSync: vi.fn(async () => ({ performed: false, repositoryIds: [] })),
        scheduledIndex: vi.fn(async () => ({ performed: false, repositoryIds: [] })),
      },
      logDownload: { cleanup: vi.fn(() => ({ deleted: 0, reclaimedBytes: 0 })) },
      dataLifecycle,
      cases: {
        govern: vi.fn(() => ({ downgraded: [], excluded: [], reviewRequired: [] })),
      },
      registry: {
        queueCounts: vi.fn(() => ({ queued: 0, running: 0, waitingHuman: 0, paused: 0 })),
        queueSnapshot: vi.fn(() => ({
          paused: false,
          maxConcurrentTasks: 3,
          queued: [],
          waitingLock: [],
        })),
        tick: vi.fn(),
      },
      broadcast: vi.fn(),
    });

    expect(scheduler.status("ticket.pullIncremental")).toMatchObject({ enabled: true });
    await scheduler.runNow("disk.watermark");
    await scheduler.runNow("ticket.pullIncremental");
    expect(ticket.pull).toHaveBeenCalledTimes(1);
    expect(scheduler.status("disk.watermark")).toMatchObject({ lastReason: "soft:warn-low-disk" });

    writeBudget(true);
    await scheduler.runNow("disk.watermark");
    await scheduler.runNow("ticket.pullIncremental");
    expect(ticket.pull).toHaveBeenCalledTimes(1);
    expect(scheduler.status("disk.watermark")).toMatchObject({
      lastReason: "hard:reject-new-task",
    });
    expect(scheduler.status("ticket.pullIncremental")).toMatchObject({
      lastResult: "skipped",
      lastReason: "disk_watermark",
    });
  });
});

describe("data lifecycle runtime safety and recovery", () => {
  it("does not delete by default and excludes active or unmanaged resources from erasure", async () => {
    const ports = memoryPorts([
      resource("old-log", "logs"),
      resource("running", "workspaces", { taskState: "RUNNING", terminalAt: undefined }),
      resource("external", "repository-clones", { managed: false }),
    ]);
    const runtime = createDataLifecycleRuntime({
      configFile: config(),
      ...ports,
      core: lifecycleCore as never,
    });

    const scheduled = await runtime.runScheduledRetention(NOW);
    expect(scheduled.preview.items.find((item) => item.resource.id === "old-log")).toMatchObject({
      decision: "retain",
      reason: "manual-only",
    });
    expect(ports.erased).toEqual([]);

    const preview = await runtime.previewErasure("all");
    expect(preview.targets.map((target) => target.id)).toEqual(["old-log"]);
    expect(preview.excluded.map((entry) => entry.id).sort()).toEqual(["external", "running"]);
  });

  it("persists an idempotent pending workspace plan without premature deletion and still auto-cleans other categories", async () => {
    const ports = memoryPorts([
      resource("expired-workspace", "workspaces", {
        taskState: "TERMINAL",
        terminalAt: "2026-07-01T00:00:00.000Z",
        metadata: { path: "/managed/workspaces/expired-workspace" },
      }),
      resource("expired-log", "logs", { lastAccessedAt: "2026-07-01T00:00:00.000Z" }),
    ]);
    const runtime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...ports,
      core: lifecycleCore as never,
    });

    const first = await runtime.runScheduledRetention(NOW);
    const second = await runtime.runScheduledRetention(NOW);

    expect(first.pendingWorkspaceCleanup).toMatchObject({
      kind: "workspace-cleanup",
      status: "pending",
      source: "scheduled-retention",
      confirmationAttempts: 0,
      targets: [{ id: "expired-workspace", kind: "workspaces" }],
    });
    expect(second.pendingWorkspaceCleanup?.planId).toBe(first.pendingWorkspaceCleanup?.planId);
    expect(await runtime.pendingWorkspaceCleanup()).toMatchObject({
      planId: first.pendingWorkspaceCleanup?.planId,
      status: "pending",
      createdAt: NOW.toISOString(),
      lastObservedAt: NOW.toISOString(),
    });
    expect(ports.erased).toEqual(["expired-log"]);
  });

  it("deletes only the exact pending workspace items after explicit confirmation", async () => {
    const ports = memoryPorts([
      resource("workspace-a", "workspaces", {
        taskState: "TERMINAL",
        terminalAt: "2026-07-01T00:00:00.000Z",
        metadata: { path: "/managed/workspaces/a" },
      }),
      resource("workspace-b", "workspaces", {
        taskState: "TERMINAL",
        terminalAt: "2026-07-01T00:00:00.000Z",
        metadata: { path: "/managed/workspaces/b" },
      }),
    ]);
    const runtime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...ports,
      core: lifecycleCore as never,
    });
    const scheduled = await runtime.runScheduledRetention(NOW);
    const pending = scheduled.pendingWorkspaceCleanup!;

    await expect(
      runtime.confirmPendingWorkspaceCleanup({
        planId: pending.planId,
        itemIds: ["workspace-a", "workspace-b"],
        confirmed: false,
      }),
    ).rejects.toThrow("explicit confirmation");
    await expect(
      runtime.confirmPendingWorkspaceCleanup({
        planId: pending.planId,
        itemIds: ["workspace-a"],
        confirmed: true,
      }),
    ).rejects.toThrow("exact pending items");

    await expect(
      runtime.confirmPendingWorkspaceCleanup({
        planId: pending.planId,
        itemIds: ["workspace-b", "workspace-a"],
        confirmed: true,
        requestedAt: NOW.toISOString(),
      }),
    ).resolves.toMatchObject({ status: "completed" });
    expect(ports.erased).toEqual(["workspace-a", "workspace-b"]);
    expect(await runtime.pendingWorkspaceCleanup()).toMatchObject({
      planId: pending.planId,
      status: "completed",
      confirmationAttempts: 1,
    });
  });

  it("rejects confirmation of a cancelled workspace cleanup generation", async () => {
    const ports = memoryPorts([
      resource("workspace", "workspaces", {
        taskState: "TERMINAL",
        terminalAt: "2026-07-01T00:00:00.000Z",
        metadata: { path: "/managed/workspaces/workspace" },
      }),
    ]);
    const runtime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...ports,
      core: lifecycleCore as never,
    });
    const pending = (await runtime.runScheduledRetention(NOW)).pendingWorkspaceCleanup!;

    await expect(
      runtime.cancelPendingWorkspaceCleanup({
        planId: pending.planId,
        itemIds: ["workspace"],
        requestedAt: NOW.toISOString(),
      }),
    ).resolves.toMatchObject({ status: "cancelled", cancellationReason: "user-cancelled" });
    expect(ports.erased).toEqual([]);

    await expect(
      runtime.confirmPendingWorkspaceCleanup({
        planId: pending.planId,
        itemIds: ["workspace"],
        confirmed: true,
        requestedAt: NOW.toISOString(),
      }),
    ).rejects.toThrow("was cancelled");
    expect(ports.erased).toEqual([]);
  });

  it("recovers the pending inventory and a partially failed confirmed cleanup after restart", async () => {
    const ports = memoryPorts([
      resource("workspace-a", "workspaces", {
        taskState: "TERMINAL",
        terminalAt: "2026-07-01T00:00:00.000Z",
        metadata: { path: "/managed/workspaces/a" },
      }),
      resource("workspace-b", "workspaces", {
        taskState: "TERMINAL",
        terminalAt: "2026-07-01T00:00:00.000Z",
        metadata: { path: "/managed/workspaces/b" },
      }),
    ]);
    const erase = ports.erasure.erase;
    let failed = false;
    ports.erasure.erase = vi.fn(async (target, key) => {
      if (target.id === "workspace-b" && !failed) {
        failed = true;
        throw new Error("busy");
      }
      await erase(target, key);
    });
    const options = {
      configFile: automaticCleanupConfig(),
      ...ports,
      core: lifecycleCore as never,
    };
    const firstRuntime = createDataLifecycleRuntime(options);
    const pending = (await firstRuntime.runScheduledRetention(NOW)).pendingWorkspaceCleanup!;
    const confirmation = {
      planId: pending.planId,
      itemIds: ["workspace-a", "workspace-b"],
      confirmed: true,
      requestedAt: NOW.toISOString(),
    };

    await expect(firstRuntime.confirmPendingWorkspaceCleanup(confirmation)).rejects.toThrow(
      "erasure step",
    );
    expect(await firstRuntime.pendingWorkspaceCleanup()).toMatchObject({ status: "failed" });

    const restartedRuntime = createDataLifecycleRuntime(options);
    expect(await restartedRuntime.pendingWorkspaceCleanup()).toMatchObject({
      planId: pending.planId,
      status: "failed",
      confirmationAttempts: 1,
    });
    await expect(
      restartedRuntime.confirmPendingWorkspaceCleanup(confirmation),
    ).resolves.toMatchObject({
      status: "completed",
    });
    expect(ports.erased).toEqual(["workspace-a", "workspace-b"]);
    expect(await restartedRuntime.pendingWorkspaceCleanup()).toMatchObject({
      status: "completed",
      confirmationAttempts: 2,
    });
  });

  it("revalidates active workspace protection before confirmed deletion", async () => {
    const workspace = resource("workspace", "workspaces", {
      taskState: "TERMINAL",
      terminalAt: "2026-07-01T00:00:00.000Z",
      metadata: { path: "/managed/workspaces/workspace" },
    });
    const ports = memoryPorts([workspace]);
    const runtime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...ports,
      core: lifecycleCore as never,
    });
    const pending = (await runtime.runScheduledRetention(NOW)).pendingWorkspaceCleanup!;
    workspace.taskState = "RUNNING";
    workspace.terminalAt = undefined;

    await expect(
      runtime.confirmPendingWorkspaceCleanup({
        planId: pending.planId,
        itemIds: ["workspace"],
        confirmed: true,
        requestedAt: NOW.toISOString(),
      }),
    ).rejects.toThrow("no longer eligible");
    expect(ports.erased).toEqual([]);
  });

  it("resumes a failed explicit erase without replaying completed steps", async () => {
    const ports = memoryPorts([resource("a", "logs"), resource("b", "logs")]);
    let failed = false;
    const erase = ports.erasure.erase;
    ports.erasure.erase = vi.fn(async (target, key) => {
      if (target.id === "b" && !failed) {
        failed = true;
        throw new Error("busy");
      }
      await erase(target, key);
    });
    const runtime = createDataLifecycleRuntime({
      configFile: config(),
      ...ports,
      core: lifecycleCore as never,
    });
    const request = {
      mode: "selected" as const,
      selectedIds: ["a", "b"],
      confirmed: true,
      requestedAt: NOW.toISOString(),
    };

    await expect(runtime.executeErasure(request)).rejects.toThrow("erasure step");
    await expect(runtime.executeErasure(request)).resolves.toMatchObject({ status: "completed" });
    expect(ports.erased).toEqual(["a", "b"]);
    expect(ports.audits.filter((event) => event === "resource-erased")).toHaveLength(2);
  });

  it("deletes only expired managed log files while protecting active workspaces, unmanaged paths, and retained kinds", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-lifecycle-log-retention-"));
    roots.push(root);
    const logs = path.join(root, "logs");
    const workspaces = path.join(root, "workspaces");
    const reports = path.join(root, "reports");
    const cases = path.join(root, "cases");
    const auditRoot = path.join(root, "audit");
    const tickets = path.join(root, "tickets");
    const backups = path.join(root, "backups");
    const activeWorkspace = path.join(workspaces, "MX-ACTIVE");
    const expiredLog = path.join(logs, "main.2026-08-01.log");
    const currentLog = path.join(logs, "main.log");
    const unmanagedLog = path.join(root, "external.log");
    const nonLogFile = path.join(logs, "notes.txt");

    for (const directory of [logs, activeWorkspace, reports, cases, auditRoot, tickets, backups]) {
      fs.mkdirSync(directory, { recursive: true });
    }
    fs.writeFileSync(expiredLog, "expired");
    fs.writeFileSync(currentLog, "current");
    fs.writeFileSync(unmanagedLog, "outside");
    fs.writeFileSync(nonLogFile, "not a managed log resource");
    fs.writeFileSync(path.join(activeWorkspace, "result.txt"), "active");
    fs.writeFileSync(path.join(reports, "report.md"), "report");
    fs.writeFileSync(path.join(cases, "case.json"), "case");
    fs.writeFileSync(path.join(auditRoot, "audit.jsonl"), "audit");
    fs.writeFileSync(path.join(tickets, "tickets.db"), "tickets");
    const expiredAt = new Date("2026-08-01T00:00:00.000Z");
    fs.utimesSync(expiredLog, expiredAt, expiredAt);

    const host = createFileLifecycleHost({
      root,
      roots: {
        logs,
        workspaces,
        reports,
        cases,
        audit: auditRoot,
        tickets,
        backups,
      },
      tasks: {
        list: () => [
          {
            id: "active-task",
            phase: "ANALYZING",
            queue_state: "RUNNING",
            workspace: activeWorkspace,
            created_at: "2026-07-01T00:00:00.000Z",
            updated_at: "2026-09-14T00:00:00.000Z",
          },
        ],
      },
      audit: { append: vi.fn() },
      clock: { now: () => NOW },
    });
    const listManagedResources = host.inventory.listResources;
    const runtime = createDataLifecycleRuntime({
      configFile: automaticCleanupConfig(),
      ...host,
      inventory: {
        listResources: async () => [
          ...(await listManagedResources()),
          resource("unmanaged-log", "logs", {
            lastAccessedAt: expiredAt.toISOString(),
            managed: false,
            metadata: { path: unmanagedLog },
          }),
        ],
      },
      core: lifecycleCore as never,
    });

    const scheduled = await runtime.runScheduledRetention(NOW);
    const decisions = Object.fromEntries(
      scheduled.preview.items.map((item) => [item.resource.id, [item.decision, item.reason]]),
    );

    expect(fs.existsSync(expiredLog)).toBe(false);
    expect(fs.existsSync(currentLog)).toBe(true);
    expect(fs.existsSync(unmanagedLog)).toBe(true);
    expect(fs.existsSync(nonLogFile)).toBe(true);
    expect(fs.existsSync(activeWorkspace)).toBe(true);
    expect(fs.existsSync(path.join(reports, "report.md"))).toBe(true);
    expect(fs.existsSync(path.join(cases, "case.json"))).toBe(true);
    expect(fs.existsSync(path.join(auditRoot, "audit.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(tickets, "tickets.db"))).toBe(true);
    expect(decisions["logs:main.2026-08-01.log"]).toEqual(["delete", "retention-expired"]);
    expect(decisions["unmanaged-log"]).toEqual(["protected", "unmanaged"]);
    expect(decisions["workspaces:MX-ACTIVE"]).toEqual(["protected", "unmanaged"]);
    expect(decisions["reports:report.md"]).toEqual(["retain", "permanent"]);
    expect(decisions["cases:case.json"]).toEqual(["retain", "manual-only"]);
    expect(decisions["audit:audit.jsonl"]).toEqual(["retain", "manual-only"]);
    expect(decisions["tickets:tickets.db"]).toEqual(["retain", "permanent"]);
    expect(scheduled.pendingWorkspaceCleanup).toBeUndefined();
  });

  it("persists a file-backed pending plan across restart before moving the confirmed workspace to trash", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-lifecycle-restart-"));
    roots.push(root);
    const workspaces = path.join(root, "workspaces");
    const backups = path.join(root, "backups");
    const workspace = path.join(workspaces, "MX-RESTART");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "result.txt"), "result");
    const hostOptions = {
      root,
      roots: { workspaces, backups },
      tasks: {
        list: () => [
          {
            id: "task",
            phase: "DONE",
            queue_state: "DONE",
            workspace,
            created_at: "2026-07-01T00:00:00.000Z",
            updated_at: "2026-07-02T00:00:00.000Z",
          },
        ],
      },
      audit: { append: vi.fn() },
      clock: { now: () => NOW },
    };
    const configFile = automaticCleanupConfig();
    const firstRuntime = createDataLifecycleRuntime({
      configFile,
      ...createFileLifecycleHost(hostOptions),
      core: lifecycleCore as never,
    });

    const pending = (await firstRuntime.runScheduledRetention(NOW)).pendingWorkspaceCleanup!;
    expect(fs.existsSync(workspace)).toBe(true);
    expect(fs.readdirSync(path.join(root, "lifecycle-journal"))).toHaveLength(2);

    const restartedRuntime = createDataLifecycleRuntime({
      configFile,
      ...createFileLifecycleHost(hostOptions),
      core: lifecycleCore as never,
    });
    expect(await restartedRuntime.pendingWorkspaceCleanup()).toMatchObject({
      planId: pending.planId,
      status: "pending",
      targets: [{ id: "workspaces:MX-RESTART" }],
    });
    await restartedRuntime.confirmPendingWorkspaceCleanup({
      planId: pending.planId,
      itemIds: ["workspaces:MX-RESTART"],
      confirmed: true,
      requestedAt: NOW.toISOString(),
    });

    expect(fs.existsSync(workspace)).toBe(false);
    expect(fs.readdirSync(path.join(root, "lifecycle-trash"))).toHaveLength(1);
  });

  it("soft-deletes managed workspaces and refuses an out-of-root erasure target", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-lifecycle-host-"));
    roots.push(root);
    const workspaces = path.join(root, "workspaces");
    const backups = path.join(root, "backups");
    const workspace = path.join(workspaces, "MX-1");
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, "file.txt"), "data");
    const host = createFileLifecycleHost({
      root,
      roots: { workspaces, backups },
      tasks: {
        list: () => [
          {
            id: "task",
            phase: "DONE",
            queue_state: "RUNNING",
            workspace,
            created_at: "2026-07-01T00:00:00.000Z",
            updated_at: "2026-07-02T00:00:00.000Z",
          },
        ],
      },
      audit: { append: vi.fn() },
      clock: { now: () => NOW },
    });

    await expect(
      host.erasure.erase(
        {
          id: "outside",
          kind: "workspaces",
          bytes: 1,
          metadata: { path: path.join(root, "outside") },
        },
        "outside",
      ),
    ).rejects.toThrow("unmanaged");

    const managedWorkspace = (await host.inventory.listResources()).find(
      (resource) => resource.id === "workspaces:MX-1",
    )!;
    await host.erasure.erase(
      {
        id: managedWorkspace.id,
        kind: managedWorkspace.kind,
        bytes: managedWorkspace.bytes,
        metadata: managedWorkspace.metadata,
      },
      "workspace",
    );
    expect(fs.existsSync(workspace)).toBe(false);
    expect(fs.readdirSync(path.join(root, "lifecycle-trash"))).toHaveLength(1);
  });
});
