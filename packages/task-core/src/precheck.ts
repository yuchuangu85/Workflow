// Build/Test Runner（主设计 §8 N11）：项目配置的预检命令执行与结果截断。
import { exec } from "node:child_process";

export interface PrecheckInput {
  command: string;
  cwd: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface PrecheckResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
  durationMs: number;
}

export function runPrecheck(input: PrecheckInput): Promise<PrecheckResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    if (!input.command.trim()) {
      resolve({ ok: false, exitCode: null, output: "precheck.command 为空", durationMs: 0 });
      return;
    }
    // 项目自配命令：经 shell 执行（用户配置边界）；输出截断防爆。
    exec(
      input.command,
      {
        cwd: input.cwd,
        timeout: input.timeoutMs ?? 300000,
        maxBuffer: input.maxOutputBytes ?? 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const output = (stdout + "\n" + stderr).slice(0, input.maxOutputBytes ?? 2 * 1024 * 1024);
        resolve({
          ok: !err,
          exitCode: err ? ((err as { code?: number }).code ?? null) : 0,
          output,
          durationMs: Date.now() - start,
        });
      },
    );
  });
}
