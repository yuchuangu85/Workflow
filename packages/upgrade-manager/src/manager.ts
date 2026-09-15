import { randomUUID } from "node:crypto";
import type {
  DryRunReport,
  MigrationStep,
  PackageUpdateRequest,
  PreparedPackageUpdate,
  RecoveryJournal,
  RecoveryRequest,
  RollbackRequest,
  SnapshotSource,
  UpgradeAuditEvent,
  UpgradeAuditRecord,
  UpgradeManagerOptions,
  UpgradeRequest,
  UpgradeResult,
  VersionedTarget,
} from "./types";

export class MigrationValidationError extends Error {
  constructor(
    readonly version: number,
    message: string,
  ) {
    super(message);
    this.name = "MigrationValidationError";
  }
}

export class UpgradeRecoveryError extends Error {
  constructor(
    message: string,
    readonly cause: unknown,
    readonly recoveryError: unknown,
  ) {
    super(message);
    this.name = "UpgradeRecoveryError";
  }
}

export class UpgradeManager {
  private readonly now: () => Date;
  private readonly createRunId: () => string;

  constructor(private readonly options: UpgradeManagerOptions) {
    this.now = options.now ?? (() => new Date());
    this.createRunId = options.createRunId ?? randomUUID;
  }

  async dryRun<TContext>(
    request: Pick<UpgradeRequest<TContext>, "target" | "targetVersion" | "migrations">,
  ): Promise<DryRunReport> {
    const runId = this.createRunId();
    const report = await this.createDryRunReport(request.target, request.targetVersion, request.migrations);
    await this.audit("upgrade.dry-run", runId, request.target.id, "succeeded", {
      fromVersion: report.fromVersion,
      toVersion: report.toVersion,
      destructive: report.destructive,
      stepCount: report.steps.length,
    });
    return report;
  }

  async upgrade<TContext>(request: UpgradeRequest<TContext>): Promise<UpgradeResult> {
    await this.assertNoPendingRecovery();
    const runId = this.createRunId();
    const fromVersion = await request.target.readVersion();
    const steps = forwardPlan(fromVersion, request.targetVersion, request.migrations);
    const report = await inspectPlan(request.target, fromVersion, request.targetVersion, steps);
    await this.audit("upgrade.dry-run", runId, request.target.id, "succeeded", {
      fromVersion,
      toVersion: request.targetVersion,
      destructive: report.destructive,
      stepCount: report.steps.length,
    });
    if (report.destructive) {
      const approved = request.approveDestructive
        ? await request.approveDestructive(report)
        : false;
      if (!approved) throw new Error("Destructive migration requires explicit approval");
    }
    if (request.packageUpdate && !this.options.updater) {
      throw new Error("Package update requested without a PackageUpdaterPort");
    }

    let preparedUpdate: PreparedPackageUpdate | undefined;
    if (request.packageUpdate) {
      preparedUpdate = await this.prepareUpdate(request.packageUpdate);
    }

    let journal = this.newJournal(
      runId,
      request.target.id,
      fromVersion,
      request.targetVersion,
      steps.map((step) => step.toVersion),
      request.snapshotSources,
      preparedUpdate?.id,
    );
    await this.options.journal.save(journal);
    await this.audit("upgrade.started", runId, request.target.id, "started", {
      fromVersion,
      toVersion: request.targetVersion,
    });

    try {
      const snapshot = await this.options.snapshots.create(request.snapshotSources);
      journal = await this.updateJournal(journal, {
        state: "snapshot-created",
        snapshotId: snapshot.id,
      });
      await this.audit("upgrade.snapshot-created", runId, request.target.id, "succeeded", {
        snapshotId: snapshot.id,
        entries: snapshot.entries.length,
      });

      for (const step of steps) {
        journal = await this.updateJournal(journal, {
          state: "migrating",
          currentStep: step.toVersion,
        });
        await this.audit("migration.started", runId, request.target.id, "started", {
          fromVersion: step.fromVersion,
          toVersion: step.toVersion,
        });
        await step.migrate(request.target.context);
        await request.target.writeVersion(step.toVersion);
        await assertTargetVersion(request.target, step.toVersion, "Migration");
        const validation = await step.validate(request.target.context);
        if (!validation.valid) {
          await this.audit("migration.validation-failed", runId, request.target.id, "failed", {
            fromVersion: step.fromVersion,
            toVersion: step.toVersion,
            error: validation.error,
            validation: validation.details,
          });
          throw new MigrationValidationError(
            step.toVersion,
            validation.error ?? `Validation failed after migration to version ${step.toVersion}`,
          );
        }
        journal = await this.updateJournal(journal, {
          currentVersion: step.toVersion,
          currentStep: undefined,
          appliedVersions: [...journal.appliedVersions, step.toVersion],
        });
        await this.audit("migration.completed", runId, request.target.id, "succeeded", {
          fromVersion: step.fromVersion,
          toVersion: step.toVersion,
          validation: validation.details,
        });
      }

      if (preparedUpdate) {
        journal = await this.updateJournal(journal, { state: "activating-update" });
        await this.audit(
          "upgrade.update-activation-started",
          runId,
          request.target.id,
          "started",
          { updateId: preparedUpdate.id, version: preparedUpdate.version },
        );
        await this.options.updater?.activate(preparedUpdate);
        await this.audit(
          "upgrade.update-activation-completed",
          runId,
          request.target.id,
          "succeeded",
          { updateId: preparedUpdate.id, version: preparedUpdate.version },
        );
      }

      journal = await this.updateJournal(journal, { state: "completed" });
      await this.audit("upgrade.completed", runId, request.target.id, "succeeded", {
        fromVersion,
        toVersion: request.targetVersion,
      });
      await this.options.journal.clear();
      return {
        runId,
        fromVersion,
        toVersion: request.targetVersion,
        snapshotId: journal.snapshotId,
        appliedVersions: [...journal.appliedVersions],
        updateId: preparedUpdate?.id,
      };
    } catch (error) {
      await this.recoverFailedUpgrade(journal, request.target, request.migrations, error);
      throw error;
    }
  }

