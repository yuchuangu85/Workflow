import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import * as os from "node:os";
import { backup, DatabaseSync } from "node:sqlite";
import type { Db } from "@jira/core-storage";
import { ConfigStore, type AppConfig } from "@jira/core-config";
import { updateAppConfig } from "./app-config-store";
import { TypedError } from "@jira/shared-ipc";

const FORMAT = "mx-jira-agent-backup";
const VERSION = 1;
const ROOT_FILES = ["config.json", "mcp-servers.json", "jira-mcp.json", "skills-state.json"];
const ROOT_DIRECTORIES = ["skills", "agents", "reports", "audit-archives"];
const DATABASE_FILE = "storage.db";
const MANIFEST_FILE = "manifest.json";
const IMPORT_STAGING_PREFIX = ".mx-data-backup-import-";
const IMPORT_COMMIT_TABLE = "mx_backup_import_commit";
const SENSITIVE_APPLICATION_DATA = "sensitive-application-data";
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
const MAX_INSPECTABLE_FILE_BYTES = 1024 * 1024;
const CREDENTIAL_PATTERNS = [
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/i,
  /\b(?:authorization|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|password|client[-_ ]?secret|credential)\b\s*[:=]\s*["']?(?!vault:\/\/)[^\s"']{8,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b(?:ghp|github_pat)_[A-Za-z0-9_]{20,}\b/,
] as const;

interface BackupFile {
  path: string;
  sha256: string;
  size: number;
  sensitivity?: typeof SENSITIVE_APPLICATION_DATA;
}

interface BackupManifest {
  format: typeof FORMAT;
  version: typeof VERSION;
  createdAt: string;
  files: BackupFile[];
  excluded: string[];
  sensitiveFiles: Array<{ path: typeof DATABASE_FILE; label: typeof SENSITIVE_APPLICATION_DATA }>;
}

export interface DataBackupHandlersDeps {
  workspaceRoot: string;
  backupsRoot: string;
  db: Db;
  selectExportDirectory?: (suggestedName: string) => Promise<string | null>;
  selectImportDirectory?: () => Promise<string | null>;
  onImported?: () => void;
  onDurabilityBoundary?: (boundary: string) => void;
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
  preservedFiles: string[];
  skippedFiles: string[];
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
    if (SECRET_KEY.test(key)) {
      if (typeof childValue === "string" && childValue.startsWith("vault://")) {
        sanitized[key] = childValue;
      }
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
        if (!merged.some((existing) => JSON.stringify(existing) === JSON.stringify(item)))
          merged.push(item);
      }
      return merged;
    }
    const byId = new Map(
      current.map((item) => [(item as Record<string, unknown>).id as string, item]),
    );
    for (const item of imported) {
      const id = (item as Record<string, unknown>).id as string;
      byId.set(id, mergeJson(byId.get(id), item));
    }
    return [...byId.values()];
  }
  if (isRecord(current) && isRecord(imported)) {
    const merged: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(imported))
      merged[key] = mergeJson(merged[key], value);
    return merged;
  }
  return imported;
}

function safeRelative(relativePath: string): boolean {
  return (
    relativePath.length > 0 &&
    !path.isAbsolute(relativePath) &&
    !relativePath.split(/[\\/]+/).includes("..")
  );
}

function normalizedManifestPath(relativePath: string): string {
  return relativePath.replaceAll("\\", "/").normalize("NFC");
}

function manifestDestinationKey(relativePath: string): string {
  return normalizedManifestPath(relativePath).toLocaleLowerCase("en-US");
}

function isAllowedImportPath(relativePath: string): boolean {
  const normalized = normalizedManifestPath(relativePath);
  if (normalized !== relativePath || path.posix.normalize(normalized) !== normalized) return false;
  if (normalized === DATABASE_FILE || ROOT_FILES.includes(normalized)) return true;
  return ROOT_DIRECTORIES.some((directory) => normalized.startsWith(directory + "/"));
}

function assertImportManifestPaths(files: BackupFile[]): void {
  const destinations = new Map<string, string>();
  for (const file of files) {
    if (!isAllowedImportPath(file.path)) {
      throw new TypedError("E_VALIDATION", "备份文件不在允许的导入路径中: " + file.path);
    }
    const key = manifestDestinationKey(file.path);
    const previous = destinations.get(key);
    if (previous) {
      throw new TypedError(
        "E_VALIDATION",
        `数据备份包含规范化、大小写折叠冲突或重复目标: ${previous}, ${file.path}`,
      );
    }
    destinations.set(key, file.path);
  }
}

function ensurePrivateDirectory(directory: string): void {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
}

function ensurePrivateFile(file: string): void {
  fs.chmodSync(file, 0o600);
}

function syncFile(file: string): void {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function syncDirectory(directory: string): void {
  const descriptor = fs.openSync(directory, fs.constants.O_RDONLY);
  try {
    fs.fsyncSync(descriptor);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || !["EINVAL", "ENOTSUP", "EPERM"].includes(code ?? "")) {
      throw error;
    }
  } finally {
    fs.closeSync(descriptor);
  }
}

function durabilityBoundary(
  deps: Pick<DataBackupHandlersDeps, "onDurabilityBoundary">,
  boundary: string,
): void {
  deps.onDurabilityBoundary?.(boundary);
}

