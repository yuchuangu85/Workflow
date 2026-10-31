import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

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

export function writeJson(file, value) {
  directory(path.dirname(file), { create: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  fs.renameSync(temporary, file);
}

export function readJson(file) {
  const stat = fs.lstatSync(file);
  requireValue(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 8 * 1024 * 1024, "JSON 文件无效或过大");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/** Trusted local adapter, no shell interpolation, bounded output and process-tree termination. */
export async function runProcess(command, args, options = {}) {
  const { cwd, input = "", timeoutMs = 120_000, maxOutputBytes = 4 * 1024 * 1024, signal, env = process.env } = options;
  requireValue(typeof command === "string" && command.length > 0 && Array.isArray(args) && args.every(arg => typeof arg === "string"), "无效命令配置");
  requireValue(!signal?.aborted, "执行已取消");
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, shell: false, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
    const output = { stdout: [], stderr: [] };
    let bytes = 0;
    let failure;
    let termination;
    const terminate = () => {
      if (termination) return;
      if (process.platform === "win32") child.kill();
      else { try { process.kill(-child.pid, "SIGTERM"); } catch { /* already exited */ } }
      termination = new Promise(done => setTimeout(() => {
        if (process.platform === "win32") child.kill("SIGKILL");
        else { try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ } }
        done();
      }, 300));
    };
    const fail = message => { failure ??= new Error(message); terminate(); };
    const abort = () => fail("执行已取消");
    const timer = setTimeout(() => fail("Skill/验证命令超时，已请求终止进程组"), timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    for (const channel of ["stdout", "stderr"]) child[channel].on("data", chunk => {
      bytes += chunk.length;
      if (bytes > maxOutputBytes) fail("Skill/验证输出超过上限");
      else output[channel].push(chunk);
    });
    child.stdin.on("error", error => { if (error.code !== "EPIPE") fail("Skill stdin 写入失败"); });
    child.on("error", () => { failure ??= new Error(`无法启动命令: ${path.basename(command)}`); });
    child.on("close", async code => {
      clearTimeout(timer);
      // A direct child can exit before its TERM-ignoring descendants. Settle the group first.
      if (termination) await termination;
      signal?.removeEventListener("abort", abort);
      // Do not propagate command output on failure: scripts may print credentials.
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`命令 ${path.basename(command)} 失败，exit=${code}`));
      else resolve({ stdout: Buffer.concat(output.stdout).toString("utf8"), stderr: Buffer.concat(output.stderr).toString("utf8"), code });
    });
    child.stdin.end(input);
  });
}
