import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as os from "node:os";
import { backup, DatabaseSync } from "node:sqlite";
import type { Db } from "@jira/core-storage";
import { ConfigStore, type AppConfig } from "@jira/core-config";
import { readAppConfig, updateAppConfig } from "./app-config-store";
import { TypedError } from "@jira/shared-ipc";

const FORMAT = "mx-jira-agent-backup";
const VERSION = 1;
const ROOT_FILES = ["config.json", "mcp-servers.json", "jira-mcp.json", "skills-state.json"];
const ROOT_DIRECTORIES = ["skills", "agents", "reports"];
const DATABASE_FILE = "storage.db";
const JSON_MERGE_FILES = new Set(ROOT_FILES);
const TABLES = [
  "ticket",
  "task_session",
  "analysis_report",
  "fix_plan",
  "patch_set",
  "commit_record",
  "verification",
  "approval",
  "pull_state",
  "filter_preset",
  "case_summary",
] as const;
const SECRET_KEY = /(?:token|secret|password|api[-_]?key|authorization|credential|auth)$/i;

interface BackupFile {
  path: string;
  sha256: string;
  size: number;
}

interface BackupManifest {
  format: typeof FORMAT;
  version: typeof VERSION;
  createdAt: string;
  files: BackupFile[];
  excluded: string[];
}

export interface DataBackupHandlersDeps {
  workspaceRoot: string;
  backupsRoot: string;
  db: Db;
  selectExportDirectory?: (suggestedName: string) => Promise<string | null>;
  selectImportDirectory?: () => Promise<string | null>;
  onImported?: () => void;
}

export interface BackupExportResult {
  canceled: boolean;
  path: string;
  fileCount: number;
  excluded: string[];
}

export interface BackupImportResult {
  canceled: boolean;
  path: string;
  importedFiles: number;
  mode: "merge";
  restartRequired: true;
}

function sha256(file: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizeForBackup(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeForBackup(item));
  if (!isRecord(value)) return value;
  const sanitized: Record<string, unknown> = {};
  for (const [key, childValue] of Object.entries(value)) {
    if (SECRET_KEY.test(key) && typeof childValue === "string" && !childValue.startsWith("vault://")) {
      continue;
    }
    sanitized[key] = sanitizeForBackup(childValue);
  }
  return sanitized;
}

function mergeJson(current: unknown, imported: unknown): unknown {
  if (Array.isArray(current) && Array.isArray(imported)) {
    const allIdentified = [...current, ...imported].every(
      (item) => isRecord(item) && typeof item.id === "string",
    );
    if (!allIdentified) {
      const merged = [...current];
      for (const item of imported) {
        if (!merged.some((existing) => JSON.stringify(existing) === JSON.stringify(item))) merged.push(item);
      }
      return merged;
    }
    const byId = new Map(current.map((item) => [(item as Record<string, unknown>).id as string, item]));
    for (const item of imported) {
      const id = (item as Record<string, unknown>).id as string;
      byId.set(id, mergeJson(byId.get(id), item));
    }
    return [...byId.values()];
  }
  if (isRecord(current) && isRecord(imported)) {
    const merged: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(imported)) merged[key] = mergeJson(merged[key], value);
    return merged;
  }
  return imported;
}

function safeRelative(relativePath: string): boolean {
  return (
    relativePath.length > 0 &&
    !path.isAbsolute(relativePath) &&
    !relativePath.split(path.sep).includes("..") &&
    !relativePath.split("/").includes("..")
  );
}

function destination(root: string, relativePath: string): string {
  if (!safeRelative(relativePath)) throw new TypedError("E_VALIDATION", "备份文件路径非法");
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) {
    throw new TypedError("E_VALIDATION", "备份文件路径超出工作区");
  }
  return target;
}

