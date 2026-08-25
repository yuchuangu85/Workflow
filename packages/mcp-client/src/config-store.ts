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

function readRemovedBuiltins(config: McpConfig): string[] {
  const list = (config as { removedBuiltins?: unknown }).removedBuiltins;
  if (!Array.isArray(list)) return [];
  return list.filter((x): x is string => typeof x === "string");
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

  /**
   * 内置服务器播种：只补齐缺失的 id，已存在的一律保留用户当前配置。
   * 用户删掉内置服务器后不应被下次启动重新塞回，因此删除记录在 removedBuiltins 里。
   */
  seedBuiltins(presets: readonly McpServerConfig[]): { config: McpConfig; added: string[] } {
    const loaded = this.load();
    const current = loaded.config;
    const existing = new Set(current.servers.map((s) => s.id));
    const removed = new Set(readRemovedBuiltins(current));
    const missing = presets.filter((p) => !existing.has(p.id) && !removed.has(p.id));
    if (missing.length === 0) return { config: current, added: [] };
    const servers = [
      ...current.servers,
      ...missing.map((p) => ({ ...p, headers: { ...p.headers } })),
    ];
    const { config } = this.save({ servers });
    return { config, added: missing.map((p) => p.id) };
  }

  /** 记录被用户删除的内置服务器 id，避免播种反复复活。 */
  markBuiltinRemoved(id: string): void {
    const current = this.lastGood ?? this.load().config;
    const removed = readRemovedBuiltins(current);
    if (removed.includes(id)) return;
    this.save({ removedBuiltins: [...removed, id] } as Partial<McpConfig>);
  }

  /** 重新允许播种某个内置服务器（用户手动恢复内置配置时调用）。 */
  clearBuiltinRemoved(id: string): void {
    const current = this.lastGood ?? this.load().config;
    const removed = readRemovedBuiltins(current);
    if (!removed.includes(id)) return;
    this.save({ removedBuiltins: removed.filter((x) => x !== id) } as Partial<McpConfig>);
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
