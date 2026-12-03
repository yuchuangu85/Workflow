import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { promisify } from "node:util";
import {
  TypedError,
  type AutomaticTaskExecution,
  type TaskExecutionOptions,
} from "@jira/shared-ipc";
import type { ValidationCommand } from "./repair-runtime";

const execFileAsync = promisify(execFile);

export interface TaskAutomationAuthorization {
  id: string;
  taskId: string;
  policy: AutomaticTaskExecution;
  sourcePath: string;
  sourceDevice: number;
  sourceInode: number;
  baseHead: string;
  expiresAt: number;
  validationCommands: ValidationCommand[];
}

function invalid(message: string): never {
  throw new TypedError("E_VALIDATION", message);
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("无效的自动执行配置");
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, max = 1_000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  })) {
    invalid(`${label}无效`);
  }
  return value.trim();
}

function safeScope(value: unknown): string {
  const scope = text(value, "文件范围");
  if (
    scope.startsWith("/") ||
    [...scope].some((character) => "\\:*?[]{}".includes(character)) ||
    scope.split("/").some((part, index, parts) =>
      part === "." || part === ".." || part.toLowerCase() === ".git" ||
      (!part && index !== parts.length - 1),
    )
  ) invalid("文件范围必须是相对文件或以 / 结尾的目录，不允许通配符或路径穿越");
  return scope;
}

export function parseTaskExecution(value: unknown): TaskExecutionOptions {
  if (value === undefined) return { mode: "manual" };
  const input = object(value);
  if (input.mode === "manual") {
    if (Object.keys(input).some((key) => key !== "mode")) invalid("人工模式不能携带自动授权");
    return { mode: "manual" };
  }
  if (input.mode === "analysis-only") {
    if (Object.keys(input).some((key) => key !== "mode" && key !== "commandId")) invalid("只读分析不能携带授权或写入配置");
    if (input.commandId !== undefined && (typeof input.commandId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(input.commandId))) {
      invalid("只读分析命令标识无效");
    }
    return { mode: "analysis-only", ...(typeof input.commandId === "string" ? { commandId: input.commandId } : {}) };
  }
  if (input.mode !== "automatic") invalid("无效的任务执行模式");
  const repositoryId = text(input.repositoryId, "源码仓库", 200);
  const branch = text(input.branch, "修复分支", 200);
  if (!branch.startsWith("fix/") || branch.length <= 4) invalid("自动修复必须使用新的 fix/ 分支");
  if (!Array.isArray(input.allowedPaths) || input.allowedPaths.length < 1 || input.allowedPaths.length > 100) {
    invalid("请指定 1 到 100 项文件或目录范围");
  }
  const allowedPaths = [...new Set(input.allowedPaths.map(safeScope))];
  if (input.logMode !== "download" && input.logMode !== "skip") invalid("请选择日志处理方式");
  if (typeof input.minConfidence !== "number" || !Number.isFinite(input.minConfidence) || input.minConfidence < 0 || input.minConfidence > 1) {
    invalid("置信度阈值必须在 0 到 1 之间");
  }
  if (!Number.isInteger(input.maxDurationMinutes) || (input.maxDurationMinutes as number) < 1 || (input.maxDurationMinutes as number) > 240) {
    invalid("自动授权有效期必须在 1 到 240 分钟之间");
  }
  if (typeof input.allowCommit !== "boolean" || typeof input.allowPush !== "boolean") invalid("请明确提交和推送授权");
  if (input.allowPush && !input.allowCommit) invalid("自动推送必须先授权提交");
  const remoteUrl = input.remoteUrl === undefined ? undefined : text(input.remoteUrl, "远程地址", 2_000);
  if (remoteUrl && (remoteUrl.startsWith("-") || (!remoteUrl.includes("://") && remoteUrl.includes("::")))) {
    invalid("自动推送不允许命令参数或 Git 外部 helper 地址");
  }
  if (remoteUrl && remoteUrl.includes("://")) {
    let remote: URL;
    try { remote = new URL(remoteUrl); } catch { return invalid("远程地址无效"); }
    if (!["https:", "http:", "ssh:", "git:", "file:"].includes(remote.protocol)) invalid("自动推送的远程协议不受支持");
    if (remote.password || (remote.protocol !== "ssh:" && remote.username) || remote.search || remote.hash) {
      invalid("自动授权的远程地址不能包含凭据、查询参数或片段，请使用 Git 凭据管理器");
    }
  }
  if (input.allowPush && !remoteUrl) invalid("自动推送必须指定准确的 origin 地址");
  let jira: AutomaticTaskExecution["jira"];
  if (input.jira !== undefined) {
    if (!input.allowPush) invalid("自动走单必须先授权推送");
    const order = object(input.jira);
    const transitionId = text(order.transitionId, "Jira transition", 100);
    const resolution = order.resolution === undefined ? undefined : text(order.resolution, "Jira resolution", 200);
    if (order.comment !== undefined && (typeof order.comment !== "string" || order.comment.length > 4_000)) invalid("Jira 评论无效");
    const comment = order.comment as string | undefined;
    let fixVersions: string[] | undefined;
    if (order.fixVersions !== undefined) {
      if (!Array.isArray(order.fixVersions) || order.fixVersions.length > 50) invalid("Jira 修复版本无效");
      fixVersions = order.fixVersions.map((item) => text(item, "Jira 修复版本", 200));
    }
    jira = { transitionId, ...(resolution ? { resolution } : {}), ...(comment === undefined ? {} : { comment }), ...(fixVersions ? { fixVersions } : {}) };
  }
  return {
    mode: "automatic", repositoryId, branch, allowedPaths,
    logMode: input.logMode, minConfidence: input.minConfidence,
    maxDurationMinutes: input.maxDurationMinutes as number,
    allowCommit: input.allowCommit, allowPush: input.allowPush,
    ...(remoteUrl ? { remoteUrl } : {}), ...(jira ? { jira } : {}),
  };
}

