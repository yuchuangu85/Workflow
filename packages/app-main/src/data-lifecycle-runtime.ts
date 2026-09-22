import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import type {
  BudgetKey,
  BudgetsConfig,
  DataLifecycleConfig,
  LoggingConfig,
} from "@jira/core-config";
import type {
  AuditLifecycleArchiveSnapshot,
  CaseLifecycleInventory,
  LogicalLifecycleInventory,
  TicketLifecycleInventory,
} from "@jira/core-storage";
import type {
  DataLifecycleManualCleanupCandidate,
  DataLifecycleManualCleanupConfirmation,
  DataLifecycleManualCleanupKind,
  DataLifecycleManualCleanupPreview,
  DataLifecycleStorageByteEstimateBasis,
  DataLifecycleStorageSummary,
} from "@jira/shared-ipc";
import { readAppConfig } from "./app-config-store";

export type LifecycleKind =
  | "logs"
  | "audit"
  | "tickets"
  | "attachments"
  | "workspaces"
  | "repository-clones"
  | "source-index"
  | "reports"
  | "cases"
  | "backups"
  | "diagnostics"
  | "preferences";

const LIFECYCLE_KINDS: readonly LifecycleKind[] = [
  "logs",
  "audit",
  "tickets",
  "attachments",
  "workspaces",
  "repository-clones",
  "source-index",
  "tickets",
  "reports",
  "cases",
  "backups",
  "diagnostics",
  "preferences",
];

const MANUAL_CLEANUP_KINDS: readonly DataLifecycleManualCleanupKind[] = [
  "attachments",
  "audit",
  "repository-clones",
  "source-index",
  "tickets",
  "reports",
  "diagnostics",
  "preferences",
];

export interface HostLifecycleResource {
  id: string;
  kind: LifecycleKind;
  bytes: number;
  createdAt: string;
  lastAccessedAt?: string;
  terminalAt?: string;
  taskState?: "RUNNING" | "WAITING_LOCK" | "TERMINAL";
  versionRank?: number;
  managed?: boolean;
  recovery?: "backup" | "rebuildable";
  metadata?: Readonly<Record<string, string>>;
}

interface BudgetRule {
  key: string;
  unit: "bytes" | "count" | "milliseconds" | "ratio" | "tokens";
  direction?: "maximum" | "minimum";
  softLimit?: number;
  hardLimit?: number;
  consecutiveSoftLimit?: number;
  softAction?: string;
  hardAction?: string;
}

export interface BudgetResult {
  key: string;
  observed: number;
  level: "ok" | "soft" | "hard";
  action?: string;
  directHardLimit: boolean;
  escalatedFromSoft: boolean;
  consecutiveSoftBreaches: number;
}

interface ErasurePreview {
  mode: "selected" | "all";
  targets: Array<{
    id: string;
    kind: LifecycleKind;
    bytes: number;
    recovery?: "backup" | "rebuildable";
    metadata?: Readonly<Record<string, string>>;
  }>;
  excluded: HostLifecycleResource[];
  totalBytes: number;
}

interface ErasureRequest {
  mode: "selected" | "all";
  resources: readonly HostLifecycleResource[];
  selectedIds?: readonly string[];
  confirmed: boolean;
  backupBeforeErase?: boolean;
  confirmationPhrase?: string;
  requestedAt: string;
}

interface ErasurePlan {
  id: string;
  createdAt: string;
  mode: "selected" | "all";
  totalBytes: number;
  targets: ErasurePreview["targets"];
  backupTargets: ErasurePreview["targets"];
  steps: unknown[];
}

interface ErasureJournal {
  planId: string;
  status: "pending" | "running" | "failed" | "completed" | "cancelled";
  [key: string]: unknown;
}

type ManualCleanupClaimStatus = "pending" | "running" | "failed" | "completed" | "cancelled";

interface ManualCleanupClaim extends ErasureJournal {
  planId: typeof MANUAL_CLEANUP_CLAIM_RECORD_ID;
  kind: "manual-cleanup-claim";
  schemaVersion: 1;
  status: ManualCleanupClaimStatus;
  claimId: string;
  inventoryDigest: string;
  selectedHandles: string[];
  requestedAt: string;
  erasurePlanId: string;
  erasurePlan: ErasurePlan;
  erasedCount: number;
  totalBytes: number;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
}

export type WorkspaceCleanupStatus =
  "pending" | "confirming" | "failed" | "completed" | "cancelled";

export interface PendingWorkspaceCleanup {
  planId: string;
  kind: "workspace-cleanup";
  schemaVersion: 1;
  status: WorkspaceCleanupStatus;
  createdAt: string;
  updatedAt: string;
  lastObservedAt: string;
  source: "scheduled-retention";
  targets: ErasurePreview["targets"];
  totalBytes: number;
  fingerprint: string;
  confirmationAttempts: number;
  confirmedAt?: string;
  cancelledAt?: string;
  cancellationReason?: "user-cancelled" | "no-longer-eligible";
  executionRequestedAt?: string;
  erasurePlanId?: string;
  executionResources?: HostLifecycleResource[];
  lastError?: string;
  supersedesPlanId?: string;
  [key: string]: unknown;
}

export interface PendingWorkspaceCleanupRequest {
  planId: string;
  itemIds: readonly string[];
  confirmed: boolean;
  requestedAt?: string;
}

interface RetentionPreview {
  generatedAt: string;
  items: Array<{
    resource: HostLifecycleResource;
    decision: "retain" | "delete" | "protected";
    automatic: boolean;
    reason: string;
  }>;
  retainedBytes: number;
  deletableBytes: number;
  protectedBytes: number;
}

/**
 * Converts a full retention preview into a renderer-safe aggregate. Do not add resource IDs,
 * metadata, paths, timestamps, or filenames here: the summary is deliberately non-identifying.
 */
export function summarizeLifecycleStorage(preview: RetentionPreview): DataLifecycleStorageSummary {
  type BasisSetName = "total" | "automatic" | "retainedOrProtected";
  type BasisSets = Record<BasisSetName, Set<DataLifecycleStorageByteEstimateBasis>>;
  const basisSets = new Map<LifecycleKind, BasisSets>();
  const categories = new Map(
    LIFECYCLE_KINDS.map((kind) => {
      basisSets.set(kind, {
        total: new Set(),
        automatic: new Set(),
        retainedOrProtected: new Set(),
      });
      return [
        kind,
        {
          kind,
          itemCount: 0,
          totalBytes: 0,
          retainedBytes: 0,
          protectedBytes: 0,
          automaticDeletableBytes: 0,
          byteEstimateBasis: "filesystem-bytes" as DataLifecycleStorageByteEstimateBasis,
          automaticDeletableByteEstimateBasis:
            "filesystem-bytes" as DataLifecycleStorageByteEstimateBasis,
          retainedOrProtectedByteEstimateBasis:
            "filesystem-bytes" as DataLifecycleStorageByteEstimateBasis,
          unknownByteItemCount: 0,
        },
      ];
    }),
  );

  const summarizeBasis = (
    values: ReadonlySet<DataLifecycleStorageByteEstimateBasis>,
  ): DataLifecycleStorageByteEstimateBasis => {
    if (values.size === 0) return "filesystem-bytes";
    if (values.size === 1) return [...values][0]!;
    return "mixed";
  };

  for (const item of preview.items) {
    const category = categories.get(item.resource.kind);
    if (!category) throw new Error(`unknown lifecycle kind: ${item.resource.kind}`);
    const aggregateItemCount = Number(item.resource.metadata?.aggregateItemCount ?? 1);
    const itemCount =
      Number.isSafeInteger(aggregateItemCount) && aggregateItemCount > 0 ? aggregateItemCount : 1;
    const basis =
      item.resource.metadata?.byteEstimateBasis === "unknown" ||
      item.resource.metadata?.byteEstimateBasis === "logical-bytes"
        ? item.resource.metadata.byteEstimateBasis
        : "filesystem-bytes";
    const categoryBasisSets = basisSets.get(item.resource.kind)!;
    category.itemCount += itemCount;
    category.totalBytes += item.resource.bytes;
    if (basis === "unknown") category.unknownByteItemCount += itemCount;
    categoryBasisSets.total.add(basis);
    if (item.decision === "retain") {
      category.retainedBytes += item.resource.bytes;
      categoryBasisSets.retainedOrProtected.add(basis);
    } else if (item.decision === "protected") {
      category.protectedBytes += item.resource.bytes;
      categoryBasisSets.retainedOrProtected.add(basis);
    } else if (item.automatic) {
      category.automaticDeletableBytes += item.resource.bytes;
      categoryBasisSets.automatic.add(basis);
    }
  }

  const categoryList = [...categories.values()].map((category) => {
    const categoryBasisSets = basisSets.get(category.kind)!;
    return {
      ...category,
      byteEstimateBasis: summarizeBasis(categoryBasisSets.total),
      automaticDeletableByteEstimateBasis: summarizeBasis(categoryBasisSets.automatic),
      retainedOrProtectedByteEstimateBasis: summarizeBasis(categoryBasisSets.retainedOrProtected),
    };
  });
  const totalBasisSets: BasisSets = {
    total: new Set(),
    automatic: new Set(),
    retainedOrProtected: new Set(),
  };
  for (const categoryBasisSets of basisSets.values()) {
    for (const name of ["total", "automatic", "retainedOrProtected"] as const) {
      for (const basis of categoryBasisSets[name]) totalBasisSets[name].add(basis);
    }
  }
  const totals = categoryList.reduce(
    (total, category) => ({
      itemCount: total.itemCount + category.itemCount,
      totalBytes: total.totalBytes + category.totalBytes,
      retainedBytes: total.retainedBytes + category.retainedBytes,
      protectedBytes: total.protectedBytes + category.protectedBytes,
      automaticDeletableBytes: total.automaticDeletableBytes + category.automaticDeletableBytes,
      byteEstimateBasis: summarizeBasis(totalBasisSets.total),
      automaticDeletableByteEstimateBasis: summarizeBasis(totalBasisSets.automatic),
      retainedOrProtectedByteEstimateBasis: summarizeBasis(totalBasisSets.retainedOrProtected),
      unknownByteItemCount: total.unknownByteItemCount + category.unknownByteItemCount,
    }),
    {
      itemCount: 0,
      totalBytes: 0,
      retainedBytes: 0,
      protectedBytes: 0,
      automaticDeletableBytes: 0,
      byteEstimateBasis: "filesystem-bytes" as DataLifecycleStorageByteEstimateBasis,
      automaticDeletableByteEstimateBasis:
        "filesystem-bytes" as DataLifecycleStorageByteEstimateBasis,
      retainedOrProtectedByteEstimateBasis:
        "filesystem-bytes" as DataLifecycleStorageByteEstimateBasis,
      unknownByteItemCount: 0,
    },
  );

  return { generatedAt: preview.generatedAt, categories: categoryList, totals };
}