function copyFile(source: string, backupRoot: string, relativePath: string): void {
  const target = destination(backupRoot, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

function copyDirectory(sourceRoot: string, backupRoot: string, relativeRoot: string): void {
  if (!fs.existsSync(sourceRoot)) return;
  for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const source = path.join(sourceRoot, entry.name);
    const relativePath = path.join(relativeRoot, entry.name);
    if (entry.isDirectory()) copyDirectory(source, backupRoot, relativePath);
    else if (entry.isFile()) copyFile(source, backupRoot, relativePath);
  }
}

function sanitizeJsonFile(source: string, backupRoot: string, relativePath: string): void {
  try {
    const raw = relativePath === "config.json"
      ? readAppConfig(source)
      : JSON.parse(fs.readFileSync(source, "utf8")) as unknown;
    const target = destination(backupRoot, relativePath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(sanitizeForBackup(raw), null, 2) + "\n");
  } catch {
    copyFile(source, backupRoot, relativePath);
  }
}

function collectFiles(root: string, current = root): BackupFile[] {
  const files: BackupFile[] = [];
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const source = path.join(current, entry.name);
    if (entry.isDirectory()) files.push(...collectFiles(root, source));
    else if (entry.isFile()) {
      const relativePath = path.relative(root, source);
      files.push({ path: relativePath, sha256: sha256(source), size: fs.statSync(source).size });
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function readManifest(sourceRoot: string): BackupManifest {
  const manifestFile = path.join(sourceRoot, "manifest.json");
  let manifest: unknown;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as unknown;
  } catch {
    throw new TypedError("E_VALIDATION", "未找到有效的数据备份 manifest.json");
  }
  if (
    !isRecord(manifest) ||
    manifest.format !== FORMAT ||
    manifest.version !== VERSION ||
    !Array.isArray(manifest.files) ||
    !manifest.files.every(
      (item) =>
        isRecord(item) &&
        typeof item.path === "string" &&
        typeof item.sha256 === "string" &&
        typeof item.size === "number" &&
        safeRelative(item.path),
    )
  ) {
    throw new TypedError("E_VALIDATION", "数据备份格式不受支持");
  }
  const files = manifest.files as unknown as BackupFile[];
  if (!files.some((item) => item.path === DATABASE_FILE)) {
    throw new TypedError("E_VALIDATION", "数据备份缺少主数据库");
  }
  return {
    format: FORMAT,
    version: VERSION,
    createdAt: typeof manifest.createdAt === "string" ? manifest.createdAt : "",
    files,
    excluded: Array.isArray(manifest.excluded)
      ? manifest.excluded.filter((item): item is string => typeof item === "string")
      : [],
  };
}

function verifyFiles(sourceRoot: string, manifest: BackupManifest): void {
  for (const file of manifest.files) {
    const source = destination(sourceRoot, file.path);
    if (!fs.existsSync(source) || !fs.lstatSync(source).isFile()) {
      throw new TypedError("E_NOT_FOUND", "备份文件缺失: " + file.path);
    }
    if (fs.statSync(source).size !== file.size || sha256(source) !== file.sha256) {
      throw new TypedError("E_VALIDATION", "备份文件校验失败: " + file.path);
    }
  }
}

function quotedIdentifier(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

function quotedLiteral(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'";
}

function hasTable(db: Db, database: string, table: string): boolean {
  const row = db
    .prepare(`SELECT 1 AS found FROM ${quotedIdentifier(database)}.sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { found?: number } | undefined;
  return row?.found === 1;
}

function mergeDatabase(db: Db, backupFile: string): void {
  let source: DatabaseSync | undefined;
  try {
    source = new DatabaseSync(backupFile, { readOnly: true });
    const integrity = source.prepare("PRAGMA integrity_check").get() as { integrity_check?: string };
    if (integrity.integrity_check !== "ok") throw new Error("integrity_check failed");
  } catch (err) {
    throw new TypedError("E_VALIDATION", "备份数据库无效", err instanceof Error ? err.message : String(err));
  } finally {
    source?.close();
  }

  db.exec("ATTACH DATABASE " + quotedLiteral(backupFile) + " AS imported_backup");
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec("BEGIN");
    try {
      for (const table of TABLES) {
        if (!hasTable(db, "imported_backup", table)) continue;
        db.exec(
          `INSERT OR REPLACE INTO ${quotedIdentifier(table)} SELECT * FROM imported_backup.${quotedIdentifier(table)}`,
        );
      }
      // Operation claims are append-only: import them, but never replace a local send permit/result.
      if (hasTable(db, "imported_backup", "task_effect")) {
        db.exec(`INSERT INTO task_effect SELECT * FROM imported_backup.task_effect WHERE true
          ON CONFLICT(task_id, attempt, kind) DO NOTHING`);
      }
      if (hasTable(db, "imported_backup", "audit_event")) {
        db.exec(
          "INSERT INTO audit_event (ts, actor, action, task_id, trace_id, payload, result) " +
            "SELECT source.ts, source.actor, source.action, source.task_id, source.trace_id, source.payload, source.result " +
            "FROM imported_backup.audit_event AS source WHERE NOT EXISTS (" +
            "SELECT 1 FROM audit_event AS current WHERE current.ts = source.ts AND current.actor = source.actor " +
            "AND current.action = source.action AND current.task_id IS source.task_id AND current.trace_id IS source.trace_id " +
            "AND current.payload = source.payload AND current.result = source.result)",
        );
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  } catch (err) {
    throw new TypedError("E_SERVER", "合并备份数据库失败", err instanceof Error ? err.message : String(err));
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("DETACH DATABASE imported_backup");
  }
}


function readImportedAppConfig(source: string): AppConfig {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mx-imported-config-"));
  const temporaryFile = path.join(temporaryRoot, "config.json");
  try {
    fs.copyFileSync(source, temporaryFile);
    const loaded = new ConfigStore({ userFile: temporaryFile, defaults: { version: 1 } }).load();
    if (loaded.source === "fallback" || loaded.warnings.length > 0) {
      throw new TypedError(
        "E_VALIDATION",
        "备份 config.json 无效: " + loaded.warnings.map((issue) => issue.message).join("; "),
      );
    }
    return loaded.config;
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function mergeJsonFile(sourceRoot: string, workspaceRoot: string, relativePath: string): void {
  const source = destination(sourceRoot, relativePath);
  const target = destination(workspaceRoot, relativePath);
  if (relativePath === "config.json") {
    const imported = readImportedAppConfig(source);
    updateAppConfig(target, (current) => mergeJson(current, imported) as AppConfig);
    return;
  }
  let imported: unknown;
  try {
    imported = JSON.parse(fs.readFileSync(source, "utf8")) as unknown;
  } catch {
    throw new TypedError("E_VALIDATION", "备份 JSON 文件无效: " + relativePath);
  }
  let current: unknown = {};
  try {
    if (fs.existsSync(target)) current = JSON.parse(fs.readFileSync(target, "utf8")) as unknown;
  } catch {
    current = {};
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(mergeJson(current, imported), null, 2) + "\n");
}

function importFile(sourceRoot: string, workspaceRoot: string, relativePath: string): void {
  if (relativePath === DATABASE_FILE) return;
  if (JSON_MERGE_FILES.has(relativePath)) {
    mergeJsonFile(sourceRoot, workspaceRoot, relativePath);
    return;
  }
  const source = destination(sourceRoot, relativePath);
  const target = destination(workspaceRoot, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

/** 完整应用数据备份：保留当前本机额外数据的合并导入，默认不包含凭证与外部下载日志。 */
export function createDataBackupHandlers(deps: DataBackupHandlersDeps) {
  const exclusions = ["vault/**（凭证）", "backups/**（避免递归）", "外部日志下载路径"];

  return {
    async export(): Promise<BackupExportResult> {
      const suggestedName = `mx-jira-agent-backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      const parent = deps.selectExportDirectory
        ? await deps.selectExportDirectory(suggestedName)
        : deps.backupsRoot;
      if (!parent) return { canceled: true, path: "", fileCount: 0, excluded: exclusions };
      const backupRoot = path.resolve(parent, suggestedName);
      if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) {
        throw new TypedError("E_NOT_FOUND", "备份导出目录不存在: " + parent);
      }
      fs.mkdirSync(backupRoot, { recursive: false });
      try {
        await backup(deps.db, path.join(backupRoot, DATABASE_FILE));
        for (const relativePath of ROOT_FILES) {
          const source = path.join(deps.workspaceRoot, relativePath);
          if (!fs.existsSync(source) || !fs.lstatSync(source).isFile()) continue;
          sanitizeJsonFile(source, backupRoot, relativePath);
        }
        for (const directory of ROOT_DIRECTORIES) {
          copyDirectory(path.join(deps.workspaceRoot, directory), backupRoot, directory);
        }
        const manifest: BackupManifest = {
          format: FORMAT,
          version: VERSION,
          createdAt: new Date().toISOString(),
          files: collectFiles(backupRoot),
          excluded: exclusions,
        };
        fs.writeFileSync(path.join(backupRoot, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
        return { canceled: false, path: backupRoot, fileCount: manifest.files.length, excluded: exclusions };
      } catch (err) {
        fs.rmSync(backupRoot, { recursive: true, force: true });
        throw err;
      }
    },
    async import(): Promise<BackupImportResult> {
      if (!deps.selectImportDirectory) {
        throw new TypedError("E_VALIDATION", "当前环境不支持选择数据备份目录");
      }
      const sourceRoot = await deps.selectImportDirectory();
      if (!sourceRoot) {
        return { canceled: true, path: "", importedFiles: 0, mode: "merge", restartRequired: true };
      }
      const resolvedRoot = path.resolve(sourceRoot);
      const manifest = readManifest(resolvedRoot);
      verifyFiles(resolvedRoot, manifest);
      mergeDatabase(deps.db, destination(resolvedRoot, DATABASE_FILE));
      for (const file of manifest.files) importFile(resolvedRoot, deps.workspaceRoot, file.path);
      deps.onImported?.();
      return {
        canceled: false,
        path: resolvedRoot,
        importedFiles: manifest.files.length,
        mode: "merge",
        restartRequired: true,
      };
    },
  };
}