function syncDatabaseFiles(workspaceRootReal: string): void {
  for (const suffix of ["", "-wal"]) {
    const file = lexicalDestination(workspaceRootReal, DATABASE_FILE + suffix);
    if (fs.existsSync(file)) syncFile(file);
  }
  syncDirectory(workspaceRootReal);
}

function lexicalDestination(root: string, relativePath: string): string {
  if (!safeRelative(relativePath)) throw new TypedError("E_VALIDATION", "备份文件路径非法");
  const target = path.resolve(root, relativePath);
  const relative = path.relative(root, target);
  if (relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative)) {
    throw new TypedError("E_VALIDATION", "备份文件路径超出工作区");
  }
  return target;
}

function canonicalDirectory(directory: string, label: string): string {
  const resolved = path.resolve(directory);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    throw new TypedError("E_NOT_FOUND", `${label}不存在: ${directory}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new TypedError("E_VALIDATION", `${label}必须是非符号链接目录: ${directory}`);
  }
  return fs.realpathSync.native(resolved);
}

function assertContained(rootReal: string, candidateReal: string, relativePath: string): void {
  const relative = path.relative(rootReal, candidateReal);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new TypedError("E_VALIDATION", "文件真实路径超出根目录: " + relativePath);
  }
}

function inspectRegularSource(rootReal: string, source: string, relativePath: string): fs.Stats {
  const stat = fs.lstatSync(source);
  if (stat.isSymbolicLink()) {
    throw new TypedError("E_VALIDATION", "拒绝备份符号链接: " + relativePath);
  }
  if (!stat.isFile()) {
    throw new TypedError("E_VALIDATION", "拒绝备份特殊文件: " + relativePath);
  }
  const real = fs.realpathSync.native(source);
  assertContained(rootReal, real, relativePath);
  return stat;
}

function safeTarget(rootReal: string, relativePath: string): string {
  const target = lexicalDestination(rootReal, relativePath);
  let cursor = path.dirname(target);
  while (cursor !== rootReal) {
    if (fs.existsSync(cursor)) {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new TypedError("E_VALIDATION", "目标父路径不安全: " + relativePath);
      }
      assertContained(rootReal, fs.realpathSync.native(cursor), relativePath);
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) throw new TypedError("E_VALIDATION", "目标路径不安全: " + relativePath);
    cursor = parent;
  }
  if (fs.existsSync(target)) {
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new TypedError("E_VALIDATION", "目标文件不安全: " + relativePath);
    }
    assertContained(rootReal, fs.realpathSync.native(target), relativePath);
  }
  return target;
}

function writeBackupFile(
  backupRootReal: string,
  relativePath: string,
  content: string | Buffer,
): void {
  const target = safeTarget(backupRootReal, relativePath);
  ensurePrivateDirectory(path.dirname(target));
  fs.writeFileSync(target, content, { mode: 0o600 });
  ensurePrivateFile(target);
}

function containsCredential(text: string): boolean {
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text));
}

function appearsBinary(content: Buffer): boolean {
  const inspected = content.subarray(0, Math.min(content.length, 8192));
  if (inspected.includes(0)) return true;
  let controls = 0;
  for (const byte of inspected) {
    if (byte < 9 || (byte > 13 && byte < 32)) controls += 1;
  }
  return inspected.length > 0 && controls / inspected.length > 0.05;
}

function exclusion(relativePath: string, reason: string): string {
  return `${relativePath}（${reason}）`;
}

function readValidatedAppConfig(source: string): AppConfig {
  const loaded = new ConfigStore({ userFile: source, defaults: { version: 1 } }).load();
  if (loaded.source === "fallback" || loaded.warnings.length > 0) {
    throw new TypedError(
      "E_VALIDATION",
      "应用配置无法安全导出: " + loaded.warnings.map((issue) => issue.message).join("; "),
    );
  }
  return loaded.config;
}

function exportRegularFile(
  workspaceRootReal: string,
  source: string,
  backupRootReal: string,
  relativePath: string,
  excluded: string[],
): void {
  const stat = inspectRegularSource(workspaceRootReal, source, relativePath);
  if (stat.size > MAX_INSPECTABLE_FILE_BYTES) {
    excluded.push(exclusion(relativePath, "文件过大，无法安全检查凭证"));
    return;
  }
  const content = fs.readFileSync(source);
  if (path.extname(relativePath).toLowerCase() === ".json") {
    let raw: unknown;
    try {
      raw =
        relativePath === "config.json"
          ? readValidatedAppConfig(source)
          : (JSON.parse(content.toString("utf8")) as unknown);
    } catch {
      excluded.push(exclusion(relativePath, "JSON 无法解析，已拒绝原样导出"));
      return;
    }
    const sanitized = JSON.stringify(sanitizeForBackup(raw), null, 2) + "\n";
    if (containsCredential(sanitized)) {
      excluded.push(exclusion(relativePath, "清理后仍检测到凭证内容"));
      return;
    }
    writeBackupFile(backupRootReal, relativePath, sanitized);
    return;
  }
  if (appearsBinary(content)) {
    excluded.push(exclusion(relativePath, "二进制文件无法安全检查凭证"));
    return;
  }
  const text = content.toString("utf8");
  if (Buffer.from(text, "utf8").compare(content) !== 0) {
    excluded.push(exclusion(relativePath, "文件不是有效 UTF-8 文本"));
    return;
  }
  if (containsCredential(text)) {
    excluded.push(exclusion(relativePath, "检测到凭证内容"));
    return;
  }
  writeBackupFile(backupRootReal, relativePath, content);
}

function exportDirectory(
  workspaceRootReal: string,
  sourceRoot: string,
  backupRootReal: string,
  relativeRoot: string,
  excluded: string[],
): void {
  if (!fs.existsSync(sourceRoot)) return;
  const rootStat = fs.lstatSync(sourceRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new TypedError("E_VALIDATION", "拒绝备份非普通目录: " + relativeRoot);
  }
  assertContained(workspaceRootReal, fs.realpathSync.native(sourceRoot), relativeRoot);
  for (const entry of fs.readdirSync(sourceRoot, { withFileTypes: true })) {
    const source = path.join(sourceRoot, entry.name);
    const relativePath = path.join(relativeRoot, entry.name);
    if (entry.isSymbolicLink())
      throw new TypedError("E_VALIDATION", "拒绝备份符号链接: " + relativePath);
    if (entry.isDirectory())
      exportDirectory(workspaceRootReal, source, backupRootReal, relativePath, excluded);
    else exportRegularFile(workspaceRootReal, source, backupRootReal, relativePath, excluded);
  }
}

function collectFiles(rootReal: string, current = rootReal): BackupFile[] {
  const files: BackupFile[] = [];
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const source = path.join(current, entry.name);
    const relativePath = path.relative(rootReal, source);
    if (entry.isSymbolicLink())
      throw new TypedError("E_VALIDATION", "备份输出包含符号链接: " + relativePath);
    if (entry.isDirectory()) files.push(...collectFiles(rootReal, source));
    else {
      const stat = inspectRegularSource(rootReal, source, relativePath);
      files.push({
        path: relativePath,
        sha256: sha256(source),
        size: stat.size,
        ...(relativePath === DATABASE_FILE ? { sensitivity: SENSITIVE_APPLICATION_DATA } : {}),
      });
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function rejectUnsafeTree(rootReal: string, current = rootReal): void {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    const source = path.join(current, entry.name);
    const relativePath = path.relative(rootReal, source);
    if (entry.isSymbolicLink())
      throw new TypedError("E_VALIDATION", "备份目录包含符号链接: " + relativePath);
    if (entry.isDirectory()) {
      assertContained(rootReal, fs.realpathSync.native(source), relativePath);
      rejectUnsafeTree(rootReal, source);
    } else {
      inspectRegularSource(rootReal, source, relativePath);
    }
  }
}

function readManifest(sourceRootReal: string): BackupManifest {
  const manifestFile = lexicalDestination(sourceRootReal, MANIFEST_FILE);
  inspectRegularSource(sourceRootReal, manifestFile, MANIFEST_FILE);
  let manifest: unknown;
  try {
    manifest = JSON.parse(readUtf8NoFollow(manifestFile)) as unknown;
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
        Number.isSafeInteger(item.size) &&
        item.size >= 0 &&
        safeRelative(item.path) &&
        (item.sensitivity === undefined || item.sensitivity === SENSITIVE_APPLICATION_DATA),
    )
  ) {
    throw new TypedError("E_VALIDATION", "数据备份格式不受支持");
  }
  const files = manifest.files as unknown as BackupFile[];
  assertImportManifestPaths(files);
  const database = files.find((item) => item.path === DATABASE_FILE);
  if (!database) throw new TypedError("E_VALIDATION", "数据备份缺少主数据库");
  if (database.sensitivity !== SENSITIVE_APPLICATION_DATA) {
    throw new TypedError("E_VALIDATION", "storage.db 必须标记为敏感应用数据");
  }
  if (files.some((item) => item.path !== DATABASE_FILE && item.sensitivity !== undefined)) {
    throw new TypedError("E_VALIDATION", "仅 storage.db 可以标记为敏感应用数据");
  }
  if (
    !Array.isArray(manifest.sensitiveFiles) ||
    manifest.sensitiveFiles.length !== 1 ||
    !isRecord(manifest.sensitiveFiles[0]) ||
    Object.keys(manifest.sensitiveFiles[0]).sort().join(",") !== "label,path" ||
    manifest.sensitiveFiles[0].path !== DATABASE_FILE ||
    manifest.sensitiveFiles[0].label !== SENSITIVE_APPLICATION_DATA
  ) {
    throw new TypedError(
      "E_VALIDATION",
      "manifest 敏感文件声明必须且只能包含 storage.db 敏感应用数据记录",
    );
  }
  const sensitiveFiles = manifest.sensitiveFiles as BackupManifest["sensitiveFiles"];
  return {
    format: FORMAT,
    version: VERSION,
    createdAt: typeof manifest.createdAt === "string" ? manifest.createdAt : "",
    files,
    excluded: Array.isArray(manifest.excluded)
      ? manifest.excluded.filter((item): item is string => typeof item === "string")
      : [],
    sensitiveFiles,
  };
}

function readUtf8NoFollow(file: string): string {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile()) throw new TypedError("E_VALIDATION", "备份成员必须是普通文件");
    return fs.readFileSync(descriptor, "utf8");
  } finally {
    fs.closeSync(descriptor);
  }
}

function copyNoFollow(source: string, destination: string): void {
  const sourceDescriptor = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let destinationDescriptor: number | undefined;
  try {
    const sourceStat = fs.fstatSync(sourceDescriptor);
    if (!sourceStat.isFile()) throw new TypedError("E_VALIDATION", "备份成员必须是普通文件");
    destinationDescriptor = fs.openSync(
      destination,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    );
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let position = 0;
    while (true) {
      const read = fs.readSync(sourceDescriptor, buffer, 0, buffer.length, position);
      if (read === 0) break;
      let written = 0;
      while (written < read) {
        written += fs.writeSync(
          destinationDescriptor,
          buffer,
          written,
          read - written,
          position + written,
        );
      }
      position += read;
    }
    fs.fsyncSync(destinationDescriptor);
  } finally {
    if (destinationDescriptor !== undefined) fs.closeSync(destinationDescriptor);
    fs.closeSync(sourceDescriptor);
  }
}

function stageManifestSources(
  sourceRootReal: string,
  manifest: BackupManifest,
  stagingRoot: string,
  deps: Pick<DataBackupHandlersDeps, "onDurabilityBoundary">,
): string {
  const sourceFilesRoot = path.join(stagingRoot, "source");
  ensurePrivateDirectory(sourceFilesRoot);
  for (const file of manifest.files) {
    const source = lexicalDestination(sourceRootReal, file.path);
    inspectRegularSource(sourceRootReal, source, file.path);
    const staged = lexicalDestination(sourceFilesRoot, file.path);
    ensurePrivateDirectory(path.dirname(staged));
    copyNoFollow(source, staged);
    ensurePrivateFile(staged);
    const stat = fs.statSync(staged);
    if (stat.size !== file.size || sha256(staged) !== file.sha256) {
      throw new TypedError("E_VALIDATION", "备份文件校验失败: " + file.path);
    }
    syncFile(staged);
    syncDirectory(path.dirname(staged));
    durabilityBoundary(deps, "source-staged:" + file.path);
  }
  syncDirectory(sourceFilesRoot);
  return sourceFilesRoot;
}

interface PathIdentity {
  path: string;
  dev: number;
  ino: number;
  kind: "directory" | "file";
}

interface StagedImportFile {
  relativePath: string;
  stagedPath: string;
  stagedSha256: string;
  identities: PathIdentity[];
}

interface ImportJournalEntry {
  relativePath: string;
  backupPath: string | null;
  stagedSha256: string;
  existed: boolean;
  originalMode: number | null;
  state: "pending" | "publishing" | "published" | "restoring" | "restored";
}

interface ImportJournal {
  format: "mx-data-backup-import-journal";
  version: 1;
  txId: string;
  stagingRoot: string;
  createdDirectories: string[];
  entries: ImportJournalEntry[];
}

function identityOf(file: string): PathIdentity {
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) {
    throw new TypedError("E_VALIDATION", "目标路径身份不安全: " + file);
  }
  return {
    path: file,
    dev: stat.dev,
    ino: stat.ino,
    kind: stat.isDirectory() ? "directory" : "file",
  };
}

function captureDestinationIdentities(
  workspaceRootReal: string,
  relativePath: string,
): PathIdentity[] {
  const identities = [identityOf(workspaceRootReal)];
  lexicalDestination(workspaceRootReal, relativePath);
  const parts = relativePath.split("/");
  let cursor = workspaceRootReal;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    if (!fs.existsSync(cursor)) break;
    identities.push(identityOf(cursor));
  }
  safeTarget(workspaceRootReal, relativePath);
  return identities;
}

function revalidateIdentities(identities: PathIdentity[], relativePath: string): void {
  for (const expected of identities) {
    let current: PathIdentity;
    try {
      current = identityOf(expected.path);
    } catch {
      throw new TypedError("E_VALIDATION", "导入发布前目标路径身份已变化: " + relativePath);
    }
    if (
      current.dev !== expected.dev ||
      current.ino !== expected.ino ||
      current.kind !== expected.kind
    ) {
      throw new TypedError("E_VALIDATION", "导入发布前目标路径身份已变化: " + relativePath);
    }
  }
}

function strictReadJson(file: string, label: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  } catch {
    throw new TypedError("E_VALIDATION", label + " JSON 文件无效");
  }
}

function stageJsonMerge(
  stagedSourceRoot: string,
  workspaceRoot: string,
  stagingFilesRoot: string,
  relativePath: string,
): string {
  const source = lexicalDestination(stagedSourceRoot, relativePath);
  const target = safeTarget(workspaceRoot, relativePath);
  const staged = lexicalDestination(stagingFilesRoot, relativePath);
  ensurePrivateDirectory(path.dirname(staged));
  if (relativePath === "config.json") {
    const imported = readImportedAppConfig(source);
    if (fs.existsSync(target)) strictReadJson(target, "本机 " + relativePath);
    if (fs.existsSync(target)) fs.copyFileSync(target, staged);
    else fs.writeFileSync(staged, '{"version":1}\n', { mode: 0o600 });
    updateAppConfig(staged, (current) => mergeJson(current, imported) as AppConfig);
    ensurePrivateFile(staged);
    return staged;
  }
  const imported = strictReadJson(source, "备份 " + relativePath);
  const current = fs.existsSync(target) ? strictReadJson(target, "本机 " + relativePath) : {};
  fs.writeFileSync(staged, JSON.stringify(mergeJson(current, imported), null, 2) + "\n", {
    mode: 0o600,
  });
  ensurePrivateFile(staged);
  return staged;
}

function createPrivateStagingRoot(workspaceRootReal: string): string {
  const parent = path.dirname(workspaceRootReal);
  const stagingRoot = fs.mkdtempSync(
    path.join(parent, `${IMPORT_STAGING_PREFIX}${path.basename(workspaceRootReal)}-`),
  );
  ensurePrivateDirectory(stagingRoot);
  ensurePrivateDirectory(path.join(stagingRoot, "files"));
  ensurePrivateDirectory(path.join(stagingRoot, "rollback"));
  syncDirectory(stagingRoot);
  syncDirectory(parent);
  return stagingRoot;
}

function stageImportFiles(
  stagedSourceRoot: string,
  workspaceRoot: string,
  manifest: BackupManifest,
  stagingRoot: string,
  deps: Pick<DataBackupHandlersDeps, "onDurabilityBoundary">,
): { files: StagedImportFile[]; preservedFiles: string[] } {
  const files: StagedImportFile[] = [];
  const preservedFiles: string[] = [];
  const stagingFilesRoot = path.join(stagingRoot, "files");
  for (const file of manifest.files) {
    if (file.path === DATABASE_FILE) continue;
    const target = safeTarget(workspaceRoot, file.path);
    if (!JSON_MERGE_FILES.has(file.path) && fs.existsSync(target)) {
      preservedFiles.push(file.path);
      continue;
    }
    const stagedPath = JSON_MERGE_FILES.has(file.path)
      ? stageJsonMerge(stagedSourceRoot, workspaceRoot, stagingFilesRoot, file.path)
      : lexicalDestination(stagingFilesRoot, file.path);
    if (!JSON_MERGE_FILES.has(file.path)) {
      ensurePrivateDirectory(path.dirname(stagedPath));
      copyNoFollow(lexicalDestination(stagedSourceRoot, file.path), stagedPath);
      ensurePrivateFile(stagedPath);
    }
    syncFile(stagedPath);
    syncDirectory(path.dirname(stagedPath));
    durabilityBoundary(deps, "publication-staged:" + file.path);
    files.push({
      relativePath: file.path,
      stagedPath,
      stagedSha256: sha256(stagedPath),
      identities: captureDestinationIdentities(workspaceRoot, file.path),
    });
  }
  return { files, preservedFiles: preservedFiles.sort() };
}

function journalFile(stagingRoot: string): string {
  return lexicalDestination(stagingRoot, "journal.json");
}

function writeJournal(
  journal: ImportJournal,
  deps: Pick<DataBackupHandlersDeps, "onDurabilityBoundary">,
): void {
  const file = journalFile(journal.stagingRoot);
  const temporary = file + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(journal, null, 2) + "\n", { mode: 0o600 });
  ensurePrivateFile(temporary);
  syncFile(temporary);
  fs.renameSync(temporary, file);
  ensurePrivateFile(file);
  syncFile(file);
  syncDirectory(journal.stagingRoot);
  durabilityBoundary(deps, "journal:" + journal.entries.map((entry) => entry.state).join(","));
}

function readJournal(workspaceRootReal: string): ImportJournal | undefined {
  const parent = path.dirname(workspaceRootReal);
  const prefix = `${IMPORT_STAGING_PREFIX}${path.basename(workspaceRootReal)}-`;
  const candidates: string[] = [];
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!entry.name.startsWith(prefix)) continue;
    const stagingRoot = path.join(parent, entry.name);
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      throw new TypedError("E_VALIDATION", "导入恢复目录不安全");
    }
    const file = journalFile(stagingRoot);
    if (fs.existsSync(file)) candidates.push(stagingRoot);
    else fs.rmSync(stagingRoot, { recursive: true, force: true });
  }
  if (candidates.length === 0) return undefined;
  if (candidates.length > 1) {
    throw new TypedError("E_VALIDATION", "发现多个未完成的数据导入恢复标记");
  }
  const stagingRoot = candidates[0];
  const raw = strictReadJson(journalFile(stagingRoot), "导入恢复标记");
  if (
    !isRecord(raw) ||
    raw.format !== "mx-data-backup-import-journal" ||
    raw.version !== 1 ||
    typeof raw.txId !== "string" ||
    raw.stagingRoot !== stagingRoot ||
    !Array.isArray(raw.createdDirectories) ||
    !Array.isArray(raw.entries)
  ) {
    throw new TypedError("E_VALIDATION", "导入恢复标记格式无效");
  }
  const entries: ImportJournalEntry[] = raw.entries.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.relativePath !== "string" ||
      !isAllowedImportPath(entry.relativePath) ||
      (entry.backupPath !== null && typeof entry.backupPath !== "string") ||
      typeof entry.stagedSha256 !== "string" ||
      typeof entry.existed !== "boolean" ||
      (entry.originalMode !== null &&
        (typeof entry.originalMode !== "number" ||
          !Number.isInteger(entry.originalMode) ||
          entry.originalMode < 0 ||
          entry.originalMode > 0o7777)) ||
      (entry.existed
        ? entry.backupPath === null || entry.originalMode === null
        : entry.backupPath !== null || entry.originalMode !== null) ||
      !["pending", "publishing", "published", "restoring", "restored"].includes(String(entry.state))
    ) {
      throw new TypedError("E_VALIDATION", "导入恢复条目无效");
    }
    if (entry.backupPath !== null) lexicalDestination(stagingRoot, entry.backupPath);
    return entry as unknown as ImportJournalEntry;
  });
  assertImportManifestPaths(
    entries.map((entry) => ({ path: entry.relativePath, sha256: entry.stagedSha256, size: 0 })),
  );
  const createdDirectories = raw.createdDirectories.map((item) => {
    if (
      typeof item !== "string" ||
      !safeRelative(item) ||
      !ROOT_DIRECTORIES.some(
        (directory) => item === directory || item.startsWith(directory + path.sep),
      )
    ) {
      throw new TypedError("E_VALIDATION", "导入恢复目录条目无效");
    }
    return item;
  });
  return {
    format: "mx-data-backup-import-journal",
    version: 1,
    txId: raw.txId,
    stagingRoot,
    createdDirectories,
    entries,
  };
}

function committedImportExists(db: Db, txId: string): boolean {
  if (!hasTable(db, "main", IMPORT_COMMIT_TABLE)) return false;
  return Boolean(
    db
      .prepare(`SELECT 1 AS found FROM ${quotedIdentifier(IMPORT_COMMIT_TABLE)} WHERE tx_id = ?`)
      .get(txId),
  );
}

function removeCommitMarker(db: Db, txId: string): void {
  if (!hasTable(db, "main", IMPORT_COMMIT_TABLE)) return;
  db.prepare(`DELETE FROM ${quotedIdentifier(IMPORT_COMMIT_TABLE)} WHERE tx_id = ?`).run(txId);
}

function removeStaleCommitMarkers(db: Db): boolean {
  if (!hasTable(db, "main", IMPORT_COMMIT_TABLE)) return false;
  db.exec(`DELETE FROM ${quotedIdentifier(IMPORT_COMMIT_TABLE)}`);
  return true;
}

function createPrivateParents(
  workspaceRootReal: string,
  relativePath: string,
  createdDirectories: string[],
): void {
  const parentParts = relativePath.split("/").slice(0, -1);
  let cursor = workspaceRootReal;
  for (const part of parentParts) {
    cursor = path.join(cursor, part);
    if (fs.existsSync(cursor)) {
      const identity = identityOf(cursor);
      if (identity.kind !== "directory") {
        throw new TypedError("E_VALIDATION", "目标父路径不安全: " + relativePath);
      }
      continue;
    }
    const parent = path.dirname(cursor);
    fs.mkdirSync(cursor, { mode: 0o700 });
    ensurePrivateDirectory(cursor);
    syncDirectory(cursor);
    syncDirectory(parent);
    createdDirectories.push(path.relative(workspaceRootReal, cursor));
  }
}

function rollbackPublishedFiles(
  workspaceRootReal: string,
  journal: ImportJournal,
  deps: Pick<DataBackupHandlersDeps, "onDurabilityBoundary">,
): void {
  for (const entry of [...journal.entries].reverse()) {
    if (entry.state === "pending" || entry.state === "restored") continue;
    const target = safeTarget(workspaceRootReal, entry.relativePath);
    entry.state = "restoring";
    writeJournal(journal, deps);
    if (entry.existed) {
      if (!entry.backupPath) throw new TypedError("E_SERVER", "导入回滚副本缺失");
      const backupPath = lexicalDestination(journal.stagingRoot, entry.backupPath);
      inspectRegularSource(journal.stagingRoot, backupPath, entry.backupPath);
      createPrivateParents(workspaceRootReal, entry.relativePath, []);
      const temporary = target + `.rollback-${journal.txId}.tmp`;
      if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
      copyNoFollow(backupPath, temporary);
      fs.chmodSync(temporary, entry.originalMode!);
      syncFile(temporary);
      fs.renameSync(temporary, target);
      syncFile(target);
      syncDirectory(path.dirname(target));
    } else if (fs.existsSync(target)) {
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isFile() || sha256(target) !== entry.stagedSha256) {
        throw new TypedError("E_SERVER", "无法安全回滚新发布文件: " + entry.relativePath);
      }
      fs.rmSync(target, { force: true });
      syncDirectory(path.dirname(target));
    }
    entry.state = "restored";
    writeJournal(journal, deps);
    durabilityBoundary(deps, "rollback-restored:" + entry.relativePath);
  }
  for (const relativeDirectory of [...journal.createdDirectories].sort(
    (a, b) => b.length - a.length,
  )) {
    const directory = lexicalDestination(workspaceRootReal, relativeDirectory);
    if (fs.existsSync(directory) && fs.lstatSync(directory).isDirectory()) {
      try {
        fs.rmdirSync(directory);
        syncDirectory(path.dirname(directory));
      } catch {
        // Preserve non-empty directories that may now contain unrelated local data.
      }
    }
  }
}

function cleanupJournal(
  journal: ImportJournal,
  deps: Pick<DataBackupHandlersDeps, "onDurabilityBoundary">,
): void {
  const parent = path.dirname(journal.stagingRoot);
  fs.rmSync(journal.stagingRoot, { recursive: true, force: true });
  syncDirectory(parent);
  durabilityBoundary(deps, "journal-cleaned");
}

function recoverInterruptedImport(
  workspaceRootReal: string,
  db: Db,
  deps: Pick<DataBackupHandlersDeps, "onDurabilityBoundary">,
): void {
  const journal = readJournal(workspaceRootReal);
  if (!journal) {
    if (removeStaleCommitMarkers(db)) {
      syncDatabaseFiles(workspaceRootReal);
      durabilityBoundary(deps, "stale-commit-markers-cleaned");
    }
    return;
  }
  if (!committedImportExists(db, journal.txId)) {
    rollbackPublishedFiles(workspaceRootReal, journal, deps);
  }
  // Ordering invariant: committed marker remains until the recovery journal is durably absent.
  // A crash can therefore only retain a harmless marker, never lose the proof needed to keep files.
  cleanupJournal(journal, deps);
  removeCommitMarker(db, journal.txId);
  syncDatabaseFiles(workspaceRootReal);
  durabilityBoundary(deps, "commit-marker-cleaned");
}

function quotedIdentifier(name: string): string {
  return '"' + name.replaceAll('"', '""') + '"';
}

function quotedLiteral(value: string): string {
  return "'" + value.replaceAll("'", "''") + "'";
}

function hasTable(db: Db, database: string, table: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS found FROM ${quotedIdentifier(database)}.sqlite_master WHERE type = 'table' AND name = ?`,
    )
    .get(table) as { found?: number } | undefined;
  return row?.found === 1;
}

