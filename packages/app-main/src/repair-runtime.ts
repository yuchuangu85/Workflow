import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TypedError } from "@jira/shared-ipc";

export interface RepairRepository {
  id: string;
  path: string;
  branch?: string;
}

export interface PreparedRepairWorkspace {
  repositoryId: string;
  sourcePath: string;
  workspace: string;
  branch: string;
  baseHead: string;
  remote: string;
  /** Captured remote URL: recovery must not push through a renamed remote. */
  remoteUrl?: string;
}

export interface RepairDiff {
  patch: string;
  stat: string;
  files: string[];
  nameStatus: string;
  sha256: string;
}

export interface RepairCommit {
  hash: string;
  shortHash: string;
  subject: string;
  message: string;
  branch: string;
}

export interface RepairPush {
  remote: string;
  branch: string;
  commitHash: string;
  pushedAt: string;
}

export interface RepairWorkspace {
  prepare(input: {
    taskId: string;
    repository: RepairRepository;
    allowedFiles: string[];
    branch?: string;
    expectedBaseHead?: string;
    authorize?: () => void;
  }): Promise<PreparedRepairWorkspace>;
  applyPatch(input: {
    workspace: PreparedRepairWorkspace;
    patch: string;
    allowedFiles: string[];
    authorize?: () => void;
  }): Promise<RepairDiff>;
  diff(input: { workspace: PreparedRepairWorkspace }): Promise<RepairDiff>;
  commit(input: {
    workspace: PreparedRepairWorkspace;
    message: string;
    allowedFiles: string[];
    operationKey?: string;
    expectedPatchSha256?: string;
    authorize?: () => void;
  }): Promise<RepairCommit>;
  validateRecovery?(input: {
    workspace: PreparedRepairWorkspace;
    expectedPatchSha256?: string;
    expectedCommitHash?: string;
    expectedRemoteUrl?: string;
  }): Promise<void>;
  reconcileCommit?(input: {
    workspace: PreparedRepairWorkspace;
    operationKey: string;
  }): Promise<RepairCommit | null>;
  push(input: {
    workspace: PreparedRepairWorkspace;
    remote: string;
    branch: string;
    commitHash: string;
    authorize?: () => void;
  }): Promise<RepairPush>;
  reconcilePush?(input: {
    workspace: PreparedRepairWorkspace;
    remote: string;
    branch: string;
    commitHash: string;
  }): Promise<RepairPush | null>;
}

export interface ValidationCommand {
  command: string;
  args?: string[];
  label?: string;
  timeoutMs?: number;
}

export interface ValidationCommandResult {
  command: string;
  args: string[];
  label?: string;
  cwd: string;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  logFile: string;
  passed: boolean;
}

export interface ValidationRunner {
  run(input: {
    taskId: string;
    cwd: string;
    commands: readonly ValidationCommand[];
    logRoot: string;
  }): Promise<{ passed: boolean; commands: ValidationCommandResult[] }>;
}

function runFile(
  cwd: string,
  command: string,
  args: string[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        cwd,
        shell: false,
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 16 * 1024 * 1024,
        ...(options.env ? { env: options.env } : {}),
      },
      (error, stdout, stderr) => {
        if (!error) return resolve({ stdout, stderr, exitCode: 0 });
        const exitCode = typeof error.code === "number" ? error.code : 1;
        const wrapped = new Error((stderr || stdout || error.message).trim() || "命令执行失败");
        Object.assign(wrapped, { stdout, stderr, exitCode });
        reject(wrapped);
      },
    );
  });
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await runFile(cwd, "git", args);
  return result.stdout.trim();
}

const OPERATION_KEY_TRAILER = "Workflow-Operation-Key";

function validatedOperationKey(operationKey: string): string {
  const hasControlCharacter = [...operationKey].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
  if (!operationKey || operationKey !== operationKey.trim() || hasControlCharacter) {
    throw new TypedError("E_VALIDATION", "无效 Workflow operation key");
  }
  return operationKey;
}

function validatedCommitHash(commitHash: string): string {
  if (!/^[0-9a-f]{40}$/.test(commitHash)) throw new TypedError("E_VALIDATION", "无效 Git commit hash");
  return commitHash;
}

