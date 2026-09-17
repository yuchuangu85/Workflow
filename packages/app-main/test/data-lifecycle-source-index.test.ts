import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as lifecycleCore from "../../data-lifecycle/src";
import { RepoManager, SourceIndexService } from "../../source-index/src";
import {
  composeLifecycleHosts,
  createDataLifecycleRuntime,
  createSourceIndexLifecycleAdapter,
  type HostLifecycleResource,
  type LifecycleExecutionPorts,
  type SourceIndexLifecycleState,
  type SourceIndexLifecycleStatus,
} from "../src/data-lifecycle-runtime";

const NOW = new Date("2026-09-17T00:00:00.000Z");
const roots: string[] = [];

function configFile(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-source-index-lifecycle-"));
  roots.push(root);
  const file = path.join(root, "config.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1 }));
  return file;
}

function status(overrides: Partial<SourceIndexLifecycleStatus> = {}): SourceIndexLifecycleStatus {
  return {
    repoId: "private-repo-id",
    sourceIdentity: "a".repeat(64),
    mode: "local",
    head: "b".repeat(40),
    builtAt: NOW.toISOString(),
    symbols: 12,
    vectors: 7,
    files: 3,
    sourceBytes: 4096,
    changedFiles: 0,
    removedFiles: 0,
    symbolOnly: false,
    warnings: [],
    ...overrides,
  };
}

function host(resources: HostLifecycleResource[] = []): LifecycleExecutionPorts & {
  backups: Array<{ targets: string[] }>;
  erased: string[];
  audits: string[];
  journals: Map<string, Record<string, unknown>>;
} {
  const journals = new Map<string, Record<string, unknown>>();
  const backups: Array<{ targets: string[] }> = [];
  const erased: string[] = [];
  const audits: string[] = [];
  return {
    backups,
    erased,
    audits,
    journals,
    inventory: { listResources: async () => resources },
    journal: {
      load: async (planId) => journals.get(planId) as never,
      save: async (journal) => journals.set(journal.planId, structuredClone(journal)),
      remove: async (planId) => {
        journals.delete(planId);
      },
    },
    backup: {
      createBackup: async (plan) => {
        backups.push({ targets: plan.backupTargets.map((target) => target.id) });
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

function sourceState(indexStatus: SourceIndexLifecycleStatus | null = status()): SourceIndexLifecycleState {
  return {
    repoId: "private-repo-id",
    sourceIdentity: "a".repeat(64),
    generationToken: indexStatus ? JSON.stringify(indexStatus) : null,
    status: indexStatus,
  };
}

function receiptRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-source-index-receipts-"));
  roots.push(root);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("source-index lifecycle adapter", () => {
  it("projects one opaque rebuildable resource and performs source-only cleanup without backup", async () => {
    const sourceFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mx-source-tree-")), "source.ts");
    roots.push(path.dirname(sourceFile));
    fs.writeFileSync(sourceFile, "export const privateSource = true;\n");
    const cloneRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mx-clone-tree-"));
    roots.push(cloneRoot);
    fs.writeFileSync(path.join(cloneRoot, "clone.marker"), "keep");
    const states = [sourceState()];
    const clear = vi.fn(async () => ({ cleared: true }));
    const base = host();
    const runtime = createDataLifecycleRuntime({
      configFile: configFile(),
      ...composeLifecycleHosts(base, [
        createSourceIndexLifecycleAdapter({ listCurrent: () => states, clear, receiptRoot: receiptRoot() }),
      ]),
      core: lifecycleCore as never,
    });

    const summary = await runtime.storageSummary(NOW);
    expect(summary.categories.find((category) => category.kind === "source-index")).toMatchObject({
      itemCount: 1,
      totalBytes: 0,
      retainedBytes: 0,
    });
    const preview = await runtime.manualCleanupPreview();
    expect(preview.inventory).toEqual([
      expect.objectContaining({
        kind: "source-index",
        bytes: 0,
        byteEstimateBasis: "unknown",
        recovery: "rebuildable",
      }),
    ]);
    const serialized = JSON.stringify({ summary, preview });
    expect(serialized).not.toContain("private-repo-id");
    expect(serialized).not.toContain(sourceFile);
    expect(serialized).not.toContain("source.ts");
    expect(serialized).not.toContain("repoId");
    expect(serialized).not.toContain("sourceIdentity");

    await expect(
      runtime.confirmManualCleanup({
        inventoryDigest: preview.inventoryDigest,
        handles: [preview.inventory[0]!.handle],
        confirmed: true,
        requestedAt: NOW.toISOString(),
      }),
    ).resolves.toEqual({ status: "completed", erasedCount: 1, totalBytes: 0 });

    expect(clear).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledWith("private-repo-id", {
      sourceIdentity: "a".repeat(64),
      generationToken: states[0]!.generationToken,
      idempotencyKey: expect.any(String),
    });
    expect(base.backups).toEqual([]);
    expect(base.erased).toEqual([]);
    expect(base.audits).toEqual(["resource-erased", "erasure-completed"]);
    expect(fs.existsSync(sourceFile)).toBe(true);
    expect(fs.existsSync(path.join(cloneRoot, "clone.marker"))).toBe(true);
  });

  it("backs up only file targets and dispatches source-index erase through its adapter", async () => {
    const report: HostLifecycleResource = {
      id: "report-private",
      kind: "reports",
      bytes: 512,
      createdAt: NOW.toISOString(),
      managed: true,
      metadata: { path: "/private/report" },
    };
    const states = [sourceState()];
    const clear = vi.fn(async () => ({ cleared: true }));
    const base = host([report]);
    const runtime = createDataLifecycleRuntime({
      configFile: configFile(),
      ...composeLifecycleHosts(base, [
        createSourceIndexLifecycleAdapter({ listCurrent: () => states, clear, receiptRoot: receiptRoot() }),
      ]),
      core: lifecycleCore as never,
    });
    const preview = await runtime.manualCleanupPreview();

    await runtime.confirmManualCleanup({
      inventoryDigest: preview.inventoryDigest,
      handles: preview.inventory.map((candidate) => candidate.handle),
      confirmed: true,
      requestedAt: NOW.toISOString(),
    });

    expect(base.backups).toEqual([{ targets: ["report-private"] }]);
    expect(base.erased).toEqual(["report-private"]);
    expect(clear).toHaveBeenCalledWith("private-repo-id", {
      sourceIdentity: "a".repeat(64),
      generationToken: states[0]!.generationToken,
      idempotencyKey: expect.any(String),
    });
    expect(base.audits).toEqual([
      "backup-created",
      "resource-erased",
      "resource-erased",
      "erasure-completed",
    ]);
  });

  it("fails closed when repository identity or index generation changes before adapter erase", async () => {
    let states = [sourceState()];
    const clear = vi.fn(async () => ({ cleared: true }));
    const adapter = createSourceIndexLifecycleAdapter({ listCurrent: () => states, clear, receiptRoot: receiptRoot() });
    const target = (await adapter.inventory.listResources())[0]!;

    states = [{ ...sourceState(), sourceIdentity: "c".repeat(64) }];
    await expect(adapter.erasure.erase(target, "identity-drift")).rejects.toThrow(
      "configuration identity changed",
    );

    states = [sourceState(status({ symbols: 99 }))];
    await expect(adapter.erasure.erase(target, "generation-drift")).rejects.toThrow(
      "generation changed",
    );
    expect(clear).not.toHaveBeenCalled();
  });

  it("reconfirms a cached adapter receipt through the authoritative service before resuming the claim", async () => {
    let states = [sourceState()];
    const receipts = receiptRoot();
    const clear = vi.fn(async () => {
      states = [sourceState(null)];
      return { cleared: true };
    });
    const base = host();
    let crashAfterClear = true;
    base.audit.record = async (event) => {
      if (crashAfterClear && event.type === "resource-erased") {
        crashAfterClear = false;
        throw new Error("simulated crash after source clear receipt");
      }
      base.audits.push(event.type);
    };
    const ports = composeLifecycleHosts(base, [
      createSourceIndexLifecycleAdapter({
        listCurrent: () => states,
        clear,
        receiptRoot: receipts,
        now: () => NOW,
      }),
    ]);
    const first = createDataLifecycleRuntime({
      configFile: configFile(),
      ...ports,
      core: lifecycleCore as never,
    });
    const preview = await first.manualCleanupPreview();
    const request = {
      inventoryDigest: preview.inventoryDigest,
      handles: [preview.inventory[0]!.handle],
      confirmed: true as const,
      requestedAt: NOW.toISOString(),
    };

    await expect(first.confirmManualCleanup(request)).rejects.toThrow("erasure step");
    expect(clear).toHaveBeenCalledOnce();
    expect((await first.manualCleanupPreview()).inventory).toEqual([]);

    const restarted = createDataLifecycleRuntime({
      configFile: configFile(),
      ...ports,
      core: lifecycleCore as never,
    });
    await expect(restarted.manualCleanupAuthorizationSelection(request)).resolves.toMatchObject({
      inventoryDigest: preview.inventoryDigest,
      candidates: [{
        handle: preview.inventory[0]!.handle,
        kind: "source-index",
        recovery: "rebuildable",
        byteEstimateBasis: "unknown",
      }],
    });
    await expect(restarted.confirmManualCleanup(request)).resolves.toEqual({
      status: "completed",
      erasedCount: 1,
      totalBytes: 0,
    });
    expect(clear).toHaveBeenCalledOnce();
  });

  it("does not use an adapter-local receipt as sole completion proof", async () => {
    const states = [sourceState()];
    const clear = vi.fn(async () => ({ cleared: true }));
    const adapter = createSourceIndexLifecycleAdapter({
      listCurrent: () => states,
      clear,
      receiptRoot: receiptRoot(),
      now: () => NOW,
    });
    const target = (await adapter.inventory.listResources())[0]!;

    await adapter.erasure.erase(target, "authoritative-service-proof");
    await adapter.erasure.erase(target, "authoritative-service-proof");

    expect(clear).toHaveBeenCalledTimes(2);
    expect(clear.mock.calls[1]).toEqual(clear.mock.calls[0]);
  });

  it("recovers after the index snapshot commits but the adapter receipt write crashes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-source-index-atomic-receipt-"));
    roots.push(root);
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, "source.ts"), "export class DurableClear {}\n");
    const manager = new RepoManager({ reposRoot: path.join(root, "repos") });
    manager.sync([{ id: "a", kind: "local", path: repo }]);
    const serviceOptions = { manager, indexRoot: path.join(root, "index") };
    const firstService = new SourceIndexService(serviceOptions);
    await firstService.build("a");
    const brokenReceiptRoot = path.join(root, "receipt-root");
    fs.writeFileSync(brokenReceiptRoot, "not-a-directory");
    const base = host();
    const adapterFor = (service: SourceIndexService) => createSourceIndexLifecycleAdapter({
      listCurrent: () => [{
        repoId: "a",
        sourceIdentity: manager.sourceIdentity("a"),
        generationToken: service.expectedGeneration("a")?.generationToken ?? null,
        status: service.status("a"),
      }],
      clear: (repoId, expected) => service.clear(repoId, expected),
      receiptRoot: brokenReceiptRoot,
      now: () => NOW,
    });
    const first = createDataLifecycleRuntime({
      configFile: configFile(),
      ...composeLifecycleHosts(base, [adapterFor(firstService)]),
      core: lifecycleCore as never,
    });
    const preview = await first.manualCleanupPreview();
    const request = {
      inventoryDigest: preview.inventoryDigest,
      handles: [preview.inventory[0]!.handle],
      confirmed: true as const,
      requestedAt: NOW.toISOString(),
    };

    await expect(first.confirmManualCleanup(request)).rejects.toThrow("erasure step");
    expect(firstService.status("a")).toBeNull();
    expect(base.audits).toEqual([]);
    const persisted = JSON.parse(fs.readFileSync(path.join(root, "index", "index.json"), "utf8"));
    expect(persisted.clearTombstones).toHaveLength(1);

    fs.rmSync(brokenReceiptRoot);
    fs.mkdirSync(brokenReceiptRoot);
    const restartedService = new SourceIndexService(serviceOptions);
    const restarted = createDataLifecycleRuntime({
      configFile: configFile(),
      ...composeLifecycleHosts(base, [adapterFor(restartedService)]),
      core: lifecycleCore as never,
    });
    await expect(restarted.confirmManualCleanup(request)).resolves.toEqual({
      status: "completed",
      erasedCount: 1,
      totalBytes: 0,
    });
    expect(restartedService.status("a")).toBeNull();
    expect(base.audits).toEqual(["resource-erased", "erasure-completed"]);
    const reloaded = JSON.parse(fs.readFileSync(path.join(root, "index", "index.json"), "utf8"));
    expect(reloaded.clearTombstones).toEqual(persisted.clearTombstones);
  });

  it("resumes the generic durable claim after a source clear failure without replaying file backup or erase", async () => {
    const diagnostic: HostLifecycleResource = {
      id: "diagnostic-private",
      kind: "diagnostics",
      bytes: 128,
      createdAt: NOW.toISOString(),
      managed: true,
    };
    const states = [sourceState()];
    let failClear = true;
    const clear = vi.fn(async () => {
      if (failClear) {
        failClear = false;
        throw new Error("index store busy");
      }
      return { cleared: true };
    });
    const base = host([diagnostic]);
    const ports = composeLifecycleHosts(base, [
      createSourceIndexLifecycleAdapter({ listCurrent: () => states, clear, receiptRoot: receiptRoot() }),
    ]);
    const first = createDataLifecycleRuntime({
      configFile: configFile(),
      ...ports,
      core: lifecycleCore as never,
    });
    const preview = await first.manualCleanupPreview();
    const request = {
      inventoryDigest: preview.inventoryDigest,
      handles: preview.inventory.map((candidate) => candidate.handle),
      confirmed: true as const,
      requestedAt: NOW.toISOString(),
    };

    await expect(first.confirmManualCleanup(request)).rejects.toThrow("erasure step");
    expect(base.backups).toHaveLength(1);
    expect(base.erased).toEqual(["diagnostic-private"]);

    const restarted = createDataLifecycleRuntime({
      configFile: configFile(),
      ...ports,
      core: lifecycleCore as never,
    });
    await expect(restarted.confirmManualCleanup(request)).resolves.toEqual({
      status: "completed",
      erasedCount: 2,
      totalBytes: 128,
    });
    expect(base.backups).toHaveLength(1);
    expect(base.erased).toEqual(["diagnostic-private"]);
    expect(clear).toHaveBeenCalledTimes(2);
  });
});
