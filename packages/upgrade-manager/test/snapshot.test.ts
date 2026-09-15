import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { FileSnapshotStore } from "../src/snapshot";

async function temporaryDirectory(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

describe("FileSnapshotStore", () => {
  it("生成包含哈希的升级前快照清单并完整恢复文件和目录", async () => {
    const root = await temporaryDirectory("upgrade-snapshot-");
    const config = path.join(root, "config.json");
    const data = path.join(root, "data");
    await fs.writeFile(config, '{"version":1}\n');
    await fs.mkdir(path.join(data, "nested"), { recursive: true });
    await fs.writeFile(path.join(data, "nested", "state.txt"), "before");
    const store = new FileSnapshotStore(path.join(root, "backups"), {
      createId: () => "snapshot-1",
      now: () => new Date("2026-09-15T00:00:00.000Z"),
    });

    const manifest = await store.create([
      { id: "config", path: config },
      { id: "database", path: data },
      { id: "optional", path: path.join(root, "missing"), required: false },
    ]);

    expect(manifest.id).toBe("snapshot-1");
    expect(manifest.entries.map((entry) => `${entry.sourceId}:${entry.relativePath}`)).toEqual([
      "config:",
      "database:",
      "database:nested",
      `database:${path.join("nested", "state.txt")}`,
    ]);
    const configEntry = manifest.entries.find((entry) => entry.sourceId === "config");
    expect(configEntry?.sha256).toBe(
      createHash("sha256").update('{"version":1}\n').digest("hex"),
    );

    await fs.writeFile(config, '{"version":2}\n');
    await fs.rm(data, { recursive: true });
    await store.restore(manifest.id, [
      { id: "config", path: config },
      { id: "database", path: data },
      { id: "optional", path: path.join(root, "missing"), required: false },
    ]);
    expect(await fs.readFile(config, "utf8")).toBe('{"version":1}\n');
    expect(await fs.readFile(path.join(data, "nested", "state.txt"), "utf8")).toBe("before");
  });

  it("只保留最近三个完整快照，且不删除无清单目录", async () => {
    const root = await temporaryDirectory("upgrade-retention-");
    const source = path.join(root, "config.json");
    const backupRoot = path.join(root, "backups");
    await fs.writeFile(source, "value");
    await fs.mkdir(path.join(backupRoot, "foreign"), { recursive: true });
    const ids = ["s1", "s2", "s3", "s4"];
    let idIndex = 0;
    let dateIndex = 1;
    const store = new FileSnapshotStore(backupRoot, {
      retention: 3,
      createId: () => ids[idIndex++],
      now: () => new Date(`2026-09-1${dateIndex++}T00:00:00.000Z`),
    });

    for (let count = 0; count < 4; count += 1) {
      await store.create([{ id: "config", path: source }]);
    }

    expect((await fs.readdir(backupRoot)).sort()).toEqual(["foreign", "s2", "s3", "s4"]);
  });

  it("恢复前校验快照内容，损坏时拒绝覆盖当前数据", async () => {
    const root = await temporaryDirectory("upgrade-integrity-");
    const source = path.join(root, "config.json");
    const store = new FileSnapshotStore(path.join(root, "backups"), {
      createId: () => "snapshot-1",
    });
    await fs.writeFile(source, "before");
    const manifest = await store.create([{ id: "config", path: source }]);
    await fs.writeFile(path.join(manifest.rootPath, "data", "config"), "corrupt");
    await fs.writeFile(source, "current");

    await expect(
      store.restore(manifest.id, [{ id: "config", path: source }]),
    ).rejects.toThrow(/integrity check failed/);
    expect(await fs.readFile(source, "utf8")).toBe("current");
  });

  it("恢复时以调用方期望源为边界，拒绝被篡改的清单路径", async () => {
    const root = await temporaryDirectory("upgrade-manifest-boundary-");
    const source = path.join(root, "config.json");
    const store = new FileSnapshotStore(path.join(root, "backups"), {
      createId: () => "snapshot-1",
    });
    await fs.writeFile(source, "before");
    const manifest = await store.create([{ id: "config", path: source }]);
    const manifestFile = path.join(manifest.rootPath, "manifest.json");
    const tampered = JSON.parse(await fs.readFile(manifestFile, "utf8")) as {
      entries: Array<{ sourcePath: string }>;
    };
    tampered.entries[0].sourcePath = path.join(root, "unrelated.json");
    await fs.writeFile(manifestFile, JSON.stringify(tampered));

    await expect(
      store.restore(manifest.id, [{ id: "config", path: source }]),
    ).rejects.toThrow(/source path mismatch/);
    expect(await fs.readFile(source, "utf8")).toBe("before");
  });

  it("拒绝重复、越界 id 和符号链接，避免快照目录逃逸", async () => {
    const root = await temporaryDirectory("upgrade-safe-id-");
    const source = path.join(root, "config.json");
    const link = path.join(root, "config-link.json");
    await fs.writeFile(source, "value");
    await fs.symlink(source, link);
    const store = new FileSnapshotStore(path.join(root, "backups"), {
      createId: () => "snapshot-1",
    });

    await expect(
      store.create([
        { id: "config", path: source },
        { id: "config", path: source },
      ]),
    ).rejects.toThrow(/Duplicate snapshot source id/);
    await expect(store.create([{ id: "../escape", path: source }])).rejects.toThrow(/Unsafe/);
    await expect(store.create([{ id: "link", path: link }])).rejects.toThrow(/Symbolic link/);
    await expect(store.restore("../escape", [])).rejects.toThrow(/Unsafe/);
  });
});
