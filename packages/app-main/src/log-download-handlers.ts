import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@mx/shared-ipc";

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

const TICKET_DIRECTORY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;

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
      if (!entry.isDirectory() || entry.isSymbolicLink() || !TICKET_DIRECTORY.test(entry.name)) return [];
      return collectLogFiles(root, entry.name, path.join(root, entry.name));
    });
    return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
  } catch (err) {
    if (err instanceof TypedError) throw err;
    throw new TypedError("E_SERVER", "读取已下载日志失败", err instanceof Error ? err.message : String(err));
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