interface ManualCleanupInventory {
  preview: DataLifecycleManualCleanupPreview;
  resourcesByHandle: Map<string, HostLifecycleResource>;
}

export interface ManualCleanupAuthorizationSelection {
  inventoryDigest: string;
  candidates: readonly DataLifecycleManualCleanupCandidate[];
}

function manualCleanupHandle(resource: HostLifecycleResource): string {
  return hash(`manual-cleanup-v1\0${resource.kind}\0${resource.id}`);
}

function manualCleanupInventory(
  resources: readonly HostLifecycleResource[],
  generatedAt: string,
): ManualCleanupInventory {
  const candidateResources = resources.filter(
    (resource): resource is HostLifecycleResource & { kind: DataLifecycleManualCleanupKind } =>
      resource.managed !== false &&
      MANUAL_CLEANUP_KINDS.includes(resource.kind as DataLifecycleManualCleanupKind),
  );
  const resourcesByHandle = new Map(
    candidateResources.map((resource) => [manualCleanupHandle(resource), resource]),
  );
  const candidates = candidateResources
    .map((resource) => ({
      handle: manualCleanupHandle(resource),
      kind: resource.kind,
      bytes: resource.bytes,
      byteEstimateBasis:
        resource.metadata?.byteEstimateBasis === "unknown"
          ? ("unknown" as const)
          : ("filesystem-bytes" as const),
      recovery: resource.recovery ?? "backup",
      createdAt: resource.createdAt,
      ...(resource.lastAccessedAt === undefined ? {} : { lastAccessedAt: resource.lastAccessedAt }),
    }))
    .sort((left, right) => left.handle.localeCompare(right.handle));
  const inventoryDigest = hash(
    candidates
      .map((candidate) => {
        const resource = resourcesByHandle.get(candidate.handle)!;
        return [
          candidate.handle,
          candidate.kind,
          candidate.bytes,
          candidate.byteEstimateBasis,
          candidate.recovery,
          candidate.createdAt,
          candidate.lastAccessedAt ?? "",
          resource.metadata?.lifecycleFingerprint ?? "",
          resource.metadata?.lifecycleRootIdentity ?? "",
          resource.metadata?.lifecycleIdentity ?? "",
          resource.metadata?.lifecycleGeneration ?? "",
        ].join("\0");
      })
      .join("\n"),
  );
  return {
    preview: {
      generatedAt,
      inventory: candidates,
      inventoryDigest,
      candidateCount: candidates.length,
      totalBytes: candidates.reduce((total, candidate) => total + candidate.bytes, 0),
    },
    resourcesByHandle,
  };
}

interface LifecycleCore {
  DEFAULT_BUDGET_RULES: Record<BudgetKey, BudgetRule>;
  createDataLifecyclePolicy(overrides?: Record<string, unknown>): unknown;
  createRetentionPreview(
    resources: readonly HostLifecycleResource[],
    policy: unknown,
    now?: Date,
  ): RetentionPreview;
  createErasurePreview(selection: {
    mode: "selected" | "all";
    resources: readonly HostLifecycleResource[];
    selectedIds?: readonly string[];
  }): ErasurePreview;
  createErasurePlan(request: ErasureRequest, policy: unknown): ErasurePlan;
  executeErasurePlan(plan: ErasurePlan, ports: LifecycleExecutionPorts): Promise<ErasureJournal>;
  evaluateBudget(rule: BudgetRule, observed: number, prior?: number): BudgetResult;
  validateBudgetRule(rule: BudgetRule): void;
}

export interface LifecycleExecutionPorts {
  inventory: { listResources(): Promise<readonly HostLifecycleResource[]> };
  journal: {
    load(planId: string): Promise<ErasureJournal | undefined>;
    save(journal: ErasureJournal): Promise<void>;
    remove(planId: string): Promise<void>;
  };
  backup: { createBackup(plan: ErasurePlan, idempotencyKey: string): Promise<void> };
  erasure: {
    assertErasable?(targets: readonly ErasurePreview["targets"][number][]): Promise<void>;
    erase(target: ErasurePreview["targets"][number], idempotencyKey: string): Promise<void>;
  };
  audit: {
    record(
      event: {
        type: "backup-created" | "resource-erased" | "erasure-completed";
        planId: string;
        targetId?: string;
        target?: ErasurePreview["targets"][number];
        occurredAt: string;
      },
      idempotencyKey: string,
    ): Promise<void>;
  };
  clock?: { now(): Date };
}

export interface DataLifecycleRuntimeOptions extends LifecycleExecutionPorts {
  configFile: string;
  core?: LifecycleCore;
}

/** One non-filesystem lifecycle owner. Inventory-only adapters intentionally omit erasure. */
export interface LifecycleAdapter {
  kinds: readonly LifecycleKind[];
  inventory: { listResources(): Promise<readonly HostLifecycleResource[]> };
  backup?: LifecycleExecutionPorts["backup"];
  erasure?: LifecycleExecutionPorts["erasure"];
}

export function composeLifecycleHosts(
  host: LifecycleExecutionPorts,
  adapters: readonly LifecycleAdapter[],
): LifecycleExecutionPorts {
  const owners = new Map<LifecycleKind, LifecycleAdapter>();
  for (const adapter of adapters) {
    for (const kind of adapter.kinds) {
      if (owners.has(kind)) throw new Error(`duplicate lifecycle adapter for ${kind}`);
      owners.set(kind, adapter);
    }
  }
  return {
    ...host,
    inventory: {
      async listResources(): Promise<readonly HostLifecycleResource[]> {
        const inventories = await Promise.all([
          host.inventory.listResources(),
          ...adapters.map((adapter) => adapter.inventory.listResources()),
        ]);
        return inventories.flat();
      },
    },
    backup: {
      async createBackup(plan, idempotencyKey): Promise<void> {
        const hostTargets = plan.backupTargets.filter((target) => !owners.has(target.kind));
        if (hostTargets.length > 0) {
          await host.backup.createBackup(
            { ...plan, targets: hostTargets, backupTargets: hostTargets },
            `${idempotencyKey}:host`,
          );
        }
        for (const adapter of new Set(
          plan.backupTargets.map((target) => owners.get(target.kind)).filter(Boolean),
        )) {
          if (!adapter?.backup) throw new Error(`lifecycle adapter backup is unavailable`);
          const targets = plan.backupTargets.filter((target) =>
            adapter.kinds.includes(target.kind),
          );
          await adapter.backup.createBackup(
            { ...plan, targets, backupTargets: targets },
            `${idempotencyKey}:${adapter.kinds.join("+")}`,
          );
        }
      },
    },
    erasure: {
      async assertErasable(targets): Promise<void> {
        const hostTargets = targets.filter((target) => !owners.has(target.kind));
        for (const adapter of new Set(
          targets.map((target) => owners.get(target.kind)).filter(Boolean),
        )) {
          const owned = targets.filter((target) => adapter!.kinds.includes(target.kind));
          if (!adapter?.erasure)
            throw new Error(`lifecycle adapter for ${owned[0]!.kind} is inventory-only`);
          await adapter.erasure.assertErasable?.(owned);
        }
        await host.erasure.assertErasable?.(hostTargets);
      },
      async erase(target, idempotencyKey): Promise<void> {
        const owner = owners.get(target.kind);
        if (owner) {
          if (!owner.erasure) {
            throw new Error(`lifecycle adapter for ${target.kind} is inventory-only`);
          }
          await owner.erasure.erase(target, idempotencyKey);
          return;
        }
        await host.erasure.erase(target, idempotencyKey);
      },
    },
  };
}

export interface LifecycleAggregateSnapshot {
  itemCount: number;
  bytes: number;
  oldestCreatedAt: string;
  newestUpdatedAt: string;
  generationDigest: string;
}

export function createAggregateLifecycleAdapter(options: {
  kind: Extract<LifecycleKind, "attachments" | "audit" | "tickets" | "preferences">;
  byteEstimateBasis: Extract<
    DataLifecycleStorageByteEstimateBasis,
    "filesystem-bytes" | "logical-bytes"
  >;
  inventory(): LifecycleAggregateSnapshot | null | Promise<LifecycleAggregateSnapshot | null>;
}): LifecycleAdapter {
  return {
    kinds: [options.kind],
    inventory: {
      async listResources(): Promise<readonly HostLifecycleResource[]> {
        const inventory = await options.inventory();
        if (!inventory) return [];
        return [
          {
            id: `${options.kind}:${hash(`${options.kind}-lifecycle-v1\0aggregate`)}`,
            kind: options.kind,
            bytes: inventory.bytes,
            createdAt: inventory.oldestCreatedAt,
            lastAccessedAt: inventory.newestUpdatedAt,
            managed: false,
            recovery: "backup",
            metadata: {
              aggregateItemCount: String(inventory.itemCount),
              byteEstimateBasis: options.byteEstimateBasis,
              lifecycleIdentity: `${options.kind}:aggregate`,
              lifecycleGeneration: inventory.generationDigest,
              lifecycleFingerprint: inventory.generationDigest,
            },
          },
        ];
      },
    },
  };
}

export function createManagedTreeAggregateLifecycleAdapter(options: {
  kind: "attachments";
  root: string;
}): LifecycleAdapter {
  return createAggregateLifecycleAdapter({
    kind: options.kind,
    byteEstimateBasis: "filesystem-bytes",
    inventory: () => {
      const configuredRoot = path.resolve(options.root);
      if (!fs.existsSync(configuredRoot)) return null;
      const rootStat = fs.lstatSync(configuredRoot);
      const root = fs.realpathSync(configuredRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        throw new Error(`${options.kind} lifecycle root is not a trusted directory`);
      }
      const state = treeState(root);
      if (state.itemCount === 0) return null;
      return {
        itemCount: state.itemCount,
        bytes: state.bytes,
        oldestCreatedAt: new Date(state.oldestCreatedAtMs).toISOString(),
        newestUpdatedAt: new Date(state.newestModifiedAtMs).toISOString(),
        generationDigest: state.fingerprint,
      };
    },
  });
}

