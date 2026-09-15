import * as fs from "fs";
import * as os from "os";
import * as path from "path";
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

describe("完整数据备份", () => {
  it("导入保留副作用许可，重复导入不得把本机 completed 降为 pending", async () => {
    const source = createWorkspace("effect-backup-source-");
    const target = createWorkspace("effect-backup-target-");
    const exportParent = fs.mkdtempSync(path.join(os.tmpdir(), "effect-backup-export-"));
    try {
      upsertTicket(source.db, "MX-EFFECT", "effect");
      const sourceTasks = new TaskDao(source.db);
      sourceTasks.upsert({ id: "effect-task", ticket_key: "MX-EFFECT", phase: "COMMITTED", queue_state: "RUNNING", workspace: null, source_repos: "[]", branch: null, created_at: "now", updated_at: "now" });
      sourceTasks.claimEffect({ task_id: "effect-task", attempt: 0, kind: "commit", operation_key: "effect-task:0:commit", request_json: "{}", checkpoint_json: "{}" });
      const exported = await createDataBackupHandlers({ workspaceRoot: source.root, backupsRoot: exportParent, db: source.db, selectExportDirectory: async () => exportParent }).export();
      const importer = createDataBackupHandlers({ workspaceRoot: target.root, backupsRoot: path.join(target.root, "backups"), db: target.db, selectImportDirectory: async () => exported.path });
      await importer.import();
      const targetTasks = new TaskDao(target.db);
      expect(targetTasks.effect("effect-task", "commit")?.status).toBe("pending");
      targetTasks.completeEffect("effect-task", "commit", JSON.stringify("sha"));
      await importer.import();
      expect(targetTasks.effect("effect-task", "commit")).toMatchObject({ status: "completed", result_json: JSON.stringify("sha") });
      expect(targetTasks.claimEffect({ task_id: "effect-task", attempt: 0, kind: "commit", operation_key: "effect-task:0:commit", request_json: "{}", checkpoint_json: "{}" })).toBe(false);
    } finally {
      source.db.close(); target.db.close();
      for (const root of [source.root, target.root, exportParent]) fs.rmSync(root, { recursive: true, force: true });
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
    expect(config.repositories.map((item: { id: string }) => item.id).sort()).toEqual(["backup", "local"]);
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
});
