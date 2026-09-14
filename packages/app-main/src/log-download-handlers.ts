import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@jira/shared-ipc";

export interface DownloadLogConfigView {
  root: string;
  configured: boolean;
}

export interface DownloadLogFileView {
  id: string;
  ticketKey: string;
  name: string;
  relativePath: string;
  size: number;
  modifiedAt: string;
}

export interface LogDownloadHandlersDeps {
  configFile: string;
  defaultRoot: string;
}

export interface DownloadLogCleanupResult {
  deleted: number;
  reclaimedBytes: number;
}

const TICKET_DIRECTORY = /^(?:\d{4}_)?([A-Za-z][A-Za-z0-9_]*-\d+)$/;

function readConfig(configFile: string): Record<string, unknown> {
  if (!fs.existsSync(configFile)) return {};
  try {
    const value = JSON.parse(fs.readFileSync(configFile, "utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("根节点不是对象");
    }
    return value as Record<string, unknown>;
  } catch {
    throw new TypedError("E_VALIDATION", "现有配置文件不是合法 JSON，无法保存日志下载路径");
  }
}

function writeConfig(configFile: string, config: Record<string, unknown>): void {
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n");
}

function configuredRoot(configFile: string): string | undefined {
  try {
    const workspace = readConfig(configFile).workspace;
    if (!workspace || typeof workspace !== "object" || Array.isArray(workspace)) return undefined;
    const downloads = (workspace as Record<string, unknown>).downloads;
    if (!downloads || typeof downloads !== "object" || Array.isArray(downloads)) return undefined;
    const root = (downloads as Record<string, unknown>).root;
    return typeof root === "string" && root.trim() ? path.resolve(root.trim()) : undefined;
  } catch {
    return undefined;
  }
}

/** 读取当前下载根目录；配置缺失或损坏时保持既有默认 Downloads 行为。 */
export function readConfiguredDownloadRoot(configFile: string, defaultRoot: string): string {
  return configuredRoot(configFile) ?? defaultRoot;
}

function contains(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative);
}

function collectLogFiles(root: string, ticketKey: string, directory: string): DownloadLogFileView[] {
  const files: DownloadLogFileView[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      files.push(...collectLogFiles(root, ticketKey, file));
      continue;
    }
    if (!entry.isFile()) continue;
    const stat = fs.statSync(file);
    const relativePath = path.relative(root, file);
    files.push({
      id: relativePath,
      ticketKey,
      name: entry.name,
      relativePath,
      size: stat.size,
      modifiedAt: stat.mtime.toISOString(),
    });
  }
  return files;
}

function listDownloadedLogs(root: string): DownloadLogFileView[] {
  try {
    if (!fs.existsSync(root)) return [];
    if (!fs.statSync(root).isDirectory()) {
      throw new TypedError("E_VALIDATION", "日志下载路径必须是目录: " + root);
    }
    const files = fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
      if (!entry.isDirectory() || entry.isSymbolicLink()) return [];
      const ticket = entry.name.match(TICKET_DIRECTORY)?.[1];
      if (!ticket) return [];
      return collectLogFiles(root, ticket, path.join(root, entry.name));
    });
    return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  } catch (err) {
    if (err instanceof TypedError) throw err;
    throw new TypedError("E_SERVER", "读取已下载日志失败", err instanceof Error ? err.message : String(err));
  }
}

