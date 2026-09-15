import { describe, expect, it, vi } from "vitest";
import { MigrationValidationError, UpgradeManager } from "../src/manager";
import type {
  MigrationStep,
  PackageUpdaterPort,
  RecoveryJournal,
  RecoveryJournalPort,
  SnapshotManifest,
  SnapshotPort,
  UpgradeAuditPort,
  UpgradeAuditRecord,
  VersionedTarget,
} from "../src/types";

interface State {
  version: number;
  values: string[];
}

class MemoryJournal implements RecoveryJournalPort {
  value?: RecoveryJournal;
  history: RecoveryJournal[] = [];

  async load(): Promise<RecoveryJournal | undefined> {
    return this.value ? structuredClone(this.value) : undefined;
  }

  async save(journal: RecoveryJournal): Promise<void> {
    this.value = structuredClone(journal);
    this.history.push(structuredClone(journal));
  }

  async clear(): Promise<void> {
    this.value = undefined;
  }
}

class MemorySnapshots implements SnapshotPort {
  created = 0;
  restored: string[] = [];
  restoreState?: () => void;

  async create(): Promise<SnapshotManifest> {
    this.created += 1;
    return {
      id: `snapshot-${this.created}`,
      createdAt: "2026-09-15T00:00:00.000Z",
      rootPath: `/backup/snapshot-${this.created}`,
      entries: [],
    };
  }

  async restore(snapshotId: string): Promise<void> {
    this.restored.push(snapshotId);
    this.restoreState?.();
  }
}

class MemoryAudit implements UpgradeAuditPort {
  records: UpgradeAuditRecord[] = [];

  append(record: UpgradeAuditRecord): void {
    this.records.push(record);
  }
}

function target(state: State): VersionedTarget<State> {
  return {
    id: "config",
    kind: "config",
    context: state,
    readVersion: () => state.version,
    writeVersion: (version) => {
      state.version = version;
    },
  };
}

function migration(
  fromVersion: number,
  options: {
    destructive?: boolean;
    migrate?: (state: State) => void;
    rollback?: (state: State) => void;
    valid?: boolean;
  } = {},
): MigrationStep<State> {
  const toVersion = fromVersion + 1;
  return {
    fromVersion,
    toVersion,
    description: `v${fromVersion} to v${toVersion}`,
    dryRun: () => ({
      summary: `add value ${toVersion}`,
      destructive: options.destructive ?? false,
      affectedItems: 1,
    }),
    migrate: (state) => {
      if (options.migrate) return options.migrate(state);
      state.values.push(`v${toVersion}`);
    },
    rollback: (state) => {
      if (options.rollback) return options.rollback(state);
      state.values = state.values.filter((value) => value !== `v${toVersion}`);
    },
    validate: (state) => ({
      valid: options.valid ?? state.values.includes(`v${toVersion}`),
      error: options.valid === false ? "post-check failed" : undefined,
      details: { values: [...state.values] },
    }),
  };
}

function fixture(updater?: PackageUpdaterPort): {
  manager: UpgradeManager;
  journal: MemoryJournal;
  snapshots: MemorySnapshots;
  audit: MemoryAudit;
} {
  const journal = new MemoryJournal();
  const snapshots = new MemorySnapshots();
  const audit = new MemoryAudit();
  const manager = new UpgradeManager({
    journal,
    snapshots,
    audit,
    updater,
    createRunId: () => "run-1",
    now: () => new Date("2026-09-15T00:00:00.000Z"),
  });
  return { manager, journal, snapshots, audit };
}

describe("UpgradeManager dry-run", () => {
  it("只生成逐版本影响报告，不创建快照、journal 或修改目标", async () => {
    const state: State = { version: 0, values: [] };
    const { manager, journal, snapshots, audit } = fixture();

    const report = await manager.dryRun({
      target: target(state),
      targetVersion: 2,
      migrations: [migration(0), migration(1, { destructive: true })],
    });

    expect(report).toMatchObject({
      fromVersion: 0,
      toVersion: 2,
      destructive: true,
      steps: [
        { fromVersion: 0, toVersion: 1 },
        { fromVersion: 1, toVersion: 2 },
      ],
    });
    expect(state).toEqual({ version: 0, values: [] });
    expect(snapshots.created).toBe(0);
    expect(journal.history).toEqual([]);
    expect(audit.records.map((record) => record.event)).toEqual(["upgrade.dry-run"]);
  });

  it("拒绝未知更高版本、缺失相邻迁移和非相邻迁移定义", async () => {
    const state: State = { version: 3, values: [] };
    const { manager } = fixture();

    await expect(
      manager.dryRun({ target: target(state), targetVersion: 2, migrations: [] }),
    ).rejects.toThrow(/newer than supported/);
    state.version = 0;
    await expect(
      manager.dryRun({ target: target(state), targetVersion: 2, migrations: [migration(0)] }),
    ).rejects.toThrow(/Missing adjacent migration/);
    const invalid = { ...migration(0), toVersion: 2 };
    await expect(
      manager.dryRun({ target: target(state), targetVersion: 2, migrations: [invalid] }),
    ).rejects.toThrow(/must be adjacent/);
  });
});

