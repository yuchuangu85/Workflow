import * as path from "node:path";
import type { ToolboxPortContext, ToolboxPorts } from "@jira/toolbox";
import {
  type RepoManager,
  type SourceIndexService,
  execGitRaw,
  validateGitRef,
} from "@jira/source-index";
import { TypedError } from "@jira/shared-ipc";

const MAX_SOURCE_LINES = 200;
const DEFAULT_SHOW_LINES = 100;
const MAX_GIT_RESULTS = 50;
const MAX_GIT_TEXT_BYTES = 64 * 1024;
const MAX_GIT_EXEC_BYTES = 1024 * 1024;
const GIT_FIELD_SEPARATOR = "\u001f";
const GIT_RECORD_SEPARATOR = "\u001e";

type Port = ToolboxPorts["source"]["locate"];
type PortInput = Parameters<Port>[0];
type PortContext = Parameters<Port>[1];

export interface ToolboxSourceAndGitPortOptions {
  manager: RepoManager;
  service: SourceIndexService;
  allowRepository: (repoId: string) => void | Promise<void>;
  canReadDiff?: (input: PortInput, context: PortContext) => boolean | Promise<boolean>;
  /** Host-owned source context line ceiling; undefined keeps the bounded default. */
  maxSourceContextLines?: () => number | undefined;
}

function validation(message: string): never {
  throw new TypedError("E_VALIDATION", message);
}

function denied(message: string): never {
  throw new TypedError("E_PERMISSION", message);
}

function aborted(): Error & { code: string } {
  return Object.assign(new Error("Toolbox operation aborted"), {
    name: "AbortError",
    code: "E_ABORTED",
  });
}

function checkAbort(context: ToolboxPortContext): void {
  if (context.signal.aborted) throw aborted();
}

function stringField(input: PortInput, field: string, required = true): string | undefined {
  const value = input[field];
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || value.length === 0) validation(`${field} 必须是非空字符串`);
  return value;
}

function integerField(
  input: PortInput,
  field: string,
  fallback: number,
  maximum?: number,
): number {
  const value = input[field] ?? fallback;
  if (!Number.isSafeInteger(value) || Number(value) < 1 || (maximum !== undefined && Number(value) > maximum)) {
    validation(`${field} 必须是有效的正整数`);
  }
  return Number(value);
}

function safePath(value: string): string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    return validation("仓库路径无效");
  }
  const normalized = value.replaceAll("\\", "/");
  if (path.isAbsolute(normalized) || path.win32.isAbsolute(normalized) || path.posix.isAbsolute(normalized)) {
    return validation("仓库路径无效");
  }
  if (normalized.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    return validation("仓库路径无效");
  }
  return normalized;
}

function safeRef(value: string): string {
  try {
    return validateGitRef(value);
  } catch {
    return validation("Git ref 无效");
  }
}

async function authorize(
  repoId: string,
  context: ToolboxPortContext,
  allowRepository: ToolboxSourceAndGitPortOptions["allowRepository"],
): Promise<void> {
  checkAbort(context);
  await allowRepository(repoId);
  checkAbort(context);
}

function boundedText(text: string, maxBytes = MAX_GIT_TEXT_BYTES): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  return { text: bytes.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

async function gitRaw(cwd: string, args: string[]): Promise<string> {
  try {
    return await execGitRaw(cwd, args, { maxBuffer: MAX_GIT_EXEC_BYTES });
  } catch {
    throw new TypedError("E_SERVER", "Git 只读操作失败");
  }
}

function ticketRefs(subject: string): string[] {
  return [...new Set([...subject.matchAll(/[A-Z][A-Z0-9]+-\d+/g)].map((match) => match[0]))];
}

function signatureMatches(kind: string, signature: string): boolean {
  if (kind === "any") return true;
  if (kind === "class") {
    return /\b(?:data\s+class|class|interface|object|enum|struct|protocol)\b/.test(signature);
  }
  if (kind === "method") {
    return /\b(?:suspend\s+fun|fun|async\s+function|function|func|def)\b/.test(signature) || /\w+\s*\([^)]*\)/.test(signature);
  }
  return !signature.includes("(") && /\b(?:const|let|var|val|field|property|static|final|readonly)\b/.test(signature);
}

function diffStat(diffText: string): { files: number; insertions: number; deletions: number } {
  let files = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) files += 1;
    else if (line.startsWith("+") && !line.startsWith("+++")) insertions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { files, insertions, deletions };
}

