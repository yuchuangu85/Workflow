import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS as DATABASE_MIGRATIONS } from "@jira/core-storage";
import { TypedError } from "@jira/shared-ipc";
import {
  FileRecoveryJournal,
  FileSnapshotStore,
  UpgradeManager,
  type DryRunReport,
  type MigrationStep,
  type PackageUpdateRequest,
  type PackageUpdaterPort,
  type PreparedPackageUpdate,
  type RecoveryJournalPort,
  type SnapshotPort,
  type SnapshotSource,
  type UpgradeAuditPort,
  type UpgradeAuditRecord,
  type UpgradeResult,
  type VersionedTarget,
} from "@jira/upgrade-manager";

import { loadAppConfig } from "./app-config-store";

export const HOST_UPGRADE_VERSION = 1;

export interface PackageActivationPort {
  activate(input: { id: string; version: string; artifact: string; sha256: string }): Promise<void>;
  rollback(updateId: string): Promise<void>;
  rollbackSync?(updateId: string): void;
}

export interface UpgradeRuntimeOptions {
  root: string;
  configFile: string;
  databaseFile: string;
  packageActivation?: PackageActivationPort;
  migrations?: readonly MigrationStep<HostUpgradeContext>[];
  snapshots?: SnapshotPort;
  journal?: RecoveryJournalPort;
  audit?: UpgradeAuditPort;
  now?: () => Date;
  createRunId?: () => string;
}

export interface HostUpgradeContext {
  root: string;
  configFile: string;
  databaseFile: string;
  versionFile: string;
  taskStateFile: string;
}

export interface HostUpgradeRequest {
  targetVersion?: number;
  packageUpdate?: PackageUpdateRequest;
}

export interface HostUpgradeStatus {
  currentVersion: number;
  supportedVersion: number;
  pendingRecovery: boolean;
  packageUpdatesEnabled: boolean;
}

export interface UpgradeAuthorizationRequest {
  operation: "upgrade" | "rollback";
  targetVersion: number;
  packageUpdate?: { version: string; artifact: string; checksum: string };
}

export type AuthorizeUpgrade = (request: UpgradeAuthorizationRequest) => Promise<boolean> | boolean;

export interface UpgradeHostApi {
  ready: Promise<boolean>;
  status(): Promise<HostUpgradeStatus>;
  dryRun(request?: Pick<HostUpgradeRequest, "targetVersion">): Promise<DryRunReport>;
  upgrade(request?: HostUpgradeRequest): Promise<UpgradeResult>;
  rollback(targetVersion: number): Promise<UpgradeResult>;
  recoverOnStartup(): Promise<boolean>;
}

class JsonLinesUpgradeAudit implements UpgradeAuditPort {
  constructor(private readonly file: string) {}

  async append(record: UpgradeAuditRecord): Promise<void> {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    await fsp.appendFile(this.file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  }
}

export class LocalVerifiedPackageUpdater implements PackageUpdaterPort {
  private readonly prepared = new Map<string, { version: string; artifact: string; sha256: string }>();

  constructor(private readonly activation: PackageActivationPort) {}

  async prepare(request: PackageUpdateRequest): Promise<PreparedPackageUpdate> {
    if (!path.isAbsolute(request.artifact)) {
      throw new Error("Package artifact must be an absolute local path");
    }
    if (!request.checksum || !/^[a-fA-F0-9]{64}$/.test(request.checksum)) {
      throw new Error("Package artifact requires an expected SHA-256 checksum");
    }
    const stat = await fsp.lstat(request.artifact);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error("Package artifact must be a regular local file");
    }
    const actual = await sha256File(request.artifact);
    if (actual !== request.checksum.toLowerCase()) {
      throw new Error("Package artifact SHA-256 verification failed");
    }
    const id = randomUUID();
    this.prepared.set(id, {
      version: requiredVersionLabel(request.version),
      artifact: path.resolve(request.artifact),
      sha256: actual,
    });
    return { id, version: request.version };
  }

  async activate(update: PreparedPackageUpdate): Promise<void> {
    const prepared = this.prepared.get(update.id);
    if (!prepared || prepared.version !== update.version) {
      throw new Error(`Unknown prepared package update: ${update.id}`);
    }
    await this.activation.activate({ id: update.id, ...prepared });
  }

