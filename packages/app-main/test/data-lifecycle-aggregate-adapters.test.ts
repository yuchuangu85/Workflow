import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as lifecycleCore from "../../data-lifecycle/src";
import {
  composeLifecycleHosts,
  createAuditLifecycleAdapter,
  createAttachmentLifecycleAdapter,
  createDataLifecycleRuntime,
  createLogicalAggregateLifecycleAdapter,
  createManagedTreeAggregateLifecycleAdapter,
  createPreferencesLifecycleAdapter,
  createTicketLifecycleAdapter,
  type HostLifecycleResource,
  type LifecycleExecutionPorts,
} from "../src/data-lifecycle-runtime";

const NOW = new Date("2026-09-17T00:00:00.000Z");
const OLD = "2026-01-01T00:00:00.000Z";
const roots: string[] = [];

function temporaryRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function configFile(): string {
  const file = path.join(temporaryRoot("workflow-lifecycle-aggregate-config-"), "config.json");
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
    backup: { createBackup: async () => void (effects.backup += 1) },
    erasure: {
      erase: async (target) => {
        effects.erase += 1;
        erased.push(target.id);
      },
    },
    audit: { record: async () => void (effects.audit += 1) },
    clock: { now: () => NOW },
  };
}

function logical(kind: "audit" | "tickets", generationDigest: string) {
  return createLogicalAggregateLifecycleAdapter({
    kind,
    inventory: () => ({
      itemCount: kind === "tickets" ? 2 : 3,
      logicalBytes: kind === "tickets" ? 200 : 300,
      oldestCreatedAt: OLD,
      newestUpdatedAt: NOW.toISOString(),
      generationDigest,
    }),
  });
}

function runtime(
  adapters: Parameters<typeof composeLifecycleHosts>[1],
  resources: readonly HostLifecycleResource[] = [],
) {
  const base = host(resources);
  const createErasurePlan = vi.fn(lifecycleCore.createErasurePlan);
  return {
    base,
    createErasurePlan,
    lifecycle: createDataLifecycleRuntime({
      configFile: configFile(),
      ...composeLifecycleHosts(base, adapters),
      core: { ...lifecycleCore, createErasurePlan } as never,
    }),
  };
}

