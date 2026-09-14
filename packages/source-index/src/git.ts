// git 执行助手：execFile 数组化（编码规范 §8 与主设计 §14.2：不走 shell）。
import { execFile, execFileSync } from "node:child_process";

export const GIT_MAX_BUFFER = 64 * 1024 * 1024;
export const GIT_TIMEOUT_MS = 30_000;

const gitExecOptions = {
  encoding: "utf8" as const,
  maxBuffer: GIT_MAX_BUFFER,
  timeout: GIT_TIMEOUT_MS,
};

/** 执行 Git 并保留 stdout 原始文本；用于源码 blob 等不可 trim 的内容。 */
export interface ExecGitOptions {
  maxBuffer?: number;
  timeoutMs?: number;
}

export function execGitRaw(cwd: string, args: string[], options?: ExecGitOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        ...gitExecOptions,
        maxBuffer: options?.maxBuffer ?? gitExecOptions.maxBuffer,
        timeout: options?.timeoutMs ?? gitExecOptions.timeout,
      },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim()));
        else resolve(stdout);
      },
    );
  });
}

/** 执行 Git 并返回适合 SHA/ref/status 等命令的去首尾空白输出。 */
export async function execGit(cwd: string, args: string[]): Promise<string> {
  return (await execGitRaw(cwd, args)).trim();
}

export function execGitSync(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    ...gitExecOptions,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

/** 仅允许单个、无 revision 运算符的 ref，避免参数/ref:path 注入与歧义。 */
export function validateGitRef(value: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 1024 ||
    value.startsWith("-") ||
    /[\0-\x20\x7f~^:?*[\\]/.test(value) ||
    value.includes("..") ||
    value.includes("@{") ||
    value.includes("//") ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.split("/").some((part) => part.length === 0 || part.startsWith("."))
  ) {
    throw new Error("无效 Git ref");
  }
  return value;
}
