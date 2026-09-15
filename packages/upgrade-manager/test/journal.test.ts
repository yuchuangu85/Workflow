import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { FileRecoveryJournal } from "../src/journal";
import type { RecoveryJournal } from "../src/types";

const journal: RecoveryJournal = {
  runId: "run-1",
  targetId: "config",
  state: "migrating",
  fromVersion: 0,
  targetVersion: 2,
  currentVersion: 1,
  plannedVersions: [1, 2],
  appliedVersions: [1],
  currentStep: 2,
  snapshotId: "snapshot-1",
  snapshotSources: [{ id: "config", path: "/config" }],
  createdAt: "2026-09-15T00:00:00.000Z",
  updatedAt: "2026-09-15T00:00:01.000Z",
};

describe("FileRecoveryJournal", () => {
  it("原子保存、加载并清理恢复 journal", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "upgrade-journal-"));
    const file = path.join(directory, "recovery.json");
    const store = new FileRecoveryJournal(file);

    expect(await store.load()).toBeUndefined();
    await store.save(journal);
    expect(await store.load()).toEqual(journal);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.readdir(directory)).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    await store.clear();
    expect(await store.load()).toBeUndefined();
    await store.clear();
  });

  it("拒绝损坏或字段不完整的 journal", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "upgrade-journal-invalid-"));
    const file = path.join(directory, "recovery.json");
    const store = new FileRecoveryJournal(file);
    await fs.writeFile(file, JSON.stringify({ ...journal, state: "invented" }));
    await expect(store.load()).rejects.toThrow(/invalid state/);
    await fs.writeFile(file, JSON.stringify({ ...journal, appliedVersions: [1, -1] }));
    await expect(store.load()).rejects.toThrow(/invalid appliedVersions/);
  });
});