afterEach(() => {
  while (roots.length > 0) fs.rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("aggregate lifecycle adapters", () => {
  it("adds opaque ticket, audit, and preferences aggregates with separate byte bases", async () => {
    const preferencesRoot = temporaryRoot("workflow-preferences-lifecycle-");
    fs.writeFileSync(path.join(preferencesRoot, "config.json"), '{"secret":"private-config"}');
    fs.writeFileSync(path.join(preferencesRoot, "mcp-servers.json"), '{"url":"private-url"}');
    const adapters = [
      logical("tickets", "a".repeat(64)),
      logical("audit", "b".repeat(64)),
      createPreferencesLifecycleAdapter({
        root: preferencesRoot,
        relativeFiles: ["config.json", "mcp-servers.json", "missing.json"],
      }),
    ];
    const { lifecycle } = runtime(adapters);

    const summary = await lifecycle.storageSummary(NOW);
    const byKind = Object.fromEntries(summary.categories.map((item) => [item.kind, item]));
    expect(byKind.tickets).toMatchObject({
      itemCount: 2,
      totalBytes: 200,
      protectedBytes: 200,
      byteEstimateBasis: "logical-bytes",
      retainedOrProtectedByteEstimateBasis: "logical-bytes",
      automaticDeletableByteEstimateBasis: "filesystem-bytes",
    });
    expect(byKind.audit).toMatchObject({
      itemCount: 3,
      totalBytes: 300,
      protectedBytes: 300,
      byteEstimateBasis: "logical-bytes",
    });
    expect(byKind.preferences).toMatchObject({
      itemCount: 2,
      byteEstimateBasis: "filesystem-bytes",
      protectedBytes:
        fs.statSync(path.join(preferencesRoot, "config.json")).size +
        fs.statSync(path.join(preferencesRoot, "mcp-servers.json")).size,
    });
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toMatch(/private-config|private-url|config\.json|mcp-servers/);
  });

  it("keeps terminal cleanup decisions separate from active task protection", async () => {
    const root = temporaryRoot("workflow-attachment-terminal-boundary-");
    const active = path.join(root, "jira-log-download-active");
    const terminal = path.join(root, "jira-log-download-terminal");
    fs.mkdirSync(active, { mode: 0o700 });
    fs.mkdirSync(terminal, { mode: 0o700 });
    fs.writeFileSync(path.join(active, "active.log"), "active");
    fs.writeFileSync(path.join(terminal, "terminal.log"), "terminal");

    let activeTask = true;
    const adapter = createAttachmentLifecycleAdapter({
      root,
      receiptRoot: temporaryRoot("workflow-attachment-terminal-receipts-"),
      protectedDirectories: () =>
        activeTask ? new Set([fs.realpathSync(active)]) : new Set<string>(),
    });
    const { lifecycle } = runtime([adapter]);
    expect((await lifecycle.manualCleanupPreview()).inventory).toHaveLength(1);

    activeTask = false;
    const preview = await lifecycle.manualCleanupPreview();
    expect(preview.inventory).toHaveLength(2);
    expect(preview.inventory.every((candidate) => candidate.kind === "attachments")).toBe(true);
  });

  it("cleans only orphan attachment artifacts and preserves task-referenced directories", async () => {
    const root = temporaryRoot("workflow-attachment-cleanup-");
    const active = path.join(root, "jira-log-download-active");
    const orphan = path.join(root, "jira-log-download-orphan");
    fs.mkdirSync(active, { mode: 0o700 });
    fs.mkdirSync(orphan, { mode: 0o700 });
    fs.writeFileSync(path.join(active, "active.log"), "active");
    fs.writeFileSync(path.join(orphan, "orphan.log"), "orphan");
    const adapter = createAttachmentLifecycleAdapter({
      root,
      receiptRoot: temporaryRoot("workflow-attachment-receipts-"),
      protectedDirectories: () => new Set([fs.realpathSync(active)]),
    });
    const { lifecycle } = runtime([adapter]);
    const preview = await lifecycle.manualCleanupPreview();
    expect(preview.inventory).toHaveLength(1);
    expect(preview.inventory[0]).toMatchObject({ kind: "attachments", recovery: "rebuildable" });

    await expect(
      lifecycle.confirmManualCleanup({
        inventoryDigest: preview.inventoryDigest,
        handles: [preview.inventory[0]!.handle],
        confirmed: true,
        requestedAt: NOW.toISOString(),
      }),
    ).resolves.toMatchObject({ status: "completed", erasedCount: 1 });
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(active)).toBe(true);
  });

  it("summarizes app-owned attachment artifacts while keeping paths opaque", async () => {
    const root = temporaryRoot("workflow-attachment-lifecycle-");
    const artifact = path.join(root, "jira-log-download-owned");
    fs.mkdirSync(artifact, { mode: 0o700 });
    fs.writeFileSync(path.join(artifact, "a.log"), "fatal");
    fs.writeFileSync(path.join(artifact, "b.txt"), "error");
    const { lifecycle } = runtime([
      createManagedTreeAggregateLifecycleAdapter({ kind: "attachments", root }),
    ]);
    const summary = await lifecycle.storageSummary(NOW);
    expect(summary.categories.find((item) => item.kind === "attachments")).toMatchObject({
      itemCount: 2,
      totalBytes: 10,
      protectedBytes: 10,
      byteEstimateBasis: "filesystem-bytes",
    });
    expect(JSON.stringify(summary)).not.toMatch(/jira-log-download-owned|a\.log|b\.txt/);
  });

  it.each(["attachments", "tickets", "audit", "preferences"] as const)(
    "fails mixed selected erasure closed for inventory-only %s before any side effect",
    async (kind) => {
      const preferencesRoot = temporaryRoot("workflow-preferences-selected-");
      fs.writeFileSync(path.join(preferencesRoot, "config.json"), "{}");
      const adapter =
        kind === "preferences"
          ? createPreferencesLifecycleAdapter({
              root: preferencesRoot,
              relativeFiles: ["config.json"],
            })
          : kind === "attachments"
            ? createManagedTreeAggregateLifecycleAdapter({ kind, root: preferencesRoot })
            : logical(kind, "c".repeat(64));
      const log: HostLifecycleResource = {
        id: "managed-log",
        kind: "logs",
        bytes: 12,
        createdAt: OLD,
        managed: true,
      };
      const { lifecycle, base, createErasurePlan } = runtime([adapter], [log]);
      const aggregate = (await lifecycle.inventory()).find((item) => item.kind === kind)!;

      await expect(
        lifecycle.executeErasure({
          mode: "selected",
          selectedIds: [aggregate.id, log.id],
          confirmed: true,
          requestedAt: NOW.toISOString(),
        }),
      ).rejects.toThrow(`lifecycle adapter for ${kind} is inventory-only`);

      expect(createErasurePlan).not.toHaveBeenCalled();
      expect(base.effects).toEqual({ journal: 0, backup: 0, audit: 0, erase: 0 });
      expect(base.erased).toEqual([]);
    },
  );

  it.each(["attachments", "tickets", "audit", "preferences"] as const)(
    "fails erase-all closed for inventory-only %s before any side effect",
    async (kind) => {
      const preferencesRoot = temporaryRoot("workflow-preferences-erase-all-");
      fs.writeFileSync(path.join(preferencesRoot, "config.json"), "{}");
      const adapter =
        kind === "preferences"
          ? createPreferencesLifecycleAdapter({
              root: preferencesRoot,
              relativeFiles: ["config.json"],
            })
          : kind === "attachments"
            ? createManagedTreeAggregateLifecycleAdapter({ kind, root: preferencesRoot })
            : logical(kind, "d".repeat(64));
      const log: HostLifecycleResource = {
        id: "managed-log",
        kind: "logs",
        bytes: 12,
        createdAt: OLD,
        managed: true,
      };
      const { lifecycle, base, createErasurePlan } = runtime([adapter], [log]);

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
    },
  );

  it("routes audit cleanup through backup and exact archive erasure", async () => {
    const backup = vi.fn(async () => undefined);
    const erase = vi.fn(async () => undefined);
    const adapter = createAuditLifecycleAdapter({
      inventory: async () => ({
        itemCount: 2,
        logicalBytes: 200,
        oldestCreatedAt: OLD,
        newestUpdatedAt: NOW.toISOString(),
        generationDigest: "e".repeat(64),
        highWatermark: 2,
      }),
      backup: { createBackup: backup },
      erasure: { erase },
    });
    const { lifecycle } = runtime([adapter]);
    const preview = await lifecycle.manualCleanupPreview();
    const candidate = preview.inventory.find((item) => item.kind === "audit")!;
    await lifecycle.confirmManualCleanup({
      inventoryDigest: preview.inventoryDigest,
      handles: [candidate.handle],
      confirmed: true,
      requestedAt: NOW.toISOString(),
    });
    expect(backup).toHaveBeenCalledTimes(1);
    expect(erase).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "audit",
        metadata: expect.objectContaining({ lifecycleHighWatermark: "2" }),
      }),
      expect.any(String),
    );
  });

  it("routes cleanup-eligible tickets through backup while protected tickets stay fail-closed", async () => {
    const backup = vi.fn(async () => undefined);
    const erase = vi.fn(async () => undefined);
    const adapter = createTicketLifecycleAdapter({
      retentionDays: () => 180,
      inventory: () => ({
        cutoffAt: "2026-03-21T00:00:00.000Z",
        generationDigest: "a".repeat(64),
        groups: [
          {
            protection: "cleanup-eligible",
            itemCount: 1,
            logicalBytes: 10,
            oldestCreatedAt: OLD,
            newestUpdatedAt: OLD,
            generationDigest: "b".repeat(64),
            keys: ["MX-OLD"],
          },
          {
            protection: "protected",
            itemCount: 1,
            logicalBytes: 20,
            oldestCreatedAt: OLD,
            newestUpdatedAt: NOW.toISOString(),
            generationDigest: "c".repeat(64),
            keys: ["MX-ACTIVE"],
          },
        ],
      }),
      backup: { createBackup: backup },
      erasure: {
        assertErasable: async (targets) => {
          if (targets.some((target) => target.metadata?.protection !== "cleanup-eligible"))
            throw new Error("protected ticket group");
        },
        erase,
      },
    });
    const { lifecycle } = runtime([adapter]);
    const preview = await lifecycle.manualCleanupPreview();
    const candidate = preview.inventory.find((item) => item.kind === "tickets")!;
    await lifecycle.confirmManualCleanup({
      inventoryDigest: preview.inventoryDigest,
      handles: [candidate.handle],
      confirmed: true,
      requestedAt: NOW.toISOString(),
    });
    expect(backup).toHaveBeenCalledTimes(1);
    expect(erase).toHaveBeenCalledTimes(1);
    await expect(
      lifecycle.executeErasure({
        mode: "all",
        confirmed: true,
        confirmationPhrase: "ERASE ALL DATA",
        requestedAt: NOW.toISOString(),
      }),
    ).rejects.toThrow("protected ticket group");
  });

  it("backs up and atomically removes only allowlisted preference files", async () => {
    const root = temporaryRoot("workflow-preferences-cleanup-");
    fs.writeFileSync(path.join(root, "config.json"), "config");
    fs.writeFileSync(path.join(root, "mcp-servers.json"), "mcp");
    fs.writeFileSync(path.join(root, "keep.txt"), "keep");
    const backup = vi.fn(async () => undefined);
    const adapter = createPreferencesLifecycleAdapter({
      root,
      relativeFiles: ["config.json", "mcp-servers.json"],
      receiptRoot: temporaryRoot("workflow-preferences-cleanup-receipts-"),
      backup: { createBackup: backup },
    });
    const { lifecycle } = runtime([adapter]);
    const preview = await lifecycle.manualCleanupPreview();
    const candidate = preview.inventory.find((item) => item.kind === "preferences")!;

    await expect(
      lifecycle.confirmManualCleanup({
        inventoryDigest: preview.inventoryDigest,
        handles: [candidate.handle],
        confirmed: true,
        requestedAt: NOW.toISOString(),
      }),
    ).resolves.toMatchObject({ status: "completed", erasedCount: 1 });
    expect(backup).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(root, "config.json"))).toBe(false);
    expect(fs.existsSync(path.join(root, "mcp-servers.json"))).toBe(false);
    expect(fs.readFileSync(path.join(root, "keep.txt"), "utf8")).toBe("keep");
  });

  it("changes preferences generation when same-size content changes with restored mtime", async () => {
    const root = temporaryRoot("workflow-preferences-generation-");
    const file = path.join(root, "config.json");
    fs.writeFileSync(file, "AAAA");
    const original = fs.statSync(file);
    const adapter = createPreferencesLifecycleAdapter({ root, relativeFiles: ["config.json"] });
    const first = await adapter.inventory.listResources();

    fs.writeFileSync(file, "BBBB");
    fs.utimesSync(file, original.atime, original.mtime);
    const second = await adapter.inventory.listResources();

    expect(second[0]!.metadata?.lifecycleGeneration).not.toBe(
      first[0]!.metadata?.lifecycleGeneration,
    );
  });

  it("rejects a symlinked preferences root", async () => {
    const actual = temporaryRoot("workflow-preferences-real-root-");
    fs.writeFileSync(path.join(actual, "config.json"), "{}");
    const parent = temporaryRoot("workflow-preferences-root-link-");
    const linkedRoot = path.join(parent, "linked");
    fs.symlinkSync(actual, linkedRoot, "dir");
    const { lifecycle } = runtime([
      createPreferencesLifecycleAdapter({ root: linkedRoot, relativeFiles: ["config.json"] }),
    ]);

    await expect(lifecycle.inventory()).rejects.toThrow("root is not a regular directory");
  });

  it("rejects symlinked preference files instead of following them", async () => {
    const root = temporaryRoot("workflow-preferences-symlink-");
    const outside = path.join(temporaryRoot("workflow-preferences-outside-"), "outside.json");
    fs.writeFileSync(outside, "{}");
    fs.symlinkSync(outside, path.join(root, "config.json"));
    const { lifecycle } = runtime([
      createPreferencesLifecycleAdapter({ root, relativeFiles: ["config.json"] }),
    ]);

    await expect(lifecycle.inventory()).rejects.toThrow("not a regular file");
  });

  it("preserves the host erasure preflight when adapters are composed", async () => {
    const base = host();
    const assertErasable = vi.fn(async () => undefined);
    base.erasure.assertErasable = assertErasable;
    const composed = composeLifecycleHosts(base, []);
    const target = { id: "log", kind: "logs" as const, bytes: 1 };

    await composed.erasure.assertErasable?.([target]);

    expect(assertErasable).toHaveBeenCalledWith([target]);
  });
});
