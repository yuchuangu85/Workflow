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
  DataLifecycleManualCleanupConfirmation,
  DataLifecycleManualCleanupKind,
  DataLifecycleManualCleanupPreview,
  DataLifecycleStorageSummary,
} from "@jira/shared-ipc";
import { readAppConfig } from "./app-config-store";

export type LifecycleKind =
  | "logs"
  | "audit"
  | "tickets"
  | "workspaces"
  | "repository-clones"
  | "reports"
  | "cases"
  | "backups"
  | "diagnostics"
  | "preferences";

const LIFECYCLE_KINDS: readonly LifecycleKind[] = [
  "logs",
  "audit",
  "tickets",
  "workspaces",
  "repository-clones",
  "reports",
  "cases",
  "backups",
  "diagnostics",
  "preferences",
];

const MANUAL_CLEANUP_KINDS: readonly DataLifecycleManualCleanupKind[] = [
  "repository-clones",
  "diagnostics",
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
  steps: unknown[];
}

interface ErasureJournal {
  planId: string;
  status: "pending" | "running" | "failed" | "completed" | "cancelled";
  [key: string]: unknown;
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
  const categories = new Map(
    LIFECYCLE_KINDS.map((kind) => [
      kind,
      {
        kind,
        itemCount: 0,
        totalBytes: 0,
        retainedBytes: 0,
        protectedBytes: 0,
        automaticDeletableBytes: 0,
      },
    ]),
  );

  for (const item of preview.items) {
    const category = categories.get(item.resource.kind);
    if (!category) throw new Error(`unknown lifecycle kind: ${item.resource.kind}`);
    category.itemCount += 1;
    category.totalBytes += item.resource.bytes;
    if (item.decision === "retain") category.retainedBytes += item.resource.bytes;
    else if (item.decision === "protected") category.protectedBytes += item.resource.bytes;
    else if (item.automatic) category.automaticDeletableBytes += item.resource.bytes;
  }

  const categoryList = [...categories.values()];
  const totals = categoryList.reduce(
    (total, category) => ({
      itemCount: total.itemCount + category.itemCount,
      totalBytes: total.totalBytes + category.totalBytes,
      retainedBytes: total.retainedBytes + category.retainedBytes,
      protectedBytes: total.protectedBytes + category.protectedBytes,
      automaticDeletableBytes: total.automaticDeletableBytes + category.automaticDeletableBytes,
    }),
    {
      itemCount: 0,
      totalBytes: 0,
      retainedBytes: 0,
      protectedBytes: 0,
      automaticDeletableBytes: 0,
    },
  );

  return { generatedAt: preview.generatedAt, categories: categoryList, totals };
}

