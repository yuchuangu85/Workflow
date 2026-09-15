import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { RecoveryJournal, RecoveryJournalPort } from "./types";

export class FileRecoveryJournal implements RecoveryJournalPort {
  constructor(private readonly file: string) {}

  async load(): Promise<RecoveryJournal | undefined> {
    try {
      const raw = await fs.readFile(this.file, "utf8");
      return parseRecoveryJournal(raw);
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return undefined;
      throw error;
    }
  }

  async save(journal: RecoveryJournal): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, this.file);
  }

  async clear(): Promise<void> {
    try {
      await fs.unlink(this.file);
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") throw error;
    }
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

const JOURNAL_STATES = new Set<RecoveryJournal["state"]>([
  "prepared",
  "snapshot-created",
  "migrating",
  "activating-update",
  "rolling-back",
  "restoring-snapshot",
  "completed",
  "failed",
  "recovered",
]);

function parseRecoveryJournal(raw: string): RecoveryJournal {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value)) throw new Error("Recovery journal must be an object");
  const requiredStrings = ["runId", "targetId", "state", "createdAt", "updatedAt"] as const;
  for (const field of requiredStrings) {
    if (typeof value[field] !== "string" || value[field].length === 0) {
      throw new Error(`Recovery journal has invalid ${field}`);
    }
  }
  if (!JOURNAL_STATES.has(value.state as RecoveryJournal["state"])) {
    throw new Error(`Recovery journal has invalid state: ${String(value.state)}`);
  }
  for (const field of ["fromVersion", "targetVersion", "currentVersion"] as const) {
    if (!isVersion(value[field])) throw new Error(`Recovery journal has invalid ${field}`);
  }
  for (const field of ["plannedVersions", "appliedVersions"] as const) {
    if (!Array.isArray(value[field]) || !value[field].every(isVersion)) {
      throw new Error(`Recovery journal has invalid ${field}`);
    }
  }
  if (value.currentStep !== undefined && !isVersion(value.currentStep)) {
    throw new Error("Recovery journal has invalid currentStep");
  }
  if (!Array.isArray(value.snapshotSources) || !value.snapshotSources.every(isSnapshotSource)) {
    throw new Error("Recovery journal has invalid snapshotSources");
  }
  for (const field of ["snapshotId", "updateId", "error"] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") {
      throw new Error(`Recovery journal has invalid ${field}`);
    }
  }
  return value as unknown as RecoveryJournal;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isVersion(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 0;
}

function isSnapshotSource(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.path === "string" &&
    value.path.length > 0 &&
    (value.required === undefined || typeof value.required === "boolean")
  );
}