function cleanupDownloadedLogs(root: string, retentionDays: number, maxDirMb: number): DownloadLogCleanupResult {
  if (!fs.existsSync(root)) return { deleted: 0, reclaimedBytes: 0 };
  if (!fs.statSync(root).isDirectory()) throw new TypedError("E_VALIDATION", "日志下载路径必须是目录: " + root);
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const files = listDownloadedLogs(root).map((file) => ({ ...file, modifiedMs: Date.parse(file.modifiedAt) }));
  let deleted = 0;
  let reclaimedBytes = 0;
  const remove = (file: DownloadLogFileView): void => {
    const target = path.resolve(root, file.relativePath);
    if (!contains(root, target)) return;
    try {
      const stat = fs.lstatSync(target);
      if (!stat.isFile() || stat.isSymbolicLink()) return;
      fs.unlinkSync(target);
      deleted += 1;
      reclaimedBytes += stat.size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
  const retained: DownloadLogFileView[] = [];
  for (const file of files) {
    if (file.modifiedMs < cutoff) remove(file);
    else retained.push(file);
  }
  const maxBytes = maxDirMb * 1024 * 1024;
  let total = retained.reduce((sum, file) => sum + file.size, 0);
  for (const file of [...retained].sort((a, b) => a.modifiedAt.localeCompare(b.modifiedAt))) {
    if (total <= maxBytes) break;
    remove(file);
    total -= file.size;
  }
  return { deleted, reclaimedBytes };
}

function readCleanupPolicy(configFile: string): { retentionDays: number; maxDirMb: number } {
  try {
    const logging = readConfig(configFile).logging;
    if (!logging || typeof logging !== "object" || Array.isArray(logging)) return { retentionDays: 7, maxDirMb: 500 };
    const values = logging as Record<string, unknown>;
    return {
      retentionDays: typeof values.retentionDays === "number" && Number.isSafeInteger(values.retentionDays) && values.retentionDays >= 1 ? values.retentionDays : 7,
      maxDirMb: typeof values.maxDirMb === "number" && Number.isSafeInteger(values.maxDirMb) && values.maxDirMb >= 1 ? values.maxDirMb : 500,
    };
  } catch {
    return { retentionDays: 7, maxDirMb: 500 };
  }
}

function validateDownloadRoot(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypedError("E_VALIDATION", "请输入日志下载路径");
  }
  const root = path.resolve(value.trim());
  let stat: fs.Stats;
  try {
    stat = fs.statSync(root);
  } catch {
    throw new TypedError("E_NOT_FOUND", "日志下载路径不存在: " + root);
  }
  if (!stat.isDirectory()) {
    throw new TypedError("E_VALIDATION", "日志下载路径必须是目录: " + root);
  }
  return root;
}

/** 设置页日志下载目录和已下载附件日志的安全管理。 */
export function createLogDownloadHandlers(deps: LogDownloadHandlersDeps) {
  const root = (): string => readConfiguredDownloadRoot(deps.configFile, deps.defaultRoot);

  return {
    getConfig(): DownloadLogConfigView {
      return { root: root(), configured: configuredRoot(deps.configFile) !== undefined };
    },
    saveConfig(payload: unknown): DownloadLogConfigView {
      const nextRoot = validateDownloadRoot((payload as { root?: unknown } | undefined)?.root);
      const config = readConfig(deps.configFile);
      const existingWorkspace = config.workspace;
      const workspace =
        existingWorkspace && typeof existingWorkspace === "object" && !Array.isArray(existingWorkspace)
          ? { ...(existingWorkspace as Record<string, unknown>) }
          : {};
      const existingDownloads = workspace.downloads;
      workspace.downloads =
        existingDownloads && typeof existingDownloads === "object" && !Array.isArray(existingDownloads)
          ? { ...(existingDownloads as Record<string, unknown>), root: nextRoot }
          : { root: nextRoot };
      config.workspace = workspace;
      writeConfig(deps.configFile, config);
      return { root: nextRoot, configured: true };
    },
    list(): DownloadLogFileView[] {
      return listDownloadedLogs(root());
    },
    /** Scheduler-only retention pass. It only touches validated ticket subtrees. */
    cleanup(): DownloadLogCleanupResult {
      const policy = readCleanupPolicy(deps.configFile);
      return cleanupDownloadedLogs(root(), policy.retentionDays, policy.maxDirMb);
    },
    delete(payload: unknown): { deleted: string[] } {
      const paths = (payload as { paths?: unknown } | undefined)?.paths;
      if (!Array.isArray(paths) || paths.length === 0 || !paths.every((item) => typeof item === "string")) {
        throw new TypedError("E_VALIDATION", "请选择至少一个日志文件");
      }
      const downloadRoot = root();
      if (!fs.existsSync(downloadRoot) || !fs.statSync(downloadRoot).isDirectory()) {
        throw new TypedError("E_NOT_FOUND", "日志下载路径不存在: " + downloadRoot);
      }
      const deleted: string[] = [];
      for (const relativePath of new Set(paths)) {
        const target = path.resolve(downloadRoot, relativePath);
        if (!contains(downloadRoot, target)) {
          throw new TypedError("E_VALIDATION", "日志文件路径超出下载目录");
        }
        const segments = path.relative(downloadRoot, target).split(path.sep);
        if (segments.length < 2 || !TICKET_DIRECTORY.test(segments[0]!)) {
          throw new TypedError("E_VALIDATION", "只能删除工单目录内的日志文件");
        }
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(target);
        } catch {
          throw new TypedError("E_NOT_FOUND", "日志文件不存在: " + relativePath);
        }
        if (!stat.isFile() && !stat.isSymbolicLink()) {
          throw new TypedError("E_VALIDATION", "只能删除日志文件: " + relativePath);
        }
        fs.unlinkSync(target);
        deleted.push(relativePath);
      }
      return { deleted };
    },
  };
}
