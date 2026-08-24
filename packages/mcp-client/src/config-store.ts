// McpConfigStore：三渠道同源（UI/CLI/文件）、用户级+项目级合并、热加载 diff（MCP 分册 §3.1/§3.5）。
import * as fs from "fs";
import * as path from "path";
import { EventEmitter } from "events";
import { watch, type FSWatcher } from "chokidar";
import { createLogger } from "@mx/shared-telemetry";
import { semanticIssues, validateMcpConfig } from "./schema";
import type { ValidationIssue } from "./schema";
import type { McpConfig, McpServerConfig } from "./types";

const log = createLogger("mcp.config");

export interface McpConfigLoadResult {
  config: McpConfig;
  warnings: ValidationIssue[];
  source: "loaded" | "fallback";
}

function isMergeableObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mergeValues(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (Array.isArray(override) || !isMergeableObject(override)) return override;
  const out: Record<string, unknown> = isMergeableObject(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(override)) {
    out[k] = mergeValues(out[k], v);
  }
  return out;
}

function deepMerge<T>(base: T, override: Partial<T>): T {
  return mergeValues(base, override) as T;
}

export class McpConfigStore extends EventEmitter {
  private lastGood: McpConfig | null = null;

  constructor(
    private readonly userFile: string,
    private readonly projectFile?: string,
  ) {
    super();
  }

  private read(file: string): unknown | null {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  }

  load(): McpConfigLoadResult {
    const userRaw = this.read(this.userFile);
    const projectRaw = this.projectFile ? this.read(this.projectFile) : null;
    if (!userRaw && !projectRaw) {
      const empty: McpConfig = { version: 1, servers: [] };
      return { config: empty, warnings: [], source: "loaded" };
    }
    const merged = deepMerge(
      (userRaw ?? { version: 1, servers: [] }) as McpConfig,
      (projectRaw ?? {}) as McpConfig,
    );
    const issues = validateMcpConfig(merged).concat(semanticIssues(merged));
    if (validateMcpConfig(merged).length > 0) {
      log.warn({ issues }, "mcp 配置校验失败，回退上次可用（fail-safe）");
      if (this.lastGood) return { config: this.lastGood, warnings: issues, source: "fallback" };
      return { config: { version: 1, servers: [] }, warnings: issues, source: "fallback" };
    }
    this.lastGood = merged;
    return { config: merged, warnings: semanticIssues(merged), source: "loaded" };
  }

  // 三渠道写入同源：校验 → 持久化 → diff 广播。
  save(patch: Partial<McpConfig>): { config: McpConfig; diff: string[] } {
    const prev = this.lastGood ?? this.load().config;
    const next = deepMerge(prev, patch);
    const issues = validateMcpConfig(next);
    if (issues.length > 0) {
      throw new Error("配置校验失败: " + issues.map((i) => i.path + " " + i.message).join("; "));
    }
    fs.mkdirSync(path.dirname(this.userFile), { recursive: true });
    fs.writeFileSync(this.userFile, JSON.stringify(next, null, 2));
    const diff: string[] = [];
    for (const k of new Set([...Object.keys(prev), ...Object.keys(next)])) {
      if (
        JSON.stringify((prev as unknown as Record<string, unknown>)[k]) !==
        JSON.stringify((next as unknown as Record<string, unknown>)[k])
      ) {
        diff.push(k);
      }
    }
    this.lastGood = next;
    if (diff.length > 0) this.emit("change", { config: next, diff });
    return { config: next, diff };
  }

  upsertServer(server: McpServerConfig): { config: McpConfig; diff: string[] } {
    const prev = this.lastGood ?? this.load().config;
    const idx = prev.servers.findIndex((s) => s.id === server.id);
    const servers = [...prev.servers];
    if (idx >= 0) servers[idx] = server;
    else servers.push(server);
    return this.save({ servers });
  }

  removeServer(id: string): { config: McpConfig; diff: string[] } {
    const prev = this.lastGood ?? this.load().config;
    return this.save({ servers: prev.servers.filter((s) => s.id !== id) });
  }

  startWatch(): FSWatcher {
    const files = [this.userFile];
    if (this.projectFile) files.push(this.projectFile);
    return watch(files, { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 200 } }).on(
      "all",
      () => {
        const prev = this.lastGood;
        const result = this.load();
        if (prev && result.source === "loaded") {
          const diff = Object.keys(result.config).filter(
            (k) =>
              JSON.stringify((prev as unknown as Record<string, unknown>)[k]) !==
              JSON.stringify((result.config as unknown as Record<string, unknown>)[k]),
          );
          if (diff.length > 0) this.emit("change", { config: result.config, diff });
        }
      },
    );
  }

  get last(): McpConfig | null {
    return this.lastGood;
  }
}
