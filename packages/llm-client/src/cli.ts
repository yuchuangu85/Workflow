// CLI headless 调起（主设计 §10.4）：纯文本 chat 保持兼容；Tool Loop 使用严格 stdin/stdout 协议。
import { execFile, spawn } from "node:child_process";
import { createLogger } from "@mx/shared-telemetry";
import type {
  ChatMessage,
  ChatUsage,
  LlmToolCall,
  LlmToolDefinition,
  ToolChatMessage,
} from "./types";

const log = createLogger("llm.cli");
const TOOL_LOOP_PROTOCOL = "mx.tool-loop.v1";
const MAX_BUFFER = 8 * 1024 * 1024;

export interface CliProviderInput {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  messages: ChatMessage[];
  timeoutMs?: number;
}

export interface CliToolTurnInput {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  runId: string;
  turn: number;
  messages: readonly ToolChatMessage[];
  tools: readonly LlmToolDefinition[];
  timeoutMs?: number;
}

export interface CliToolTurnOutput {
  assistantText: string;
  toolCalls: LlmToolCall[];
  finishReason: string;
  usage: ChatUsage;
  model: string | null;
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

function record(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function stringValue(value: Record<string, unknown>, key: string, message: string): string {
  const candidate = value[key];
  if (typeof candidate !== "string") throw new Error(message);
  return candidate;
}

function requiredString(value: Record<string, unknown>, key: string, message: string): string {
  const candidate = stringValue(value, key, message);
  if (!candidate.trim()) throw new Error(message);
  return candidate;
}

function usage(value: unknown): ChatUsage {
  const input = record(value, "CLI Tool Loop 响应缺少 usage");
  const prompt = input.promptTokens;
  const completion = input.completionTokens;
  if (
    typeof prompt !== "number" ||
    !Number.isFinite(prompt) ||
    prompt < 0 ||
    typeof completion !== "number" ||
    !Number.isFinite(completion) ||
    completion < 0
  ) {
    throw new Error("CLI Tool Loop usage 格式无效");
  }
  return { promptTokens: prompt, completionTokens: completion };
}

function toolCalls(value: unknown): LlmToolCall[] {
  if (!Array.isArray(value)) throw new Error("CLI Tool Loop 响应缺少 toolCalls");
  const seen = new Set<string>();
  return value.map((raw) => {
    const call = record(raw, "CLI Tool Loop Tool Call 格式无效");
    const callId = requiredString(call, "callId", "CLI Tool Loop Tool Call 缺少 callId").trim();
    const name = requiredString(call, "name", "CLI Tool Loop Tool Call 缺少 name").trim();
    if (!("input" in call) || seen.has(callId)) {
      throw new Error(seen.has(callId) ? `CLI Tool Loop Tool Call callId 重复: ${callId}` : "CLI Tool Loop Tool Call 缺少 input");
    }
    seen.add(callId);
    return { callId, name, input: call.input };
  });
}

function parseToolTurn(raw: string, command: string): CliToolTurnOutput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("CLI Tool Loop stdout 必须是单个合法 JSON 对象");
  }
  const output = record(parsed, "CLI Tool Loop 响应格式无效");
  if (output.protocol !== TOOL_LOOP_PROTOCOL) {
    throw new Error("CLI Tool Loop protocol 不匹配");
  }
  return {
    assistantText: stringValue(output, "assistantText", "CLI Tool Loop 响应缺少 assistantText"),
    toolCalls: toolCalls(output.toolCalls),
    finishReason: requiredString(output, "finishReason", "CLI Tool Loop 响应缺少 finishReason"),
    usage: usage(output.usage),
    model: command,
  };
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
        maxBuffer: MAX_BUFFER,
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
          // 非 JSON：原文返回（仅 legacy chat；Tool Loop 不允许此行为）。
        }
        resolve({ content, model: input.command, usage: { promptTokens: 0, completionTokens: 0 } });
      },
    );
    void prompt;
  });
}

/**
 * Strict, data-only CLI protocol for Tool Loop turns. The model process only
 * receives a JSON envelope; it never receives a shell string or a local tool executor.
 */
export function callCliToolTurn(input: CliToolTurnInput): Promise<CliToolTurnOutput> {
  return new Promise((resolve, reject) => {
    const child = spawn(input.command, input.args ?? [], {
      env: { ...process.env, ...input.env },
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    const stdout: Buffer[] = [];
    let stdoutBytes = 0;
    let settled = false;
    const finish = (error?: Error, value?: CliToolTurnOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value!);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new Error("CLI Tool Loop 调用超时"));
    }, input.timeoutMs ?? 60000);

    child.once("error", (error) => finish(new Error("CLI Tool Loop 启动失败: " + error.message)));
    child.stdin.once("error", (error) => finish(new Error("CLI Tool Loop stdin 写入失败: " + error.message)));
    // stderr is intentionally not interpreted as Tool Loop output, but it must be drained to avoid blocking a child.
    child.stderr.resume();
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_BUFFER) {
        child.kill("SIGTERM");
        finish(new Error("CLI Tool Loop stdout 超过大小限制"));
        return;
      }
      stdout.push(chunk);
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        finish(new Error(`CLI Tool Loop 退出失败: ${signal ?? code ?? "unknown"}`));
        return;
      }
      try {
        finish(undefined, parseToolTurn(Buffer.concat(stdout).toString("utf8").trim(), input.command));
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
      }
    });

    const envelope = {
      protocol: TOOL_LOOP_PROTOCOL,
      runId: input.runId,
      turn: input.turn,
      messages: input.messages,
      tools: input.tools,
    };
    child.stdin.end(JSON.stringify(envelope));
  });
}