  async rollback(updateId: string): Promise<void> {
    await this.activation.rollback(updateId);
    this.prepared.delete(updateId);
  }
}

export function createUpgradeRuntime(options: UpgradeRuntimeOptions): UpgradeHostApi {
  const stateRoot = path.join(options.root, "upgrade");
  const context: HostUpgradeContext = {
    root: options.root,
    configFile: options.configFile,
    databaseFile: options.databaseFile,
    versionFile: path.join(stateRoot, "host-version.json"),
    taskStateFile: path.join(stateRoot, "task-state.json"),
  };
  const journalFile = path.join(stateRoot, "recovery.json");
  const snapshotRoot = path.join(options.root, "backups");
  const startupRecovered =
    options.journal || options.snapshots
      ? false
      : recoverPendingJournalSync(
          journalFile,
          snapshotRoot,
          path.join(stateRoot, "audit.jsonl"),
          options.packageActivation,
        );
  if (!options.journal && !options.snapshots) assertSupportedHostState(context);
  const journal = options.journal ?? new FileRecoveryJournal(journalFile);
  const snapshots =
    options.snapshots ?? new FileSnapshotStore(snapshotRoot, { retention: 3 });
  const audit = options.audit ?? new JsonLinesUpgradeAudit(path.join(stateRoot, "audit.jsonl"));
  const updater = options.packageActivation
    ? new LocalVerifiedPackageUpdater(options.packageActivation)
    : undefined;
  const migrations = options.migrations ?? defaultHostMigrations();
  const target = hostTarget(context);
  const sources = snapshotSources(context);
  const manager = new UpgradeManager({
    snapshots,
    journal,
    audit,
    updater,
    now: options.now,
    createRunId: options.createRunId,
  });
  let operation = Promise.resolve<unknown>(undefined);
  const exclusive = <T>(run: () => Promise<T>): Promise<T> => {
    const next = operation.then(run, run);
    operation = next.then(() => undefined, () => undefined);
    return next;
  };
  const recoverOnStartup = (): Promise<boolean> =>
    exclusive(async () => {
      assertSupportedHostState(context);
      return manager.recover({ target, migrations });
    });
  const ready = startupRecovered ? Promise.resolve(true) : recoverOnStartup();

  return {
    ready,
    async status() {
      await ready;
      return exclusive(async () => ({
        currentVersion: await target.readVersion(),
        supportedVersion: HOST_UPGRADE_VERSION,
        pendingRecovery: (await journal.load()) !== undefined,
        packageUpdatesEnabled: updater !== undefined,
      }));
    },
    async dryRun(request = {}) {
      await ready;
      return exclusive(async () => {
        assertSupportedHostState(context);
        return manager.dryRun({
          target,
          targetVersion: request.targetVersion ?? HOST_UPGRADE_VERSION,
          migrations,
        });
      });
    },
    async upgrade(request = {}) {
      await ready;
      return exclusive(async () => {
        assertSupportedHostState(context);
        await writeHostVersion(context.versionFile, await target.readVersion());
        await writeTaskStateSnapshot(context);
        return manager.upgrade({
          target,
          targetVersion: request.targetVersion ?? HOST_UPGRADE_VERSION,
          migrations,
          snapshotSources: sources,
          packageUpdate: request.packageUpdate,
        });
      });
    },
    async rollback(targetVersion) {
      await ready;
      return exclusive(async () => {
        assertVersion(targetVersion, "targetVersion");
        await writeHostVersion(context.versionFile, await target.readVersion());
        await writeTaskStateSnapshot(context);
        return manager.rollback({ target, targetVersion, migrations, snapshotSources: sources });
      });
    },
    recoverOnStartup,
  };
}