  async rollback<TContext>(request: RollbackRequest<TContext>): Promise<UpgradeResult> {
    await this.assertNoPendingRecovery();
    const runId = this.createRunId();
    const fromVersion = await request.target.readVersion();
    const steps = rollbackPlan(fromVersion, request.targetVersion, request.migrations);
    let journal = this.newJournal(
      runId,
      request.target.id,
      fromVersion,
      request.targetVersion,
      steps.map((step) => step.fromVersion),
      request.snapshotSources,
    );
    await this.options.journal.save(journal);
    await this.audit("upgrade.started", runId, request.target.id, "started", {
      fromVersion,
      toVersion: request.targetVersion,
      mode: "rollback",
    });
    try {
      const snapshot = await this.options.snapshots.create(request.snapshotSources);
      journal = await this.updateJournal(journal, {
        state: "snapshot-created",
        snapshotId: snapshot.id,
      });
      await this.audit("upgrade.snapshot-created", runId, request.target.id, "succeeded", {
        snapshotId: snapshot.id,
        entries: snapshot.entries.length,
      });
      for (const step of steps) {
        journal = await this.updateJournal(journal, {
          state: "rolling-back",
          currentStep: step.toVersion,
        });
        await this.audit("migration.rollback-started", runId, request.target.id, "started", {
          fromVersion: step.toVersion,
          toVersion: step.fromVersion,
        });
        await step.rollback(request.target.context);
        await request.target.writeVersion(step.fromVersion);
        await assertTargetVersion(request.target, step.fromVersion, "Rollback");
        journal = await this.updateJournal(journal, {
          currentVersion: step.fromVersion,
          currentStep: undefined,
          appliedVersions: [...journal.appliedVersions, step.fromVersion],
        });
        await this.audit("migration.rollback-completed", runId, request.target.id, "succeeded", {
          fromVersion: step.toVersion,
          toVersion: step.fromVersion,
        });
      }
      journal = await this.updateJournal(journal, { state: "completed" });
      await this.audit("upgrade.completed", runId, request.target.id, "succeeded", {
        fromVersion,
        toVersion: request.targetVersion,
        mode: "rollback",
      });
      await this.options.journal.clear();
      return {
        runId,
        fromVersion,
        toVersion: request.targetVersion,
        snapshotId: journal.snapshotId,
        appliedVersions: [...journal.appliedVersions],
      };
    } catch (error) {
      await this.restoreSnapshotAfterRollbackFailure(journal, request.target, error);
      throw error;
    }
  }