describe("UpgradeManager upgrade", () => {
  it("先快照，再逐版本迁移和校验，最后通过抽象端口激活安装包", async () => {
    const order: string[] = [];
    const updater: PackageUpdaterPort = {
      prepare: async (request) => {
        order.push(`prepare:${request.version}`);
        return { id: "update-1", version: request.version };
      },
      activate: async (update) => {
        order.push(`activate:${update.id}`);
      },
      rollback: async (updateId) => {
        order.push(`rollback-update:${updateId}`);
      },
    };
    const state: State = { version: 0, values: [] };
    const { manager, journal, snapshots, audit } = fixture(updater);
    const first = migration(0, {
      migrate: (current) => {
        order.push("migrate:1");
        current.values.push("v1");
      },
    });
    const second = migration(1, {
      migrate: (current) => {
        order.push("migrate:2");
        current.values.push("v2");
      },
    });

    const result = await manager.upgrade({
      target: target(state),
      targetVersion: 2,
      migrations: [first, second],
      snapshotSources: [{ id: "config", path: "/config" }],
      packageUpdate: { version: "2.0.0", artifact: "/installer.pkg", checksum: "sha256" },
    });

    expect(result).toEqual({
      runId: "run-1",
      fromVersion: 0,
      toVersion: 2,
      snapshotId: "snapshot-1",
      appliedVersions: [1, 2],
      updateId: "update-1",
    });
    expect(state).toEqual({ version: 2, values: ["v1", "v2"] });
    expect(order).toEqual(["prepare:2.0.0", "migrate:1", "migrate:2", "activate:update-1"]);
    expect(snapshots.created).toBe(1);
    expect(journal.value).toBeUndefined();
    expect(audit.records.map((record) => record.event)).toEqual([
      "upgrade.dry-run",
      "upgrade.started",
      "upgrade.snapshot-created",
      "migration.started",
      "migration.completed",
      "migration.started",
      "migration.completed",
      "upgrade.update-activation-started",
      "upgrade.update-activation-completed",
      "upgrade.completed",
    ]);
  });

  it("破坏性迁移必须显式批准，拒绝时不创建快照", async () => {
    const state: State = { version: 0, values: [] };
    const { manager, snapshots } = fixture();
    const approve = vi.fn(() => false);

    await expect(
      manager.upgrade({
        target: target(state),
        targetVersion: 1,
        migrations: [migration(0, { destructive: true })],
        snapshotSources: [],
        approveDestructive: approve,
      }),
    ).rejects.toThrow(/explicit approval/);
    expect(approve).toHaveBeenCalledOnce();
    expect(snapshots.created).toBe(0);
    expect(state.version).toBe(0);
  });

  it("迁移抛错时包含当前步骤并按逆序逐版本 rollback", async () => {
    const events: string[] = [];
    const state: State = { version: 0, values: [] };
    const { manager, journal, audit } = fixture();
    const first = migration(0, {
      migrate: (current) => {
        current.values.push("v1");
      },
      rollback: (current) => {
        events.push("rollback:1");
        current.values = current.values.filter((value) => value !== "v1");
      },
    });
    const second = migration(1, {
      migrate: (current) => {
        current.values.push("partial-v2");
        throw new Error("migration exploded");
      },
      rollback: (current) => {
        events.push("rollback:2");
        current.values = current.values.filter((value) => value !== "partial-v2");
      },
    });

    await expect(
      manager.upgrade({
        target: target(state),
        targetVersion: 2,
        migrations: [first, second],
        snapshotSources: [],
      }),
    ).rejects.toThrow("migration exploded");

    expect(events).toEqual(["rollback:2", "rollback:1"]);
    expect(state).toEqual({ version: 0, values: [] });
    expect(journal.value).toBeUndefined();
    expect(audit.records.some((record) => record.event === "upgrade.recovered")).toBe(true);
    expect(audit.records.at(-1)).toMatchObject({ event: "upgrade.failed", result: "failed" });
  });

  it("迁移后校验失败会触发 rollback 并抛出明确校验错误", async () => {
    const state: State = { version: 0, values: [] };
    const { manager } = fixture();

    await expect(
      manager.upgrade({
        target: target(state),
        targetVersion: 1,
        migrations: [migration(0, { valid: false })],
        snapshotSources: [],
      }),
    ).rejects.toEqual(expect.any(MigrationValidationError));
    expect(state).toEqual({ version: 0, values: [] });
  });

  it("安装包激活失败时调用 updater rollback，并回滚已完成的数据迁移", async () => {
    const calls: string[] = [];
    const updater: PackageUpdaterPort = {
      prepare: async () => ({ id: "update-1", version: "2.0.0" }),
      activate: async () => {
        calls.push("activate");
        throw new Error("installer failed");
      },
      rollback: async (updateId) => {
        calls.push(`rollback:${updateId}`);
      },
    };
    const state: State = { version: 0, values: [] };
    const { manager } = fixture(updater);

    await expect(
      manager.upgrade({
        target: target(state),
        targetVersion: 1,
        migrations: [migration(0)],
        snapshotSources: [],
        packageUpdate: { version: "2.0.0", artifact: "/installer.pkg" },
      }),
    ).rejects.toThrow("installer failed");
    expect(calls).toEqual(["activate", "rollback:update-1"]);
    expect(state).toEqual({ version: 0, values: [] });
  });

  it("rollback 本身失败时使用快照恢复；快照也失败则保留 failed journal", async () => {
    const state: State = { version: 0, values: [] };
    const { manager, snapshots, journal } = fixture();
    snapshots.restoreState = () => {
      state.version = 0;
      state.values = [];
    };
    const broken = migration(0, {
      migrate: (current) => {
        current.values.push("partial");
        throw new Error("migrate failed");
      },
      rollback: () => {
        throw new Error("rollback failed");
      },
    });

    await expect(
      manager.upgrade({
        target: target(state),
        targetVersion: 1,
        migrations: [broken],
        snapshotSources: [],
      }),
    ).rejects.toThrow("migrate failed");
    expect(snapshots.restored).toEqual(["snapshot-1"]);
    expect(state).toEqual({ version: 0, values: [] });
    expect(journal.value).toBeUndefined();

    const secondState: State = { version: 0, values: [] };
    const second = fixture();
    second.snapshots.restore = async () => {
      throw new Error("snapshot failed");
    };
    await expect(
      second.manager.upgrade({
        target: target(secondState),
        targetVersion: 1,
        migrations: [broken],
        snapshotSources: [],
      }),
    ).rejects.toThrow(/automatic recovery did not complete/);
    expect(second.journal.value?.state).toBe("failed");
    expect(second.journal.value?.error).toContain("snapshot failed");
  });
});

