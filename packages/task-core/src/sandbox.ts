// File Sandbox（主设计 §14.2）：限定工作副本白名单写入，拒 .git 内与符号链接逃逸。
import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@jira/shared-ipc";

function isAbsoluteAnyPlatform(value: string): boolean {
  return path.isAbsolute(value) || path.win32.isAbsolute(value) || path.posix.isAbsolute(value);
}

/** 只接受工作区相对路径；反斜杠也按分隔符处理，避免跨平台绕过。 */
export function validateRelativePath(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new TypedError("E_SANDBOX_DENIED", "路径必须是非空相对路径");
  }
  const normalized = value.replaceAll("\\", "/");
  if (isAbsoluteAnyPlatform(normalized)) {
    throw new TypedError("E_SANDBOX_DENIED", "禁止使用绝对路径: " + value);
  }
  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "..")) {
    throw new TypedError("E_SANDBOX_DENIED", "禁止使用父级路径: " + value);
  }
  return normalized;
}

function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

function assertRealContained(realRoot: string, candidate: string, message: string): void {
  if (!isContained(realRoot, candidate)) {
    throw new TypedError("E_SANDBOX_DENIED", message);
  }
}

/** 检查所有已存在的路径组件，不跟随越界符号链接。 */
function assertExistingComponents(full: string, realRoot: string, includeTarget: boolean): void {
  const relative = path.relative(realRoot, full);
  const parts = relative ? relative.split(path.sep) : [];
  let current = realRoot;
  const count = includeTarget ? parts.length : Math.max(0, parts.length - 1);
  for (let index = 0; index < count; index += 1) {
    current = path.join(current, parts[index]!);
    if (!fs.existsSync(current) && !fs.lstatSync(current, { throwIfNoEntry: false })) continue;
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) {
      throw new TypedError("E_SANDBOX_DENIED", "禁止使用符号链接路径: " + current);
    }
    assertRealContained(realRoot, fs.realpathSync(current), "符号链接逃逸被拒绝: " + current);
  }
}

export class FileSandbox {
  constructor(private readonly allowedRoots: string[]) {}

  private resolve(relPath: string): { root: string; full: string; relative: string } {
    const relative = validateRelativePath(relPath);
    for (const configuredRoot of this.allowedRoots) {
      let realRoot: string;
      try {
        realRoot = fs.realpathSync(configuredRoot);
      } catch {
        continue;
      }
      const full = path.resolve(realRoot, relative);
      if (isContained(realRoot, full)) return { root: realRoot, full, relative };
    }
    throw new TypedError("E_SANDBOX_DENIED", "路径不在工作副本内: " + relPath);
  }

  private assertSafe(full: string, root: string, includeTarget = true): void {
    if (path.relative(root, full).split(path.sep).includes(".git")) {
      throw new TypedError("E_SANDBOX_DENIED", "禁止写入 .git 目录");
    }
    assertExistingComponents(full, root, includeTarget);
    const targetStat = fs.lstatSync(full, { throwIfNoEntry: false });
    if (targetStat) {
      if (targetStat.isSymbolicLink()) throw new TypedError("E_SANDBOX_DENIED", "禁止使用符号链接路径: " + full);
      assertRealContained(root, fs.realpathSync(full), "路径不在工作副本内: " + full);
    }
  }

  write(relPath: string, content: string): void {
    const { root, full } = this.resolve(relPath);
    this.assertSafe(full, root, false);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    // mkdir 后重新检查，覆盖目录创建阶段的符号链接替换/TOCTOU。
    this.assertSafe(full, root, false);
    if (fs.lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new TypedError("E_SANDBOX_DENIED", "禁止覆盖符号链接: " + relPath);
    }
    const temporary = path.join(
      path.dirname(full),
      `.${path.basename(full)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    try {
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW ?? 0);
      const fd = fs.openSync(temporary, flags, 0o600);
      try {
        fs.writeFileSync(fd, content, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      this.assertSafe(full, root, false);
      if (fs.lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new TypedError("E_SANDBOX_DENIED", "禁止覆盖符号链接: " + relPath);
      }
      fs.renameSync(temporary, full);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  read(relPath: string): string {
    const { root, full } = this.resolve(relPath);
    this.assertSafe(full, root, true);
    if (!fs.lstatSync(full, { throwIfNoEntry: false })) throw new TypedError("E_NOT_FOUND", "文件不存在: " + relPath);
    if (!fs.lstatSync(full).isFile()) throw new TypedError("E_VALIDATION", "路径不是文件: " + relPath);
    return fs.readFileSync(full, "utf8");
  }
}

// zip-slip 防护：解压条目名校验（主设计 §8 N4）。
export function isSafeExtractPath(entryName: string): boolean {
  if (typeof entryName !== "string" || entryName.includes("\0")) return false;
  const normalized = entryName.replaceAll("\\", "/");
  if (isAbsoluteAnyPlatform(normalized)) return false;
  return !normalized.split("/").some((segment) => segment === "..");
}
