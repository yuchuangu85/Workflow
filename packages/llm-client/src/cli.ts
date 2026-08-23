// CLI headless 调起（主设计 §10.4）：claude -p / codex exec / codebuddy -p，JSON 输出解析。
import { execFile } from "node:child_process";
import { createLogger } from "@mx/shared-telemetry";
import type { ChatMessage, ChatUsage } from "./types";

const log = createLogger("llm.cli");

export interface CliProviderInput {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  messages: ChatMessage[];
  timeoutMs?: number;
}

function extractContent(parsed: unknown, raw: string): string {
  if (typeof parsed === "string") return parsed;
  if (parsed && typeof parsed === "object") {
    const o = parsed as Record<string, unknown>;
    for (const key of ["result", "content", "text", "output"]) {
      const v = o[key];
      if (typeof v === "string") return v;
      if (Array.isArray(v)) {
        const text = v
          .map((i) => (typeof i === "string" ? i : ((i as { text?: string })?.text ?? "")))
          .join("");
        if (text) return text;
      }
    }
  }
  return raw;
}

export function callCli(
  input: CliProviderInput,
): Promise<{ content: string; model: string | null; usage: ChatUsage }> {
  return new Promise((resolve, reject) => {
    const prompt = input.messages.map((m) => m.role + ": " + m.content).join("\n");
    execFile(
      input.command,
      input.args ?? [],
      {
        env: { ...process.env, ...input.env },
        timeout: input.timeoutMs ?? 60000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (err, stdout) => {
        if (err) {
          log.warn({ command: input.command, err }, "cli 调用失败");
          reject(new Error("CLI 调用失败: " + err.message));
          return;
        }
        const text = stdout.trim();
        let content = text;
        try {
          content = extractContent(JSON.parse(text), text);
        } catch {
          // 非 JSON：原文返回
        }
        resolve({ content, model: input.command, usage: { promptTokens: 0, completionTokens: 0 } });
      },
    );
    void prompt;
  });
}