interface DatabaseMergeTransaction {
  commit(): void;
  rollback(): void;
}

function beginDatabaseMerge(db: Db, backupFile: string, txId: string): DatabaseMergeTransaction {
  let source: DatabaseSync | undefined;
  try {
    source = new DatabaseSync(backupFile, { readOnly: true });
    const integrity = source.prepare("PRAGMA integrity_check").get() as {
      integrity_check?: string;
    };
    if (integrity.integrity_check !== "ok") throw new Error("integrity_check failed");
  } catch (err) {
    throw new TypedError(
      "E_VALIDATION",
      "备份数据库无效",
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    source?.close();
  }

  db.exec("ATTACH DATABASE " + quotedLiteral(backupFile) + " AS imported_backup");
  let active = false;
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec("BEGIN IMMEDIATE");
    active = true;
    for (const table of TABLES) {
      if (!hasTable(db, "imported_backup", table)) continue;
      db.exec(
        `INSERT OR REPLACE INTO ${quotedIdentifier(table)} SELECT * FROM imported_backup.${quotedIdentifier(table)}`,
      );
    }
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
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${quotedIdentifier(IMPORT_COMMIT_TABLE)} (` +
        "tx_id TEXT PRIMARY KEY, committed_at TEXT NOT NULL)",
    );
    db.prepare(
      `INSERT OR REPLACE INTO ${quotedIdentifier(IMPORT_COMMIT_TABLE)} (tx_id, committed_at) VALUES (?, ?)`,
    ).run(txId, new Date().toISOString());
  } catch (err) {
    if (active) db.exec("ROLLBACK");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("DETACH DATABASE imported_backup");
    throw new TypedError(
      "E_SERVER",
      "合并备份数据库失败",
      err instanceof Error ? err.message : String(err),
    );
  }

  const detach = (): void => {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("DETACH DATABASE imported_backup");
  };
  return {
    commit(): void {
      if (!active) return;
      db.exec("COMMIT");
      active = false;
      detach();
    },
    rollback(): void {
      if (active) {
        db.exec("ROLLBACK");
        active = false;
      }
      detach();
    },
  };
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

function publishStagedFiles(
  workspaceRootReal: string,
  stagedFiles: StagedImportFile[],
  journal: ImportJournal,
  deps: Pick<DataBackupHandlersDeps, "onDurabilityBoundary">,
): void {
  for (let index = 0; index < stagedFiles.length; index += 1) {
    const staged = stagedFiles[index];
    const entry = journal.entries[index];
    revalidateIdentities(staged.identities, staged.relativePath);
    safeTarget(workspaceRootReal, staged.relativePath);
    createPrivateParents(workspaceRootReal, staged.relativePath, journal.createdDirectories);
    revalidateIdentities(staged.identities, staged.relativePath);
    const target = lexicalDestination(workspaceRootReal, staged.relativePath);
    if (entry.existed) {
      const backupPath = lexicalDestination(journal.stagingRoot, entry.backupPath!);
      ensurePrivateDirectory(path.dirname(backupPath));
      copyNoFollow(target, backupPath);
      ensurePrivateFile(backupPath);
      syncFile(backupPath);
      syncDirectory(path.dirname(backupPath));
      durabilityBoundary(deps, "rollback-copy:" + entry.relativePath);
    }
    // Durable publication protocol: immutable rollback copy -> publishing journal -> rename and
    // parent-directory barrier -> published journal. The database marker commits only afterward.
    entry.state = "publishing";
    writeJournal(journal, deps);
    fs.renameSync(staged.stagedPath, target);
    syncFile(target);
    syncDirectory(path.dirname(target));
    durabilityBoundary(deps, "published-file:" + entry.relativePath);
    entry.state = "published";
    writeJournal(journal, deps);
  }
}

/** 完整应用数据备份：storage.db 是敏感应用数据；结构化文件会清理凭证，外部日志不纳入备份。 */
export function createDataBackupHandlers(deps: DataBackupHandlersDeps) {
  const exclusions = ["vault/**（凭证）", "backups/**（避免递归）", "外部日志下载路径"];

  return {
    async export(): Promise<BackupExportResult> {
      const suggestedName = `mx-jira-agent-backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      const parent = deps.selectExportDirectory
        ? await deps.selectExportDirectory(suggestedName)
        : deps.backupsRoot;
      if (!parent) return { canceled: true, path: "", fileCount: 0, excluded: exclusions };
      const workspaceRootReal = canonicalDirectory(deps.workspaceRoot, "工作区根目录");
      const parentReal = canonicalDirectory(parent, "备份导出目录");
      const backupRoot = lexicalDestination(parentReal, suggestedName);
      fs.mkdirSync(backupRoot, { recursive: false, mode: 0o700 });
      ensurePrivateDirectory(backupRoot);
      const backupRootReal = canonicalDirectory(backupRoot, "备份输出目录");
      const exportExclusions = [...exclusions];
      try {
        const databaseBackup = lexicalDestination(backupRootReal, DATABASE_FILE);
        await backup(deps.db, databaseBackup);
        ensurePrivateFile(databaseBackup);
        for (const relativePath of ROOT_FILES) {
          const source = lexicalDestination(workspaceRootReal, relativePath);
          if (!fs.existsSync(source)) continue;
          exportRegularFile(
            workspaceRootReal,
            source,
            backupRootReal,
            relativePath,
            exportExclusions,
          );
        }
        for (const directory of ROOT_DIRECTORIES) {
          exportDirectory(
            workspaceRootReal,
            lexicalDestination(workspaceRootReal, directory),
            backupRootReal,
            directory,
            exportExclusions,
          );
        }
        const manifest: BackupManifest = {
          format: FORMAT,
          version: VERSION,
          createdAt: new Date().toISOString(),
          files: collectFiles(backupRootReal),
          excluded: exportExclusions,
          sensitiveFiles: [{ path: DATABASE_FILE, label: SENSITIVE_APPLICATION_DATA }],
        };
        writeBackupFile(backupRootReal, MANIFEST_FILE, JSON.stringify(manifest, null, 2) + "\n");
        return {
          canceled: false,
          path: backupRootReal,
          fileCount: manifest.files.length,
          excluded: exportExclusions,
        };
      } catch (err) {
        fs.rmSync(backupRoot, { recursive: true, force: true });
        throw err;
      }
    },
    async import(): Promise<BackupImportResult> {
      if (!deps.selectImportDirectory) {
        throw new TypedError("E_VALIDATION", "当前环境不支持选择数据备份目录");
      }
      const workspaceRootReal = canonicalDirectory(deps.workspaceRoot, "工作区根目录");
      recoverInterruptedImport(workspaceRootReal, deps.db, deps);
      const sourceRoot = await deps.selectImportDirectory();
      if (!sourceRoot) {
        return {
          canceled: true,
          path: "",
          importedFiles: 0,
          mode: "merge",
          restartRequired: true,
          preservedFiles: [],
          skippedFiles: [],
        };
      }
      const sourceRootReal = canonicalDirectory(sourceRoot, "备份导入目录");
      rejectUnsafeTree(sourceRootReal);
      const manifest = readManifest(sourceRootReal);

      const stagingRoot = createPrivateStagingRoot(workspaceRootReal);
      let journal: ImportJournal | undefined;
      let transaction: DatabaseMergeTransaction | undefined;
      let committed = false;
      try {
        const stagedSourceRoot = stageManifestSources(sourceRootReal, manifest, stagingRoot, deps);
        const staged = stageImportFiles(
          stagedSourceRoot,
          workspaceRootReal,
          manifest,
          stagingRoot,
          deps,
        );
        const txId = crypto.randomUUID();
        journal = {
          format: "mx-data-backup-import-journal",
          version: 1,
          txId,
          stagingRoot,
          createdDirectories: [],
          entries: staged.files.map((file, index) => {
            const target = lexicalDestination(workspaceRootReal, file.relativePath);
            const existed = fs.existsSync(target);
            return {
              relativePath: file.relativePath,
              backupPath: existed ? path.posix.join("rollback", String(index)) : null,
              stagedSha256: file.stagedSha256,
              existed,
              originalMode: existed ? fs.lstatSync(target).mode & 0o7777 : null,
              state: "pending",
            };
          }),
        };
        writeJournal(journal, deps);
        transaction = beginDatabaseMerge(
          deps.db,
          lexicalDestination(stagedSourceRoot, DATABASE_FILE),
          txId,
        );
        publishStagedFiles(workspaceRootReal, staged.files, journal, deps);
        transaction.commit();
        transaction = undefined;
        committed = true;
        syncDatabaseFiles(workspaceRootReal);
        durabilityBoundary(deps, "database-commit-marker");
        // The committed marker is removed only after the recovery journal is durably deleted.
        cleanupJournal(journal, deps);
        try {
          removeCommitMarker(deps.db, txId);
          syncDatabaseFiles(workspaceRootReal);
          durabilityBoundary(deps, "commit-marker-cleaned");
        } catch {
          // A stale committed marker is harmless and can be removed by a later recovery pass.
        }
        deps.onImported?.();
        return {
          canceled: false,
          path: sourceRootReal,
          importedFiles: manifest.files.length,
          mode: "merge",
          restartRequired: true,
          preservedFiles: staged.preservedFiles,
          skippedFiles: staged.preservedFiles,
        };
      } catch (err) {
        if (committed) throw err;
        let rollbackError: unknown;
        if (journal) {
          try {
            rollbackPublishedFiles(workspaceRootReal, journal, deps);
          } catch (candidate) {
            rollbackError = candidate;
          }
        }
        try {
          transaction?.rollback();
        } catch (candidate) {
          rollbackError ??= candidate;
        }
        if (!rollbackError) {
          if (journal) cleanupJournal(journal, deps);
          else fs.rmSync(stagingRoot, { recursive: true, force: true });
        }
        if (rollbackError) {
          throw new TypedError(
            "E_SERVER",
            "数据导入失败且自动回滚未完成；下次导入将使用恢复标记继续恢复",
            rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          );
        }
        throw err;
      }
    },
  };
}
