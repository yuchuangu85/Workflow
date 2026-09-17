import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execFileSync } from "child_process";
import { describe, expect, it } from "vitest";
import { CaseDao, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import { createDataBackupHandlers } from "../src/data-backup-handlers";

function createWorkspace(prefix: string): { root: string; db: ReturnType<typeof openDatabase> } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const db = openDatabase(path.join(root, "storage.db"));
  return { root, db };
}

function upsertTicket(db: ReturnType<typeof openDatabase>, key: string, title: string): void {
  new TicketDao(db).upsert({
    key,
    title,
    type: "Bug",
    status: "Open",
    priority: "High",
    assignee: null,
    reporter: null,
    project: "MX",
    components: "[]",
    labels: "[]",
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: null,
    environment: null,
    url: null,
    created_at: "2026-08-26T00:00:00.000Z",
    updated_at: "2026-08-26T00:00:00.000Z",
  });
}

function recoveryRoots(workspaceRoot: string): string[] {
  const prefix = `.mx-data-backup-import-${path.basename(workspaceRoot)}-`;
  return fs
    .readdirSync(path.dirname(workspaceRoot), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => path.join(path.dirname(workspaceRoot), entry.name));
}

function runInterruptedImport(
  workspaceRoot: string,
  backupRoot: string,
  phase: "before-commit" | "after-commit",
): void {
  const repositoryRoot = fs.existsSync(path.join(process.cwd(), "packages", "app-main"))
    ? process.cwd()
    : path.resolve(process.cwd(), "../..");
  const script = `
    import { openDatabase } from "./packages/core-storage/src/index.ts";
    import { createDataBackupHandlers } from "./packages/app-main/src/data-backup-handlers.ts";
    void (async () => {
      const db = openDatabase(${JSON.stringify(path.join(workspaceRoot, "storage.db"))});
      const phase = ${JSON.stringify(phase)};
      const interruptedDb = {
        prepare: db.prepare.bind(db),
        exec(sql) {
          if (sql.trim().toUpperCase() === "COMMIT" && phase === "before-commit") process.exit(81);
          db.exec(sql);
          if (sql.trim().toUpperCase() === "COMMIT" && phase === "after-commit") process.exit(82);
        },
      };
      await createDataBackupHandlers({
        workspaceRoot: ${JSON.stringify(workspaceRoot)},
        backupsRoot: ${JSON.stringify(path.join(workspaceRoot, "backups"))},
        db: interruptedDb,
        selectImportDirectory: async () => ${JSON.stringify(backupRoot)},
      }).import();
      process.exit(90);
    })().catch((error) => {
      console.error(error);
      process.exit(99);
    });
  `;
  try {
    execFileSync(path.join(repositoryRoot, "node_modules", ".bin", "tsx"), ["-e", script], {
      cwd: repositoryRoot,
      stdio: "pipe",
    });
    throw new Error("interrupted import unexpectedly completed");
  } catch (error) {
    expect((error as { status?: number }).status).toBe(phase === "before-commit" ? 81 : 82);
  }
}

function runPartialRollbackInterruption(workspaceRoot: string, backupRoot: string): void {
  const repositoryRoot = fs.existsSync(path.join(process.cwd(), "packages", "app-main"))
    ? process.cwd()
    : path.resolve(process.cwd(), "../..");
  const script = `
    import { openDatabase } from "./packages/core-storage/src/index.ts";
    import { createDataBackupHandlers } from "./packages/app-main/src/data-backup-handlers.ts";
    void (async () => {
      const db = openDatabase(${JSON.stringify(path.join(workspaceRoot, "storage.db"))});
      let forceRollback = false;
      await createDataBackupHandlers({
        workspaceRoot: ${JSON.stringify(workspaceRoot)},
        backupsRoot: ${JSON.stringify(path.join(workspaceRoot, "backups"))},
        db,
        selectImportDirectory: async () => ${JSON.stringify(backupRoot)},
        onDurabilityBoundary(boundary) {
          if (boundary === "journal:published,published") forceRollback = true;
          else if (forceRollback && boundary.startsWith("rollback-restored:")) process.exit(83);
          if (forceRollback && boundary === "journal:published,published") {
            throw new Error("force rollback after complete publication");
          }
        },
      }).import();
      process.exit(90);
    })().catch((error) => {
      console.error(error);
      process.exit(99);
    });
  `;
  try {
    execFileSync(path.join(repositoryRoot, "node_modules", ".bin", "tsx"), ["-e", script], {
      cwd: repositoryRoot,
      stdio: "pipe",
    });
    throw new Error("partial rollback interruption unexpectedly completed");
  } catch (error) {
    expect((error as { status?: number }).status).toBe(83);
  }
}

