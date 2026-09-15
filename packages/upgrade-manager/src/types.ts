export type UpgradeTargetKind = "sqlite" | "config" | "workspace" | "other";

export interface MigrationImpact {
  summary: string;
  destructive: boolean;
  affectedItems?: number;
  details?: Readonly<Record<string, unknown>>;
}

export interface ValidationResult {
  valid: boolean;
  details?: Readonly<Record<string, unknown>>;
  error?: string;
}

export interface VersionedTarget<TContext> {
  id: string;
  kind: UpgradeTargetKind;
  context: TContext;
  readVersion(): Promise<number> | number;
  writeVersion(version: number): Promise<void> | void;
}

export interface MigrationStep<TContext> {
  fromVersion: number;
  toVersion: number;
  description: string;
  dryRun(context: TContext): Promise<MigrationImpact> | MigrationImpact;
  migrate(context: TContext): Promise<void> | void;
  rollback(context: TContext): Promise<void> | void;
  validate(context: TContext): Promise<ValidationResult> | ValidationResult;
}

export interface DryRunStep {
  fromVersion: number;
  toVersion: number;
  description: string;
  impact: MigrationImpact;
}

export interface DryRunReport {
  targetId: string;
  fromVersion: number;
  toVersion: number;
  destructive: boolean;
  steps: DryRunStep[];
}

export interface SnapshotSource {
  id: string;
  path: string;
  required?: boolean;
}

export type SnapshotEntryType = "file" | "directory";

export interface SnapshotEntry {
  sourceId: string;
  sourcePath: string;
  relativePath: string;
  type: SnapshotEntryType;
  size: number;
  sha256?: string;
}

export interface SnapshotManifest {
  id: string;
  createdAt: string;
  rootPath: string;
  entries: SnapshotEntry[];
}

export interface SnapshotPort {
  create(sources: readonly SnapshotSource[]): Promise<SnapshotManifest>;
  restore(snapshotId: string, expectedSources: readonly SnapshotSource[]): Promise<void>;
}

export type JournalState =
  | "prepared"
  | "snapshot-created"
  | "migrating"
  | "activating-update"
  | "rolling-back"
  | "restoring-snapshot"
  | "completed"
  | "failed"
  | "recovered";

export interface RecoveryJournal {
  runId: string;
  targetId: string;
  state: JournalState;
  fromVersion: number;
  targetVersion: number;
  currentVersion: number;
  plannedVersions: number[];
  appliedVersions: number[];
  currentStep?: number;
  snapshotId?: string;
  snapshotSources: SnapshotSource[];
  updateId?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RecoveryJournalPort {
  load(): Promise<RecoveryJournal | undefined>;
  save(journal: RecoveryJournal): Promise<void>;
  clear(): Promise<void>;
}

export type UpgradeAuditEvent =
  | "upgrade.dry-run"
  | "upgrade.started"
  | "upgrade.snapshot-created"
  | "migration.started"
  | "migration.completed"
  | "migration.validation-failed"
  | "migration.rollback-started"
  | "migration.rollback-completed"
  | "upgrade.update-activation-started"
  | "upgrade.update-activation-completed"
  | "upgrade.snapshot-restored"
  | "upgrade.completed"
  | "upgrade.failed"
  | "upgrade.recovery-started"
  | "upgrade.recovered";

export interface UpgradeAuditRecord {
  event: UpgradeAuditEvent;
  runId: string;
  targetId: string;
  at: string;
  fromVersion?: number;
  toVersion?: number;
  result: "started" | "succeeded" | "failed" | "recovered";
  details?: Readonly<Record<string, unknown>>;
}

export interface UpgradeAuditPort {
  append(record: UpgradeAuditRecord): Promise<void> | void;
}

export interface PackageUpdateRequest {
  version: string;
  artifact: string;
  checksum?: string;
}

export interface PreparedPackageUpdate {
  id: string;
  version: string;
}

/**
 * Boundary for a real installer/updater implementation. This package deliberately
 * provides no network, download, signing, or installer implementation.
 */
export interface PackageUpdaterPort {
  prepare(request: PackageUpdateRequest): Promise<PreparedPackageUpdate>;
  activate(update: PreparedPackageUpdate): Promise<void>;
  rollback(updateId: string): Promise<void>;
}

export interface UpgradeRequest<TContext> {
  target: VersionedTarget<TContext>;
  targetVersion: number;
  migrations: readonly MigrationStep<TContext>[];
  snapshotSources: readonly SnapshotSource[];
  approveDestructive?: (report: DryRunReport) => Promise<boolean> | boolean;
  packageUpdate?: PackageUpdateRequest;
}

export interface UpgradeResult {
  runId: string;
  fromVersion: number;
  toVersion: number;
  snapshotId?: string;
  appliedVersions: number[];
  updateId?: string;
}

export interface RollbackRequest<TContext> {
  target: VersionedTarget<TContext>;
  targetVersion: number;
  migrations: readonly MigrationStep<TContext>[];
  snapshotSources: readonly SnapshotSource[];
}

export interface RecoveryRequest<TContext> {
  target: VersionedTarget<TContext>;
  migrations: readonly MigrationStep<TContext>[];
}

export interface UpgradeManagerOptions {
  snapshots: SnapshotPort;
  journal: RecoveryJournalPort;
  audit: UpgradeAuditPort;
  updater?: PackageUpdaterPort;
  now?: () => Date;
  createRunId?: () => string;
}
