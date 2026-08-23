// git blame 元数据（主设计 §11.3 回归关联）：porcelain 解析 + ticketRefs 提取。
import { createLogger } from "@mx/shared-telemetry";
import { execGit } from "./git";

const log = createLogger("source.blame");

export interface BlameLine {
  hash: string;
  author: string;
  ts: string;
  summary: string;
  ticketRefs: string[];
}

export async function blameLine(repoDir: string, file: string, line: number): Promise<BlameLine> {
  const out = await execGit(repoDir, ["blame", "--porcelain", "-L", line + "," + line, "--", file]);
  const lines = out.split("\n");
  const first = lines[0]?.split(" ") ?? [];
  const hash = first[0] ?? "";
  const meta: Record<string, string> = {};
  for (const l of lines.slice(1)) {
    const idx = l.indexOf(" ");
    if (idx > 0) meta[l.slice(0, idx)] = l.slice(idx + 1);
  }
  const summary = meta["summary"] ?? "";
  const ticketRefs = [...summary.matchAll(/[A-Z][A-Z0-9]+-\d+/g)].map((m) => m[0]);
  log.debug({ file, line, hash }, "blame");
  return {
    hash,
    author: meta["author"] ?? "",
    ts: meta["author-time"] ? new Date(Number(meta["author-time"]) * 1000).toISOString() : "",
    summary,
    ticketRefs: [...new Set(ticketRefs)],
  };
}
