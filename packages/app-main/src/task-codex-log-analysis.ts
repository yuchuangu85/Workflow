import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createLlmToolLoopProvider, runToolLoop } from "@jira/agent-runtime";
import type { LlmToolTurnClient } from "@jira/llm-client";

export const CODEX_LOG_READ_TOOL = "read_task_log";
export const CODEX_LOG_READ_TSD = "E_LOG_READ_TSD";
const MAX_LINES = 120;
const MAX_PAGE_BYTES = 12 * 1024;
const MAX_TOTAL_BYTES = 192 * 1024;
const readChild = promisify(execFile);

type ApprovedFile = { full: string; version: string };
type LogPage = { lines: string[]; nextLine: number | null };

// The child runs with ordinary OS permissions. Only trusted host-resolved paths enter it.
const READER = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { full, version, startLine, limit, byteBudget } = JSON.parse(process.argv[1]);
const current = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
const protectedLog = Symbol('protected log');
try {
  const before = fs.lstatSync(full, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || path.relative(full, fs.realpathSync(full)) ||
      current(before) !== version || before.size > 1048576n) throw Error();
  const fd = fs.openSync(full, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (current(fs.fstatSync(fd, { bigint: true })) !== version) throw Error();
    const bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw Error();
      offset += count;
    }
    if (current(fs.fstatSync(fd, { bigint: true })) !== version ||
        current(fs.lstatSync(full, { bigint: true })) !== version) throw Error();
    const headerOffset = bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0;
    if (bytes.subarray(headerOffset, headerOffset + 11).equals(Buffer.from('%TSD-Header'))) throw protectedLog;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\0')) throw Error();
    const all = text.split(/\r\n?|\n/);
    if (all[all.length - 1] === '') all.pop();
    const lines = [];
    let size = 0;
    for (const line of all.slice(startLine - 1, startLine - 1 + limit)) {
      size += Buffer.byteLength(line, 'utf8') + 1;
      if (size > byteBudget) {
        if (!lines.length) throw Error();
        break;
      }
      lines.push(line);
    }
    const nextLine = lines.length && startLine + lines.length <= all.length ? startLine + lines.length : null;
    process.stdout.write(JSON.stringify({ lines, nextLine }));
  } finally { fs.closeSync(fd); }
} catch (error) {
  if (error === protectedLog) process.stdout.write(JSON.stringify({ errorCode: ${JSON.stringify(CODEX_LOG_READ_TSD)} }));
  else process.exitCode = 1;
}
`;

export async function runCodexLogAnalysis(options: {
  client: LlmToolTurnClient;
  profileId: string;
  runId: string;
  taskId: string;
  files: ReadonlyMap<string, ApprovedFile>;
  prompt: string;
  signal: AbortSignal;
  onLogReadPage?: (page: { file: string; startLine: number; lines: readonly string[] }) => void;
}) {
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(180_000)]);
  const reads = new Map<string, Array<{ start: number; end: number }>>();
  let remainingBytes = MAX_TOTAL_BYTES;
  const result = await runToolLoop({
    runId: options.runId,
    taskId: options.taskId,
    signal,
    maxTurns: 32,
    maxCallsPerTool: 96,
    initialMessages: [{ role: "user", content: options.prompt }],
    provider: createLlmToolLoopProvider({
      client: options.client,
      providerId: options.profileId,
      tools: [{ name: CODEX_LOG_READ_TOOL, description: "Read a page of lines from a selected task log.",
        inputSchema: { type: "object", additionalProperties: false, required: ["file", "startLine", "limit"], properties: {
          file: { type: "string", enum: [...options.files.keys()] },
          startLine: { type: "integer", minimum: 1 },
          limit: { type: "integer", minimum: 1, maximum: MAX_LINES },
        } },
      }],
    }),
    executor: {
      async execute(call) {
        const base = { kind: "read" as const, callId: call.callId, toolName: call.name, retryable: false };
        const deny = (summary: string, errorCode = "E_LOG_READ_DENIED") => ({ ...base, ok: false, errorCode, summary });
        if (call.name !== CODEX_LOG_READ_TOOL || !call.input || typeof call.input !== "object" || Array.isArray(call.input)) {
          return deny("Invalid log selection or line range.");
        }
        const { file: fileName, startLine, limit } = call.input as Record<string, unknown>;
        const file = typeof fileName === "string" ? options.files.get(fileName) : undefined;
        if (typeof fileName !== "string" || !file || Object.keys(call.input).length !== 3 ||
            typeof startLine !== "number" || !Number.isSafeInteger(startLine) || startLine < 1 ||
            typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LINES) {
          return deny("Invalid log selection or line range.");
        }
        if (signal.aborted || remainingBytes <= 0) return deny("Log read budget exhausted or run cancelled.");
        try {
          const { stdout } = await readChild(process.execPath, ["-e", READER, JSON.stringify({
            ...file, startLine, limit, byteBudget: Math.min(MAX_PAGE_BYTES, remainingBytes),
          })], {
            signal, windowsHide: true, timeout: 5_000, maxBuffer: 96 * 1024, encoding: "utf8",
            env: { ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
              ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
          });
          signal.throwIfAborted();
          const page = JSON.parse(stdout) as LogPage | { errorCode: typeof CODEX_LOG_READ_TSD };
          if ("errorCode" in page) return deny("This file is protected by TSD and the reader received ciphertext.", page.errorCode);
          remainingBytes -= page.lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
          if (page.lines.length > 0) {
            const ranges = reads.get(fileName) ?? [];
            ranges.push({ start: startLine, end: startLine + page.lines.length - 1 });
            reads.set(fileName, ranges);
            options.onLogReadPage?.({ file: file.full, startLine, lines: page.lines });
          }
          return { ...base, ok: true, summary: "Approved log page read.",
            output: { file: fileName, startLine, ...page } };
        } catch {
          return deny("Log is inaccessible, protected, changed, or exceeds the read limits.");
        }
      },
    },
  });
  return { result, reads };
}