function validatedPatchSha256(sha256: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new TypedError("E_VALIDATION", "无效 patch SHA-256");
  return sha256;
}

function persistedRealPath(value: string, label: string): string {
  const persisted = path.resolve(value);
  try {
    if (!fs.statSync(persisted).isDirectory()) throw new Error("not a directory");
    const actual = fs.realpathSync(persisted);
    if (actual !== persisted) throw new Error("realpath mismatch");
    return actual;
  } catch {
    throw new TypedError("E_TASK_STATE", `${label}路径不存在或身份已变化`);
  }
}

async function gitCommonDir(cwd: string): Promise<string> {
  const commonDir = await git(cwd, ["rev-parse", "--git-common-dir"]);
  return fs.realpathSync(path.resolve(cwd, commonDir));
}

async function validatedBranch(cwd: string, branch: string): Promise<string> {
  if (!branch || branch.startsWith("-")) throw new TypedError("E_VALIDATION", "无效 Git branch");
  try {
    await git(cwd, ["check-ref-format", "--branch", branch]);
  } catch {
    throw new TypedError("E_VALIDATION", "无效 Git branch");
  }
  return branch;
}

function validatedRemote(remote: string): string {
  if (!remote || remote.startsWith("-")) throw new TypedError("E_VALIDATION", "无效 Git remote");
  return remote;
}

/** Bind every remote read/write to the URL captured when the isolated worktree was created. */
async function assertCurrentRemoteIdentity(workspace: PreparedRepairWorkspace, requestedRemote: string): Promise<string> {
  const remote = validatedRemote(requestedRemote);
  const persistedRemote = validatedRemote(workspace.remote);
  if (remote !== persistedRemote) {
    throw new TypedError("E_TASK_STATE", "待推送 remote 与持久化 remote 不一致");
  }
  const persistedRemoteUrl = workspace.remoteUrl;
  if (!persistedRemoteUrl) {
    throw new TypedError("E_TASK_STATE", "修复工作区缺少持久化 remote URL，拒绝访问远端");
  }
  let currentRemoteUrl: string;
  let pushUrl: string;
  try {
    currentRemoteUrl = await git(workspace.workspace, ["remote", "get-url", "--all", persistedRemote]);
    pushUrl = await git(workspace.workspace, ["remote", "get-url", "--push", "--all", persistedRemote]);
  } catch {
    throw new TypedError("E_TASK_STATE", "无法读取修复工作区 remote URL，拒绝访问远端");
  }
  if (currentRemoteUrl !== persistedRemoteUrl) {
    throw new TypedError("E_TASK_STATE", "修复工作区 remote URL 与持久化身份不一致，拒绝访问远端");
  }
  if (pushUrl !== persistedRemoteUrl) {
    throw new TypedError("E_TASK_STATE", "remote pushurl 与持久化身份不一致，拒绝访问远端");
  }
  return persistedRemoteUrl;
}

function commitMessageWithOperationKey(message: string, operationKey?: string): string {
  if (operationKey === undefined) return message;
  if (!message.trim()) throw new TypedError("E_VALIDATION", "Git commit message 不能为空");
  const key = validatedOperationKey(operationKey);
  if (message.split(/\r?\n/).some((line) => line.startsWith(`${OPERATION_KEY_TRAILER}:`))) {
    throw new TypedError("E_VALIDATION", `提交消息不能自行包含 ${OPERATION_KEY_TRAILER} trailer`);
  }
  return `${message.trimEnd()}\n\n${OPERATION_KEY_TRAILER}: ${key}`;
}

function hasUniqueOperationKeyTrailer(message: string, operationKey: string): boolean {
  const paragraphs = message.trimEnd().split(/\n[ \t]*\n/);
  const trailerLines = (paragraphs.at(-1) ?? "").split("\n");
  if (!trailerLines.every((line) => /^[A-Za-z0-9-]+: .+$/.test(line))) return false;
  const operationTrailers = trailerLines.filter((line) => line.startsWith(`${OPERATION_KEY_TRAILER}:`));
  return operationTrailers.length === 1 && operationTrailers[0] === `${OPERATION_KEY_TRAILER}: ${operationKey}`;
}

