import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@jira/shared-ipc";

function isAbsoluteAnyPlatform(value: string): boolean {
  return path.isAbsolute(value) || path.win32.isAbsolute(value) || path.posix.isAbsolute(value);
}

export function validateRepoRelativePath(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new TypedError("E_VALIDATION", "源码路径必须是非空相对路径");
  }
  const normalized = value.replaceAll("\\", "/");
  if (isAbsoluteAnyPlatform(normalized)) throw new TypedError("E_VALIDATION", "源码路径不能是绝对路径");
  if (normalized.split("/").some((segment) => segment === "..")) {
    throw new TypedError("E_VALIDATION", "源码路径不能包含 ..");
  }
  return normalized;
}

function contained(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

/** 解析本地源码文件，并拒绝任一路径组件的符号链接。 */
export function resolveRepoFile(root: string, relativePath: string): string {
  const relative = validateRepoRelativePath(relativePath);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    throw new TypedError("E_NOT_FOUND", "源码仓库不存在: " + root);
  }
  const full = path.resolve(realRoot, relative);
  if (!contained(realRoot, full)) throw new TypedError("E_VALIDATION", "源码路径超出仓库根目录");
  const parts = path.relative(realRoot, full).split(path.sep).filter(Boolean);
  let current = realRoot;
  for (const part of parts) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) throw new TypedError("E_NOT_FOUND", "文件不存在: " + relativePath);
    if (stat.isSymbolicLink()) throw new TypedError("E_VALIDATION", "源码路径不能经过符号链接: " + relativePath);
    const real = fs.realpathSync(current);
    if (!contained(realRoot, real)) throw new TypedError("E_VALIDATION", "源码路径超出仓库根目录");
  }
  const stat = fs.statSync(full);
  if (!stat.isFile()) throw new TypedError("E_VALIDATION", "源码路径不是文件: " + relativePath);
  return full;
}