export function createAttachmentLifecycleAdapter(options: {
  root: string;
  protectedDirectories(): ReadonlySet<string>;
  receiptRoot: string;
}): LifecycleAdapter {
  const scan = (): Map<string, { resource: HostLifecycleResource; path: string }> => {
    const configuredRoot = path.resolve(options.root);
    if (!fs.existsSync(configuredRoot)) return new Map();
    const rootStat = fs.lstatSync(configuredRoot);
    const root = fs.realpathSync(configuredRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
      throw new Error("attachments lifecycle root is not trusted");
    const protectedDirectories = new Set(
      [...options.protectedDirectories()].map((directory) => path.resolve(directory)),
    );
    const resources = new Map<string, { resource: HostLifecycleResource; path: string }>();
    for (const name of fs.readdirSync(root).sort()) {
      if (!name.startsWith("jira-log-download-")) continue;
      const target = path.join(root, name);
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error("attachment artifact is not a trusted directory");
      const realTarget = fs.realpathSync(target);
      if (path.dirname(realTarget) !== root) throw new Error("attachment artifact escaped root");
      const state = treeState(realTarget);
      const id = `attachments:${hash(name)}`;
      const isProtected = protectedDirectories.has(realTarget);
      resources.set(id, {
        path: realTarget,
        resource: {
          id,
          kind: "attachments",
          bytes: state.bytes,
          createdAt: new Date(state.oldestCreatedAtMs).toISOString(),
          lastAccessedAt: new Date(state.newestModifiedAtMs).toISOString(),
          managed: !isProtected,
          recovery: "rebuildable",
          metadata: {
            byteEstimateBasis: "filesystem-bytes",
            lifecycleFingerprint: state.fingerprint,
            lifecycleRootIdentity: `${rootStat.dev}:${rootStat.ino}`,
            protection: isProtected ? "task-referenced" : "cleanup-eligible",
          },
        },
      });
    }
    return resources;
  };
  return {
    kinds: ["attachments"],
    inventory: { listResources: async () => [...scan().values()].map((entry) => entry.resource) },
    erasure: {
      async assertErasable(targets): Promise<void> {
        if (targets.some((target) => target.metadata?.protection !== "cleanup-eligible"))
          throw new Error("task-referenced attachment artifacts are protected");
      },
      async erase(target, idempotencyKey): Promise<void> {
        const receipt = path.join(options.receiptRoot, `${hash(idempotencyKey)}.json`);
        if (fs.existsSync(receipt)) return;
        const current = scan().get(target.id);
        if (!current || current.resource.metadata?.protection !== "cleanup-eligible")
          throw new Error("attachment artifact is no longer cleanup-eligible");
        if (
          current.resource.metadata?.lifecycleFingerprint !== target.metadata?.lifecycleFingerprint
        )
          throw new Error("attachment artifact generation changed");
        const tombstone = path.join(
          path.dirname(current.path),
          `.attachment-cleanup-${process.pid}-${crypto.randomUUID()}`,
        );
        fs.renameSync(current.path, tombstone);
        fs.rmSync(tombstone, { recursive: true, force: true });
        atomicJson(receipt, { targetId: target.id, idempotencyKey });
      },
    },
  };
}

export function createLogicalAggregateLifecycleAdapter(options: {
  kind: Extract<LifecycleKind, "audit" | "tickets">;
  inventory(): LogicalLifecycleInventory | null | Promise<LogicalLifecycleInventory | null>;
}): LifecycleAdapter {
  return createAggregateLifecycleAdapter({
    kind: options.kind,
    byteEstimateBasis: "logical-bytes",
    inventory: async () => {
      const inventory = await options.inventory();
      return inventory ? { ...inventory, bytes: inventory.logicalBytes } : null;
    },
  });
}

export function createPreferencesLifecycleAdapter(options: {
  root: string;
  relativeFiles: readonly string[];
  backup?: LifecycleExecutionPorts["backup"];
  receiptRoot?: string;
}): LifecycleAdapter {
  const sameIdentity = (left: fs.Stats, right: fs.Stats): boolean =>
    left.dev === right.dev && left.ino === right.ino;
  const sameSnapshot = (left: fs.Stats, right: fs.Stats): boolean =>
    sameIdentity(left, right) && left.size === right.size && left.mtimeMs === right.mtimeMs;
  const adapter = createAggregateLifecycleAdapter({
    kind: "preferences",
    byteEstimateBasis: "filesystem-bytes",
    inventory: async () => {
      const configuredRoot = path.resolve(options.root);
      const rootBefore = await fs.promises.lstat(configuredRoot);
      if (rootBefore.isSymbolicLink() || !rootBefore.isDirectory()) {
        throw new Error("preferences lifecycle root is not a regular directory");
      }
      const root = await fs.promises.realpath(configuredRoot);
      const rootAfterResolve = await fs.promises.lstat(configuredRoot);
      if (!sameIdentity(rootBefore, rootAfterResolve) || rootAfterResolve.isSymbolicLink()) {
        throw new Error("preferences lifecycle root changed during inventory");
      }
      const entries: Array<{
        identity: string;
        bytes: number;
        createdAt: string;
        updatedAt: string;
        fingerprint: string;
      }> = [];
      for (const relativeFile of [...new Set(options.relativeFiles)].sort()) {
        if (!/^[A-Za-z0-9._-]+$/.test(relativeFile)) {
          throw new Error(`invalid preferences lifecycle file: ${relativeFile}`);
        }
        const target = path.resolve(root, relativeFile);
        const relative = path.relative(root, target);
        if (relative.startsWith("..") || path.isAbsolute(relative)) {
          throw new Error(`preferences lifecycle file escapes root: ${relativeFile}`);
        }
        let pathBefore: fs.Stats;
        try {
          pathBefore = await fs.promises.lstat(target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (pathBefore.isSymbolicLink() || !pathBefore.isFile()) {
          throw new Error(`preferences lifecycle file is not a regular file: ${relativeFile}`);
        }
        const handle = await fs.promises.open(
          target,
          fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
        );
        try {
          const opened = await handle.stat();
          if (!opened.isFile() || !sameSnapshot(pathBefore, opened)) {
            throw new Error(`preferences lifecycle file changed during open: ${relativeFile}`);
          }
          const contentDigest = crypto.createHash("sha256");
          const buffer = Buffer.allocUnsafe(64 * 1024);
          let position = 0;
          while (position < opened.size) {
            const { bytesRead } = await handle.read(
              buffer,
              0,
              Math.min(buffer.length, opened.size - position),
              position,
            );
            if (bytesRead <= 0)
              throw new Error(`preferences lifecycle file read was truncated: ${relativeFile}`);
            contentDigest.update(buffer.subarray(0, bytesRead));
            position += bytesRead;
          }
          const afterRead = await handle.stat();
          const pathAfter = await fs.promises.lstat(target);
          if (
            !sameSnapshot(opened, afterRead) ||
            pathAfter.isSymbolicLink() ||
            !sameSnapshot(opened, pathAfter)
          ) {
            throw new Error(`preferences lifecycle file changed during inventory: ${relativeFile}`);
          }
          const createdAt = new Date(
            opened.birthtimeMs > 0 ? opened.birthtimeMs : opened.ctimeMs,
          ).toISOString();
          entries.push({
            identity: relativeFile,
            bytes: opened.size,
            createdAt,
            updatedAt: new Date(opened.mtimeMs).toISOString(),
            fingerprint: `${opened.dev}:${opened.ino}:${opened.size}:${contentDigest.digest("hex")}`,
          });
        } finally {
          await handle.close();
        }
      }
      const rootAfterScan = await fs.promises.lstat(configuredRoot);
      if (
        rootAfterScan.isSymbolicLink() ||
        !sameIdentity(rootBefore, rootAfterScan) ||
        (await fs.promises.realpath(configuredRoot)) !== root
      ) {
        throw new Error("preferences lifecycle root changed during inventory");
      }
      if (entries.length === 0) return null;
      return {
        itemCount: entries.length,
        bytes: entries.reduce((total, entry) => total + entry.bytes, 0),
        oldestCreatedAt: entries.reduce(
          (oldest, entry) => (entry.createdAt < oldest ? entry.createdAt : oldest),
          entries[0]!.createdAt,
        ),
        newestUpdatedAt: entries.reduce(
          (newest, entry) => (entry.updatedAt > newest ? entry.updatedAt : newest),
          entries[0]!.updatedAt,
        ),
        generationDigest: crypto
          .createHash("sha256")
          .update(
            entries.map((entry) => JSON.stringify([entry.identity, entry.fingerprint])).join("\n"),
          )
          .digest("hex"),
      };
    },
  });
  if (!options.backup || !options.receiptRoot) return adapter;
  return {
    ...adapter,
    inventory: {
      async listResources(): Promise<readonly HostLifecycleResource[]> {
        return (await adapter.inventory.listResources()).map((resource) => ({
          ...resource,
          managed: true,
          recovery: "backup" as const,
        }));
      },
    },
    backup: options.backup,
    erasure: {
      async assertErasable(targets): Promise<void> {
        if (targets.some((target) => target.kind !== "preferences"))
          throw new Error("preferences lifecycle target is invalid");
      },
      async erase(target, idempotencyKey): Promise<void> {
        const receipt = path.join(options.receiptRoot!, `${hash(idempotencyKey)}.json`);
        if (fs.existsSync(receipt)) return;
        const root = await fs.promises.realpath(path.resolve(options.root));
        const tombstone = path.join(root, `.preferences-cleanup-${hash(idempotencyKey)}`);
        if (fs.existsSync(tombstone)) {
          const stat = fs.lstatSync(tombstone);
          if (stat.isSymbolicLink() || !stat.isDirectory())
            throw new Error("preferences cleanup tombstone is invalid");
          fs.rmSync(tombstone, { recursive: true, force: true });
          atomicJson(receipt, { targetId: target.id, idempotencyKey, recovered: true });
          return;
        }
        const current = (await adapter.inventory.listResources())[0];
        if (
          !current ||
          current.metadata?.lifecycleFingerprint !== target.metadata?.lifecycleFingerprint
        )
          throw new Error("preferences lifecycle generation changed");
        fs.mkdirSync(tombstone, { mode: 0o700 });
        const moved: Array<{ source: string; destination: string }> = [];
        try {
          for (const relativeFile of [...new Set(options.relativeFiles)].sort()) {
            const source = path.resolve(root, relativeFile);
            if (!fs.existsSync(source)) continue;
            const stat = fs.lstatSync(source);
            if (stat.isSymbolicLink() || !stat.isFile())
              throw new Error(`preferences lifecycle file is not a regular file: ${relativeFile}`);
            const destination = path.join(tombstone, relativeFile);
            fs.renameSync(source, destination);
            moved.push({ source, destination });
          }
        } catch (error) {
          for (const entry of moved.reverse()) {
            if (fs.existsSync(entry.destination) && !fs.existsSync(entry.source))
              fs.renameSync(entry.destination, entry.source);
          }
          fs.rmSync(tombstone, { recursive: true, force: true });
          throw error;
        }
        fs.rmSync(tombstone, { recursive: true, force: true });
        atomicJson(receipt, { targetId: target.id, idempotencyKey });
      },
    },
  };
}

export function createCasesLifecycleAdapter(options: {
  inventory(now?: string, staleDays?: number): CaseLifecycleInventory;
  now?: () => Date;
  staleDays?: number;
  backup?: LifecycleExecutionPorts["backup"];
  erasure?: LifecycleExecutionPorts["erasure"];
}): LifecycleAdapter {
  return {
    kinds: ["cases"],
    ...(options.backup === undefined ? {} : { backup: options.backup }),
    ...(options.erasure === undefined ? {} : { erasure: options.erasure }),
    inventory: {
      async listResources(): Promise<readonly HostLifecycleResource[]> {
        const inventory = options.inventory(
          (options.now?.() ?? new Date()).toISOString(),
          options.staleDays ?? 180,
        );
        return inventory.groups.map((group) => ({
          id: `cases:${hash(`cases-lifecycle-v1\0${group.protection}`)}`,
          kind: "cases" as const,
          bytes: group.logicalBytes,
          createdAt: group.oldestCreatedAt,
          lastAccessedAt: group.newestUpdatedAt,
          managed: group.protection === "cleanup-eligible",
          recovery: "backup" as const,
          metadata: {
            aggregateItemCount: String(group.itemCount),
            byteEstimateBasis: "logical-bytes",
            lifecycleIdentity: `cases:${group.protection}`,
            lifecycleGeneration: inventory.generationDigest,
            lifecycleFingerprint: group.generationDigest,
            protection: group.protection,
          },
        }));
      },
    },
  };
}

export function createAuditLifecycleAdapter(options: {
  inventory(): Promise<AuditLifecycleArchiveSnapshot | null>;
  backup: LifecycleExecutionPorts["backup"];
  erasure: LifecycleExecutionPorts["erasure"];
}): LifecycleAdapter {
  return {
    kinds: ["audit"],
    backup: options.backup,
    erasure: options.erasure,
    inventory: {
      async listResources(): Promise<readonly HostLifecycleResource[]> {
        const inventory = await options.inventory();
        if (!inventory) return [];
        return [
          {
            id: `audit:${hash("audit-lifecycle-v1\0archive-prefix")}`,
            kind: "audit",
            bytes: inventory.logicalBytes,
            createdAt: inventory.oldestCreatedAt,
            lastAccessedAt: inventory.newestUpdatedAt,
            managed: true,
            recovery: "backup",
            metadata: {
              aggregateItemCount: String(inventory.itemCount),
              byteEstimateBasis: "logical-bytes",
              lifecycleIdentity: "audit:archive-prefix",
              lifecycleGeneration: inventory.generationDigest,
              lifecycleFingerprint: inventory.generationDigest,
              lifecycleHighWatermark: String(inventory.highWatermark),
            },
          },
        ];
      },
    },
  };
}

export function createTicketLifecycleAdapter(options: {
  inventory(now?: string, retentionDays?: number): TicketLifecycleInventory;
  retentionDays(): number;
  now?: () => Date;
  backup: LifecycleExecutionPorts["backup"];
  erasure: LifecycleExecutionPorts["erasure"];
}): LifecycleAdapter {
  return {
    kinds: ["tickets"],
    backup: options.backup,
    erasure: options.erasure,
    inventory: {
      async listResources(): Promise<readonly HostLifecycleResource[]> {
        const inventory = options.inventory(
          (options.now?.() ?? new Date()).toISOString(),
          options.retentionDays(),
        );
        return inventory.groups.map((group) => ({
          id: `tickets:${hash(`tickets-lifecycle-v1\0${group.protection}`)}`,
          kind: "tickets" as const,
          bytes: group.logicalBytes,
          createdAt: group.oldestCreatedAt,
          lastAccessedAt: group.newestUpdatedAt,
          managed: group.protection === "cleanup-eligible",
          recovery: "backup" as const,
          metadata: {
            aggregateItemCount: String(group.itemCount),
            byteEstimateBasis: "logical-bytes",
            lifecycleIdentity: `tickets:${group.protection}`,
            lifecycleGeneration: inventory.generationDigest,
            lifecycleFingerprint: group.generationDigest,
            protection: group.protection,
            lifecycleCutoffAt: inventory.cutoffAt,
            lifecycleInventory: JSON.stringify(group.keys),
          },
        }));
      },
    },
  };
}

export interface SourceIndexLifecycleStatus {
  repoId: string;
  sourceIdentity: string;
  mode: "local" | "cache" | "shallow";
  head: string | null;
  builtAt: string;
  symbols: number;
  vectors: number;
  files: number;
  sourceBytes: number;
  changedFiles: number;
  removedFiles: number;
  symbolOnly: boolean;
  warnings: string[];
}

export interface SourceIndexLifecycleState {
  repoId: string;
  sourceIdentity: string;
  generationToken: string | null;
  status: SourceIndexLifecycleStatus | null;
}

interface SourceIndexErasureReceipt {
  schemaVersion: 1;
  idempotencyKey: string;
  targetId: string;
  sourceIdentity: string;
  generationToken: string;
  completedAt: string;
}

function sourceIndexResourceId(repoId: string, sourceIdentity: string): string {
  return `source-index:${hash(`${repoId}\0${sourceIdentity}`)}`;
}

/** Rebuildable source-index resources never expose repository identity to renderer DTOs. */
export function createSourceIndexLifecycleAdapter(options: {
  listCurrent(): readonly SourceIndexLifecycleState[];
  clear(
    repoId: string,
    expected: { sourceIdentity: string; generationToken: string; idempotencyKey: string },
  ): Promise<{ cleared: boolean }>;
  receiptRoot: string;
  now?: () => Date;
}): LifecycleAdapter {
  const currentById = (): Map<string, SourceIndexLifecycleState> =>
    new Map(options.listCurrent().map((state) => [state.repoId, state]));
  const receiptFile = (idempotencyKey: string): string =>
    path.join(options.receiptRoot, `${hash(idempotencyKey)}.json`);
  const loadReceipt = (idempotencyKey: string): SourceIndexErasureReceipt | undefined => {
    const file = receiptFile(idempotencyKey);
    if (!fs.existsSync(file)) return undefined;
    const value = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<SourceIndexErasureReceipt>;
    if (
      value.schemaVersion !== 1 ||
      value.idempotencyKey !== idempotencyKey ||
      typeof value.targetId !== "string" ||
      typeof value.sourceIdentity !== "string" ||
      typeof value.generationToken !== "string" ||
      typeof value.completedAt !== "string"
    ) {
      throw new Error("source-index erasure receipt is invalid");
    }
    return value as SourceIndexErasureReceipt;
  };
  return {
    kinds: ["source-index"],
    inventory: {
      async listResources(): Promise<readonly HostLifecycleResource[]> {
        return [...currentById().values()].flatMap((state) => {
          const status = state.status;
          if (!status || status.sourceIdentity !== state.sourceIdentity || !state.generationToken)
            return [];
          return [
            {
              id: sourceIndexResourceId(state.repoId, state.sourceIdentity),
              kind: "source-index" as const,
              bytes: 0,
              createdAt: status.builtAt,
              lastAccessedAt: status.builtAt,
              managed: true,
              recovery: "rebuildable" as const,
              metadata: {
                repoId: state.repoId,
                sourceIdentity: state.sourceIdentity,
                generationToken: state.generationToken,
                lifecycleIdentity: state.sourceIdentity,
                lifecycleGeneration: state.generationToken,
                byteEstimateBasis: "unknown",
                sourceBytes: String(status.sourceBytes),
              },
            },
          ];
        });
      },
    },
    erasure: {
      async erase(target, idempotencyKey): Promise<void> {
        if (target.kind !== "source-index" || target.recovery !== "rebuildable") {
          throw new Error("invalid source-index lifecycle target");
        }
        const repoId = target.metadata?.repoId;
        const sourceIdentity = target.metadata?.sourceIdentity;
        const generationToken = target.metadata?.generationToken;
        if (!repoId || !sourceIdentity || !generationToken) {
          throw new Error("source-index lifecycle target metadata is incomplete");
        }
        if (target.id !== sourceIndexResourceId(repoId, sourceIdentity)) {
          throw new Error("source-index lifecycle target identity changed");
        }
        const receipt = loadReceipt(idempotencyKey);
        if (
          receipt &&
          (receipt.targetId !== target.id ||
            receipt.sourceIdentity !== sourceIdentity ||
            receipt.generationToken !== generationToken)
        ) {
          throw new Error("source-index erasure receipt belongs to a different generation");
        }
        const current = currentById().get(repoId);
        if (current && current.sourceIdentity !== sourceIdentity) {
          throw new Error("source-index configuration identity changed");
        }
        if (current?.status && current.generationToken !== generationToken) {
          throw new Error("source-index generation changed");
        }
        const result = await options.clear(repoId, {
          sourceIdentity,
          generationToken,
          idempotencyKey,
        });
        if (!result.cleared) throw new Error("source-index expected generation was not cleared");
        atomicJson(receiptFile(idempotencyKey), {
          schemaVersion: 1,
          idempotencyKey,
          targetId: target.id,
          sourceIdentity,
          generationToken,
          completedAt: (options.now?.() ?? new Date()).toISOString(),
        } satisfies SourceIndexErasureReceipt);
      },
    },
  };
}

export interface ScheduledRetentionResult {
  preview: RetentionPreview;
  journal?: ErasureJournal;
  pendingWorkspaceCleanup?: PendingWorkspaceCleanup;
  configError?: string;
}

const WORKSPACE_CLEANUP_POINTER_ID = "workspace-cleanup-current-v1";
const MANUAL_CLEANUP_CLAIM_RECORD_ID = "manual-cleanup-current-claim-v1";

const requireFromHere = createRequire(__filename);

function loadCore(): LifecycleCore {
  return requireFromHere("@jira/data-lifecycle") as LifecycleCore;
}

function readSections(configFile: string): {
  dataLifecycle?: DataLifecycleConfig;
  budgets?: BudgetsConfig;
  logging?: LoggingConfig;
} {
  const config = readAppConfig(configFile);
  return {
    dataLifecycle: config.dataLifecycle,
    budgets: config.budgets,
    logging: config.logging,
  };
}

export function resolveLifecycleConfiguration(
  configFile: string,
  core: LifecycleCore = loadCore(),
): { policy: unknown; budgets: Record<BudgetKey, BudgetRule> } {
  const sections = readSections(configFile);
  const configured = sections.dataLifecycle ?? {};
  for (const [key, value] of [
    ["workspaceRetentionDays", configured.workspaceRetentionDays],
    ["backupsKeep", configured.backupsKeep],
    ["ticketRetentionDays", configured.ticketRetentionDays],
  ] as const) {
    if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
      throw new Error(`dataLifecycle.${key} must be a non-negative integer`);
    }
  }
  if (
    configured.eraseAllConfirmationPhrase !== undefined &&
    configured.eraseAllConfirmationPhrase.trim() === ""
  ) {
    throw new Error("dataLifecycle.eraseAllConfirmationPhrase must not be empty");
  }
  const ticketRetentionDays = configured.ticketRetentionDays ?? 0;
  const logRetentionDays = sections.logging?.retentionDays ?? 7;
  const logMaxDirMb = sections.logging?.maxDirMb ?? 500;
  const logMaxBytes = logMaxDirMb * 1024 * 1024;
  if (!Number.isInteger(logRetentionDays) || logRetentionDays < 1) {
    throw new Error("logging.retentionDays must be a positive integer");
  }
  if (!Number.isInteger(logMaxDirMb) || logMaxDirMb < 1 || !Number.isSafeInteger(logMaxBytes)) {
    throw new Error("logging.maxDirMb must produce a positive safe byte limit");
  }
  const legacyRules = {
    logs: {
      mode: "automatic" as const,
      retentionDays: logRetentionDays,
      maxBytes: logMaxBytes,
    },
    workspaces: { retentionDays: configured.workspaceRetentionDays ?? 30 },
    backups: { keepLatest: configured.backupsKeep ?? 3 },
    tickets:
      ticketRetentionDays === 0
        ? { mode: "permanent" as const, retentionDays: 0 }
        : { mode: "manual" as const, retentionDays: ticketRetentionDays },
  };
  // New per-kind rules are additive and override legacy convenience fields while preserving
  // backwards-compatible logging/workspace/backup/ticket defaults.
  const configuredRules = configured.rules ?? {};
  const policy = core.createDataLifecyclePolicy({
    autoCleanup: configured.autoCleanup ?? false,
    eraseAllConfirmationPhrase: configured.eraseAllConfirmationPhrase ?? "ERASE ALL DATA",
    rules: {
      ...legacyRules,
      ...configuredRules,
      logs: { ...legacyRules.logs, ...configuredRules.logs },
      workspaces: { ...legacyRules.workspaces, ...configuredRules.workspaces },
      backups: { ...legacyRules.backups, ...configuredRules.backups },
      tickets: { ...legacyRules.tickets, ...configuredRules.tickets },
    },
  });
  const budgets = Object.fromEntries(
    (Object.keys(core.DEFAULT_BUDGET_RULES) as BudgetKey[]).map((key) => {
      const rule = { ...core.DEFAULT_BUDGET_RULES[key], ...sections.budgets?.[key], key };
      core.validateBudgetRule(rule);
      return [key, rule];
    }),
  ) as Record<BudgetKey, BudgetRule>;
  return { policy, budgets };
}

function timestamp(options: LifecycleExecutionPorts, value?: Date | string): string {
  if (typeof value === "string") return new Date(value).toISOString();
  return (value ?? options.clock?.now() ?? new Date()).toISOString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorChainContains(error: unknown, text: string): boolean {
  let current: unknown = error;
  const visited = new Set<unknown>();
  while (current instanceof Error && !visited.has(current)) {
    if (current.message.includes(text)) return true;
    visited.add(current);
    current = current.cause;
  }
  return false;
}

function sameIds(actual: readonly string[], expected: readonly string[]): boolean {
  const left = [...actual].sort();
  const right = [...expected].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function workspaceCleanupFingerprint(targets: ErasurePreview["targets"]): string {
  return hash(
    JSON.stringify(
      targets
        .map((target) => ({
          id: target.id,
          path: target.metadata?.path ?? "",
          createdAt: target.metadata?.lifecycleCreatedAt ?? "",
          terminalAt: target.metadata?.lifecycleTerminalAt ?? "",
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    ),
  );
}

function isPendingWorkspaceCleanup(
  value: ErasureJournal | undefined,
): value is ErasureJournal & PendingWorkspaceCleanup {
  return value?.kind === "workspace-cleanup" && value.schemaVersion === 1;
}

function isManualCleanupClaim(value: ErasureJournal | undefined): value is ManualCleanupClaim {
  return value?.kind === "manual-cleanup-claim" && value.schemaVersion === 1;
}

function manualCleanupClaimId(inventoryDigest: string, selectedHandles: readonly string[]): string {
  return hash(
    `manual-cleanup-confirmation-v1\0${inventoryDigest}\0${[...selectedHandles].sort().join("\0")}`,
  );
}

export function createDataLifecycleRuntime(options: DataLifecycleRuntimeOptions) {
  const activeManualCleanupClaims = new Set<string>();
  const completedManualCleanupClaims = new Set<string>();
  let loadedCore = options.core;
  const lifecycleCore = (): LifecycleCore => {
    loadedCore ??= loadCore();
    return loadedCore;
  };
  const safeConfiguration = (): {
    policy: unknown;
    budgets: Record<BudgetKey, BudgetRule>;
    configError?: string;
  } => {
    const core = lifecycleCore();
    try {
      return resolveLifecycleConfiguration(options.configFile, core);
    } catch (error) {
      const fallback = core.createDataLifecyclePolicy({ autoCleanup: false });
      return {
        policy: fallback,
        budgets: core.DEFAULT_BUDGET_RULES,
        configError: errorMessage(error),
      };
    }
  };
  const protectedInventory = async (): Promise<HostLifecycleResource[]> =>
    (await options.inventory.listResources()).map((resource) =>
      resource.kind === "workspaces" &&
      (resource.taskState === "RUNNING" || resource.taskState === "WAITING_LOCK")
        ? { ...resource, managed: false }
        : resource,
    );
  const loadWorkspaceCleanup = async (): Promise<PendingWorkspaceCleanup | undefined> => {
    const pointer = await options.journal.load(WORKSPACE_CLEANUP_POINTER_ID);
    const planId =
      typeof pointer?.workspaceCleanupPlanId === "string"
        ? pointer.workspaceCleanupPlanId
        : undefined;
    if (!planId) return undefined;
    const plan = await options.journal.load(planId);
    return isPendingWorkspaceCleanup(plan) ? plan : undefined;
  };
  const saveWorkspaceCleanup = async (plan: PendingWorkspaceCleanup): Promise<void> => {
    await options.journal.save(plan as ErasureJournal);
    await options.journal.save({
      planId: WORKSPACE_CLEANUP_POINTER_ID,
      status:
        plan.status === "confirming"
          ? "running"
          : plan.status === "cancelled"
            ? "cancelled"
            : plan.status,
      workspaceCleanupPlanId: plan.planId,
      updatedAt: plan.updatedAt,
    });
  };
  const pendingFromPreview = async (
    preview: RetentionPreview,
    observedAt: string,
  ): Promise<PendingWorkspaceCleanup | undefined> => {
    const targets = preview.items
      .filter(
        (item) =>
          item.resource.kind === "workspaces" && item.decision === "delete" && item.automatic,
      )
      .map((item) => ({
        id: item.resource.id,
        kind: item.resource.kind,
        bytes: item.resource.bytes,
        metadata: {
          ...(item.resource.metadata ?? {}),
          lifecycleCreatedAt: item.resource.createdAt,
          lifecycleTerminalAt: item.resource.terminalAt ?? "",
        },
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const existing = await loadWorkspaceCleanup();
    if (targets.length === 0) {
      if (!existing || existing.status === "completed" || existing.status === "cancelled")
        return existing;
      if (existing.status === "confirming" || existing.status === "failed") return existing;
      const cancelled: PendingWorkspaceCleanup = {
        ...existing,
        status: "cancelled",
        updatedAt: observedAt,
        lastObservedAt: observedAt,
        cancelledAt: observedAt,
        cancellationReason: "no-longer-eligible",
      };
      await saveWorkspaceCleanup(cancelled);
      return cancelled;
    }
    const fingerprint = workspaceCleanupFingerprint(targets);
    if (existing?.fingerprint === fingerprint) {
      // A user cancellation or completed generation is terminal. Only a changed resource
      // generation (and therefore a changed fingerprint) can create a successor plan.
      if (existing.status === "cancelled" || existing.status === "completed") return existing;
      const refreshed: PendingWorkspaceCleanup = {
        ...existing,
        targets,
        totalBytes: targets.reduce((total, target) => total + target.bytes, 0),
        updatedAt: observedAt,
        lastObservedAt: observedAt,
      };
      await saveWorkspaceCleanup(refreshed);
      return refreshed;
    }
    if (existing?.status === "confirming" || existing?.status === "failed") return existing;
    const plan: PendingWorkspaceCleanup = {
      planId: `workspace-cleanup-${fingerprint}`,
      kind: "workspace-cleanup",
      schemaVersion: 1,
      status: "pending",
      createdAt: observedAt,
      updatedAt: observedAt,
      lastObservedAt: observedAt,
      source: "scheduled-retention",
      targets,
      totalBytes: targets.reduce((total, target) => total + target.bytes, 0),
      fingerprint,
      confirmationAttempts: 0,
      ...(existing === undefined ? {} : { supersedesPlanId: existing.planId }),
    };
    await saveWorkspaceCleanup(plan);
    return plan;
  };
  const requireExactPendingPlan = async (
    request: Pick<PendingWorkspaceCleanupRequest, "planId" | "itemIds">,
  ): Promise<PendingWorkspaceCleanup> => {
    const pending = await loadWorkspaceCleanup();
    if (!pending || pending.planId !== request.planId) {
      throw new Error("workspace cleanup plan is no longer current");
    }
    if (
      !sameIds(
        request.itemIds,
        pending.targets.map((target) => target.id),
      )
    ) {
      throw new Error("workspace cleanup confirmation must match the exact pending items");
    }
    return pending;
  };

  return {
    async inventory(): Promise<readonly HostLifecycleResource[]> {
      return protectedInventory();
    },
    async retentionPreview(now?: Date): Promise<RetentionPreview> {
      const core = lifecycleCore();
      const configuration = safeConfiguration();
      return core.createRetentionPreview(
        await protectedInventory(),
        configuration.policy,
        now ?? options.clock?.now() ?? new Date(),
      );
    },
    async storageSummary(now?: Date): Promise<DataLifecycleStorageSummary> {
      const core = lifecycleCore();
      const configuration = safeConfiguration();
      return summarizeLifecycleStorage(
        core.createRetentionPreview(
          await protectedInventory(),
          configuration.policy,
          now ?? options.clock?.now() ?? new Date(),
        ),
      );
    },
    async manualCleanupPreview(): Promise<DataLifecycleManualCleanupPreview> {
      return manualCleanupInventory(await protectedInventory(), timestamp(options)).preview;
    },
    async manualCleanupAuthorizationSelection(request: {
      inventoryDigest: string;
      handles: readonly string[];
    }): Promise<ManualCleanupAuthorizationSelection> {
      const selectedHandles = [...new Set(request.handles)].sort();
      if (selectedHandles.length === 0 || selectedHandles.length !== request.handles.length) {
        throw new Error("manual cleanup requires unique selected handles");
      }
      const stored = await options.journal.load(MANUAL_CLEANUP_CLAIM_RECORD_ID);
      if (stored !== undefined && !isManualCleanupClaim(stored)) {
        throw new Error("manual cleanup conflict: durable claim is invalid");
      }
      if (stored) {
        if (
          stored.inventoryDigest !== request.inventoryDigest ||
          !sameIds(stored.selectedHandles, selectedHandles) ||
          stored.claimId !== manualCleanupClaimId(request.inventoryDigest, selectedHandles) ||
          stored.erasurePlan.id !== stored.erasurePlanId
        ) {
          throw new Error("manual cleanup conflict: confirmation differs from durable claim");
        }
        return {
          inventoryDigest: stored.inventoryDigest,
          candidates: stored.erasurePlan.targets.map((target) => ({
            handle: manualCleanupHandle(target as HostLifecycleResource),
            kind: target.kind as DataLifecycleManualCleanupKind,
            bytes: target.bytes,
            byteEstimateBasis:
              target.metadata?.byteEstimateBasis === "unknown" ? "unknown" : "filesystem-bytes",
            recovery: target.recovery ?? "backup",
            createdAt: stored.requestedAt,
          })),
        };
      }
      const current = manualCleanupInventory(await protectedInventory(), timestamp(options));
      if (request.inventoryDigest !== current.preview.inventoryDigest) {
        throw new Error("manual cleanup conflict: inventory changed");
      }
      const candidatesByHandle = new Map(
        current.preview.inventory.map((candidate) => [candidate.handle, candidate]),
      );
      const candidates = selectedHandles.map((handle) => candidatesByHandle.get(handle));
      if (candidates.some((candidate) => candidate === undefined)) {
        throw new Error("manual cleanup conflict: contains unknown handles");
      }
      return {
        inventoryDigest: current.preview.inventoryDigest,
        candidates: candidates as DataLifecycleManualCleanupCandidate[],
      };
    },
    async confirmManualCleanup(request: {
      inventoryDigest: string;
      handles: readonly string[];
      confirmed: boolean;
      requestedAt?: string;
    }): Promise<DataLifecycleManualCleanupConfirmation> {
      if (!request.confirmed) throw new Error("manual cleanup requires explicit confirmation");
      const selectedHandles = [...new Set(request.handles)].sort();
      if (selectedHandles.length === 0 || selectedHandles.length !== request.handles.length) {
        throw new Error("manual cleanup requires unique selected handles");
      }
      const claimId = manualCleanupClaimId(request.inventoryDigest, selectedHandles);
      if (activeManualCleanupClaims.size > 0 || completedManualCleanupClaims.has(claimId)) {
        throw new Error("manual cleanup conflict: confirmation is already claimed");
      }
      activeManualCleanupClaims.add(claimId);
      let claim: ManualCleanupClaim | undefined;
      try {
        const stored = await options.journal.load(MANUAL_CLEANUP_CLAIM_RECORD_ID);
        if (stored && !isManualCleanupClaim(stored)) {
          throw new Error("manual cleanup conflict: durable claim is invalid");
        }
        claim = stored;
        if (claim?.status === "completed" || claim?.status === "cancelled") {
          const matchesTerminalClaim =
            claim.inventoryDigest === request.inventoryDigest &&
            sameIds(claim.selectedHandles, selectedHandles);
          await options.journal.remove(MANUAL_CLEANUP_CLAIM_RECORD_ID);
          if (matchesTerminalClaim && claim.status === "completed") {
            completedManualCleanupClaims.add(claimId);
            return {
              status: "completed",
              erasedCount: claim.erasedCount,
              totalBytes: claim.totalBytes,
            };
          }
          claim = undefined;
        }
        if (claim) {
          if (
            claim.inventoryDigest !== request.inventoryDigest ||
            !sameIds(claim.selectedHandles, selectedHandles)
          ) {
            throw new Error("manual cleanup conflict: confirmation differs from durable claim");
          }
          if (claim.claimId !== claimId || claim.erasurePlan.id !== claim.erasurePlanId) {
            throw new Error("manual cleanup conflict: durable claim is invalid");
          }
        } else {
          const current = manualCleanupInventory(await protectedInventory(), timestamp(options));
          if (request.inventoryDigest !== current.preview.inventoryDigest) {
            throw new Error("manual cleanup conflict: inventory changed");
          }
          const resources = selectedHandles.map((handle) => current.resourcesByHandle.get(handle));
          if (resources.some((resource) => resource === undefined)) {
            throw new Error("manual cleanup conflict: contains unknown handles");
          }
          const selectedResources = resources as HostLifecycleResource[];
          await options.erasure.assertErasable?.(
            selectedResources.map((resource) => ({
              id: resource.id,
              kind: resource.kind,
              bytes: resource.bytes,
              ...(resource.recovery === undefined ? {} : { recovery: resource.recovery }),
              ...(resource.metadata === undefined ? {} : { metadata: resource.metadata }),
            })),
          );
          const core = lifecycleCore();
          const configuration = safeConfiguration();
          if (configuration.configError) throw new Error(configuration.configError);
          const requestedAt = timestamp(options, request.requestedAt);
          const erasurePlan = core.createErasurePlan(
            {
              mode: "selected",
              resources: selectedResources,
              selectedIds: selectedResources.map((resource) => resource.id),
              confirmed: true,
              backupBeforeErase: true,
              requestedAt,
            },
            configuration.policy,
          );
          claim = {
            planId: MANUAL_CLEANUP_CLAIM_RECORD_ID,
            kind: "manual-cleanup-claim",
            schemaVersion: 1,
            status: "pending",
            claimId,
            inventoryDigest: request.inventoryDigest,
            selectedHandles,
            requestedAt,
            erasurePlanId: erasurePlan.id,
            erasurePlan,
            erasedCount: selectedResources.length,
            totalBytes: selectedResources.reduce((total, resource) => total + resource.bytes, 0),
            createdAt: requestedAt,
            updatedAt: requestedAt,
          };
          await options.journal.save(claim);
        }

        claim = {
          ...claim,
          status: "running",
          updatedAt: timestamp(options),
          lastError: undefined,
        };
        await options.journal.save(claim);
        try {
          await lifecycleCore().executeErasurePlan(claim.erasurePlan, options);
        } catch (error) {
          claim = {
            ...claim,
            status: "failed",
            updatedAt: timestamp(options),
            lastError: errorMessage(error),
          };
          await options.journal.save(claim);
          if (errorChainContains(error, "missing target")) {
            throw new Error("manual cleanup conflict: selected target is missing", {
              cause: error,
            });
          }
          throw error;
        }

        claim = {
          ...claim,
          status: "completed",
          updatedAt: timestamp(options),
          lastError: undefined,
        };
        await options.journal.save(claim);
        await options.journal.remove(MANUAL_CLEANUP_CLAIM_RECORD_ID);
        completedManualCleanupClaims.add(claimId);
        return {
          status: "completed",
          erasedCount: claim.erasedCount,
          totalBytes: claim.totalBytes,
        };
      } finally {
        activeManualCleanupClaims.delete(claimId);
      }
    },
    async runScheduledRetention(now?: Date): Promise<ScheduledRetentionResult> {
      const core = lifecycleCore();
      const configuration = safeConfiguration();
      const resources = await protectedInventory();
      const preview = core.createRetentionPreview(resources, configuration.policy, now);
      const observedAt = timestamp(options, now);
      const pendingWorkspaceCleanup = await pendingFromPreview(preview, observedAt);
      const selectedIds = preview.items
        .filter(
          (item) =>
            item.resource.kind !== "workspaces" && item.decision === "delete" && item.automatic,
        )
        .map((item) => item.resource.id);
      if (selectedIds.length === 0) {
        return {
          preview,
          ...(pendingWorkspaceCleanup === undefined ? {} : { pendingWorkspaceCleanup }),
          configError: configuration.configError,
        };
      }
      const plan = core.createErasurePlan(
        {
          mode: "selected",
          resources,
          selectedIds,
          confirmed: true,
          requestedAt: observedAt,
        },
        configuration.policy,
      );
      const journal = await core.executeErasurePlan(plan, options);
      return {
        preview,
        journal,
        ...(pendingWorkspaceCleanup === undefined ? {} : { pendingWorkspaceCleanup }),
        configError: configuration.configError,
      };
    },
    async pendingWorkspaceCleanup(): Promise<PendingWorkspaceCleanup | undefined> {
      return loadWorkspaceCleanup();
    },
    async cancelPendingWorkspaceCleanup(request: {
      planId: string;
      itemIds: readonly string[];
      requestedAt?: string;
    }): Promise<PendingWorkspaceCleanup> {
      const pending = await requireExactPendingPlan(request);
      if (pending.status === "completed") throw new Error("workspace cleanup is already completed");
      if (pending.status === "confirming" || pending.status === "failed") {
        throw new Error("workspace cleanup execution cannot be cancelled after confirmation");
      }
      if (pending.status === "cancelled") return pending;
      const cancelledAt = timestamp(options, request.requestedAt);
      const cancelled: PendingWorkspaceCleanup = {
        ...pending,
        status: "cancelled",
        updatedAt: cancelledAt,
        cancelledAt,
        cancellationReason: "user-cancelled",
      };
      await saveWorkspaceCleanup(cancelled);
      return cancelled;
    },
    async confirmPendingWorkspaceCleanup(
      request: PendingWorkspaceCleanupRequest,
    ): Promise<ErasureJournal> {
      if (!request.confirmed) throw new Error("workspace cleanup requires explicit confirmation");
      let pending = await requireExactPendingPlan(request);
      if (pending.status === "cancelled")
        throw new Error("workspace cleanup was cancelled and requires a new eligible generation");
      if (pending.status === "completed") {
        if (!pending.erasurePlanId)
          throw new Error("completed workspace cleanup has no erasure plan");
        const completed = await options.journal.load(pending.erasurePlanId);
        if (!completed) throw new Error("completed workspace cleanup journal is missing");
        return completed;
      }
      const core = lifecycleCore();
      const configuration = safeConfiguration();
      if (configuration.configError) throw new Error(configuration.configError);
      const resources = await protectedInventory();
      const currentById = new Map(resources.map((resource) => [resource.id, resource]));
      const executionResources =
        pending.executionResources ??
        pending.targets.map((target) => {
          const current = currentById.get(target.id);
          if (!current) throw new Error(`pending workspace ${target.id} is no longer available`);
          return current;
        });
      const executionRequestedAt =
        pending.executionRequestedAt ?? timestamp(options, request.requestedAt);
      const currentPreview = core.createRetentionPreview(
        resources,
        configuration.policy,
        new Date(executionRequestedAt),
      );
      const eligible = new Set(
        currentPreview.items
          .filter(
            (item) =>
              item.resource.kind === "workspaces" && item.decision === "delete" && item.automatic,
          )
          .map((item) => item.resource.id),
      );
      for (const target of pending.targets) {
        const current = currentById.get(target.id);
        if (!current) {
          if (pending.status !== "failed")
            throw new Error(`pending workspace ${target.id} is no longer available`);
          continue;
        }
        if (!eligible.has(target.id))
          throw new Error(`pending workspace ${target.id} is no longer eligible`);
        if (current.metadata?.path !== target.metadata?.path) {
          throw new Error(`pending workspace ${target.id} changed path`);
        }
        if (
          current.createdAt !== target.metadata?.lifecycleCreatedAt ||
          (current.terminalAt ?? "") !== target.metadata?.lifecycleTerminalAt
        ) {
          throw new Error(`pending workspace ${target.id} changed generation`);
        }
      }
      const erasurePlan = core.createErasurePlan(
        {
          mode: "selected",
          resources: executionResources,
          selectedIds: pending.targets.map((target) => target.id),
          confirmed: true,
          requestedAt: executionRequestedAt,
        },
        configuration.policy,
      );
      const confirmingAt = timestamp(options);
      pending = {
        ...pending,
        status: "confirming",
        updatedAt: confirmingAt,
        confirmedAt: pending.confirmedAt ?? confirmingAt,
        cancelledAt: undefined,
        cancellationReason: undefined,
        executionRequestedAt,
        erasurePlanId: erasurePlan.id,
        executionResources,
        confirmationAttempts: pending.confirmationAttempts + 1,
        lastError: undefined,
      };
      await saveWorkspaceCleanup(pending);
      try {
        const journal = await core.executeErasurePlan(erasurePlan, options);
        const completedAt = timestamp(options);
        await saveWorkspaceCleanup({
          ...pending,
          status: "completed",
          updatedAt: completedAt,
        });
        return journal;
      } catch (error) {
        const failedAt = timestamp(options);
        await saveWorkspaceCleanup({
          ...pending,
          status: "failed",
          updatedAt: failedAt,
          lastError: errorMessage(error),
        });
        throw error;
      }
    },
    async previewErasure(
      mode: "selected" | "all",
      selectedIds?: readonly string[],
    ): Promise<ErasurePreview> {
      const core = lifecycleCore();
      return core.createErasurePreview({
        mode,
        resources: await protectedInventory(),
        ...(selectedIds === undefined ? {} : { selectedIds }),
      });
    },
    async executeErasure(request: {
      mode: "selected" | "all";
      selectedIds?: readonly string[];
      confirmed: boolean;
      backupBeforeErase?: boolean;
      confirmationPhrase?: string;
      requestedAt?: string;
    }): Promise<ErasureJournal> {
      const core = lifecycleCore();
      const configuration = safeConfiguration();
      if (configuration.configError) throw new Error(configuration.configError);
      const resources = await protectedInventory();
      const selectedIds = new Set(request.selectedIds ?? []);
      const selectedResources =
        request.mode === "all"
          ? resources
          : resources.filter((resource) => selectedIds.has(resource.id));
      await options.erasure.assertErasable?.(
        selectedResources.map((resource) => ({
          id: resource.id,
          kind: resource.kind,
          bytes: resource.bytes,
          ...(resource.recovery === undefined ? {} : { recovery: resource.recovery }),
          ...(resource.metadata === undefined ? {} : { metadata: resource.metadata }),
        })),
      );
      const plan = core.createErasurePlan(
        {
          ...request,
          backupBeforeErase:
            request.backupBeforeErase === true ||
            selectedResources.some((resource) => resource.kind === "cases"),
          resources,
          requestedAt: request.requestedAt ?? timestamp(options),
        },
        configuration.policy,
      );
      return core.executeErasurePlan(plan, options);
    },
    budgetLimits(key: BudgetKey): Readonly<{ softLimit?: number; hardLimit?: number }> {
      const configuration = safeConfiguration();
      const rule = configuration.budgets[key];
      return { softLimit: rule.softLimit, hardLimit: rule.hardLimit };
    },
    evaluateBudget(key: BudgetKey, observed: number, prior = 0): BudgetResult {
      const core = lifecycleCore();
      const configuration = safeConfiguration();
      return core.evaluateBudget(configuration.budgets[key], observed, prior);
    },
  };
}

interface TaskInventoryRow {
  id: string;
  phase: string;
  queue_state: string;
  workspace: string | null;
  created_at: string;
  updated_at: string;
}

export interface FileLifecycleHostOptions {
  root: string;
  roots: Partial<Record<LifecycleKind, string>>;
  tasks?: { list(limit?: number): TaskInventoryRow[] };
  audit: { append(input: { actor: string; action: string; payload?: unknown }): unknown };
  clock?: { now(): Date };
}

function hash(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function atomicJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function containedOrEqual(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function contained(root: string, candidate: string): boolean {
  return path.resolve(root) !== path.resolve(candidate) && containedOrEqual(root, candidate);
}

interface TrustedLifecycleRoot {
  configuredPath: string;
  realPath: string;
  identity: string;
}

/**
 * A deletion-capable root must be a real directory inside the application root. We never follow a
 * symlinked root: inventory skips it and backup/erase fails closed if it appears after preview.
 */
function trustedLifecycleRoot(
  applicationRoot: string,
  configuredRoot: string,
): TrustedLifecycleRoot {
  const configuredPath = path.resolve(configuredRoot);
  const stat = fs.lstatSync(configuredPath);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`refusing symbolic-link or non-directory managed root ${configuredPath}`);
  }
  const realPath = fs.realpathSync(configuredPath);
  const applicationRealPath = fs.realpathSync(path.resolve(applicationRoot));
  if (!containedOrEqual(applicationRealPath, realPath)) {
    throw new Error(`refusing unowned managed root ${configuredPath}`);
  }
  return {
    configuredPath,
    realPath,
    identity: hash(`lifecycle-root-v1\0${realPath}\0${stat.dev}\0${stat.ino}`),
  };
}

function managedTargetPath(
  root: TrustedLifecycleRoot,
  candidate: string,
  targetId: string,
): string {
  const configuredCandidate = path.resolve(candidate);
  if (path.dirname(configuredCandidate) !== root.configuredPath) {
    throw new Error(`refusing to erase unmanaged target ${targetId}`);
  }
  const resolved = path.join(root.realPath, path.basename(configuredCandidate));
  if (!contained(root.realPath, resolved)) {
    throw new Error(`refusing to erase unmanaged target ${targetId}`);
  }
  return resolved;
}

function assertCurrentManagedRoot(
  target: ErasurePreview["targets"][number],
  root: TrustedLifecycleRoot,
): void {
  if (target.metadata?.lifecycleRootIdentity !== root.identity) {
    throw new Error(`refusing to erase changed managed root ${target.id}`);
  }
}

interface TreeState {
  bytes: number;
  itemCount: number;
  fingerprint: string;
  oldestCreatedAtMs: number;
  newestModifiedAtMs: number;
}

function treeState(target: string): TreeState {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) {
    throw new Error(`refusing symbolic link in managed tree ${target}`);
  }
  if (stat.isFile()) {
    return {
      bytes: stat.size,
      itemCount: 1,
      fingerprint: hash(
        `file:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
      ),
      oldestCreatedAtMs: stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.ctimeMs,
      newestModifiedAtMs: stat.mtimeMs,
    };
  }
  if (!stat.isDirectory()) {
    throw new Error(`refusing non-file managed tree entry ${target}`);
  }
  const children = fs
    .readdirSync(target)
    .sort()
    .map((child) => [child, treeState(path.join(target, child))] as const);
  return {
    bytes: children.reduce((total, [, child]) => total + child.bytes, 0),
    itemCount: children.reduce((total, [, child]) => total + child.itemCount, 0),
    fingerprint: hash(
      `directory:${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${children
        .map(([name, child]) => `${name}:${child.fingerprint}`)
        .join("|")}`,
    ),
    oldestCreatedAtMs: Math.min(
      stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.ctimeMs,
      ...children.map(([, child]) => child.oldestCreatedAtMs),
    ),
    newestModifiedAtMs: Math.max(
      stat.mtimeMs,
      ...children.map(([, child]) => child.newestModifiedAtMs),
    ),
  };
}

function assertCurrentTarget(target: ErasurePreview["targets"][number], candidate: string): void {
  if (!fs.existsSync(candidate)) throw new Error(`refusing to erase missing target ${target.id}`);
  if (fs.lstatSync(candidate).isSymbolicLink()) {
    throw new Error(`refusing to erase symbolic link ${target.id}`);
  }
  const expected = target.metadata?.lifecycleFingerprint;
  if (expected !== undefined && treeState(candidate).fingerprint !== expected) {
    throw new Error(`refusing to erase changed target ${target.id}`);
  }
}

function currentManagedTarget(
  applicationRoot: string,
  configuredRoot: string,
  target: ErasurePreview["targets"][number],
): string {
  const root = trustedLifecycleRoot(applicationRoot, configuredRoot);
  const source = target.metadata?.path;
  if (!source) throw new Error(`refusing to erase unmanaged target ${target.id}`);
  const resolved = managedTargetPath(root, source, target.id);
  assertCurrentManagedRoot(target, root);
  assertCurrentTarget(target, resolved);
  return resolved;
}

function redactAuditEvent(event: Parameters<LifecycleExecutionPorts["audit"]["record"]>[0]) {
  return event.target === undefined
    ? event
    : {
        ...event,
        target: { id: event.target.id, kind: event.target.kind, bytes: event.target.bytes },
      };
}

const LIFECYCLE_STAGING_MAX_SCANNED = 64;
const LIFECYCLE_STAGING_MAX_REMOVED = 16;
const LIFECYCLE_STAGING_STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const LIFECYCLE_STAGING_NAME = /^[a-f0-9]{64}\.staging-/;

function cleanupStaleLifecycleStaging(backupRoot: string, nowMs: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(backupRoot).sort();
  } catch {
    return;
  }
  let scanned = 0;
  let removed = 0;
  for (const name of names) {
    if (!LIFECYCLE_STAGING_NAME.test(name)) continue;
    if (scanned >= LIFECYCLE_STAGING_MAX_SCANNED || removed >= LIFECYCLE_STAGING_MAX_REMOVED) break;
    scanned += 1;
    const candidate = path.join(backupRoot, name);
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink() || nowMs - stat.mtimeMs < LIFECYCLE_STAGING_STALE_AFTER_MS)
        continue;
      fs.rmSync(candidate, { recursive: true, force: true });
      removed += 1;
    } catch {
      // Stale staging cleanup is best-effort and must not widen or block the requested backup.
    }
  }
}

function copyTree(source: string, target: string): void {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) throw new Error(`refusing symbolic link in backup source ${source}`);
  if (stat.isFile()) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    return;
  }
  if (!stat.isDirectory()) return;
  fs.mkdirSync(target, { recursive: true });
  for (const child of fs.readdirSync(source))
    copyTree(path.join(source, child), path.join(target, child));
}

function resourceTime(stat: fs.Stats): string {
  return new Date(stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.ctimeMs).toISOString();
}

export function createFileLifecycleHost(
  options: FileLifecycleHostOptions,
): LifecycleExecutionPorts {
  const journalRoot = path.join(options.root, "lifecycle-journal");
  const idempotencyRoot = path.join(options.root, "lifecycle-idempotency");
  const backupRoot = path.join(
    options.roots.backups ?? path.join(options.root, "backups"),
    "lifecycle-erasure",
  );
  const trashRoot = path.join(options.root, "lifecycle-trash");
  const marker = (key: string): string => path.join(idempotencyRoot, `${hash(key)}.json`);
  const taskByWorkspace = (): Map<string, TaskInventoryRow> =>
    new Map(
      (options.tasks?.list(10_000) ?? [])
        .filter((task) => task.workspace)
        .map((task) => [path.resolve(task.workspace!), task]),
    );

  return {
    inventory: {
      async listResources(): Promise<readonly HostLifecycleResource[]> {
        const tasks = taskByWorkspace();
        const resources: HostLifecycleResource[] = [];
        for (const [kind, configuredRoot] of Object.entries(options.roots) as Array<
          [LifecycleKind, string]
        >) {
          let root: TrustedLifecycleRoot;
          try {
            root = trustedLifecycleRoot(options.root, configuredRoot);
          } catch {
            // Roots are configuration-derived but can be replaced while the app is running. Do not
            // inventory a directory that is not currently provable as application-owned.
            continue;
          }
          let names: string[];
          try {
            names = fs.readdirSync(root.realPath);
          } catch {
            continue;
          }
          let versionRank = 0;
          const ordered = names
            .flatMap((name) => {
              if (kind === "backups" && name === "lifecycle-erasure") return [];
              const actualTarget = path.join(root.realPath, name);
              try {
                const stat = fs.lstatSync(actualTarget);
                if (!stat.isFile() && !stat.isDirectory()) return [];
                if (kind === "logs" && (!stat.isFile() || !name.endsWith(".log"))) return [];
                return [{ name, stat, state: treeState(actualTarget) }];
              } catch {
                // A symlink, special file, or unstable directory is never a managed resource.
                return [];
              }
            })
            .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
          for (const { name, stat, state } of ordered) {
            versionRank += 1;
            const target = path.join(root.configuredPath, name);
            const task = kind === "workspaces" ? tasks.get(path.resolve(target)) : undefined;
            const taskState =
              task?.queue_state === "RUNNING" || task?.queue_state === "WAITING_LOCK"
                ? task.queue_state
                : task?.phase === "DONE"
                  ? "TERMINAL"
                  : undefined;
            resources.push({
              id: `${kind}:${name}`,
              kind,
              bytes: state.bytes,
              createdAt: task?.created_at ?? resourceTime(stat),
              lastAccessedAt: new Date(state.newestModifiedAtMs).toISOString(),
              ...(taskState === undefined ? {} : { taskState }),
              ...(taskState === "TERMINAL" ? { terminalAt: task!.updated_at } : {}),
              ...(kind === "backups" ? { versionRank } : {}),
              managed: true,
              metadata: {
                path: target,
                lifecycleFingerprint: state.fingerprint,
                lifecycleRootIdentity: root.identity,
              },
            });
          }
        }
        return resources;
      },
    },
    journal: {
      async load(planId: string): Promise<ErasureJournal | undefined> {
        const file = path.join(journalRoot, `${hash(planId)}.json`);
        if (!fs.existsSync(file)) return undefined;
        return JSON.parse(fs.readFileSync(file, "utf8")) as ErasureJournal;
      },
      async save(journal: ErasureJournal): Promise<void> {
        atomicJson(path.join(journalRoot, `${hash(journal.planId)}.json`), journal);
      },
      async remove(planId: string): Promise<void> {
        fs.rmSync(path.join(journalRoot, `${hash(planId)}.json`), { force: true });
      },
    },
    backup: {
      async createBackup(plan: ErasurePlan, idempotencyKey: string): Promise<void> {
        const completed = marker(idempotencyKey);
        if (fs.existsSync(completed)) return;
        const destination = path.join(backupRoot, hash(idempotencyKey));
        fs.mkdirSync(backupRoot, { recursive: true });
        cleanupStaleLifecycleStaging(backupRoot, (options.clock?.now() ?? new Date()).getTime());
        const staging = `${destination}.staging-${process.pid}-${Date.now()}-${crypto.randomUUID()}`;
        try {
          fs.mkdirSync(staging, { recursive: true });
          const backupTargets = plan.backupTargets ?? plan.targets;
          for (const target of backupTargets) {
            const managedRoot = options.roots[target.kind];
            if (!managedRoot) throw new Error(`refusing to back up unmanaged target ${target.id}`);
            const source = currentManagedTarget(options.root, managedRoot, target);
            copyTree(source, path.join(staging, "data", target.kind, hash(target.id)));
          }
          atomicJson(path.join(staging, "manifest.json"), {
            planId: plan.id,
            createdAt: (options.clock?.now() ?? new Date()).toISOString(),
            targets: backupTargets,
          });
          if (!fs.existsSync(destination)) fs.renameSync(staging, destination);
          atomicJson(completed, { kind: "backup", planId: plan.id, path: destination });
        } finally {
          fs.rmSync(staging, { recursive: true, force: true });
        }
      },
    },
    erasure: {
      async erase(target, idempotencyKey): Promise<void> {
        const completed = marker(idempotencyKey);
        if (fs.existsSync(completed)) return;
        const managedRoot = options.roots[target.kind];
        if (!managedRoot) throw new Error(`refusing to erase unmanaged target ${target.id}`);
        const candidate = currentManagedTarget(options.root, managedRoot, target);
        if (fs.existsSync(candidate)) {
          if (target.kind === "workspaces") {
            fs.mkdirSync(trashRoot, { recursive: true });
            const trash = path.join(trashRoot, hash(idempotencyKey));
            if (!fs.existsSync(trash)) fs.renameSync(candidate, trash);
          } else {
            fs.rmSync(candidate, { recursive: true, force: true });
          }
        }
        atomicJson(completed, { kind: "erase", targetId: target.id });
      },
    },
    audit: {
      async record(event, idempotencyKey): Promise<void> {
        const completed = marker(idempotencyKey);
        if (fs.existsSync(completed)) return;
        const redactedEvent = redactAuditEvent(event);
        options.audit.append({
          actor: "system",
          action: `data.lifecycle.${event.type}`,
          payload: redactedEvent,
        });
        atomicJson(completed, { kind: "audit", event: redactedEvent });
      },
    },
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  };
}