export function createUpgradeIpcHandlers(api: UpgradeHostApi, authorize?: AuthorizeUpgrade) {
  const authorizeMutation = async (request: UpgradeAuthorizationRequest): Promise<void> => {
    if (!authorize || !(await authorize(request))) {
      throw new TypedError("E_PERMISSION", "升级操作需要主进程显式授权");
    }
  };
  return {
    status: () => api.status(),
    dryRun(payload: unknown) {
      const request = optionalRequest(payload);
      return api.dryRun({ targetVersion: request.targetVersion });
    },
    async upgrade(payload: unknown) {
      const request = optionalRequest(payload);
      const targetVersion = request.targetVersion ?? HOST_UPGRADE_VERSION;
      const packageUpdate = parsePackageUpdate(request.packageUpdate);
      await authorizeMutation({ operation: "upgrade", targetVersion, packageUpdate });
      return api.upgrade({ targetVersion, packageUpdate });
    },
    async rollback(payload: unknown) {
      const request = optionalRequest(payload);
      assertVersion(request.targetVersion, "targetVersion");
      await authorizeMutation({ operation: "rollback", targetVersion: request.targetVersion });
      return api.rollback(request.targetVersion);
    },
  };
}

function optionalRequest(value: unknown): { targetVersion?: number; packageUpdate?: unknown } {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new TypedError("E_VALIDATION", "升级请求必须是对象");
  }
  const request = value as Record<string, unknown>;
  if (request.targetVersion !== undefined) {
    try {
      assertVersion(request.targetVersion, "targetVersion");
    } catch (error) {
      throw new TypedError("E_VALIDATION", errorMessage(error));
    }
  }
  return {
    targetVersion: request.targetVersion as number | undefined,
    packageUpdate: request.packageUpdate,
  };
}

function parsePackageUpdate(
  value: unknown,
): { version: string; artifact: string; checksum: string } | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypedError("E_VALIDATION", "packageUpdate 必须是对象");
  }
  const item = value as Record<string, unknown>;
  if (typeof item.version !== "string" || typeof item.artifact !== "string" || typeof item.checksum !== "string") {
    throw new TypedError("E_VALIDATION", "packageUpdate 必须包含 version、artifact 和 checksum");
  }
  return { version: item.version, artifact: item.artifact, checksum: item.checksum };
}

function recoverPendingJournalSync(
  journalFile: string,
  snapshotRoot: string,
  auditFile: string,
  activation?: PackageActivationPort,
): boolean {
  if (!fs.existsSync(journalFile)) return false;
  const journal = JSON.parse(fs.readFileSync(journalFile, "utf8")) as {
    state?: unknown;
    snapshotId?: unknown;
    updateId?: unknown;
    snapshotSources?: unknown;
    runId?: unknown;
    targetId?: unknown;
  };
  if (journal.state === "completed" || journal.state === "recovered") {
    fs.rmSync(journalFile, { force: true });
    return false;
  }
  if (typeof journal.snapshotId !== "string" || !Array.isArray(journal.snapshotSources)) {
    throw new Error("Pending upgrade journal has no recoverable snapshot");
  }
  if (typeof journal.updateId === "string") {
    if (!activation?.rollbackSync) {
      throw new Error("Interrupted package activation requires a synchronous host rollback port");
    }
    activation.rollbackSync(journal.updateId);
  }
  restoreSnapshotSync(
    snapshotRoot,
    journal.snapshotId,
    journal.snapshotSources as SnapshotSource[],
  );
  appendStartupRecoveryAudit(auditFile, journal);
  fs.rmSync(journalFile, { force: true });
  return true;
}

function appendStartupRecoveryAudit(
  auditFile: string,
  journal: { runId?: unknown; targetId?: unknown; snapshotId?: unknown },
): void {
  const at = new Date().toISOString();
  const runId = typeof journal.runId === "string" ? journal.runId : "startup-recovery";
  const targetId = typeof journal.targetId === "string" ? journal.targetId : "app-main-host";
  fs.mkdirSync(path.dirname(auditFile), { recursive: true });
  fs.appendFileSync(
    auditFile,
    `${JSON.stringify({
      event: "upgrade.snapshot-restored",
      runId,
      targetId,
      at,
      result: "recovered",
      details: { snapshotId: journal.snapshotId, startup: true },
    })}\n${JSON.stringify({
      event: "upgrade.recovered",
      runId,
      targetId,
      at,
      result: "recovered",
      details: { startup: true },
    })}\n`,
    { mode: 0o600 },
  );
}

