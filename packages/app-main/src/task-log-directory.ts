import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { TypedError } from "@jira/shared-ipc";

interface Entry {
  relative: string;
  stat: fs.BigIntStats;
  kind: "directory" | "file" | "unsafe";
}

interface Snapshot {
  directory: string;
  digest: string;
  entryCount: number;
  logFiles: string[];
}

const samePath = (first: string, second: string): boolean => path.relative(first, second) === "";
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
const sameIdentity = (a: fs.BigIntStats, b: fs.BigIntStats): boolean => a.dev === b.dev && a.ino === b.ino;
const stat = (filename: string): fs.BigIntStats => fs.lstatSync(filename, { bigint: true });
const version = (value: fs.BigIntStats): string => [value.dev, value.ino, value.mode, value.size, value.mtimeNs, value.ctimeNs].join(":");

function changed(): never {
  throw new TypedError("E_GATE_REQUIRED", "当前 Jira 日志目录已变化，请重新确认");
}

function scan(downloadRoot: string, ticketKey: string): (Snapshot & { rootStat: fs.BigIntStats; entries: Entry[] }) | null {
  // An issue key is a single folder name, not input to filesystem traversal.
  if (!/^[A-Z0-9][A-Z0-9_-]*$/i.test(ticketKey) || Buffer.byteLength(ticketKey) > 255) {
    throw new TypedError("E_VALIDATION", "Jira 工单号不能作为安全的日志目录名");
  }
  let directory: string;
  let rootStat: fs.BigIntStats;
  try {
    const root = fs.realpathSync(path.resolve(downloadRoot));
    directory = path.join(root, ticketKey);
    rootStat = stat(directory);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || !samePath(fs.realpathSync(directory), directory)) {
      throw new TypedError("E_VALIDATION", "当前 Jira 的日志路径必须是下载根目录下的实际目录");
    }
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }

  const entries: Entry[] = [];
  const logFiles: string[] = [];
  const hash = createHash("sha256");
  hash.update(JSON.stringify([directory, version(rootStat)]));
  const walk = (relative: string, depth: number): void => {
    if (depth > 64) throw new TypedError("E_VALIDATION", "当前 Jira 日志目录嵌套过深，无法安全检查");
    const folder = path.join(directory, relative);
    if (!samePath(fs.realpathSync(folder), folder)) changed();
    for (const name of fs.readdirSync(folder).sort()) {
      if (entries.length >= 20_000) throw new TypedError("E_VALIDATION", "当前 Jira 日志目录条目过多，无法安全检查");
      const child = path.join(relative, name);
      const childStat = stat(path.join(directory, child));
      const kind = childStat.isSymbolicLink() ? "unsafe" : childStat.isDirectory() ? "directory" : childStat.isFile() ? "file" : "unsafe";
      // Preserve pre-order so deletion can remove leaves before their parents.
      entries.push({ relative: child, stat: childStat, kind });
      hash.update(JSON.stringify([child, kind, version(childStat)]));
      if (kind === "directory") walk(child, depth + 1);
      else if (kind === "file" && /\.(?:log|txt|gz)$/i.test(name)) logFiles.push(child.split(path.sep).join("/"));
    }
  };
  walk("", 0);
  const current = stat(directory);
  if (!current.isDirectory() || version(current) !== version(rootStat)) changed();
  return entries.length ? { directory, rootStat, entries, entryCount: entries.length, digest: hash.digest("hex"), logFiles } : null;
}

export function inspectTaskLogFolder(downloadRoot: string, ticketKey: string): Snapshot | null {
  const snapshot = scan(downloadRoot, ticketKey);
  if (!snapshot) return null;
  const { directory, digest, entryCount, logFiles } = snapshot;
  return { directory, digest, entryCount, logFiles };
}

export function clearTaskLogFolder(downloadRoot: string, ticketKey: string, expectedDigest: string): void {
  if (!/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(ticketKey)) {
    throw new TypedError("E_VALIDATION", "只有标准 Jira 工单号可以清空日志目录");
  }
  const snapshot = scan(downloadRoot, ticketKey);
  if (!snapshot || snapshot.digest !== expectedDigest) changed();
  const { directory, entries, rootStat } = snapshot;
  if (entries.some((entry) => entry.kind === "unsafe")) {
    throw new TypedError("E_VALIDATION", "当前 Jira 日志目录包含链接或特殊文件，未清空目录");
  }
  for (const entry of entries.reverse()) {
    const target = path.resolve(directory, entry.relative);
    const relative = path.relative(directory, target);
    const currentRoot = stat(directory);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ||
      !currentRoot.isDirectory() || currentRoot.isSymbolicLink() || !sameIdentity(currentRoot, rootStat) ||
      !samePath(fs.realpathSync(target), target)) changed();
    const current = stat(target);
    if (current.isSymbolicLink() || !sameIdentity(current, entry.stat)) changed();
    if (entry.kind === "directory" && current.isDirectory()) fs.rmdirSync(target);
    else if (entry.kind === "file" && current.isFile() && version(current) === version(entry.stat)) fs.unlinkSync(target);
    else changed();
  }
  const currentRoot = stat(directory);
  if (!currentRoot.isDirectory() || !sameIdentity(currentRoot, rootStat) ||
    !samePath(fs.realpathSync(directory), directory) || fs.readdirSync(directory).length !== 0) changed();
}