  async recover<TContext>(request: RecoveryRequest<TContext>): Promise<boolean> {
    const journal = await this.options.journal.load();
    if (!journal) return false;
    if (journal.targetId !== request.target.id) {
      throw new Error(
        `Recovery journal belongs to ${journal.targetId}, not requested target ${request.target.id}`,
      );
    }
    if (journal.state === "completed" || journal.state === "recovered") {
      await this.options.journal.clear();
      return false;
    }
    await this.audit("upgrade.recovery-started", journal.runId, journal.targetId, "started", {
      journalState: journal.state,
    });
    await this.recoverFailedUpgrade(
      journal,
      request.target,
      request.migrations,
      new Error(`Recovering interrupted upgrade in state ${journal.state}`),
    );
    return true;
  }

  private async createDryRunReport<TContext>(
    target: VersionedTarget<TContext>,
    targetVersion: number,
    migrations: readonly MigrationStep<TContext>[],
  ): Promise<DryRunReport> {
    const fromVersion = await target.readVersion();
    return inspectPlan(target, fromVersion, targetVersion, forwardPlan(fromVersion, targetVersion, migrations));
  }

  private async recoverFailedUpgrade<TContext>(
    originalJournal: RecoveryJournal,
    target: VersionedTarget<TContext>,
    migrations: readonly MigrationStep<TContext>[],
    cause: unknown,
  ): Promise<void> {
    let journal = await this.updateJournal(originalJournal, {
      state: "rolling-back",
      error: errorMessage(cause),
    });
    try {
      if (journal.updateId) {
        if (!this.options.updater) throw new Error("PackageUpdaterPort is required to recover update");
        await this.options.updater.rollback(journal.updateId);
      }
      const versions = rollbackCandidates(journal);
      for (const toVersion of versions) {
        const step = migrationByToVersion(migrations, toVersion);
        await this.audit("migration.rollback-started", journal.runId, target.id, "started", {
          fromVersion: step.toVersion,
          toVersion: step.fromVersion,
          recovery: true,
        });
        await step.rollback(target.context);
        await target.writeVersion(step.fromVersion);
        await assertTargetVersion(target, step.fromVersion, "Recovery rollback");
        journal = await this.updateJournal(journal, {
          currentVersion: step.fromVersion,
          currentStep: undefined,
          appliedVersions: journal.appliedVersions.filter((version) => version !== toVersion),
        });
        await this.audit("migration.rollback-completed", journal.runId, target.id, "recovered", {
          fromVersion: step.toVersion,
          toVersion: step.fromVersion,
          recovery: true,
        });
      }
      journal = await this.updateJournal(journal, { state: "recovered" });
      await this.audit("upgrade.recovered", journal.runId, target.id, "recovered", {
        restoredVersion: journal.currentVersion,
      });
      await this.audit("upgrade.failed", journal.runId, target.id, "failed", {
        error: errorMessage(cause),
        recovery: "rollback",
      });
      await this.options.journal.clear();
    } catch (rollbackError) {
      try {
        const snapshotId = journal.snapshotId;
        if (!snapshotId) throw new Error("No snapshot is available for recovery");
        journal = await this.updateJournal(journal, { state: "restoring-snapshot" });
        await this.options.snapshots.restore(snapshotId, journal.snapshotSources);
        await assertTargetVersion(target, journal.fromVersion, "Snapshot recovery");
        journal = await this.updateJournal(journal, {
          state: "recovered",
          currentVersion: journal.fromVersion,
          currentStep: undefined,
          appliedVersions: [],
        });
        await this.audit("upgrade.snapshot-restored", journal.runId, target.id, "recovered", {
          snapshotId: journal.snapshotId,
          rollbackError: errorMessage(rollbackError),
        });
        await this.audit("upgrade.failed", journal.runId, target.id, "failed", {
          error: errorMessage(cause),
          recovery: "snapshot",
        });
        await this.options.journal.clear();
      } catch (snapshotError) {
        await this.updateJournal(journal, {
          state: "failed",
          error: `${errorMessage(cause)}; rollback: ${errorMessage(rollbackError)}; snapshot: ${errorMessage(snapshotError)}`,
        });
        await this.audit("upgrade.failed", journal.runId, target.id, "failed", {
          error: errorMessage(cause),
          rollbackError: errorMessage(rollbackError),
          snapshotError: errorMessage(snapshotError),
        });
        throw new UpgradeRecoveryError(
          "Upgrade failed and automatic recovery did not complete",
          cause,
          snapshotError,
        );
      }
    }
  }

