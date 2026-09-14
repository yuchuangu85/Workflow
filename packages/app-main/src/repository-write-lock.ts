import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

const BUSY_TIMEOUT_MS = 50;

interface LockOwner {
  version: 1;
  repositoryPath: string;
  host: string;
  pid: number;
  token: string;
  taskId: string;
  createdAt: string;
}

export interface RepositoryWriteLock {
  /** True confirms release (or an obsolete handle); false means busy: retry later. */
  release(): boolean;
  key: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readOwner(value: unknown, repositoryPath: string): LockOwner | null {
  if (typeof value !== "string") return null;
  try {
    const owner: unknown = JSON.parse(value);
    if (
      !isRecord(owner) || owner.version !== 1 ||
      owner.repositoryPath !== repositoryPath ||
      typeof owner.host !== "string" || !owner.host ||
      typeof owner.pid !== "number" || !Number.isInteger(owner.pid) ||
      owner.pid <= 0 || owner.pid > 2_147_483_647 ||
      typeof owner.token !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(owner.token) ||
      typeof owner.taskId !== "string" || !owner.taskId ||
      typeof owner.createdAt !== "string" || !Number.isFinite(Date.parse(owner.createdAt))
    ) return null;
    return owner as unknown as LockOwner;
  } catch {
    return null;
  }
}

function processIsDefinitelyDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return isRecord(error) && error.code === "ESRCH";
  }
}

function isBusy(error: unknown): boolean {
  if (!isRecord(error) || typeof error.errcode !== "number") return false;
  // Include extended SQLITE_BUSY/SQLITE_LOCKED codes without swallowing I/O errors.
  const primaryCode = error.errcode & 0xff;
  return primaryCode === 5 || primaryCode === 6;
}

/**
 * All participants must share this local SQLite file; do not replace it while in use.
 * No connection remains open between operations, and no files are deleted.
 */
export class RepositoryWriteLocks {
  private readonly lockRoot: string;
  private readonly host = os.hostname();

  constructor(lockRoot: string) {
    this.lockRoot = path.resolve(lockRoot);
  }

  /** Read-only identity of the supplied source root, not Git's shared .git directory. */
  keyFor(repositoryPath: string): string {
    return createHash("sha256").update(fs.realpathSync.native(repositoryPath)).digest("hex");
  }

  /** Synchronous, bounded busy wait; queue policy belongs to the caller. */
  tryAcquire(repositoryPath: string, taskId: string): RepositoryWriteLock | null {
    if (typeof taskId !== "string" || !taskId) throw new Error("taskId must not be empty");
    const canonicalPath = fs.realpathSync.native(repositoryPath);
    const key = createHash("sha256").update(canonicalPath).digest("hex");
    const owner: LockOwner = {
      version: 1,
      repositoryPath: canonicalPath,
      host: this.host,
      pid: process.pid,
      token: randomUUID(),
      taskId,
      createdAt: new Date().toISOString(),
    };
    fs.mkdirSync(this.lockRoot, { recursive: true });
    const acquired = this.transaction((db) => {
      const row = db.prepare("SELECT owner FROM repository_locks WHERE key = ?").get(key);
      if (row) {
        const previous = readOwner(row.owner, canonicalPath);
        if (!previous || previous.host !== this.host || !processIsDefinitelyDead(previous.pid)) {
          return false;
        }
      }
      // The same BEGIN IMMEDIATE spans the read, ESRCH decision, and replacement.
      // No second reclaimer/releaser can mutate the row until this commit/rollback.
      db.prepare("INSERT OR REPLACE INTO repository_locks (key, owner) VALUES (?, ?)")
        .run(key, JSON.stringify(owner));
      return true;
    });
    if (!acquired) return null;

    let released = false;
    return {
      key,
      release: () => {
        if (released) return true;
        released = this.transaction((db) => {
          const row = db.prepare("SELECT owner FROM repository_locks WHERE key = ?").get(key);
          if (!row) return true;
          const current = readOwner(row.owner, canonicalPath);
          if (!current || current.token !== owner.token) return true;
          // Exact owner equality includes our token, without parsing possibly malformed JSON in SQL.
          db.prepare("DELETE FROM repository_locks WHERE key = ? AND owner = ?").run(key, row.owner);
          return true;
        });
        return released;
      },
    };
  }

  private transaction(operation: (db: DatabaseSync) => boolean): boolean {
    let db: DatabaseSync | undefined;
    let active = false;
    try {
      db = new DatabaseSync(path.join(this.lockRoot, "repository-locks.sqlite"));
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      db.exec("BEGIN IMMEDIATE");
      active = true;
      db.exec("CREATE TABLE IF NOT EXISTS repository_locks (key TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL)");
      const result = operation(db);
      db.exec("COMMIT");
      active = false;
      return result;
    } catch (error) {
      if (isBusy(error)) return false;
      throw error;
    } finally {
      try {
        if (active) db?.exec("ROLLBACK");
      } finally {
        db?.close();
      }
    }
  }
}
