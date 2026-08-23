// ConfigStore：加载/三级合并/fail-safe/热加载（MCP 分册 §3.1、config-schema-spec §1）。
import * as fs from "fs";
import * as path from "path";
import { EventEmitter } from "events";
import { watch, type FSWatcher } from "chokidar";
import { createLogger } from "@mx/shared-telemetry";
import { validateConfig } from "./schema";
import type { ValidationIssue } from "./schema";
import type { AppConfig } from "./types";

const log = createLogger("core.config");

export interface ConfigLoadResult {
  config: AppConfig;
  warnings: ValidationIssue[];
  source: "loaded" | "fallback";
}

export interface ConfigStoreOptions {
  userFile: string;
  projectFile?: string;
  defaults?: Partial<AppConfig>;
}

export interface ConfigChangedEvent {
  config: AppConfig;
  diff: string[];
}

function deepMerge<T>(base: T, override: T): T {
  if (Array.isArray(base) || Array.isArray(override)) return override;
  if (
    typeof base === "object" &&
    base !== null &&
    typeof override === "object" &&
    override !== null
  ) {
    const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
    for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
      out[k] = deepMerge(out[k], v);
    }
    return out as T;
  }
  return override;
}

function shallowDiff(a: AppConfig, b: AppConfig): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const diff: string[] = [];
  for (const k of keys) {
    if (
      JSON.stringify((a as unknown as Record<string, unknown>)[k]) !==
      JSON.stringify((b as unknown as Record<string, unknown>)[k])
    ) {
      diff.push(k);
    }
  }
  return diff;
}

export function semanticIssues(config: AppConfig): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const providers = config.llm?.providers ?? [];
  if (config.llm && !providers.some((p) => p.id === config.llm?.default)) {
    issues.push({ path: "/llm/default", message: "默认 provider 不存在于 providers 列表" });
  }
  const seen = new Set<string>();
  for (const p of providers) {
    if (seen.has(p.id))
      issues.push({ path: "/llm/providers", message: "provider id 重复: " + p.id });
    seen.add(p.id);
  }
  const repos = config.repositories ?? [];
  const repoIds = new Set(repos.map((r) => r.id));
  for (const [project, ids] of Object.entries(config.projectRepoMapping ?? {})) {
    for (const id of ids) {
      if (!repoIds.has(id)) {
        issues.push({ path: "/projectRepoMapping/" + project, message: "仓库 id 不存在: " + id });
      }
    }
  }
  return issues;
}

export class ConfigStore extends EventEmitter {
  private lastGood: AppConfig | null = null;
  private readonly defaults: Partial<AppConfig>;

  constructor(private readonly options: ConfigStoreOptions) {
    super();
    this.defaults = options.defaults ?? {};
  }

  private readFile(file: string): unknown | null {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  }

  private mergeWithDefaults(cfg: unknown): AppConfig {
    return deepMerge(this.defaults as unknown as AppConfig, cfg as AppConfig);
  }

  load(): ConfigLoadResult {
    const userRaw = this.readFile(this.options.userFile);
    const projectRaw = this.options.projectFile ? this.readFile(this.options.projectFile) : null;
    if (!userRaw && !projectRaw) {
      const fallback = this.mergeWithDefaults({});
      return { config: fallback, warnings: [], source: "loaded" };
    }
    const merged = this.mergeWithDefaults(deepMerge(userRaw ?? {}, projectRaw ?? {}));
    const schemaIssues = validateConfig(merged);
    if (schemaIssues.length > 0) {
      log.warn({ schemaIssues }, "配置校验失败，回退上次可用配置（fail-safe）");
      if (this.lastGood) {
        return { config: this.lastGood, warnings: schemaIssues, source: "fallback" };
      }
      const fallback = this.mergeWithDefaults({});
      return { config: fallback, warnings: schemaIssues, source: "fallback" };
    }
    const sem = semanticIssues(merged);
    this.lastGood = merged;
    return { config: merged, warnings: sem, source: "loaded" };
  }

  reload(): { result: ConfigLoadResult; diff: string[] } {
    const prev = this.lastGood;
    const result = this.load();
    const diff = prev && result.source === "loaded" ? shallowDiff(prev, result.config) : [];
    if (diff.length > 0) {
      this.emit("change", { config: result.config, diff } satisfies ConfigChangedEvent);
    }
    return { result, diff };
  }

  get last(): AppConfig | null {
    return this.lastGood;
  }

  // 热加载：监听用户级/项目级配置文件，变更即 reload 并广播 change 事件（含 diff）。
  startWatch(): FSWatcher {
    const files = [this.options.userFile];
    if (this.options.projectFile) files.push(this.options.projectFile);
    return watch(files, { ignoreInitial: true, awaitWriteFinish: { stabilityThreshold: 200 } }).on(
      "all",
      () => this.reload(),
    );
  }

  stopWatch(watcher: FSWatcher): Promise<void> {
    return watcher.close();
  }
}

export function projectConfigFile(workspaceDir: string): string {
  return path.join(workspaceDir, ".mx-jira-agent", "config.json");
}
