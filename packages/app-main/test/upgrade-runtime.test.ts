import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type { MigrationStep } from "@jira/upgrade-manager";
import {
  createUpgradeIpcHandlers,
  createUpgradeRuntime,
  HOST_UPGRADE_VERSION,
  LocalVerifiedPackageUpdater,
  type HostUpgradeContext,
} from "../src/upgrade-runtime";

async function fixture(): Promise<{
  root: string;
  configFile: string;
  databaseFile: string;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "app-upgrade-runtime-"));
  const configFile = path.join(root, "config.json");
  const databaseFile = path.join(root, "storage.db");
  await fs.writeFile(configFile, JSON.stringify({ version: 1, logging: { retentionDays: 7 } }));
  const db = new DatabaseSync(databaseFile);
  db.exec(
    "CREATE TABLE task_session (id TEXT PRIMARY KEY, phase TEXT NOT NULL, queue_state TEXT NOT NULL, workspace TEXT, branch TEXT, updated_at TEXT NOT NULL); PRAGMA user_version = 1;",
  );
  db.prepare(
    "INSERT INTO task_session (id, phase, queue_state, workspace, branch, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("task-1", "ANALYZE", "QUEUED", "/workspace", "work/task-1", "2026-09-15T00:00:00.000Z");
  db.close();
  return { root, configFile, databaseFile };
}

function migrationThatFails(): MigrationStep<HostUpgradeContext> {
  return {
    fromVersion: 0,
    toVersion: 1,
    description: "fail after modifying config",
    dryRun: () => ({ summary: "test", destructive: false }),
    migrate: async (context) => {
      await fs.writeFile(context.configFile, JSON.stringify({ version: 1, logging: { retentionDays: 9 } }));
      throw new Error("migration exploded");
    },
    rollback: async () => {
      throw new Error("step rollback also failed");
    },
    validate: () => ({ valid: true }),
  };
}