export async function captureTaskAutomation(
  taskId: string,
  value: unknown,
  repositories: readonly { id: string; path: string }[],
  commands: readonly ValidationCommand[],
  now = Date.now(),
): Promise<TaskAutomationAuthorization | undefined> {
  const policy = parseTaskExecution(value);
  if (policy.mode !== "automatic") return undefined;
  const repository = repositories.find((item) => item.id === policy.repositoryId);
  if (!repository) invalid("自动执行授权的源码仓库不可用");
  let sourcePath: string;
  let stat: fs.Stats;
  let baseHead: string;
  try {
    sourcePath = fs.realpathSync(repository.path);
    stat = fs.statSync(sourcePath);
    if (!stat.isDirectory()) invalid("自动执行源码路径不是目录");
    await execFileAsync("git", ["-C", sourcePath, "rev-parse", "--show-toplevel"], { timeout: 5_000 });
    baseHead = (await execFileAsync("git", ["-C", sourcePath, "rev-parse", "HEAD"], { timeout: 5_000 })).stdout.trim();
    if (!/^[a-f0-9]{40}$/.test(baseHead)) invalid("自动执行需要有效的源码基线提交");
    await execFileAsync("git", ["-C", sourcePath, "check-ref-format", "--branch", policy.branch], { timeout: 5_000 });
  } catch {
    return invalid("自动执行需要可用的 Git 仓库和有效的新修复分支");
  }
  try {
    const ref = `refs/heads/${policy.branch}`;
    const result = await execFileAsync("git", ["-C", sourcePath, "for-each-ref", "--format=%(refname)", ref], { timeout: 5_000 });
    if (result.stdout.split(/\r?\n/).includes(ref)) invalid("自动修复分支已存在，请选择新分支");
  } catch (error) {
    if (error instanceof TypedError) throw error;
    invalid("无法确认自动修复分支是否可用");
  }
  if (!commands.length) invalid("请先配置验证命令，再创建自动执行任务");
  if (policy.allowPush) {
    let origin: string;
    try {
      const result = await execFileAsync("git", ["-C", sourcePath, "remote", "get-url", "--all", "origin"], { timeout: 5_000 });
      origin = result.stdout.trim();
      const push = await execFileAsync("git", ["-C", sourcePath, "remote", "get-url", "--push", "--all", "origin"], { timeout: 5_000 });
      if (push.stdout.trim() !== origin) invalid("自动推送不允许不同的 pushurl 或多个推送目标");
    } catch (error) {
      if (error instanceof TypedError) throw error;
      return invalid("自动推送需要可用的 origin 地址");
    }
    if (origin !== policy.remoteUrl) invalid("自动推送授权地址与源码仓库 origin 不一致");
  }
  return {
    id: `automation_${randomUUID()}`, taskId, policy,
    sourcePath, sourceDevice: stat.dev, sourceInode: stat.ino, baseHead,
    expiresAt: now + policy.maxDurationMinutes * 60_000,
    validationCommands: structuredClone([...commands]),
  };
}

export function automationFilesAllowed(policy: AutomaticTaskExecution, files: unknown): boolean {
  return Array.isArray(files) && files.length > 0 && files.length <= 100 && files.every((file) => {
    if (typeof file !== "string") return false;
    try { if (safeScope(file) !== file || file.endsWith("/")) return false; } catch { return false; }
    return policy.allowedPaths.some((scope) => scope.endsWith("/") ? file.startsWith(scope) : file === scope);
  });
}

export function automationRepositoryCurrent(
  authorization: TaskAutomationAuthorization,
  repositories: readonly { id: string; path: string }[],
): boolean {
  try {
    const repository = repositories.find((item) => item.id === authorization.policy.repositoryId);
    if (!repository || fs.realpathSync(repository.path) !== authorization.sourcePath) return false;
    const stat = fs.statSync(authorization.sourcePath);
    return stat.isDirectory() && stat.dev === authorization.sourceDevice && stat.ino === authorization.sourceInode;
  } catch { return false; }
}