function restoreSnapshotSync(
  snapshotRoot: string,
  snapshotId: string,
  expectedSources: readonly SnapshotSource[],
): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(snapshotId)) {
    throw new Error(`Unsafe snapshot id: ${snapshotId}`);
  }
  const root = path.join(snapshotRoot, snapshotId);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")) as {
    id: string;
    rootPath: string;
    entries: Array<{
      sourceId: string;
      sourcePath: string;
      relativePath: string;
      type: "file" | "directory";
      size: number;
      sha256?: string;
    }>;
  };
  if (manifest.id !== snapshotId || path.resolve(manifest.rootPath) !== path.resolve(root)) {
    throw new Error(`Snapshot manifest identity mismatch: ${snapshotId}`);
  }
  const expected = new Map(expectedSources.map((source) => [source.id, source]));
  const groups = new Map<string, typeof manifest.entries>();
  for (const entry of manifest.entries) {
    const group = groups.get(entry.sourceId) ?? [];
    group.push(entry);
    groups.set(entry.sourceId, group);
  }
  for (const [sourceId, entries] of groups) {
    const source = expected.get(sourceId);
    if (!source) throw new Error(`Snapshot contains unexpected source ${sourceId}`);
    const rootEntry = entries.find((entry) => entry.relativePath === "");
    if (!rootEntry || path.resolve(rootEntry.sourcePath) !== path.resolve(source.path)) {
      throw new Error(`Snapshot source identity mismatch for ${sourceId}`);
    }
    const stored = path.join(root, "data", sourceId);
    for (const entry of entries) {
      const storedEntry = path.join(stored, entry.relativePath);
      const stat = fs.lstatSync(storedEntry);
      if (entry.type === "directory") {
        if (!stat.isDirectory()) throw new Error(`Snapshot entry type mismatch: ${entry.relativePath}`);
      } else {
        const digest = createHash("sha256").update(fs.readFileSync(storedEntry)).digest("hex");
        if (!stat.isFile() || stat.size !== entry.size || digest !== entry.sha256) {
          throw new Error(`Snapshot integrity check failed: ${entry.relativePath}`);
        }
      }
    }
    fs.rmSync(source.path, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(source.path), { recursive: true });
    fs.cpSync(stored, source.path, { recursive: true, errorOnExist: true });
    expected.delete(sourceId);
  }
  for (const source of expected.values()) {
    if (source.required !== false) throw new Error(`Snapshot is missing required source ${source.id}`);
    fs.rmSync(source.path, { recursive: true, force: true });
  }
}

function defaultHostMigrations(): readonly MigrationStep<HostUpgradeContext>[] {
  return [
    {
      fromVersion: 0,
      toVersion: 1,
      description: "Validate configuration, SQLite schema, and durable task state for host runtime v1",
      dryRun: (context) => ({
        summary: "Validate local configuration, database schema, and persisted task state",
        destructive: false,
        details: inspectHostState(context),
      }),
      migrate: (context) => assertSupportedHostState(context),
      rollback: () => {
        throw new Error("Composite host state requires snapshot restoration");
      },
      validate: (context) => {
        try {
          return { valid: true, details: inspectHostState(context) };
        } catch (error) {
          return { valid: false, error: errorMessage(error) };
        }
      },
    },
  ];
}

function hostTarget(context: HostUpgradeContext): VersionedTarget<HostUpgradeContext> {
  return {
    id: "app-main-host",
    kind: "other",
    context,
    readVersion: () => readHostVersion(context.versionFile),
    writeVersion: (version) => writeHostVersion(context.versionFile, version),
  };
}

function snapshotSources(context: HostUpgradeContext): SnapshotSource[] {
  return [
    { id: "config", path: context.configFile, required: false },
    { id: "database", path: context.databaseFile, required: false },
    { id: "database-wal", path: `${context.databaseFile}-wal`, required: false },
    { id: "database-shm", path: `${context.databaseFile}-shm`, required: false },
    { id: "task-state", path: context.taskStateFile, required: false },
    { id: "host-version", path: context.versionFile, required: false },
  ];
}