async function readCommit(cwd: string, hash: string, branch: string): Promise<RepairCommit> {
  const [subject, message] = await Promise.all([
    git(cwd, ["show", "-s", "--format=%s", hash]),
    git(cwd, ["show", "-s", "--format=%B", hash]),
  ]);
  return { hash, shortHash: hash.slice(0, 8), subject, message, branch };
}

function safeRelativeFile(file: string): string {
  if (!file || path.isAbsolute(file)) throw new TypedError("E_VALIDATION", `修复文件必须是相对路径: ${file}`);
  const normalized = path.posix.normalize(file.replaceAll("\\", "/"));
  if (normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.includes("/.git/") || normalized === ".git" || normalized.startsWith(".git/")) {
    throw new TypedError("E_VALIDATION", `修复文件越过工作区边界: ${file}`);
  }
  return normalized;
}

function allowedSet(files: string[]): Set<string> {
  return new Set(files.map(safeRelativeFile));
}

function assertFilesAllowed(files: string[], allowed: Set<string>): void {
  for (const file of files) {
    if (!allowed.has(safeRelativeFile(file))) {
      throw new TypedError("E_VALIDATION", `Patch 修改了未批准文件: ${file}`);
    }
  }
}

function assertNoSymlinkEscape(workspace: string, files: string[]): void {
  const root = fs.realpathSync(workspace);
  for (const file of files) {
    let cursor = path.resolve(workspace, safeRelativeFile(file));
    while (!fs.existsSync(cursor) && cursor !== path.dirname(cursor)) cursor = path.dirname(cursor);
    const resolved = fs.realpathSync(cursor);
    const relative = path.relative(root, resolved);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new TypedError("E_VALIDATION", `Patch 通过符号链接越过工作区边界: ${file}`);
    }
  }
}

function parseNameStatus(value: string): string[] {
  return value
    .split("\n")
    .map((line) => line.trim().split("\t").at(-1))
    .filter((file): file is string => Boolean(file));
}

async function readDiff(workspace: PreparedRepairWorkspace): Promise<RepairDiff> {
  // `git diff` excludes newly created files until they receive intent-to-add.
  // Marking the isolated worktree only (not the user's checkout) keeps additions in the real diff.
  await git(workspace.workspace, ["add", "-N", "--", "."]);
  const [patch, stat, nameStatus] = await Promise.all([
    git(workspace.workspace, ["diff", "--binary"]),
    git(workspace.workspace, ["diff", "--stat"]),
    git(workspace.workspace, ["diff", "--name-status"]),
  ]);
  const files = parseNameStatus(nameStatus);
  return {
    patch,
    stat,
    files,
    nameStatus,
    sha256: createHash("sha256").update(patch).digest("hex"),
  };
}

export class GitRepairWorkspace implements RepairWorkspace {
  constructor(private readonly root: string) {}

  async prepare(input: {
    taskId: string;
    repository: RepairRepository;
    allowedFiles: string[];
    branch?: string;
    expectedBaseHead?: string;
    authorize?: () => void;
  }): Promise<PreparedRepairWorkspace> {
    const requestedSourcePath = path.resolve(input.repository.path);
    if (!fs.existsSync(path.join(requestedSourcePath, ".git"))) {
      throw new TypedError("E_VALIDATION", `源码目录不是 Git 仓库: ${requestedSourcePath}`);
    }
    const sourcePath = fs.realpathSync(requestedSourcePath);
    if (!fs.existsSync(path.join(sourcePath, ".git"))) {
      throw new TypedError("E_VALIDATION", `源码目录不是 Git 仓库: ${sourcePath}`);
    }
    allowedSet(input.allowedFiles);
    const baseHead = await git(sourcePath, ["rev-parse", "HEAD"]);
    if (input.expectedBaseHead && baseHead !== input.expectedBaseHead) {
      throw new TypedError("E_TASK_STATE", "源码 HEAD 与自动授权基线不一致，请重新创建任务");
    }
    const branch = input.branch
      ? await validatedBranch(sourcePath, input.branch)
      : `fix/${input.taskId.replace(/[^A-Za-z0-9._-]/g, "-")}-${randomUUID().slice(0, 8)}`;
    const workspace = path.join(path.resolve(this.root), `${input.taskId.replace(/[^A-Za-z0-9._-]/g, "-")}-${randomUUID()}`);
    fs.mkdirSync(path.dirname(workspace), { recursive: true });
    input.authorize?.();
    await git(sourcePath, ["worktree", "add", "-b", branch, workspace, baseHead]);
    const remote = "origin";
    let remoteUrl: string | undefined;
    try {
      remoteUrl = await git(sourcePath, ["remote", "get-url", remote]);
    } catch {
      // 无 origin 时保留 origin；push/recovery 会明确拒绝缺少持久化 remote identity 的检查点。
    }
    return {
      repositoryId: input.repository.id,
      sourcePath,
      workspace: fs.realpathSync(workspace),
      branch,
      baseHead,
      remote,
      ...(remoteUrl ? { remoteUrl } : {}),
    };
  }