  private async restoreSnapshotAfterRollbackFailure<TContext>(
    journal: RecoveryJournal,
    target: VersionedTarget<TContext>,
    cause: unknown,
  ): Promise<void> {
    try {
      if (!journal.snapshotId) throw new Error("No snapshot is available for rollback recovery");
      const restoring = await this.updateJournal(journal, {
        state: "restoring-snapshot",
        error: errorMessage(cause),
      });
      const snapshotId = restoring.snapshotId;
      if (!snapshotId) throw new Error("No snapshot is available for rollback recovery");
      await this.options.snapshots.restore(snapshotId, restoring.snapshotSources);
      await assertTargetVersion(target, restoring.fromVersion, "Snapshot recovery");
      await this.updateJournal(restoring, {
        state: "recovered",
        currentVersion: restoring.fromVersion,
        currentStep: undefined,
        appliedVersions: [],
      });
      await this.audit("upgrade.snapshot-restored", journal.runId, target.id, "recovered", {
        snapshotId: restoring.snapshotId,
      });
      await this.options.journal.clear();
    } catch (recoveryError) {
      await this.updateJournal(journal, {
        state: "failed",
        error: `${errorMessage(cause)}; snapshot: ${errorMessage(recoveryError)}`,
      });
      throw new UpgradeRecoveryError(
        "Rollback failed and its pre-rollback snapshot could not be restored",
        cause,
        recoveryError,
      );
    }
  }

  private async prepareUpdate(request: PackageUpdateRequest): Promise<PreparedPackageUpdate> {
    const updater = this.options.updater;
    if (!updater) throw new Error("PackageUpdaterPort is not configured");
    return updater.prepare(request);
  }

  private async assertNoPendingRecovery(): Promise<void> {
    const journal = await this.options.journal.load();
    if (!journal) return;
    if (journal.state === "completed" || journal.state === "recovered") {
      await this.options.journal.clear();
      return;
    }
    throw new Error(
      `Pending upgrade recovery for run ${journal.runId} in state ${journal.state}; recover it before starting another operation`,
    );
  }

