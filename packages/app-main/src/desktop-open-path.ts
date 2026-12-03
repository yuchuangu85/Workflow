import * as fs from "node:fs";
import * as path from "node:path";
import { TypedError } from "@jira/shared-ipc";

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Both lexical and real containment are required; a nested junction cannot widen the grant. */
export function allowedDesktopPath(target: string, allowedRoots: readonly string[]): string {
  const resolved = path.resolve(target);
  let canonical: string;
  try {
    if (fs.lstatSync(resolved).isSymbolicLink()) throw new Error("link");
    canonical = fs.realpathSync(resolved);
  } catch {
    throw new TypedError("E_PERMISSION", "只能打开存在且非符号链接的授权文件或目录");
  }
  const allowed = allowedRoots.some((root) => {
    const absolute = path.resolve(root);
    if (!within(absolute, resolved)) return false;
    try { return within(fs.realpathSync(absolute), canonical); } catch { return false; }
  });
  if (!allowed) throw new TypedError("E_PERMISSION", "只能打开应用工作区或设置中的日志下载目录");
  return canonical;
}