function inspectHostState(context: HostUpgradeContext): Readonly<Record<string, unknown>> {
  const configVersion = readConfigVersion(context.configFile);
  const database = inspectDatabase(context.databaseFile);
  return {
    hostVersion: readHostVersion(context.versionFile),
    configVersion,
    databaseVersion: database.version,
    taskCount: database.taskCount,
  };
}

function assertSupportedHostState(context: HostUpgradeContext): void {
  const hostVersion = readHostVersion(context.versionFile);
  if (hostVersion > HOST_UPGRADE_VERSION) {
    throw new Error(
      `Host upgrade version ${hostVersion} is newer than supported version ${HOST_UPGRADE_VERSION}`,
    );
  }
  readConfigVersion(context.configFile);
  inspectDatabase(context.databaseFile);
}

function readConfigVersion(file: string): number | undefined {
  if (!fs.existsSync(file)) return undefined;
  const loaded = loadAppConfig(file);
  if (loaded.source === "fallback" || loaded.warnings.length > 0) {
    throw new Error(
      "Configuration is invalid: " +
        loaded.warnings.map((issue) => `${issue.path} ${issue.message}`).join("; "),
    );
  }
  return loaded.config.version;
}

function inspectDatabase(file: string): { version?: number; taskCount: number } {
  if (!fs.existsSync(file)) return { taskCount: 0 };
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const version = Number(
      (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    );
    if (version > DATABASE_MIGRATIONS.length) {
      throw new Error(
        `Database schema version ${version} is newer than supported version ${DATABASE_MIGRATIONS.length}`,
      );
    }
    const table = database
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'task_session'")
      .get() as { present?: number } | undefined;
    if (!table) return { version, taskCount: 0 };
    const invalid = database
      .prepare(
        "SELECT id, queue_state FROM task_session WHERE queue_state NOT IN ('QUEUED','RUNNING','PAUSED','PAUSED_BY_USER','WAITING_LOCK','DONE','FAILED','ABORTED') LIMIT 1",
      )
      .get() as { id: string; queue_state: string } | undefined;
    if (invalid) {
      throw new Error(`Task ${invalid.id} has unsupported queue state ${invalid.queue_state}`);
    }
    const count = database.prepare("SELECT COUNT(*) AS count FROM task_session").get() as {
      count: number | bigint;
    };
    return { version, taskCount: Number(count.count) };
  } finally {
    database.close();
  }
}

async function writeTaskStateSnapshot(context: HostUpgradeContext): Promise<void> {
  const snapshot = readTaskState(context.databaseFile);
  await fsp.mkdir(path.dirname(context.taskStateFile), { recursive: true });
  await writeJsonAtomic(context.taskStateFile, snapshot);
}

function readTaskState(databaseFile: string): Readonly<Record<string, unknown>> {
  if (!fs.existsSync(databaseFile)) return { capturedAt: new Date().toISOString(), tasks: [] };
  const database = new DatabaseSync(databaseFile, { readOnly: true });
  try {
    const table = database
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'task_session'")
      .get();
    const tasks = table
      ? database
          .prepare(
            "SELECT id, phase, queue_state, workspace, branch, updated_at FROM task_session ORDER BY id",
          )
          .all()
      : [];
    const queueControl = database
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'task_queue_control'")
      .get()
      ? database.prepare("SELECT paused FROM task_queue_control WHERE singleton = 1").get()
      : undefined;
    return { capturedAt: new Date().toISOString(), tasks, queueControl };
  } finally {
    database.close();
  }
}

function readHostVersion(file: string): number {
  if (!fs.existsSync(file)) return 0;
  const value = JSON.parse(fs.readFileSync(file, "utf8")) as { version?: unknown };
  assertVersion(value.version, "host upgrade version");
  return value.version;
}

async function writeHostVersion(file: string, version: number): Promise<void> {
  assertVersion(version, "host upgrade version");
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await writeJsonAtomic(file, { version });
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fsp.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fsp.rename(temporary, file);
}

async function sha256File(file: string): Promise<string> {
  return createHash("sha256").update(await fsp.readFile(file)).digest("hex");
}

function assertVersion(value: unknown, label: string): asserts value is number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new Error(`${label} must be a non-negative integer`);
  }
}

function requiredVersionLabel(value: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 128) {
    throw new Error("Package version must be a non-empty bounded string");
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
