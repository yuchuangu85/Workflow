import type { DataKind, DataLifecyclePolicy, RetentionRule } from "./types";
import { DATA_KINDS } from "./types";

const DAY = 24 * 60 * 60 * 1000;

export const DEFAULT_DATA_LIFECYCLE_POLICY: DataLifecyclePolicy = {
  autoCleanup: true,
  eraseAllConfirmationPhrase: "ERASE ALL DATA",
  rules: {
    logs: { mode: "automatic", retentionDays: 7, maxBytes: 500 * 1024 * 1024 },
    audit: { mode: "manual", retentionDays: 0, requiresArchive: true },
    tickets: { mode: "permanent", retentionDays: 0 },
    attachments: { mode: "manual", recovery: "rebuildable" },
    workspaces: { mode: "automatic", retentionDays: 30, softDelete: true },
    "repository-clones": { mode: "manual" },
    "source-index": { mode: "manual", recovery: "rebuildable" },
    reports: { mode: "permanent", retentionDays: 0 },
    cases: { mode: "manual", retentionDays: 0, requiresArchive: true },
    backups: { mode: "automatic", keepLatest: 3 },
    diagnostics: { mode: "manual" },
    preferences: { mode: "manual" },
  },
};

export function createDataLifecyclePolicy(
  overrides: Partial<Omit<DataLifecyclePolicy, "rules">> & {
    rules?: Partial<Record<DataKind, Partial<RetentionRule>>>;
  } = {},
): DataLifecyclePolicy {
  const rules = Object.fromEntries(
    DATA_KINDS.map((kind) => [
      kind,
      { ...DEFAULT_DATA_LIFECYCLE_POLICY.rules[kind], ...overrides.rules?.[kind] },
    ]),
  ) as Record<DataKind, RetentionRule>;
  const policy: DataLifecyclePolicy = {
    autoCleanup: overrides.autoCleanup ?? DEFAULT_DATA_LIFECYCLE_POLICY.autoCleanup,
    eraseAllConfirmationPhrase:
      overrides.eraseAllConfirmationPhrase ??
      DEFAULT_DATA_LIFECYCLE_POLICY.eraseAllConfirmationPhrase,
    rules,
  };
  validateDataLifecyclePolicy(policy);
  return policy;
}

export function validateDataLifecyclePolicy(policy: DataLifecyclePolicy): void {
  if (policy.eraseAllConfirmationPhrase.trim() === "") {
    throw new Error("eraseAllConfirmationPhrase must not be empty");
  }
  for (const kind of DATA_KINDS) validateRule(kind, policy.rules[kind]);
}

function validateRule(kind: DataKind, rule: RetentionRule): void {
  if (
    rule.recovery !== undefined &&
    rule.recovery !== "backup" &&
    rule.recovery !== "rebuildable"
  ) {
    throw new Error(`${kind}.recovery is invalid`);
  }
  if (
    rule.retentionDays !== undefined &&
    (!Number.isInteger(rule.retentionDays) || rule.retentionDays < 0)
  ) {
    throw new Error(`${kind}.retentionDays must be a non-negative integer`);
  }
  if (rule.maxBytes !== undefined && (!Number.isSafeInteger(rule.maxBytes) || rule.maxBytes <= 0)) {
    throw new Error(`${kind}.maxBytes must be a positive safe integer`);
  }
  if (
    rule.keepLatest !== undefined &&
    (!Number.isInteger(rule.keepLatest) || rule.keepLatest < 0)
  ) {
    throw new Error(`${kind}.keepLatest must be a non-negative integer`);
  }
  if (
    rule.mode === "automatic" &&
    rule.retentionDays === undefined &&
    rule.keepLatest === undefined &&
    rule.maxBytes === undefined
  ) {
    throw new Error(`${kind} automatic retention needs a threshold`);
  }
  if (rule.mode === "permanent" && (rule.keepLatest !== undefined || rule.maxBytes !== undefined)) {
    throw new Error(`${kind} permanent retention cannot define deletion thresholds`);
  }
}

export function retentionCutoff(now: Date, retentionDays: number): number {
  return now.getTime() - retentionDays * DAY;
}