  private newJournal(
    runId: string,
    targetId: string,
    fromVersion: number,
    targetVersion: number,
    plannedVersions: number[],
    snapshotSources: readonly SnapshotSource[],
    updateId?: string,
  ): RecoveryJournal {
    const timestamp = this.now().toISOString();
    return {
      runId,
      targetId,
      state: "prepared",
      fromVersion,
      targetVersion,
      currentVersion: fromVersion,
      plannedVersions,
      appliedVersions: [],
      snapshotSources: snapshotSources.map((source) => ({ ...source })),
      updateId,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  }

  private async updateJournal(
    journal: RecoveryJournal,
    patch: Partial<RecoveryJournal>,
  ): Promise<RecoveryJournal> {
    const updated: RecoveryJournal = {
      ...journal,
      ...patch,
      updatedAt: this.now().toISOString(),
    };
    await this.options.journal.save(updated);
    return updated;
  }

  private async audit(
    event: UpgradeAuditEvent,
    runId: string,
    targetId: string,
    result: UpgradeAuditRecord["result"],
    details?: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    await this.options.audit.append({
      event,
      runId,
      targetId,
      at: this.now().toISOString(),
      result,
      details,
    });
  }
}

async function inspectPlan<TContext>(
  target: VersionedTarget<TContext>,
  fromVersion: number,
  targetVersion: number,
  steps: readonly MigrationStep<TContext>[],
): Promise<DryRunReport> {
  const inspected = [];
  for (const step of steps) {
    inspected.push({
      fromVersion: step.fromVersion,
      toVersion: step.toVersion,
      description: step.description,
      impact: await step.dryRun(target.context),
    });
  }
  return {
    targetId: target.id,
    fromVersion,
    toVersion: targetVersion,
    destructive: inspected.some((step) => step.impact.destructive),
    steps: inspected,
  };
}

function forwardPlan<TContext>(
  currentVersion: number,
  targetVersion: number,
  migrations: readonly MigrationStep<TContext>[],
): MigrationStep<TContext>[] {
  assertVersion(currentVersion, "Current version");
  assertVersion(targetVersion, "Target version");
  if (currentVersion > targetVersion) {
    throw new Error(`Current version ${currentVersion} is newer than supported version ${targetVersion}`);
  }
  const byFrom = migrationIndex(migrations);
  const plan: MigrationStep<TContext>[] = [];
  for (let version = currentVersion; version < targetVersion; version += 1) {
    const step = byFrom.get(version);
    if (!step || step.toVersion !== version + 1) {
      throw new Error(`Missing adjacent migration from version ${version} to ${version + 1}`);
    }
    plan.push(step);
  }
  return plan;
}

function rollbackPlan<TContext>(
  currentVersion: number,
  targetVersion: number,
  migrations: readonly MigrationStep<TContext>[],
): MigrationStep<TContext>[] {
  assertVersion(currentVersion, "Current version");
  assertVersion(targetVersion, "Target version");
  if (currentVersion < targetVersion) {
    throw new Error(`Cannot rollback version ${currentVersion} forward to ${targetVersion}`);
  }
  const byTo = new Map<number, MigrationStep<TContext>>();
  for (const migration of migrations) {
    assertMigrationShape(migration);
    if (byTo.has(migration.toVersion)) {
      throw new Error(`Duplicate migration to version ${migration.toVersion}`);
    }
    byTo.set(migration.toVersion, migration);
  }
  const plan: MigrationStep<TContext>[] = [];
  for (let version = currentVersion; version > targetVersion; version -= 1) {
    const step = byTo.get(version);
    if (!step || step.fromVersion !== version - 1) {
      throw new Error(`Missing adjacent rollback from version ${version} to ${version - 1}`);
    }
    plan.push(step);
  }
  return plan;
}

function migrationIndex<TContext>(
  migrations: readonly MigrationStep<TContext>[],
): Map<number, MigrationStep<TContext>> {
  const byFrom = new Map<number, MigrationStep<TContext>>();
  for (const migration of migrations) {
    assertMigrationShape(migration);
    if (byFrom.has(migration.fromVersion)) {
      throw new Error(`Duplicate migration from version ${migration.fromVersion}`);
    }
    byFrom.set(migration.fromVersion, migration);
  }
  return byFrom;
}

function migrationByToVersion<TContext>(
  migrations: readonly MigrationStep<TContext>[],
  toVersion: number,
): MigrationStep<TContext> {
  const migration = migrations.find((candidate) => candidate.toVersion === toVersion);
  if (!migration) throw new Error(`Missing rollback implementation for version ${toVersion}`);
  assertMigrationShape(migration);
  return migration;
}

function rollbackCandidates(journal: RecoveryJournal): number[] {
  const versions = [...journal.appliedVersions];
  if (journal.currentStep !== undefined && !versions.includes(journal.currentStep)) {
    versions.push(journal.currentStep);
  }
  return versions.sort((left, right) => right - left);
}

function assertMigrationShape<TContext>(migration: MigrationStep<TContext>): void {
  assertVersion(migration.fromVersion, "Migration fromVersion");
  assertVersion(migration.toVersion, "Migration toVersion");
  if (migration.toVersion !== migration.fromVersion + 1) {
    throw new Error(
      `Migration must be adjacent: ${migration.fromVersion} -> ${migration.toVersion}`,
    );
  }
}

function assertVersion(version: number, label: string): void {
  if (!Number.isInteger(version) || version < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
}

async function assertTargetVersion<TContext>(
  target: VersionedTarget<TContext>,
  expected: number,
  operation: string,
): Promise<void> {
  const actual = await target.readVersion();
  if (actual !== expected) {
    throw new MigrationValidationError(
      expected,
      `${operation} version validation failed: expected ${expected}, received ${actual}`,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