  async validateRecovery(input: {
    workspace: PreparedRepairWorkspace;
    expectedPatchSha256?: string;
    expectedCommitHash?: string;
    expectedRemoteUrl?: string;
  }): Promise<void> {
    const persisted = input.workspace;
    const workspacePath = persistedRealPath(persisted.workspace, "修复工作区");
    const sourcePath = persistedRealPath(persisted.sourcePath, "源码目录");
    const branch = await validatedBranch(workspacePath, persisted.branch);
    const baseHead = validatedCommitHash(persisted.baseHead);
    const expectedPatchSha256 = input.expectedPatchSha256 === undefined
      ? undefined
      : validatedPatchSha256(input.expectedPatchSha256);
    const expectedCommitHash = input.expectedCommitHash === undefined
      ? undefined
      : validatedCommitHash(input.expectedCommitHash);
    const expectedRemoteUrl = input.expectedRemoteUrl;
    if (expectedRemoteUrl !== undefined && (!expectedRemoteUrl.trim() || expectedRemoteUrl !== expectedRemoteUrl.trim())) {
      throw new TypedError("E_VALIDATION", "无效持久化 remote URL");
    }

    try {
      const [workspaceCommonDir, sourceCommonDir, currentBranch, head] = await Promise.all([
        gitCommonDir(workspacePath),
        gitCommonDir(sourcePath),
        git(workspacePath, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
        git(workspacePath, ["rev-parse", "HEAD"]),
      ]);
      if (workspaceCommonDir !== sourceCommonDir) {
        throw new TypedError("E_TASK_STATE", "修复工作区与源码目录不属于同一 Git 仓库");
      }
      if (currentBranch !== branch) {
        throw new TypedError("E_TASK_STATE", "修复工作区分支与持久化分支不一致");
      }
      await git(workspacePath, ["merge-base", "--is-ancestor", baseHead, head]);
      if (expectedPatchSha256 !== undefined) {
        if (head !== baseHead) {
          throw new TypedError("E_TASK_STATE", "存在未提交 patch 时修复工作区 HEAD 必须与持久化基线一致");
        }
        const currentDiff = await readDiff({ ...persisted, workspace: workspacePath, sourcePath });
        if (currentDiff.sha256 !== expectedPatchSha256) {
          throw new TypedError("E_TASK_STATE", "修复工作区 diff 与持久化 SHA-256 不一致");
        }
      }
      if (expectedCommitHash !== undefined && head !== expectedCommitHash) {
        throw new TypedError("E_TASK_STATE", "修复工作区 HEAD 与持久化 commit 不一致");
      }
      if (expectedRemoteUrl !== undefined) {
        const currentRemoteUrl = await git(workspacePath, ["remote", "get-url", persisted.remote]);
        if (currentRemoteUrl !== expectedRemoteUrl) {
          throw new TypedError("E_TASK_STATE", "修复工作区 remote URL 与持久化身份不一致");
        }
      }
    } catch (error) {
      if (error instanceof TypedError) throw error;
      throw new TypedError("E_TASK_STATE", "修复工作区恢复校验失败");
    }
  }

  async applyPatch(input: {
    workspace: PreparedRepairWorkspace;
    patch: string;
    allowedFiles: string[];
    authorize?: () => void;
  }): Promise<RepairDiff> {
    if (!input.patch.trim()) throw new TypedError("E_VALIDATION", "Agent 未返回可应用的真实 patch");
    const allowed = allowedSet(input.allowedFiles);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "jira-agent-patch-"));
    const patchFile = path.join(tempDir, "change.diff");
    fs.writeFileSync(patchFile, input.patch, "utf8");
    try {
      // Git parses paths in an isolated index before any working-tree file is changed.
      const env = { ...process.env, GIT_INDEX_FILE: path.join(tempDir, "preview-index") };
      await runFile(input.workspace.workspace, "git", ["read-tree", "HEAD"], { env });
      await runFile(input.workspace.workspace, "git", ["apply", "--cached", "--whitespace=nowarn", patchFile], { env });
      const preview = await runFile(input.workspace.workspace, "git", ["diff", "--cached", "--name-only", "--no-renames", "-z"], { env });
      const changedFiles = preview.stdout.split("\0").filter(Boolean);
      assertFilesAllowed(changedFiles, allowed);
      assertNoSymlinkEscape(input.workspace.workspace, changedFiles);
      await git(input.workspace.workspace, ["apply", "--check", "--whitespace=nowarn", patchFile]);
      input.authorize?.();
      await git(input.workspace.workspace, ["apply", "--whitespace=nowarn", patchFile]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    const diff = await readDiff(input.workspace);
    assertFilesAllowed(diff.files, allowed);
    assertNoSymlinkEscape(input.workspace.workspace, diff.files);
    if (!diff.files.length) throw new TypedError("E_VALIDATION", "Patch 应用后没有真实文件变更");
    return diff;
  }

  async diff(input: { workspace: PreparedRepairWorkspace }): Promise<RepairDiff> {
    return readDiff(input.workspace);
  }

  async commit(input: {
    workspace: PreparedRepairWorkspace;
    message: string;
    allowedFiles: string[];
    operationKey?: string;
    expectedPatchSha256?: string;
    authorize?: () => void;
  }): Promise<RepairCommit> {
    const allowed = allowedSet(input.allowedFiles);
    const message = commitMessageWithOperationKey(input.message, input.operationKey);
    if (input.expectedPatchSha256) {
      await this.validateRecovery({ workspace: input.workspace, expectedPatchSha256: input.expectedPatchSha256 });
    }
    const diff = await readDiff(input.workspace);
    if (input.expectedPatchSha256 && diff.sha256 !== input.expectedPatchSha256) {
      throw new TypedError("E_TASK_STATE", "当前 diff 与通过验证的修复不一致");
    }
    assertFilesAllowed(diff.files, allowed);
    assertNoSymlinkEscape(input.workspace.workspace, diff.files);
    if (!diff.files.length) throw new TypedError("E_VALIDATION", "没有可提交的真实 diff");
    input.authorize?.();
    await git(input.workspace.workspace, ["add", "--", ...diff.files.map(safeRelativeFile)]);
    input.authorize?.();
    await git(input.workspace.workspace, ["commit", "-m", message]);
    const hash = await git(input.workspace.workspace, ["rev-parse", "HEAD"]);
    validatedCommitHash(hash);
    return readCommit(input.workspace.workspace, hash, input.workspace.branch);
  }

  async reconcileCommit(input: {
    workspace: PreparedRepairWorkspace;
    operationKey: string;
  }): Promise<RepairCommit | null> {
    const operationKey = validatedOperationKey(input.operationKey);
    const branch = await validatedBranch(input.workspace.workspace, input.workspace.branch);
    const baseHead = validatedCommitHash(input.workspace.baseHead);
    let currentBranch: string;
    let branchHead: string;
    try {
      [currentBranch, branchHead] = await Promise.all([
        git(input.workspace.workspace, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
        git(input.workspace.workspace, ["rev-parse", "--verify", `refs/heads/${branch}^{commit}`]),
      ]);
      await git(input.workspace.workspace, ["merge-base", "--is-ancestor", baseHead, branchHead]);
    } catch {
      return null;
    }
    if (currentBranch !== branch) return null;

    const history = await git(input.workspace.workspace, [
      "rev-list",
      "--first-parent",
      "--reverse",
      `${baseHead}..${branchHead}`,
    ]);
    const matches: RepairCommit[] = [];
    for (const hash of history.split("\n").filter(Boolean)) {
      const commit = await readCommit(input.workspace.workspace, validatedCommitHash(hash), branch);
      if (hasUniqueOperationKeyTrailer(commit.message, operationKey)) matches.push(commit);
      if (matches.length > 1) return null;
    }
    return matches[0] ?? null;
  }

  async push(input: {
    workspace: PreparedRepairWorkspace;
    remote: string;
    branch: string;
    commitHash: string;
    authorize?: () => void;
  }): Promise<RepairPush> {
    const remoteUrl = await assertCurrentRemoteIdentity(input.workspace, input.remote);
    const branch = await validatedBranch(input.workspace.workspace, input.branch);
    const commitHash = validatedCommitHash(input.commitHash);
    const current = await git(input.workspace.workspace, ["rev-parse", "HEAD"]);
    if (current !== commitHash) throw new TypedError("E_TASK_STATE", "待推送 commit 与当前工作区 HEAD 不一致");
    input.authorize?.();
    await git(input.workspace.workspace, ["push", "--", remoteUrl, `${commitHash}:refs/heads/${branch}`]);
    const reconciled = await this.reconcilePush({ workspace: input.workspace, remote: input.remote, branch, commitHash });
    if (!reconciled) throw new TypedError("E_TASK_STATE", "Git push 后远端分支未回读到预期 commit");
    return reconciled;
  }

  async reconcilePush(input: {
    workspace: PreparedRepairWorkspace;
    remote: string;
    branch: string;
    commitHash: string;
  }): Promise<RepairPush | null> {
    const remoteUrl = await assertCurrentRemoteIdentity(input.workspace, input.remote);
    const branch = await validatedBranch(input.workspace.workspace, input.branch);
    const commitHash = validatedCommitHash(input.commitHash);
    const ref = `refs/heads/${branch}`;
    const readback = await git(input.workspace.workspace, ["ls-remote", "--heads", "--", remoteUrl, ref]);
    const matches = readback
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(/\s+/, 2))
      .filter(([hash, remoteRef]) => hash === commitHash && remoteRef === ref);
    if (matches.length !== 1) return null;
    return { remote: input.remote, branch, commitHash, pushedAt: new Date().toISOString() };
  }
}

export class ExecValidationRunner implements ValidationRunner {
  async run(input: {
    taskId: string;
    cwd: string;
    commands: readonly ValidationCommand[];
    logRoot: string;
  }): Promise<{ passed: boolean; commands: ValidationCommandResult[] }> {
    if (!input.commands.length) throw new TypedError("E_VALIDATION", "未配置验证命令，不能宣称验证通过");
    const dir = path.join(path.resolve(input.logRoot), input.taskId);
    fs.mkdirSync(dir, { recursive: true });
    const results: ValidationCommandResult[] = [];
    for (const command of input.commands) {
      if (!command.command.trim() || (command.args ?? []).some((arg) => typeof arg !== "string")) {
        throw new TypedError("E_VALIDATION", "验证命令必须使用非空 command 和字符串 args");
      }
      const args = [...(command.args ?? [])];
      const started = Date.now();
      let stdout = "";
      let stderr = "";
      let exitCode = 0;
      try {
        const result = await runFile(input.cwd, command.command, args, { timeoutMs: command.timeoutMs });
        stdout = result.stdout;
        stderr = result.stderr;
      } catch (error) {
        const err = error as Error & { stdout?: string; stderr?: string; exitCode?: number };
        stdout = err.stdout ?? "";
        stderr = err.stderr ?? err.message;
        exitCode = err.exitCode ?? 1;
      }
      const logFile = path.join(dir, `${String(results.length + 1).padStart(2, "0")}-${command.command.replace(/[^A-Za-z0-9._-]/g, "-")}.log`);
      fs.writeFileSync(logFile, [`$ ${command.command} ${args.join(" ")}`, `cwd: ${input.cwd}`, `exitCode: ${exitCode}`, "", stdout, stderr].join("\n"), "utf8");
      results.push({ command: command.command, args, label: command.label, cwd: input.cwd, exitCode, durationMs: Date.now() - started, stdout: stdout.slice(0, 4000), stderr: stderr.slice(0, 4000), logFile, passed: exitCode === 0 });
      if (exitCode !== 0) break;
    }
    return { passed: results.length === input.commands.length && results.every((result) => result.passed), commands: results };
  }
}
