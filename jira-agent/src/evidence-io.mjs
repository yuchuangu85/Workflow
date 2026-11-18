import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

export function requireValue(condition, message) {
  if (!condition) throw new Error(message);
}

export function ticketKey(value) {
  const key = String(value ?? "").trim().toUpperCase();
  requireValue(/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(key) && key.length <= 120, "需要合法 Jira 单号，例如 LAUNCHER-123");
  return key;
}

export function hash(value) { return createHash("sha256").update(value).digest("hex"); }

/** Reject symlinks in every existing component, including an absolute root's parents. */
export function directory(value, { create = false } = {}) {
  const absolute = path.resolve(value);
  const root = path.parse(absolute).root;
  let cursor = root;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part);
    if (!fs.existsSync(cursor)) {
      // existsSync follows links; lstat still rejects a dangling symlink before mkdir.
      try { fs.lstatSync(cursor); throw new Error(`拒绝符号链接: ${cursor}`); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      requireValue(create, `目录不存在: ${cursor}`);
      fs.mkdirSync(cursor, { mode: 0o700 });
    }
    const stat = fs.lstatSync(cursor);
    requireValue(stat.isDirectory() && !stat.isSymbolicLink(), `不是可信普通目录: ${cursor}`);
  }
  return absolute;
}

export function inside(root, file) {
  const relative = path.relative(root, file);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

export function localFile(root, value) {
  requireValue(typeof value === "string" && value.length > 0, "缺少产物路径");
  const file = path.resolve(root, value);
  requireValue(inside(root, file), "产物路径越过当前运行目录");
  directory(path.dirname(file));
  const stat = fs.lstatSync(file);
  requireValue(stat.isFile() && !stat.isSymbolicLink(), "产物必须是普通文件");
  return file;
}

export async function fileHash(file) {
  const before = fs.lstatSync(file);
  requireValue(before.isFile() && !before.isSymbolicLink(), "不能 hash 非普通文件");
  const digest = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) digest.update(chunk);
  const after = fs.lstatSync(file);
  requireValue(before.ino === after.ino && before.dev === after.dev && before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs, "hash 期间文件发生变化");
  return digest.digest("hex");
}