describe("UpgradeManager rollback and interrupted recovery", () => {
  it("显式 rollback 严格逐版本逆序执行", async () => {
    const order: string[] = [];
    const state: State = { version: 2, values: ["v1", "v2"] };
    const { manager } = fixture();
    const first = migration(0, { rollback: (current) => {
      order.push("rollback:1");
      current.values = current.values.filter((value) => value !== "v1");
    } });
    const second = migration(1, { rollback: (current) => {
      order.push("rollback:2");
      current.values = current.values.filter((value) => value !== "v2");
    } });

    const result = await manager.rollback({
      target: target(state),
      targetVersion: 0,
      migrations: [first, second],
      snapshotSources: [],
    });

    expect(order).toEqual(["rollback:2", "rollback:1"]);
    expect(state).toEqual({ version: 0, values: [] });
    expect(result.appliedVersions).toEqual([1, 0]);
  });

  it("根据持久化 currentStep 恢复进程中断时的部分迁移", async () => {
    const state: State = { version: 1, values: ["v1", "partial-v2"] };
    const { manager, journal } = fixture();
    journal.value = {
      runId: "interrupted",
      targetId: "config",
      state: "migrating",
      fromVersion: 0,
      targetVersion: 2,
      currentVersion: 1,
      plannedVersions: [1, 2],
      appliedVersions: [1],
      currentStep: 2,
      snapshotId: "snapshot-existing",
      snapshotSources: [{ id: "config", path: "/config" }],
      createdAt: "2026-09-15T00:00:00.000Z",
      updatedAt: "2026-09-15T00:00:01.000Z",
    };
    const first = migration(0);
    const second = migration(1, {
      rollback: (current) => {
        current.values = current.values.filter((value) => value !== "partial-v2");
      },
    });

    expect(await manager.recover({ target: target(state), migrations: [first, second] })).toBe(true);
    expect(state).toEqual({ version: 0, values: [] });
    expect(journal.value).toBeUndefined();
    expect(await manager.recover({ target: target(state), migrations: [first, second] })).toBe(false);
  });

  it("存在未恢复 journal 时拒绝启动另一轮升级", async () => {
    const state: State = { version: 0, values: [] };
    const { manager, journal } = fixture();
    journal.value = {
      runId: "pending",
      targetId: "config",
      state: "migrating",
      fromVersion: 0,
      targetVersion: 1,
      currentVersion: 0,
      plannedVersions: [1],
      appliedVersions: [],
      currentStep: 1,
      snapshotSources: [],
      createdAt: "2026-09-15T00:00:00.000Z",
      updatedAt: "2026-09-15T00:00:01.000Z",
    };

    await expect(
      manager.upgrade({
        target: target(state),
        targetVersion: 1,
        migrations: [migration(0)],
        snapshotSources: [],
      }),
    ).rejects.toThrow(/recover it before starting/);
  });
});
