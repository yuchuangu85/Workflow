export const DATA_KINDS = [
  "logs",
  "audit",
  "tickets",
  "attachments",
  "workspaces",
  "repository-clones",
  "source-index",
  "reports",
  "cases",
  "backups",
  "diagnostics",
  "preferences",
] as const;

export type DataKind = (typeof DATA_KINDS)[number];
export type RetentionMode = "automatic" | "manual" | "permanent";
export type LifecycleRecoveryMode = "backup" | "rebuildable";

export interface RetentionRule {
  mode: RetentionMode;
  retentionDays?: number;
  maxBytes?: number;
  keepLatest?: number;
  requiresArchive?: boolean;
  softDelete?: boolean;
  /** Rebuildable resources are intentionally excluded from recovery backups. */
  recovery?: LifecycleRecoveryMode;
}

export interface DataLifecyclePolicy {
  rules: Record<DataKind, RetentionRule>;
  autoCleanup: boolean;
  eraseAllConfirmationPhrase: string;
}

export type TaskProtectionState = "RUNNING" | "WAITING_LOCK" | "TERMINAL";

export interface LifecycleResource {
  id: string;
  kind: DataKind;
  bytes: number;
  createdAt: string;
  lastAccessedAt?: string;
  terminalAt?: string;
  taskState?: TaskProtectionState;
  /** Descending order is used when present; 1 is the newest item. */
  versionRank?: number;
  /** False for user source trees, remote data, or any object not owned by this application. */
  managed?: boolean;
  /** Defaults to backup; rebuildable resources are erased without creating recovery artifacts. */
  recovery?: LifecycleRecoveryMode;
  metadata?: Readonly<Record<string, string>>;
}

export type RetentionDecision = "retain" | "delete" | "protected";

export interface RetentionPreviewItem {
  resource: LifecycleResource;
  decision: RetentionDecision;
  automatic: boolean;
  reason:
    | "within-retention"
    | "retention-expired"
    | "over-size-limit"
    | "beyond-keep-latest"
    | "manual-only"
    | "permanent"
    | "active-task"
    | "unmanaged"
    | "missing-terminal-time";
}

export interface RetentionPreview {
  generatedAt: string;
  items: RetentionPreviewItem[];
  retainedBytes: number;
  deletableBytes: number;
  protectedBytes: number;
}

export type BudgetDirection = "maximum" | "minimum";
export type BudgetLevel = "ok" | "soft" | "hard";

export interface BudgetRule {
  key: string;
  unit: "bytes" | "count" | "milliseconds" | "ratio" | "tokens";
  direction?: BudgetDirection;
  softLimit?: number;
  hardLimit?: number;
  consecutiveSoftLimit?: number;
  softAction?: string;
  hardAction?: string;
}

export interface BudgetEvaluation {
  key: string;
  observed: number;
  level: BudgetLevel;
  action?: string;
  directHardLimit: boolean;
  escalatedFromSoft: boolean;
  consecutiveSoftBreaches: number;
}

export interface ErasureTarget {
  id: string;
  kind: DataKind;
  bytes: number;
  recovery?: LifecycleRecoveryMode;
  metadata?: Readonly<Record<string, string>>;
}

export interface ErasureSelection {
  mode: "selected" | "all";
  resources: readonly LifecycleResource[];
  selectedIds?: readonly string[];
}

export interface ErasurePreview {
  mode: "selected" | "all";
  targets: ErasureTarget[];
  excluded: LifecycleResource[];
  totalBytes: number;
}

export interface ErasureRequest extends ErasureSelection {
  confirmed: boolean;
  /** Explicit selected-resource cleanup may request the same durable backup sequencing as erase-all. */
  backupBeforeErase?: boolean;
  confirmationPhrase?: string;
  requestedAt: string;
}

export type ErasureStepKind = "backup" | "erase" | "audit";

export interface ErasurePlanStep {
  id: string;
  kind: ErasureStepKind;
  idempotencyKey: string;
  target?: ErasureTarget;
  auditEvent?: "backup-created" | "resource-erased" | "erasure-completed";
  auditTargetId?: string;
}

export interface ErasurePlan {
  id: string;
  createdAt: string;
  mode: "selected" | "all";
  totalBytes: number;
  targets: ErasureTarget[];
  /** Exact subset included in the recovery backup; empty for rebuildable-only cleanup. */
  backupTargets: ErasureTarget[];
  steps: ErasurePlanStep[];
}

export type JournalStepStatus = "pending" | "running" | "succeeded" | "failed";

export interface ErasureJournalStep extends ErasurePlanStep {
  status: JournalStepStatus;
  attempts: number;
  updatedAt: string;
  lastError?: string;
}

export interface ErasureJournal {
  planId: string;
  planFingerprint: string;
  status: "pending" | "running" | "failed" | "completed";
  createdAt: string;
  updatedAt: string;
  steps: ErasureJournalStep[];
}