export function createToolboxSourceAndGitPorts({
  manager,
  service,
  allowRepository,
  canReadDiff,
  maxSourceContextLines,
}: ToolboxSourceAndGitPortOptions): Pick<ToolboxPorts, "source" | "git"> {
  const repoDirectory = (repoId: string): string => manager.status(repoId).path;
  const sourceContextLimit = (): number => {
    const configured = maxSourceContextLines?.();
    if (configured === undefined || !Number.isFinite(configured)) return MAX_SOURCE_LINES;
    return Math.max(1, Math.min(MAX_SOURCE_LINES, Math.floor(configured)));
  };

  return {
    source: {
      async locate(input, context) {
        checkAbort(context);
        const query = stringField(input, "query")!;
        const kind = stringField(input, "kind")!;
        if (kind !== "symbol" && kind !== "semantic") validation("kind 必须是 symbol 或 semantic");
        const topK = integerField(input, "topK", 10, 20);
        const requestedRepos = input.repos;
        if (requestedRepos !== undefined && (!Array.isArray(requestedRepos) || requestedRepos.length === 0 || requestedRepos.some((repo) => typeof repo !== "string" || repo.length === 0))) {
          validation("repos 必须包含至少一个仓库 id");
        }
        const repos = [...new Set(requestedRepos === undefined ? manager.ids() : requestedRepos as string[])];
        if (repos.length === 0) validation("没有已配置的源码仓库");
        for (const repoId of repos) await authorize(repoId, context, allowRepository);
        const located = await service.locate({ query, kind, topK, repos });
        checkAbort(context);
        const suspects = located.map((hit) => ({
          repoId: hit.repoId,
          file: safePath(hit.file),
          line: hit.line,
          ...(hit.symbol === undefined ? {} : { symbol: hit.symbol }),
          score: hit.score,
          hitBy: hit.hitBy,
          evidence: hit.evidence,
        }));
        return { data: { suspects } };
      },

      async readFile(input, context) {
        const repoId = stringField(input, "repoId")!;
        const file = safePath(stringField(input, "path")!);
        const fromLine = integerField(input, "fromLine", 1);
        const maxLines = sourceContextLimit();
        const toLine = integerField(input, "toLine", fromLine + maxLines - 1);
        if (toLine < fromLine || toLine - fromLine + 1 > maxLines) {
          validation(`源码行窗不能超过 ${maxLines} 行`);
        }
        await authorize(repoId, context, allowRepository);
        const content = await manager.readFile(repoId, file);
        checkAbort(context);
        const allLines = content.split(/\r?\n/);
        if (allLines.at(-1) === "") allLines.pop();
        const totalLines = allLines.length;
        const lines = allLines.slice(fromLine - 1, toLine).map((text, index) => ({
          no: fromLine + index,
          text,
        }));
        const truncated = fromLine > 1 || toLine < totalLines;
        return { data: { lines, totalLines, truncated }, truncated };
      },

      async symbols(input, context) {
        const repoId = stringField(input, "repoId")!;
        const symbol = stringField(input, "symbol")!;
        const kind = stringField(input, "kind", false) ?? "any";
        if (!["class", "method", "field", "any"].includes(kind)) validation("符号 kind 无效");
        await authorize(repoId, context, allowRepository);
        const hits = await service.locate({ query: symbol, kind: "symbol", topK: 20, repos: [repoId] });
        checkAbort(context);
        const definitions = hits
          .filter((hit) => signatureMatches(kind, hit.evidence))
          .map((hit) => ({ file: safePath(hit.file), line: hit.line, signature: hit.evidence }));
        return { data: { definitions } };
      },
    },

    git: {
      async blame(input, context) {
        const repoId = stringField(input, "repoId")!;
        const file = safePath(stringField(input, "path")!);
        const line = integerField(input, "line", 1);
        await authorize(repoId, context, allowRepository);
        const result = await service.blame(repoId, file, line);
        checkAbort(context);
        return {
          data: {
            commitHash: result.hash,
            author: result.author,
            ts: result.ts,
            messageSummary: result.summary,
            ticketRefs: result.ticketRefs,
          },
        };
      },

      async log(input, context) {
        const repoId = stringField(input, "repoId")!;
        const refValue = stringField(input, "ref", false);
        const ref = refValue === undefined ? undefined : safeRef(refValue);
        const pathValue = stringField(input, "path", false);
        const file = pathValue === undefined ? undefined : safePath(pathValue);
        const maxResults = integerField(input, "maxCount", 20, MAX_GIT_RESULTS);
        await authorize(repoId, context, allowRepository);
        const args = [
          "log",
          "--no-color",
          "--no-decorate",
          `--max-count=${maxResults}`,
          `--format=%H%x1f%an%x1f%aI%x1f%s%x1e`,
          ...(ref ? [ref] : []),
          ...(file ? ["--", file] : []),
        ];
        const output = await gitRaw(repoDirectory(repoId), args);
        checkAbort(context);
        const commits = output
          .split(GIT_RECORD_SEPARATOR)
          .map((record) => record.trim())
          .filter(Boolean)
          .map((record) => {
            const [hash = "", author = "", ts = "", subject = ""] = record.split(GIT_FIELD_SEPARATOR);
            return { hash, author, ts, subject, ticketRefs: ticketRefs(subject) };
          });
        return { data: { commits } };
      },

      async show(input, context) {
        const repoId = stringField(input, "repoId")!;
        const ref = safeRef(stringField(input, "ref")!);
        const file = safePath(stringField(input, "path")!);
        const requestedMaxLines = integerField(input, "maxLines", DEFAULT_SHOW_LINES, MAX_SOURCE_LINES);
        const maxLines = Math.min(requestedMaxLines, sourceContextLimit());
        await authorize(repoId, context, allowRepository);
        const output = await gitRaw(repoDirectory(repoId), [
          "show",
          "--no-ext-diff",
          "--no-color",
          "--format=",
          `${ref}:${file}`,
        ]);
        checkAbort(context);
        const bounded = boundedText(output);
        const allLines = bounded.text.split(/\r?\n/);
        const truncated = bounded.truncated || allLines.length > maxLines;
        return {
          data: { lines: allLines.slice(0, maxLines), truncated },
          truncated,
        };
      },

      async diff(input, context) {
        const repoId = stringField(input, "repoId")!;
        const pathValue = stringField(input, "path", false);
        const file = pathValue === undefined ? undefined : safePath(pathValue);
        await authorize(repoId, context, allowRepository);
        if (!canReadDiff || !(await canReadDiff(input, context))) denied("git.diff 未获动态授权");
        checkAbort(context);
        const output = await gitRaw(repoDirectory(repoId), [
          "diff",
          "--no-ext-diff",
          "--no-color",
          ...(file ? ["--", file] : []),
        ]);
        checkAbort(context);
        const bounded = boundedText(output);
        return {
          data: { diffText: bounded.text, stat: diffStat(bounded.text) },
          truncated: bounded.truncated,
        };
      },
    },
  };
}