describe("完整数据备份", () => {
  it("导入保留副作用许可，重复导入不得把本机 completed 降为 pending", async () => {
    const source = createWorkspace("effect-backup-source-");
    const target = createWorkspace("effect-backup-target-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "effect-backup-export-"));
    try {
      upsertTicket(source.db, "MX-EFFECT", "effect");
      const sourceTasks = new TaskDao(source.db);
      sourceTasks.upsert({
        id: "effect-task",
        ticket_key: "MX-EFFECT",
        phase: "COMMITTED",
        queue_state: "RUNNING",
        workspace: null,
        source_repos: "[]",
        branch: null,
        created_at: "now",
        updated_at: "now",
      });
      sourceTasks.claimEffect({
        task_id: "effect-task",
        attempt: 0,
        kind: "commit",
        operation_key: "effect-task:0:commit",
        request_json: "{}",
        checkpoint_json: "{}",
      });
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: exportParent,
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      const importer = createDataBackupHandlers({
        workspaceRoot: target.root,
        backupsRoot: path.join(target.root, "backups"),
        db: target.db,
        selectImportDirectory: async () => exported.path,
      });
      await importer.import();
      const targetTasks = new TaskDao(target.db);
      expect(targetTasks.effect("effect-task", "commit")?.status).toBe("pending");
      targetTasks.completeEffect("effect-task", "commit", JSON.stringify("sha"));
      await importer.import();
      expect(targetTasks.effect("effect-task", "commit")).toMatchObject({
        status: "completed",
        result_json: JSON.stringify("sha"),
      });
      expect(
        targetTasks.claimEffect({
          task_id: "effect-task",
          attempt: 0,
          kind: "commit",
          operation_key: "effect-task:0:commit",
          request_json: "{}",
          checkpoint_json: "{}",
        }),
      ).toBe(false);
    } finally {
      source.db.close();
      target.db.close();
      for (const root of [source.root, target.root, exportParent])
        fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("导出受校验的应用数据，并默认合并导入且保留本机额外数据", async () => {
    const source = createWorkspace("mx-data-backup-source-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-export-"));
    upsertTicket(source.db, "MX-IMPORT", "来自备份");
    upsertTicket(source.db, "MX-SHARED", "备份更新");
    new CaseDao(source.db).seed([
      {
        id: "builtin-backup-case",
        summary: "备份案例",
        rootCause: "历史原因",
        solution: "恢复方案",
        outcome: "verified",
        tags: ["backup"],
        createdAt: "2026-09-15T00:00:00.000Z",
        evidenceSignature: "backup:case",
        category: "data",
        quality: 3,
      },
    ]);
    fs.writeFileSync(
      path.join(source.root, "config.json"),
      JSON.stringify({
        version: 1,
        jira: { instanceUrl: "https://backup.example" },
        repositories: [{ id: "backup", kind: "local", path: "/src/backup" }],
      }),
    );
    fs.writeFileSync(
      path.join(source.root, "mcp-servers.json"),
      JSON.stringify({
        version: 1,
        servers: [{ id: "backup-server", enabled: true, transport: "http", url: "https://mcp" }],
        headers: { Authorization: "Bearer source-secret" },
      }),
    );
    fs.mkdirSync(path.join(source.root, "skills"), { recursive: true });
    fs.writeFileSync(path.join(source.root, "skills", "backup.json"), '{"id":"backup"}');
    fs.mkdirSync(path.join(source.root, "vault"), { recursive: true });
    fs.writeFileSync(path.join(source.root, "vault", "vault.key"), "must-not-export");

    const sourceHandlers = createDataBackupHandlers({
      workspaceRoot: source.root,
      backupsRoot: path.join(source.root, "backups"),
      db: source.db,
      selectExportDirectory: async () => exportParent,
    });
    const exported = await sourceHandlers.export();
    expect(exported.canceled).toBe(false);
    expect(fs.existsSync(path.join(exported.path, "manifest.json"))).toBe(true);
    expect(fs.existsSync(path.join(exported.path, "vault", "vault.key"))).toBe(false);
    expect(fs.readFileSync(path.join(exported.path, "mcp-servers.json"), "utf8")).not.toContain(
      "source-secret",
    );

    const target = createWorkspace("mx-data-backup-target-");
    upsertTicket(target.db, "MX-LOCAL", "本机保留");
    upsertTicket(target.db, "MX-SHARED", "本机旧值");
    fs.writeFileSync(
      path.join(target.root, "config.json"),
      JSON.stringify({
        version: 1,
        jira: { instanceUrl: "https://local.example" },
        repositories: [{ id: "local", kind: "local", path: "/src/local" }],
      }),
    );
    fs.mkdirSync(path.join(target.root, "skills"), { recursive: true });
    fs.writeFileSync(path.join(target.root, "skills", "local.json"), '{"id":"local"}');
    let imported = 0;
    const targetHandlers = createDataBackupHandlers({
      workspaceRoot: target.root,
      backupsRoot: path.join(target.root, "backups"),
      db: target.db,
      selectImportDirectory: async () => exported.path,
      onImported: () => {
        imported += 1;
      },
    });

    await expect(targetHandlers.import()).resolves.toMatchObject({
      canceled: false,
      mode: "merge",
      restartRequired: true,
    });
    expect(imported).toBe(1);
    const tickets = new TicketDao(target.db);
    expect(tickets.get("MX-LOCAL")?.title).toBe("本机保留");
    expect(tickets.get("MX-IMPORT")?.title).toBe("来自备份");
    expect(tickets.get("MX-SHARED")?.title).toBe("备份更新");
    expect(new CaseDao(target.db).get("builtin-backup-case")).toMatchObject({
      summary: "备份案例",
      source: "builtin",
    });
    const config = JSON.parse(fs.readFileSync(path.join(target.root, "config.json"), "utf8"));
    expect(config.repositories.map((item: { id: string }) => item.id).sort()).toEqual([
      "backup",
      "local",
    ]);
    expect(fs.existsSync(path.join(target.root, "skills", "backup.json"))).toBe(true);
    expect(fs.existsSync(path.join(target.root, "skills", "local.json"))).toBe(true);
  });

  it("导入前校验 manifest 文件哈希，拒绝被篡改的备份", async () => {
    const source = createWorkspace("mx-data-backup-corrupt-source-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-corrupt-export-"));
    const exported = await createDataBackupHandlers({
      workspaceRoot: source.root,
      backupsRoot: path.join(source.root, "backups"),
      db: source.db,
      selectExportDirectory: async () => exportParent,
    }).export();
    fs.appendFileSync(path.join(exported.path, "storage.db"), "tampered");
    const target = createWorkspace("mx-data-backup-corrupt-target-");
    const handlers = createDataBackupHandlers({
      workspaceRoot: target.root,
      backupsRoot: path.join(target.root, "backups"),
      db: target.db,
      selectImportDirectory: async () => exported.path,
    });

    await expect(handlers.import()).rejects.toThrow("备份文件校验失败");
  });

  it("JSON 清理失败时显式排除，绝不回退复制含密钥原文", async () => {
    const source = createWorkspace("mx-data-backup-malformed-json-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-malformed-export-"));
    try {
      fs.mkdirSync(path.join(source.root, "skills"), { recursive: true });
      fs.writeFileSync(
        path.join(source.root, "skills", "broken.json"),
        '{"apiKey":"raw-secret-value","broken":',
      );
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();

      expect(fs.existsSync(path.join(exported.path, "skills", "broken.json"))).toBe(false);
      expect(exported.excluded).toContainEqual(expect.stringContaining("skills/broken.json"));
      expect(exported.excluded).toContainEqual(expect.stringContaining("已拒绝原样导出"));
      const allExportedText = fs
        .readdirSync(exported.path, { recursive: true, encoding: "utf8" })
        .filter((entry) => fs.statSync(path.join(exported.path, entry)).isFile())
        .map((entry) => fs.readFileSync(path.join(exported.path, entry), "utf8"))
        .join("\n");
      expect(allExportedText).not.toContain("raw-secret-value");
    } finally {
      source.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });

  it("递归清理 included 目录中的 JSON 凭证，同时保留合法 skill 代码和报告", async () => {
    const source = createWorkspace("mx-data-backup-included-json-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-included-export-"));
    try {
      fs.mkdirSync(path.join(source.root, "skills", "demo"), { recursive: true });
      fs.mkdirSync(path.join(source.root, "reports"), { recursive: true });
      fs.writeFileSync(
        path.join(source.root, "skills", "demo", "settings.json"),
        JSON.stringify({ id: "demo", nested: { token: "secret-token-value", keep: true } }),
      );
      fs.writeFileSync(
        path.join(source.root, "skills", "demo", "index.ts"),
        "export const value = 1;\n",
      );
      fs.writeFileSync(
        path.join(source.root, "reports", "summary.md"),
        "# Safe report\nNo credentials.\n",
      );

      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();

      const settings = JSON.parse(
        fs.readFileSync(path.join(exported.path, "skills", "demo", "settings.json"), "utf8"),
      );
      expect(settings).toEqual({ id: "demo", nested: { keep: true } });
      expect(
        fs.readFileSync(path.join(exported.path, "skills", "demo", "index.ts"), "utf8"),
      ).toContain("export const value");
      expect(fs.readFileSync(path.join(exported.path, "reports", "summary.md"), "utf8")).toContain(
        "Safe report",
      );
    } finally {
      source.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });

  it("非 JSON 凭证文本、二进制和过大文件均显式排除", async () => {
    const source = createWorkspace("mx-data-backup-unsafe-files-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-unsafe-export-"));
    try {
      fs.mkdirSync(path.join(source.root, "agents"), { recursive: true });
      fs.writeFileSync(
        path.join(source.root, "agents", "credential.env"),
        "API_KEY=super-secret-value\n",
      );
      fs.writeFileSync(path.join(source.root, "agents", "binary.dat"), Buffer.from([0, 1, 2, 3]));
      fs.writeFileSync(path.join(source.root, "agents", "large.txt"), "a".repeat(1024 * 1024 + 1));

      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();

      for (const name of ["credential.env", "binary.dat", "large.txt"]) {
        expect(fs.existsSync(path.join(exported.path, "agents", name))).toBe(false);
        expect(exported.excluded).toContainEqual(expect.stringContaining(`agents/${name}`));
      }
    } finally {
      source.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });

  it("导出拒绝 source tree 中的嵌套符号链接和特殊文件", async () => {
    const source = createWorkspace("mx-data-backup-export-links-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-link-export-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-outside-"));
    try {
      fs.mkdirSync(path.join(source.root, "skills"), { recursive: true });
      fs.writeFileSync(path.join(outside, "secret.txt"), "outside-secret");
      fs.symlinkSync(
        path.join(outside, "secret.txt"),
        path.join(source.root, "skills", "escape.txt"),
      );
      const handlers = createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      });
      await expect(handlers.export()).rejects.toThrow("拒绝备份符号链接");
      fs.unlinkSync(path.join(source.root, "skills", "escape.txt"));
      execFileSync("mkfifo", [path.join(source.root, "skills", "pipe")]);
      await expect(handlers.export()).rejects.toThrow("拒绝备份特殊文件");
    } finally {
      source.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("导出拒绝符号链接工作区根和导出父目录", async () => {
    const source = createWorkspace("mx-data-backup-root-link-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-parent-real-"));
    const links = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-root-links-"));
    const workspaceLink = path.join(links, "workspace");
    const parentLink = path.join(links, "exports");
    fs.symlinkSync(source.root, workspaceLink);
    fs.symlinkSync(exportParent, parentLink);
    try {
      await expect(
        createDataBackupHandlers({
          workspaceRoot: workspaceLink,
          backupsRoot: exportParent,
          db: source.db,
          selectExportDirectory: async () => exportParent,
        }).export(),
      ).rejects.toThrow("工作区根目录");
      await expect(
        createDataBackupHandlers({
          workspaceRoot: source.root,
          backupsRoot: parentLink,
          db: source.db,
          selectExportDirectory: async () => parentLink,
        }).export(),
      ).rejects.toThrow("备份导出目录");
    } finally {
      source.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
      fs.rmSync(links, { recursive: true, force: true });
    }
  });

  it("导入拒绝符号链接备份根和备份树中的嵌套符号链接", async () => {
    const source = createWorkspace("mx-data-backup-import-link-source-");
    const target = createWorkspace("mx-data-backup-import-link-target-");
    const exportParent = fs.mkdtempSync(
      path.join(os.tmpdir(), "mx-data-backup-import-link-export-"),
    );
    const links = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-import-links-"));
    try {
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      const rootLink = path.join(links, "backup");
      fs.symlinkSync(exported.path, rootLink);
      await expect(
        createDataBackupHandlers({
          workspaceRoot: target.root,
          backupsRoot: path.join(target.root, "backups"),
          db: target.db,
          selectImportDirectory: async () => rootLink,
        }).import(),
      ).rejects.toThrow("备份导入目录");

      const workspaceLink = path.join(links, "workspace");
      fs.symlinkSync(target.root, workspaceLink);
      await expect(
        createDataBackupHandlers({
          workspaceRoot: workspaceLink,
          backupsRoot: path.join(target.root, "backups"),
          db: target.db,
          selectImportDirectory: async () => exported.path,
        }).import(),
      ).rejects.toThrow("工作区根目录");

      fs.symlinkSync(path.join(source.root, "storage.db"), path.join(exported.path, "nested-link"));
      await expect(
        createDataBackupHandlers({
          workspaceRoot: target.root,
          backupsRoot: path.join(target.root, "backups"),
          db: target.db,
          selectImportDirectory: async () => exported.path,
        }).import(),
      ).rejects.toThrow("备份目录包含符号链接");
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
      fs.rmSync(links, { recursive: true, force: true });
    }
  });

  it("导入在数据库合并前拒绝目标父目录符号链接逃逸", async () => {
    const source = createWorkspace("mx-data-backup-destination-source-");
    const target = createWorkspace("mx-data-backup-destination-target-");
    const exportParent = fs.mkdtempSync(
      path.join(os.tmpdir(), "mx-data-backup-destination-export-"),
    );
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-destination-outside-"));
    try {
      upsertTicket(source.db, "MX-NOT-IMPORTED", "must not import");
      fs.mkdirSync(path.join(source.root, "skills"), { recursive: true });
      fs.writeFileSync(path.join(source.root, "skills", "safe.txt"), "safe skill\n");
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      fs.symlinkSync(outside, path.join(target.root, "skills"));
      const handlers = createDataBackupHandlers({
        workspaceRoot: target.root,
        backupsRoot: path.join(target.root, "backups"),
        db: target.db,
        selectImportDirectory: async () => exported.path,
      });

      await expect(handlers.import()).rejects.toThrow("目标父路径不安全");
      expect(new TicketDao(target.db).get("MX-NOT-IMPORTED")).toBeUndefined();
      expect(fs.existsSync(path.join(outside, "safe.txt"))).toBe(false);
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("导入 manifest 只允许 storage.db、精确根文件和精确根目录后代，并拒绝大小写与规范化冲突", async () => {
    const source = createWorkspace("mx-data-backup-allowlist-source-");
    const target = createWorkspace("mx-data-backup-allowlist-target-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-allowlist-export-"));
    try {
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      const manifestFile = path.join(exported.path, "manifest.json");
      const original = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as {
        files: Array<Record<string, unknown>>;
      };
      const attacks = [
        [{ path: "vault/secret.txt", sha256: "0", size: 0 }],
        [{ path: "backups/recursive.txt", sha256: "0", size: 0 }],
        [{ path: ".mx-data-backup-import-journal.json", sha256: "0", size: 0 }],
        [
          { path: "skills/Demo.txt", sha256: "0", size: 0 },
          { path: "skills/demo.txt", sha256: "0", size: 0 },
        ],
        [
          { path: "skills/é.txt", sha256: "0", size: 0 },
          { path: "skills/e\u0301.txt", sha256: "0", size: 0 },
        ],
        [
          { path: "skills/duplicate.txt", sha256: "0", size: 0 },
          { path: "skills/duplicate.txt", sha256: "0", size: 0 },
        ],
      ];
      for (const attack of attacks) {
        fs.writeFileSync(
          manifestFile,
          JSON.stringify({ ...original, files: [...original.files, ...attack] }, null, 2),
        );
        await expect(
          createDataBackupHandlers({
            workspaceRoot: target.root,
            backupsRoot: path.join(target.root, "backups"),
            db: target.db,
            selectImportDirectory: async () => exported.path,
          }).import(),
        ).rejects.toThrow(/允许的导入路径|冲突|重复目标/);
      }
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });

  it("本机根 JSON 损坏时失败且不以空对象静默覆盖", async () => {
    const source = createWorkspace("mx-data-backup-local-json-source-");
    const target = createWorkspace("mx-data-backup-local-json-target-");
    const exportParent = fs.mkdtempSync(
      path.join(os.tmpdir(), "mx-data-backup-local-json-export-"),
    );
    try {
      fs.writeFileSync(path.join(source.root, "mcp-servers.json"), '{"version":1,"servers":[]}');
      upsertTicket(source.db, "MX-JSON-NOT-IMPORTED", "not imported");
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      fs.writeFileSync(path.join(target.root, "mcp-servers.json"), '{"broken":');

      await expect(
        createDataBackupHandlers({
          workspaceRoot: target.root,
          backupsRoot: path.join(target.root, "backups"),
          db: target.db,
          selectImportDirectory: async () => exported.path,
        }).import(),
      ).rejects.toThrow("本机 mcp-servers.json JSON 文件无效");
      expect(fs.readFileSync(path.join(target.root, "mcp-servers.json"), "utf8")).toBe(
        '{"broken":',
      );
      expect(new TicketDao(target.db).get("MX-JSON-NOT-IMPORTED")).toBeUndefined();
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });

  it("skills、agents、reports 文件冲突保留本机文件并返回 skipped 结果", async () => {
    const source = createWorkspace("mx-data-backup-preserve-source-");
    const target = createWorkspace("mx-data-backup-preserve-target-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-preserve-export-"));
    try {
      for (const directory of ["skills", "agents", "reports"]) {
        fs.mkdirSync(path.join(source.root, directory), { recursive: true });
        fs.mkdirSync(path.join(target.root, directory), { recursive: true });
        fs.writeFileSync(path.join(source.root, directory, "shared.txt"), "from backup\n");
        fs.writeFileSync(path.join(target.root, directory, "shared.txt"), "local preserved\n");
      }
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      const result = await createDataBackupHandlers({
        workspaceRoot: target.root,
        backupsRoot: path.join(target.root, "backups"),
        db: target.db,
        selectImportDirectory: async () => exported.path,
      }).import();

      expect(result.preservedFiles).toEqual([
        "agents/shared.txt",
        "reports/shared.txt",
        "skills/shared.txt",
      ]);
      expect(result.skippedFiles).toEqual(result.preservedFiles);
      for (const directory of ["skills", "agents", "reports"]) {
        expect(fs.readFileSync(path.join(target.root, directory, "shared.txt"), "utf8")).toBe(
          "local preserved\n",
        );
      }
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });

  it("数据库合并后的文件发布失败会同时回滚数据库和已发布文件", async () => {
    const source = createWorkspace("mx-data-backup-fs-rollback-source-");
    const target = createWorkspace("mx-data-backup-fs-rollback-target-");
    const exportParent = fs.mkdtempSync(
      path.join(os.tmpdir(), "mx-data-backup-fs-rollback-export-"),
    );
    try {
      upsertTicket(source.db, "MX-FS-ROLLBACK", "must rollback");
      fs.writeFileSync(
        path.join(source.root, "mcp-servers.json"),
        '{"version":1,"servers":[{"id":"backup"}]}',
      );
      fs.mkdirSync(path.join(source.root, "skills"), { recursive: true });
      fs.writeFileSync(path.join(source.root, "skills", "new.txt"), "new skill\n");
      fs.writeFileSync(
        path.join(target.root, "mcp-servers.json"),
        '{"version":1,"servers":[{"id":"local"}]}',
      );
      const localFile = path.join(target.root, "mcp-servers.json");
      fs.chmodSync(localFile, 0o640);
      const localJson = fs.readFileSync(localFile, "utf8");
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      target.db.function("remove_staged_backup_file", () => {
        const stagingRoot = fs
          .readdirSync(path.dirname(target.root))
          .map((entry) => path.join(path.dirname(target.root), entry))
          .find((entry) =>
            path
              .basename(entry)
              .startsWith(`.mx-data-backup-import-${path.basename(target.root)}-`),
          );
        if (!stagingRoot) throw new Error("staging root not found");
        fs.rmSync(path.join(stagingRoot, "files", "skills", "new.txt"));
        return 1;
      });
      target.db.exec(`CREATE TRIGGER remove_staged_backup_file_after_insert
        AFTER INSERT ON ticket WHEN NEW.key = 'MX-FS-ROLLBACK'
        BEGIN SELECT remove_staged_backup_file(); END`);
      await expect(
        createDataBackupHandlers({
          workspaceRoot: target.root,
          backupsRoot: path.join(target.root, "backups"),
          db: target.db,
          selectImportDirectory: async () => exported.path,
        }).import(),
      ).rejects.toThrow();
      expect(new TicketDao(target.db).get("MX-FS-ROLLBACK")).toBeUndefined();
      expect(fs.readFileSync(localFile, "utf8")).toBe(localJson);
      expect(fs.statSync(localFile).mode & 0o777).toBe(0o640);
      expect(fs.existsSync(path.join(target.root, "skills", "new.txt"))).toBe(false);
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });

  it("数据库 COMMIT 失败会恢复已经原子发布的文件", async () => {
    const source = createWorkspace("mx-data-backup-commit-rollback-source-");
    const target = createWorkspace("mx-data-backup-commit-rollback-target-");
    const exportParent = fs.mkdtempSync(
      path.join(os.tmpdir(), "mx-data-backup-commit-rollback-export-"),
    );
    try {
      upsertTicket(source.db, "MX-COMMIT-ROLLBACK", "must rollback");
      fs.writeFileSync(
        path.join(source.root, "mcp-servers.json"),
        '{"version":1,"servers":[{"id":"backup"}]}',
      );
      fs.writeFileSync(
        path.join(target.root, "mcp-servers.json"),
        '{"version":1,"servers":[{"id":"local"}]}',
      );
      const localFile = path.join(target.root, "mcp-servers.json");
      fs.chmodSync(localFile, 0o604);
      const localJson = fs.readFileSync(localFile, "utf8");
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      const failingDb = {
        prepare: target.db.prepare.bind(target.db),
        exec(sql: string): void {
          if (sql.trim().toUpperCase() === "COMMIT") throw new Error("injected commit failure");
          target.db.exec(sql);
        },
      } as unknown as typeof target.db;

      await expect(
        createDataBackupHandlers({
          workspaceRoot: target.root,
          backupsRoot: path.join(target.root, "backups"),
          db: failingDb,
          selectImportDirectory: async () => exported.path,
        }).import(),
      ).rejects.toThrow("injected commit failure");
      expect(new TicketDao(target.db).get("MX-COMMIT-ROLLBACK")).toBeUndefined();
      expect(fs.readFileSync(localFile, "utf8")).toBe(localJson);
      expect(fs.statSync(localFile).mode & 0o777).toBe(0o604);
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });

  it("文件已发布但数据库未提交时，下次导入按恢复标记回滚且仅在重试时合并一次", async () => {
    const source = createWorkspace("mx-data-backup-restart-rollback-source-");
    const target = createWorkspace("mx-data-backup-restart-rollback-target-");
    const exportParent = fs.mkdtempSync(
      path.join(os.tmpdir(), "mx-data-backup-restart-rollback-export-"),
    );
    try {
      upsertTicket(source.db, "MX-RESTART-ROLLBACK", "restart rollback");
      fs.writeFileSync(
        path.join(source.root, "mcp-servers.json"),
        '{"version":1,"servers":[{"id":"backup"}]}',
      );
      const localFile = path.join(target.root, "mcp-servers.json");
      const localBytes = Buffer.from('{"version":1,"servers":[{"id":"local"}]}');
      fs.writeFileSync(localFile, localBytes);
      fs.chmodSync(localFile, 0o640);
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();

      target.db.close();
      runInterruptedImport(target.root, exported.path, "before-commit");
      expect(recoveryRoots(target.root)).toHaveLength(1);
      expect(fs.readFileSync(localFile).equals(localBytes)).toBe(false);

      target.db = openDatabase(path.join(target.root, "storage.db"));
      expect(new TicketDao(target.db).get("MX-RESTART-ROLLBACK")).toBeUndefined();
      let importedCallbacks = 0;
      const recovered = await createDataBackupHandlers({
        workspaceRoot: target.root,
        backupsRoot: path.join(target.root, "backups"),
        db: target.db,
        selectImportDirectory: async () => null,
        onImported: () => {
          importedCallbacks += 1;
        },
      }).import();
      expect(recovered.canceled).toBe(true);
      expect(importedCallbacks).toBe(0);
      expect(recoveryRoots(target.root)).toEqual([]);
      expect(fs.readFileSync(localFile).equals(localBytes)).toBe(true);
      expect(fs.statSync(localFile).mode & 0o777).toBe(0o640);
      expect(new TicketDao(target.db).get("MX-RESTART-ROLLBACK")).toBeUndefined();

      await createDataBackupHandlers({
        workspaceRoot: target.root,
        backupsRoot: path.join(target.root, "backups"),
        db: target.db,
        selectImportDirectory: async () => exported.path,
        onImported: () => {
          importedCallbacks += 1;
        },
      }).import();
      expect(importedCallbacks).toBe(1);
      expect(new TicketDao(target.db).get("MX-RESTART-ROLLBACK")?.title).toBe("restart rollback");
      expect(
        target.db
          .prepare("SELECT COUNT(*) AS count FROM ticket WHERE key = ?")
          .get("MX-RESTART-ROLLBACK"),
      ).toMatchObject({ count: 1 });
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
      for (const root of recoveryRoots(target.root))
        fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("数据库已提交但恢复标记仍存在时，下次导入完成清理且不重复合并", async () => {
    const source = createWorkspace("mx-data-backup-restart-complete-source-");
    const target = createWorkspace("mx-data-backup-restart-complete-target-");
    const exportParent = fs.mkdtempSync(
      path.join(os.tmpdir(), "mx-data-backup-restart-complete-export-"),
    );
    try {
      upsertTicket(source.db, "MX-RESTART-COMPLETE", "restart complete");
      fs.writeFileSync(
        path.join(source.root, "mcp-servers.json"),
        '{"version":1,"servers":[{"id":"backup"}]}',
      );
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();

      target.db.close();
      runInterruptedImport(target.root, exported.path, "after-commit");
      expect(recoveryRoots(target.root)).toHaveLength(1);

      target.db = openDatabase(path.join(target.root, "storage.db"));
      expect(new TicketDao(target.db).get("MX-RESTART-COMPLETE")?.title).toBe("restart complete");
      const countTickets = () =>
        target.db
          .prepare("SELECT COUNT(*) AS count FROM ticket WHERE key = ?")
          .get("MX-RESTART-COMPLETE") as { count: number };
      expect(countTickets().count).toBe(1);
      let importedCallbacks = 0;
      const recovered = await createDataBackupHandlers({
        workspaceRoot: target.root,
        backupsRoot: path.join(target.root, "backups"),
        db: target.db,
        selectImportDirectory: async () => null,
        onImported: () => {
          importedCallbacks += 1;
        },
      }).import();

      expect(recovered.canceled).toBe(true);
      expect(importedCallbacks).toBe(0);
      expect(recoveryRoots(target.root)).toEqual([]);
      expect(countTickets().count).toBe(1);
      expect(
        target.db.prepare("SELECT COUNT(*) AS count FROM mx_backup_import_commit").get(),
      ).toMatchObject({ count: 0 });
      expect(fs.readFileSync(path.join(target.root, "mcp-servers.json"), "utf8")).toContain(
        '"id": "backup"',
      );
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
      for (const root of recoveryRoots(target.root))
        fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("恢复日志已清理但提交标记仍残留时会在下一次启动持久清理", async () => {
    const target = createWorkspace("mx-data-backup-stale-marker-target-");
    try {
      target.db.exec(`CREATE TABLE mx_backup_import_commit (
        tx_id TEXT PRIMARY KEY,
        committed_at TEXT NOT NULL
      )`);
      target.db
        .prepare("INSERT INTO mx_backup_import_commit (tx_id, committed_at) VALUES (?, ?)")
        .run("stale-marker", "2026-09-17T00:00:00.000Z");
      const boundaries: string[] = [];

      const result = await createDataBackupHandlers({
        workspaceRoot: target.root,
        backupsRoot: path.join(target.root, "backups"),
        db: target.db,
        selectImportDirectory: async () => null,
        onDurabilityBoundary: (boundary) => boundaries.push(boundary),
      }).import();

      expect(result.canceled).toBe(true);
      expect(
        target.db.prepare("SELECT COUNT(*) AS count FROM mx_backup_import_commit").get(),
      ).toMatchObject({ count: 0 });
      expect(boundaries).toContain("stale-commit-markers-cleaned");
    } finally {
      target.db.close();
      fs.rmSync(target.root, { recursive: true, force: true });
    }
  });

  it("数据库合并期间发生目标目录身份替换时在发布前失败并回滚数据库", async () => {
    const source = createWorkspace("mx-data-backup-identity-source-");
    const target = createWorkspace("mx-data-backup-identity-target-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-identity-export-"));
    try {
      upsertTicket(source.db, "MX-IDENTITY-SWAP", "must rollback");
      fs.mkdirSync(path.join(source.root, "skills"), { recursive: true });
      fs.writeFileSync(path.join(source.root, "skills", "new.txt"), "new skill\n");
      fs.mkdirSync(path.join(target.root, "skills"), { recursive: true });
      fs.writeFileSync(path.join(target.root, "skills", "local.txt"), "local\n");
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      target.db.function("swap_backup_target", () => {
        fs.renameSync(path.join(target.root, "skills"), path.join(target.root, "skills-original"));
        fs.mkdirSync(path.join(target.root, "skills"));
        return 1;
      });
      target.db.exec(`CREATE TRIGGER swap_backup_target_after_insert
        AFTER INSERT ON ticket WHEN NEW.key = 'MX-IDENTITY-SWAP'
        BEGIN SELECT swap_backup_target(); END`);

      await expect(
        createDataBackupHandlers({
          workspaceRoot: target.root,
          backupsRoot: path.join(target.root, "backups"),
          db: target.db,
          selectImportDirectory: async () => exported.path,
        }).import(),
      ).rejects.toThrow("目标路径身份已变化");
      expect(new TicketDao(target.db).get("MX-IDENTITY-SWAP")).toBeUndefined();
      expect(fs.existsSync(path.join(target.root, "skills", "new.txt"))).toBe(false);
      expect(fs.readFileSync(path.join(target.root, "skills-original", "local.txt"), "utf8")).toBe(
        "local\n",
      );
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });

  it("部分回滚进程中断后会从持久化 restored 状态继续且保留不可变回滚副本", async () => {
    const source = createWorkspace("mx-data-backup-partial-rollback-source-");
    const target = createWorkspace("mx-data-backup-partial-rollback-target-");
    const exportParent = fs.mkdtempSync(
      path.join(os.tmpdir(), "mx-data-backup-partial-rollback-export-"),
    );
    try {
      upsertTicket(source.db, "MX-PARTIAL-ROLLBACK", "must rollback");
      fs.writeFileSync(
        path.join(source.root, "mcp-servers.json"),
        '{"version":1,"servers":[{"id":"backup"}]}',
      );
      fs.writeFileSync(path.join(source.root, "skills-state.json"), '{"backup":true}');
      fs.writeFileSync(
        path.join(target.root, "mcp-servers.json"),
        '{"version":1,"servers":[{"id":"local"}]}',
      );
      fs.writeFileSync(path.join(target.root, "skills-state.json"), '{"local":true}');
      const localMcp = fs.readFileSync(path.join(target.root, "mcp-servers.json"));
      const localSkills = fs.readFileSync(path.join(target.root, "skills-state.json"));
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();

      target.db.close();
      runPartialRollbackInterruption(target.root, exported.path);
      const [recoveryRoot] = recoveryRoots(target.root);
      expect(recoveryRoot).toBeDefined();
      const interruptedJournal = JSON.parse(
        fs.readFileSync(path.join(recoveryRoot, "journal.json"), "utf8"),
      ) as { entries: Array<{ state: string; backupPath: string | null }> };
      expect(interruptedJournal.entries.map((entry) => entry.state).sort()).toEqual([
        "published",
        "restored",
      ]);
      for (const entry of interruptedJournal.entries) {
        expect(entry.backupPath).not.toBeNull();
        expect(fs.existsSync(path.join(recoveryRoot, entry.backupPath!))).toBe(true);
      }

      target.db = openDatabase(path.join(target.root, "storage.db"));
      await createDataBackupHandlers({
        workspaceRoot: target.root,
        backupsRoot: path.join(target.root, "backups"),
        db: target.db,
        selectImportDirectory: async () => null,
      }).import();

      expect(recoveryRoots(target.root)).toEqual([]);
      expect(fs.readFileSync(path.join(target.root, "mcp-servers.json")).equals(localMcp)).toBe(
        true,
      );
      expect(fs.readFileSync(path.join(target.root, "skills-state.json")).equals(localSkills)).toBe(
        true,
      );
      expect(new TicketDao(target.db).get("MX-PARTIAL-ROLLBACK")).toBeUndefined();
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
      for (const root of recoveryRoots(target.root))
        fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("源备份在私有暂存完成后被替换也只从暂存快照导入，包括 storage.db", async () => {
    const source = createWorkspace("mx-data-backup-source-snapshot-source-");
    const replacement = createWorkspace("mx-data-backup-source-snapshot-replacement-");
    const target = createWorkspace("mx-data-backup-source-snapshot-target-");
    const exportParent = fs.mkdtempSync(
      path.join(os.tmpdir(), "mx-data-backup-source-snapshot-export-"),
    );
    try {
      upsertTicket(source.db, "MX-SNAPSHOT", "selected source");
      upsertTicket(replacement.db, "MX-REPLACED", "replacement source");
      fs.writeFileSync(
        path.join(source.root, "mcp-servers.json"),
        '{"version":1,"servers":[{"id":"selected"}]}',
      );
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      replacement.db.close();
      let replaced = false;
      await createDataBackupHandlers({
        workspaceRoot: target.root,
        backupsRoot: path.join(target.root, "backups"),
        db: target.db,
        selectImportDirectory: async () => exported.path,
        onDurabilityBoundary(boundary) {
          if (boundary !== "source-staged:storage.db" || replaced) return;
          replaced = true;
          fs.writeFileSync(
            path.join(exported.path, "mcp-servers.json"),
            '{"version":1,"servers":[{"id":"replaced"}]}',
          );
          fs.copyFileSync(
            path.join(replacement.root, "storage.db"),
            path.join(exported.path, "storage.db"),
          );
        },
      }).import();

      expect(replaced).toBe(true);
      expect(new TicketDao(target.db).get("MX-SNAPSHOT")?.title).toBe("selected source");
      expect(new TicketDao(target.db).get("MX-REPLACED")).toBeUndefined();
      expect(fs.readFileSync(path.join(target.root, "mcp-servers.json"), "utf8")).toContain(
        '"id": "selected"',
      );
      expect(fs.readFileSync(path.join(target.root, "mcp-servers.json"), "utf8")).not.toContain(
        "replaced",
      );
    } finally {
      source.db.close();
      if (replacement.db.isOpen) replacement.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(replacement.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });

  it("持久化屏障按暂存、日志、回滚副本、发布、提交标记和清理顺序执行", async () => {
    const source = createWorkspace("mx-data-backup-durability-source-");
    const target = createWorkspace("mx-data-backup-durability-target-");
    const exportParent = fs.mkdtempSync(
      path.join(os.tmpdir(), "mx-data-backup-durability-export-"),
    );
    try {
      fs.writeFileSync(
        path.join(source.root, "mcp-servers.json"),
        '{"version":1,"servers":[{"id":"backup"}]}',
      );
      fs.writeFileSync(
        path.join(target.root, "mcp-servers.json"),
        '{"version":1,"servers":[{"id":"local"}]}',
      );
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      const boundaries: string[] = [];
      await createDataBackupHandlers({
        workspaceRoot: target.root,
        backupsRoot: path.join(target.root, "backups"),
        db: target.db,
        selectImportDirectory: async () => exported.path,
        onDurabilityBoundary: (boundary) => boundaries.push(boundary),
      }).import();

      const index = (boundary: string) => boundaries.indexOf(boundary);
      expect(index("source-staged:mcp-servers.json")).toBeGreaterThanOrEqual(0);
      expect(index("source-staged:storage.db")).toBeGreaterThan(
        index("source-staged:mcp-servers.json"),
      );
      expect(index("publication-staged:mcp-servers.json")).toBeGreaterThan(
        index("source-staged:storage.db"),
      );
      expect(index("rollback-copy:mcp-servers.json")).toBeGreaterThan(index("journal:pending"));
      expect(index("published-file:mcp-servers.json")).toBeGreaterThan(index("journal:publishing"));
      expect(index("database-commit-marker")).toBeGreaterThan(index("journal:published"));
      expect(index("journal-cleaned")).toBeGreaterThan(index("database-commit-marker"));
      expect(index("commit-marker-cleaned")).toBeGreaterThan(index("journal-cleaned"));
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });

  it("严格拒绝 malformed、额外或非 storage.db 的敏感文件声明", async () => {
    const source = createWorkspace("mx-data-backup-sensitive-source-");
    const target = createWorkspace("mx-data-backup-sensitive-target-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "mx-data-backup-sensitive-export-"));
    try {
      fs.writeFileSync(path.join(source.root, "mcp-servers.json"), '{"version":1,"servers":[]}');
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      const manifestFile = path.join(exported.path, "manifest.json");
      const original = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as {
        files: Array<Record<string, unknown>>;
        sensitiveFiles: Array<Record<string, unknown>>;
      };
      const variants = [
        { ...original, sensitiveFiles: undefined },
        { ...original, sensitiveFiles: [] },
        {
          ...original,
          sensitiveFiles: [
            { path: "storage.db", label: "sensitive-application-data" },
            { path: "storage.db", label: "sensitive-application-data" },
          ],
        },
        {
          ...original,
          sensitiveFiles: [
            { path: "storage.db", label: "sensitive-application-data", extra: true },
          ],
        },
        {
          ...original,
          sensitiveFiles: [{ path: "mcp-servers.json", label: "sensitive-application-data" }],
        },
        {
          ...original,
          files: original.files.map((file) =>
            file.path === "mcp-servers.json"
              ? { ...file, sensitivity: "sensitive-application-data" }
              : file,
          ),
        },
        {
          ...original,
          files: original.files.map((file) =>
            file.path === "storage.db" ? { ...file, sensitivity: undefined } : file,
          ),
        },
      ];
      for (const variant of variants) {
        fs.writeFileSync(manifestFile, JSON.stringify(variant, null, 2));
        await expect(
          createDataBackupHandlers({
            workspaceRoot: target.root,
            backupsRoot: path.join(target.root, "backups"),
            db: target.db,
            selectImportDirectory: async () => exported.path,
          }).import(),
        ).rejects.toThrow(/敏感|storage\.db/);
      }
    } finally {
      source.db.close();
      target.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(target.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });

  it("导出目录、所有备份文件和 manifest 使用私有权限并标记 storage.db 为敏感应用数据", async () => {
    const source = createWorkspace("mx-data-backup-permissions-source-");
    const exportParent = fs.mkdtempSync(
      path.join(os.tmpdir(), "mx-data-backup-permissions-export-"),
    );
    try {
      fs.mkdirSync(path.join(source.root, "skills", "nested"), { recursive: true });
      fs.writeFileSync(path.join(source.root, "skills", "nested", "safe.txt"), "safe\n");
      const exported = await createDataBackupHandlers({
        workspaceRoot: source.root,
        backupsRoot: path.join(source.root, "backups"),
        db: source.db,
        selectExportDirectory: async () => exportParent,
      }).export();
      const mode = (file: string) => fs.statSync(file).mode & 0o777;
      expect(mode(exported.path)).toBe(0o700);
      for (const entry of fs.readdirSync(exported.path, { recursive: true, encoding: "utf8" })) {
        const file = path.join(exported.path, entry);
        expect(mode(file)).toBe(fs.statSync(file).isDirectory() ? 0o700 : 0o600);
      }
      const manifest = JSON.parse(
        fs.readFileSync(path.join(exported.path, "manifest.json"), "utf8"),
      ) as {
        files: Array<{ path: string; sensitivity?: string; sha256: string }>;
        sensitiveFiles: Array<{ path: string; label: string }>;
      };
      expect(manifest.files.find((file) => file.path === "storage.db")).toMatchObject({
        sensitivity: "sensitive-application-data",
      });
      expect(manifest.sensitiveFiles).toEqual([
        { path: "storage.db", label: "sensitive-application-data" },
      ]);
      expect(manifest.files.find((file) => file.path === "storage.db")?.sha256).toBe(
        crypto
          .createHash("sha256")
          .update(fs.readFileSync(path.join(exported.path, "storage.db")))
          .digest("hex"),
      );
    } finally {
      source.db.close();
      fs.rmSync(source.root, { recursive: true, force: true });
      fs.rmSync(exportParent, { recursive: true, force: true });
    }
  });
});