describe("app-main upgrade runtime", () => {
  it("迁移失败时恢复配置、数据库和任务状态快照", async () => {
    const files = await fixture();
    const runtime = createUpgradeRuntime({ ...files, migrations: [migrationThatFails()] });
    await runtime.ready;

    await expect(runtime.upgrade()).rejects.toThrow("migration exploded");

    expect(JSON.parse(await fs.readFile(files.configFile, "utf8"))).toEqual({
      version: 1,
      logging: { retentionDays: 7 },
    });
    const db = new DatabaseSync(files.databaseFile, { readOnly: true });
    expect(db.prepare("SELECT id, queue_state FROM task_session").get()).toEqual({
      id: "task-1",
      queue_state: "QUEUED",
    });
    db.close();
    expect(await runtime.status()).toMatchObject({ currentVersion: 0, pendingRecovery: false });
  });

  it("启动时检测 journal 并恢复中断升级", async () => {
    const files = await fixture();
    const first = createUpgradeRuntime({ ...files, createRunId: () => "interrupted" });
    await first.ready;
    await expect(first.upgrade()).resolves.toMatchObject({ toVersion: HOST_UPGRADE_VERSION });

    const snapshotDirectories = (await fs.readdir(path.join(files.root, "backups"))).sort();
    const snapshotId = snapshotDirectories.at(-1)!;
    await fs.writeFile(files.configFile, JSON.stringify({ version: 1, logging: { retentionDays: 9 } }));
    await fs.writeFile(
      path.join(files.root, "upgrade", "recovery.json"),
      JSON.stringify({
        runId: "interrupted",
        targetId: "app-main-host",
        state: "migrating",
        fromVersion: 0,
        targetVersion: 1,
        currentVersion: 0,
        plannedVersions: [1],
        appliedVersions: [],
        currentStep: 1,
        snapshotId,
        snapshotSources: [
          { id: "config", path: files.configFile, required: false },
          { id: "database", path: files.databaseFile, required: false },
          { id: "database-wal", path: `${files.databaseFile}-wal`, required: false },
          { id: "database-shm", path: `${files.databaseFile}-shm`, required: false },
          { id: "task-state", path: path.join(files.root, "upgrade", "task-state.json"), required: false },
          { id: "host-version", path: path.join(files.root, "upgrade", "host-version.json"), required: false },
        ],
        createdAt: "2026-09-15T00:00:00.000Z",
        updatedAt: "2026-09-15T00:00:01.000Z",
      }),
    );

    const restarted = createUpgradeRuntime(files);
    await expect(restarted.ready).resolves.toBe(true);
    expect(JSON.parse(await fs.readFile(files.configFile, "utf8"))).toEqual({
      version: 1,
      logging: { retentionDays: 7 },
    });
    expect(await restarted.status()).toMatchObject({ currentVersion: 0, pendingRecovery: false });
    const audit = await fs.readFile(path.join(files.root, "upgrade", "audit.jsonl"), "utf8");
    expect(audit).toContain('"event":"upgrade.snapshot-restored"');
    expect(audit).toContain('"event":"upgrade.recovered"');
  });

  it("拒绝未知更高的 host、配置和 SQLite 版本", async () => {
    const host = await fixture();
    await fs.mkdir(path.join(host.root, "upgrade"), { recursive: true });
    await fs.writeFile(
      path.join(host.root, "upgrade", "host-version.json"),
      JSON.stringify({ version: HOST_UPGRADE_VERSION + 1 }),
    );
    expect(() => createUpgradeRuntime(host)).toThrow(/newer than supported/);

    const config = await fixture();
    await fs.writeFile(config.configFile, JSON.stringify({ version: 2 }));
    expect(() => createUpgradeRuntime(config)).toThrow(/Configuration is invalid/);

    const database = await fixture();
    const db = new DatabaseSync(database.databaseFile);
    db.exec("PRAGMA user_version = 999");
    db.close();
    expect(() => createUpgradeRuntime(database)).toThrow(/Database schema version 999/);
  });

  it("package activate 失败时调用 rollback 并恢复快照", async () => {
    const files = await fixture();
    const artifact = path.join(files.root, "verified.pkg");
    await fs.writeFile(artifact, "verified package bytes");
    const checksum = createHash("sha256").update("verified package bytes").digest("hex");
    const rollback = vi.fn(async () => undefined);
    const runtime = createUpgradeRuntime({
      ...files,
      packageActivation: {
        activate: vi.fn(async () => {
          throw new Error("activate failed");
        }),
        rollback,
      },
    });
    await runtime.ready;

    await expect(
      runtime.upgrade({ packageUpdate: { version: "0.2.0", artifact, checksum } }),
    ).rejects.toThrow("activate failed");
    expect(rollback).toHaveBeenCalledTimes(1);
    expect(await runtime.status()).toMatchObject({ currentVersion: 0, pendingRecovery: false });
  });

  it("IPC 写操作必须经过主进程授权，dry-run 保持只读", async () => {
    const files = await fixture();
    const runtime = createUpgradeRuntime(files);
    await runtime.ready;
    const denied = createUpgradeIpcHandlers(runtime);
    await expect(denied.dryRun({})).resolves.toMatchObject({ toVersion: 1 });
    await expect(denied.upgrade({})).rejects.toMatchObject({ code: "E_PERMISSION" });

    const authorize = vi.fn(async () => true);
    const allowed = createUpgradeIpcHandlers(runtime, authorize);
    await expect(allowed.upgrade({ targetVersion: 1 })).resolves.toMatchObject({ toVersion: 1 });
    expect(authorize).toHaveBeenCalledWith({
      operation: "upgrade",
      targetVersion: 1,
      packageUpdate: undefined,
    });
  });

  it("package adapter 不下载、不猜测签名，只接受本地普通文件和精确校验和", async () => {
    const activate = vi.fn(async () => undefined);
    const updater = new LocalVerifiedPackageUpdater({ activate, rollback: vi.fn() });
    await expect(
      updater.prepare({ version: "1", artifact: "https://example.invalid/app.pkg", checksum: "0".repeat(64) }),
    ).rejects.toThrow(/absolute local path/);
    const files = await fixture();
    const artifact = path.join(files.root, "artifact.pkg");
    await fs.writeFile(artifact, "bytes");
    await expect(
      updater.prepare({ version: "1", artifact, checksum: "0".repeat(64) }),
    ).rejects.toThrow(/verification failed/);
    expect(activate).not.toHaveBeenCalled();
  });
});
