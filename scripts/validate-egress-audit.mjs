#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const root = new URL("..", import.meta.url);
const cwd = root.pathname;
const listed = execFileSync(
  "rg",
  ["-l", "\\bfetch\\(", "packages", "--glob", "!**/test/**", "--glob", "!**/dist/**", "--glob", "!**/node_modules/**"],
  { cwd, encoding: "utf8" },
)
  .trim()
  .split("\n")
  .filter(Boolean)
  .sort();

const expected = [
  "packages/app-main/src/aria2-downloader.ts",
  "packages/app-main/src/handlers.ts",
  "packages/jira-client/src/transport.ts",
  "packages/llm-client/src/providers.ts",
  "packages/mcp-client/src/transport/http.ts",
  "packages/mcp-client/src/transport/sse.ts",
].sort();
if (JSON.stringify(listed) !== JSON.stringify(expected)) {
  throw new Error(`unexpected production fetch call sites:\n${JSON.stringify({ listed, expected }, null, 2)}`);
}

const contains = (file, marker) => readFileSync(new URL(file, root), "utf8").includes(marker);
if (!contains("packages/jira-client/src/transport.ts", 'type: "jira.egress"')) {
  throw new Error("Jira transport lacks egress audit emission");
}
if (!contains("packages/llm-client/src/client.ts", 'type: "llm.egress"')) {
  throw new Error("LLM client lacks egress audit emission");
}
if (!contains("packages/mcp-client/src/manager.ts", 'type: "mcp.egress"')) {
  throw new Error("MCP manager lacks egress audit emission");
}
if (!contains("packages/app-main/src/handlers.ts", 'type: "download.egress"')) {
  throw new Error("direct download handlers lack egress audit emission");
}
if (!contains("packages/app-main/src/aria2-downloader.ts", "127.0.0.1")) {
  throw new Error("aria2 RPC fetch is not demonstrably loopback-only");
}
console.log(`egress audit coverage verified: ${listed.length} production fetch owners`);
