import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";

export interface PythonSkillAsset {
  path: string;
  content: string;
  sha256: string;
  size: number;
}

export interface DiscoverPythonSkillAssetsOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
}

const DEFAULT_MAX_FILES = 32;
const DEFAULT_MAX_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024;
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  "node_modules",
  "__pycache__",
]);

/** 在显式 Root 下发现 `SKILL.md` 所在目录；不跟随链接且跳过工具/缓存目录。 */
export function discoverSkillDirectories(
  sourceRoot: string,
  options: { maxDepth?: number; maxDirectories?: number } = {},
): string[] {
  if (!sourceRoot || !fs.existsSync(sourceRoot)) return [];
  const root = fs.realpathSync(sourceRoot);
  if (!fs.statSync(root).isDirectory()) return [];
  const maxDepth = options.maxDepth ?? 4;
  const maxDirectories = options.maxDirectories ?? 2048;
  const matches: string[] = [];
  let visited = 0;

  const visit = (directory: string, depth: number): void => {
    visited += 1;
    if (visited > maxDirectories) throw new Error(`Skill 目录扫描超过 ${maxDirectories} 个目录`);

    const skillFile = path.join(directory, "SKILL.md");
    try {
      const skillFileStat = fs.lstatSync(skillFile);
      if (skillFileStat.isFile() && !skillFileStat.isSymbolicLink()) matches.push(directory);
    } catch {
      // Missing or unreadable SKILL.md simply means this directory is not a package.
    }

    if (depth >= maxDepth) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        SKIPPED_DIRECTORIES.has(entry.name) ||
        entry.name.startsWith(".")
      ) {
        continue;
      }
      visit(path.join(directory, entry.name), depth + 1);
    }
  };

  visit(root, 0);
  return matches.sort((a, b) => a.localeCompare(b));
}

/** 在 agent-skill-loader 返回的 source_root 下查找唯一 Skill 目录。 */
export function findSkillDirectory(
  sourceRoot: string,
  skillName: string,
  options: { maxDepth?: number; maxDirectories?: number } = {},
): string | undefined {
  const matches = discoverSkillDirectories(sourceRoot, {
    maxDepth: options.maxDepth ?? 8,
    maxDirectories: options.maxDirectories,
  }).filter((directory) => path.basename(directory) === skillName);
  if (matches.length > 1) throw new Error(`Skill 目录不唯一: ${skillName}`);
  return matches[0];
}

/**
 * 读取 Skill 目录内的 Python 源文件，不跟随符号链接，也不执行代码。
 * 返回相对 Skill 根目录的 POSIX 路径，便于导入、审计和跨平台展示。
 */
export function discoverPythonSkillAssets(
  skillDirectory: string,
  options: DiscoverPythonSkillAssetsOptions = {},
): PythonSkillAsset[] {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const root = fs.realpathSync(skillDirectory);
  const assets: PythonSkillAsset[] = [];
  let totalBytes = 0;

  const visit = (directory: string): void => {
    const entries = fs
      .readdirSync(directory, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === "SKILL.md") continue;
      const absolute = path.join(directory, entry.name);
      const relative = path.relative(root, absolute);
      if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
        throw new Error(`Python Skill 文件越过目录边界: ${entry.name}`);
      }
      if (entry.isSymbolicLink()) {
        throw new Error(`Python Skill 不允许符号链接: ${relative}`);
      }
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name) && !entry.name.startsWith(".")) visit(absolute);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLocaleLowerCase().endsWith(".py")) continue;
      const stat = fs.statSync(absolute);
      if (stat.size > maxFileBytes) {
        throw new Error(`Python Skill 脚本不能超过 ${maxFileBytes} 字节: ${relative}`);
      }
      totalBytes += stat.size;
      if (totalBytes > maxTotalBytes) {
        throw new Error(`Python Skill 脚本总大小不能超过 ${maxTotalBytes} 字节`);
      }
      if (assets.length >= maxFiles) {
        throw new Error(`Python Skill 脚本不能超过 ${maxFiles} 个`);
      }
      const content = fs.readFileSync(absolute, "utf8");
      assets.push({
        path: relative.split(path.sep).join("/"),
        content,
        sha256: createHash("sha256").update(content).digest("hex"),
        size: stat.size,
      });
    }
  };

  visit(root);
  return assets;
}