interface ManualCleanupInventory {
  preview: DataLifecycleManualCleanupPreview;
  resourcesByHandle: Map<string, HostLifecycleResource>;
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
          candidate.createdAt,
          candidate.lastAccessedAt ?? "",
          resource.metadata?.lifecycleFingerprint ?? "",
          resource.metadata?.lifecycleRootIdentity ?? "",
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
  };
  backup: { createBackup(plan: ErasurePlan, idempotencyKey: string): Promise<void> };
  erasure: {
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

export interface ScheduledRetentionResult {
  preview: RetentionPreview;
  journal?: ErasureJournal;
  pendingWorkspaceCleanup?: PendingWorkspaceCleanup;
  configError?: string;
}

const WORKSPACE_CLEANUP_POINTER_ID = "workspace-cleanup-current-v1";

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
  const policy = core.createDataLifecyclePolicy({
    autoCleanup: configured.autoCleanup ?? false,
    eraseAllConfirmationPhrase: configured.eraseAllConfirmationPhrase ?? "ERASE ALL DATA",
    rules: {
      logs: {
        mode: "automatic",
        retentionDays: logRetentionDays,
        maxBytes: logMaxBytes,
      },
      workspaces: { retentionDays: configured.workspaceRetentionDays ?? 30 },
      backups: { keepLatest: configured.backupsKeep ?? 3 },
      tickets:
        ticketRetentionDays === 0
          ? { mode: "permanent", retentionDays: 0 }
          : { mode: "manual", retentionDays: ticketRetentionDays },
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

export function createDataLifecycleRuntime(options: DataLifecycleRuntimeOptions) {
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
      return core.createRetentionPreview(await protectedInventory(), configuration.policy, now);
    },
    async storageSummary(now?: Date): Promise<DataLifecycleStorageSummary> {
      const core = lifecycleCore();
      const configuration = safeConfiguration();
      return summarizeLifecycleStorage(
        core.createRetentionPreview(await protectedInventory(), configuration.policy, now),
      );
    },
    async manualCleanupPreview(): Promise<DataLifecycleManualCleanupPreview> {
      return manualCleanupInventory(await protectedInventory(), timestamp(options)).preview;
    },
    async confirmManualCleanup(request: {
      inventoryDigest: string;
      handles: readonly string[];
      confirmed: boolean;
      requestedAt?: string;
    }): Promise<DataLifecycleManualCleanupConfirmation> {
      if (!request.confirmed) throw new Error("manual cleanup requires explicit confirmation");
      const current = manualCleanupInventory(await protectedInventory(), timestamp(options));
      if (request.inventoryDigest !== current.preview.inventoryDigest) {
        throw new Error("manual cleanup inventory changed");
      }
      const selectedHandles = new Set(request.handles);
      if (selectedHandles.size === 0 || selectedHandles.size !== request.handles.length) {
        throw new Error("manual cleanup requires unique selected handles");
      }
      const resources = [...selectedHandles].map((handle) => current.resourcesByHandle.get(handle));
      if (resources.some((resource) => resource === undefined)) {
        throw new Error("manual cleanup contains unknown handles");
      }
      const selectedResources = resources as HostLifecycleResource[];
      const core = lifecycleCore();
      const configuration = safeConfiguration();
      if (configuration.configError) throw new Error(configuration.configError);
      const plan = core.createErasurePlan(
        {
          mode: "selected",
          resources: selectedResources,
          selectedIds: selectedResources.map((resource) => resource.id),
          confirmed: true,
          backupBeforeErase: true,
          requestedAt: request.requestedAt ?? timestamp(options),
        },
        configuration.policy,
      );
      await core.executeErasurePlan(plan, options);
      return {
        status: "completed",
        erasedCount: selectedResources.length,
        totalBytes: selectedResources.reduce((total, resource) => total + resource.bytes, 0),
      };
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
      confirmationPhrase?: string;
      requestedAt?: string;
    }): Promise<ErasureJournal> {
      const core = lifecycleCore();
      const configuration = safeConfiguration();
      if (configuration.configError) throw new Error(configuration.configError);
      const plan = core.createErasurePlan(
        {
          ...request,
          resources: await protectedInventory(),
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
function trustedLifecycleRoot(applicationRoot: string, configuredRoot: string): TrustedLifecycleRoot {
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
  fingerprint: string;
}

function treeState(target: string): TreeState {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) {
    throw new Error(`refusing symbolic link in managed tree ${target}`);
  }
  if (stat.isFile()) {
    return {
      bytes: stat.size,
      fingerprint: hash(
        `file:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`,
      ),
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
    fingerprint: hash(
      `directory:${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${children
        .map(([name, child]) => `${name}:${child.fingerprint}`)
        .join("|")}`,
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
              lastAccessedAt: new Date(stat.mtimeMs).toISOString(),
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
    },
    backup: {
      async createBackup(plan: ErasurePlan, idempotencyKey: string): Promise<void> {
        const completed = marker(idempotencyKey);
        if (fs.existsSync(completed)) return;
        const destination = path.join(backupRoot, hash(idempotencyKey));
        const staging = `${destination}.staging-${process.pid}`;
        fs.rmSync(staging, { recursive: true, force: true });
        fs.mkdirSync(staging, { recursive: true });
        for (const target of plan.targets) {
          const managedRoot = options.roots[target.kind];
          if (!managedRoot) throw new Error(`refusing to back up unmanaged target ${target.id}`);
          const source = currentManagedTarget(options.root, managedRoot, target);
          copyTree(source, path.join(staging, "data", target.kind, hash(target.id)));
        }
        atomicJson(path.join(staging, "manifest.json"), {
          planId: plan.id,
          createdAt: (options.clock?.now() ?? new Date()).toISOString(),
          targets: plan.targets,
        });
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        if (fs.existsSync(destination)) fs.rmSync(staging, { recursive: true, force: true });
        else fs.renameSync(staging, destination);
        atomicJson(completed, { kind: "backup", planId: plan.id, path: destination });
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
