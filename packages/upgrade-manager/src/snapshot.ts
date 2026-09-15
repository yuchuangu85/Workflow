import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type {
  SnapshotEntry,
  SnapshotManifest,
  SnapshotPort,
  SnapshotSource,
} from "./types";

interface FileSnapshotOptions {
  retention?: number;
  now?: () => Date;
  createId?: () => string;
}

export class FileSnapshotStore implements SnapshotPort {
  private readonly retention: number;
  private readonly now: () => Date;
  private readonly createId: () => string;

  constructor(
    private readonly backupRoot: string,
    options: FileSnapshotOptions = {},
  ) {
    this.retention = options.retention ?? 3;
    if (!Number.isInteger(this.retention) || this.retention < 1) {
      throw new Error("Snapshot retention must be a positive integer");
    }
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
  }

  async create(sources: readonly SnapshotSource[]): Promise<SnapshotManifest> {
    assertUniqueSourceIds(sources);
    const createdAt = this.now().toISOString();
    const id = this.createId();
    const rootPath = path.join(this.backupRoot, id);
    const dataRoot = path.join(rootPath, "data");
    const entries: SnapshotEntry[] = [];

    await fs.mkdir(dataRoot, { recursive: true });
    try {
      for (const source of sources) {
        const stat = await lstatOptional(source.path);
        if (!stat) {
          if (source.required !== false) {
            throw new Error(`Required snapshot source does not exist: ${source.path}`);
          }
          continue;
        }
        if (stat.isSymbolicLink()) {
          throw new Error(`Symbolic link snapshot sources are not supported: ${source.path}`);
        }
        const destination = path.join(dataRoot, source.id);
        await copySource(source.path, destination, source.id, source.path, entries);
      }

      const manifest: SnapshotManifest = { id, createdAt, rootPath, entries };
      await writeJsonAtomic(path.join(rootPath, "manifest.json"), manifest);
      await this.prune();
      return manifest;
    } catch (error) {
      await fs.rm(rootPath, { recursive: true, force: true });
      throw error;
    }
  }

  async restore(
    snapshotId: string,
    expectedSources: readonly SnapshotSource[],
  ): Promise<void> {
    assertSafeId(snapshotId);
    assertUniqueSourceIds(expectedSources);
    const rootPath = path.join(this.backupRoot, snapshotId);
    const manifest = await readManifest(path.join(rootPath, "manifest.json"));
    if (manifest.id !== snapshotId || path.resolve(manifest.rootPath) !== path.resolve(rootPath)) {
      throw new Error(`Snapshot manifest identity mismatch: ${snapshotId}`);
    }

    const sources = groupEntries(manifest.entries);
    const expectedById = new Map(expectedSources.map((source) => [source.id, source]));
    for (const [sourceId, entries] of sources) {
      const expected = expectedById.get(sourceId);
      if (!expected) throw new Error(`Snapshot ${snapshotId} contains unexpected source ${sourceId}`);
      const rootEntry = entries.find((entry) => entry.relativePath === "");
      if (!rootEntry) throw new Error(`Snapshot ${snapshotId} has no root entry for ${sourceId}`);
      if (path.resolve(rootEntry.sourcePath) !== path.resolve(expected.path)) {
        throw new Error(`Snapshot source path mismatch for ${sourceId}`);
      }
      const stored = path.join(rootPath, "data", sourceId);
      await verifyEntries(stored, entries);
      await fs.rm(expected.path, { recursive: true, force: true });
      await fs.mkdir(path.dirname(expected.path), { recursive: true });
      await fs.cp(stored, expected.path, { recursive: true, errorOnExist: true });
      expectedById.delete(sourceId);
    }
    for (const source of expectedById.values()) {
      if (source.required !== false) {
        throw new Error(`Snapshot ${snapshotId} is missing required source ${source.id}`);
      }
    }
  }

  private async prune(): Promise<void> {
    await fs.mkdir(this.backupRoot, { recursive: true });
    const children = await fs.readdir(this.backupRoot, { withFileTypes: true });
    const snapshots: Array<{ id: string; createdAt: string }> = [];
    for (const child of children) {
      if (!child.isDirectory()) continue;
      try {
        const manifest = await readManifest(path.join(this.backupRoot, child.name, "manifest.json"));
        snapshots.push({ id: child.name, createdAt: manifest.createdAt });
      } catch {
        // Incomplete or foreign directories are never removed by retention cleanup.
      }
    }
    snapshots.sort((left, right) => {
      const byTime = right.createdAt.localeCompare(left.createdAt);
      return byTime === 0 ? right.id.localeCompare(left.id) : byTime;
    });
    await Promise.all(
      snapshots
        .slice(this.retention)
        .map((snapshot) => fs.rm(path.join(this.backupRoot, snapshot.id), { recursive: true })),
    );
  }
}

async function copySource(
  source: string,
  destination: string,
  sourceId: string,
  sourcePath: string,
  entries: SnapshotEntry[],
  relativePath = "",
): Promise<void> {
  const stat = await fs.lstat(source);
  if (stat.isSymbolicLink()) throw new Error(`Symbolic links are not supported in snapshots: ${source}`);
  if (stat.isDirectory()) {
    entries.push({ sourceId, sourcePath, relativePath, type: "directory", size: 0 });
    await fs.mkdir(destination, { recursive: true });
    const children = (await fs.readdir(source)).sort();
    for (const child of children) {
      await copySource(
        path.join(source, child),
        path.join(destination, child),
        sourceId,
        sourcePath,
        entries,
        path.join(relativePath, child),
      );
    }
    return;
  }
  if (!stat.isFile()) throw new Error(`Unsupported snapshot entry: ${source}`);
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.copyFile(source, destination);
  entries.push({
    sourceId,
    sourcePath,
    relativePath,
    type: "file",
    size: stat.size,
    sha256: await sha256(destination),
  });
}

async function verifyEntries(storedRoot: string, entries: readonly SnapshotEntry[]): Promise<void> {
  for (const entry of entries) {
    const stored = path.join(storedRoot, entry.relativePath);
    const stat = await fs.lstat(stored);
    if (entry.type === "directory") {
      if (!stat.isDirectory()) throw new Error(`Snapshot entry type mismatch: ${entry.relativePath}`);
      continue;
    }
    if (!stat.isFile() || stat.size !== entry.size || (await sha256(stored)) !== entry.sha256) {
      throw new Error(`Snapshot integrity check failed: ${entry.relativePath}`);
    }
  }
}

async function sha256(file: string): Promise<string> {
  const content = await fs.readFile(file);
  return createHash("sha256").update(content).digest("hex");
}

async function lstatOptional(file: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | undefined> {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function readManifest(file: string): Promise<SnapshotManifest> {
  return JSON.parse(await fs.readFile(file, "utf8")) as SnapshotManifest;
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${process.pid}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(temporary, file);
}

function groupEntries(entries: readonly SnapshotEntry[]): Map<string, SnapshotEntry[]> {
  const grouped = new Map<string, SnapshotEntry[]>();
  for (const entry of entries) {
    const current = grouped.get(entry.sourceId) ?? [];
    current.push(entry);
    grouped.set(entry.sourceId, current);
  }
  return grouped;
}

function assertUniqueSourceIds(sources: readonly SnapshotSource[]): void {
  const ids = new Set<string>();
  for (const source of sources) {
    assertSafeId(source.id);
    if (ids.has(source.id)) throw new Error(`Duplicate snapshot source id: ${source.id}`);
    ids.add(source.id);
  }
}

function assertSafeId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new Error(`Unsafe snapshot id: ${id}`);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
