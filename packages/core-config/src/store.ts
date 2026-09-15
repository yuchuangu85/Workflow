// ConfigStore：加载/三级合并/fail-safe/热加载（MCP 分册 §3.1、config-schema-spec §1）。
import * as fs from "fs";
import * as path from "path";
import { EventEmitter } from "events";
import { isIP } from "node:net";
import { watch, type FSWatcher } from "chokidar";
import { createLogger } from "@jira/shared-telemetry";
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

function isAbsoluteExecutablePath(value: string): boolean {
  return /^(?:\/|[A-Za-z]:[\\/])/.test(value);
}

function requiresExternalApi(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const ipVersion = isIP(host);
  if (ipVersion === 4) {
    const [a, b] = host.split(".").map(Number);
    return !(
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  if (ipVersion === 6) {
    return !(host === "::1" || host.startsWith("fc") || host.startsWith("fd"));
  }
  return host !== "localhost";
}

function canonicalHttpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/") return null;
    if (url.origin !== value || !requiresExternalApi(url.hostname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function validateHttpEndpoint(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function semanticIssues(config: AppConfig): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const llm = config.llm;
  const providers = llm?.providers ?? [];
  if (llm && !providers.some((p) => p.id === llm.default)) {
    issues.push({ path: "/llm/default", message: "默认 provider 不存在于 providers 列表" });
  }
  const allowedCliCommands = llm?.allowedCliCommands;
  for (const [index, command] of (allowedCliCommands ?? []).entries()) {
    if (!isAbsoluteExecutablePath(command)) {
      issues.push({
        path: `/llm/allowedCliCommands/${index}`,
        message: "允许的 CLI command 必须是绝对路径",
      });
    }
  }
  const allowedOrigins = llm?.allowedExternalOrigins;
  const canonicalAllowedOrigins = new Set<string>();
  for (const [index, origin] of (allowedOrigins ?? []).entries()) {
    const canonical = canonicalHttpOrigin(origin);
    if (!canonical) {
      issues.push({
        path: `/llm/allowedExternalOrigins/${index}`,
        message: "外部 origin 必须是 canonical HTTP(S) origin",
      });
    } else {
      canonicalAllowedOrigins.add(canonical);
    }
  }
  for (const [index, provider] of providers.entries()) {
    if (provider.baseUrl && !validateHttpEndpoint(provider.baseUrl)) {
      issues.push({
        path: `/llm/providers/${index}/baseUrl`,
        message: "provider endpoint 只支持 HTTP(S)",
      });
    }
    if (provider.kind === "cli") {
      if (!provider.command || !isAbsoluteExecutablePath(provider.command)) {
        issues.push({
          path: `/llm/providers/${index}/command`,
          message: "CLI command 必须是绝对路径",
        });
      } else if (!allowedCliCommands?.includes(provider.command)) {
        issues.push({
          path: `/llm/providers/${index}/command`,
          message: "CLI command 未包含在 allowedCliCommands 显式 allow-list 中",
        });
      }
      if (!llm?.allowExternalApi) {
        issues.push({
          path: `/llm/providers/${index}`,
          message: "CLI provider 无法提供网络隔离，必须显式设置 allowExternalApi=true",
        });
      }
      if (allowedOrigins !== undefined) {
        issues.push({
          path: `/llm/providers/${index}`,
          message:
            "CLI provider 无法强制 allowedExternalOrigins，配置 origin allow-list 时禁止使用 CLI",
        });
      }
    }
    if (provider.baseUrl && validateHttpEndpoint(provider.baseUrl)) {
      const endpoint = new URL(provider.baseUrl);
      if (requiresExternalApi(endpoint.hostname) && !llm?.allowExternalApi) {
        issues.push({
          path: `/llm/providers/${index}/baseUrl`,
          message: "公网 provider endpoint 需要 allowExternalApi=true",
        });
      } else if (
        requiresExternalApi(endpoint.hostname) &&
        allowedOrigins !== undefined &&
        !canonicalAllowedOrigins.has(endpoint.origin)
      ) {
        issues.push({
          path: `/llm/providers/${index}/baseUrl`,
          message: "provider endpoint origin 不在 allowedExternalOrigins 中",
        });
      }
    }
  }
  for (const [model, rates] of Object.entries(llm?.pricingUsdPerMillionTokens ?? {})) {
    if (!Number.isFinite(rates.prompt) || rates.prompt < 0) {
      issues.push({
        path: `/llm/pricingUsdPerMillionTokens/${model}/prompt`,
        message: "pricing prompt 必须是有限的非负数",
      });
    }
    if (!Number.isFinite(rates.completion) || rates.completion < 0) {
      issues.push({
        path: `/llm/pricingUsdPerMillionTokens/${model}/completion`,
        message: "pricing completion 必须是有限的非负数",
      });
    }
  }
  const seen = new Set<string>();
  for (const p of providers) {
    if (seen.has(p.id))
      issues.push({ path: "/llm/providers", message: "provider id 重复: " + p.id });
    seen.add(p.id);
  }
  const fallback = llm?.fallback;
  if (fallback) {
    const providerIds = new Set(providers.map((provider) => provider.id));
    if (fallback.enabled && fallback.providerIds.length === 0) {
      issues.push({
        path: "/llm/fallback/providerIds",
        message: "启用 fallback 时必须显式列出 providerIds",
      });
    }
    for (const id of fallback.providerIds) {
      if (!providerIds.has(id)) {
        issues.push({
          path: "/llm/fallback/providerIds",
          message: "fallback provider 不存在: " + id,
        });
      }
    }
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

function configIssues(config: unknown): ValidationIssue[] {
  const schemaIssues = validateConfig(config);
  return schemaIssues.length > 0 ? schemaIssues : semanticIssues(config as AppConfig);
}

/** Write JSON so readers see either the old complete file or the new complete file. */
export function atomicWriteJson(file: string, value: unknown): void {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = path.join(
    directory,
    `.${path.basename(file)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(temporary, "w", 0o600);
    fs.writeFileSync(descriptor, JSON.stringify(value, null, 2) + "\n");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, file);
    // Best-effort directory durability; rename is the atomic visibility boundary.
    try {
      const directoryDescriptor = fs.openSync(directory, "r");
      try {
        fs.fsyncSync(directoryDescriptor);
      } finally {
        fs.closeSync(directoryDescriptor);
      }
    } catch {
      // Some platforms/filesystems do not allow fsync on directories.
    }
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    fs.rmSync(temporary, { force: true });
  }
}

export class ConfigStore extends EventEmitter {
  private lastGood: AppConfig | null = null;
  private readonly defaults: Partial<AppConfig>;
  private readonly lastGoodFile: string;

  constructor(private readonly options: ConfigStoreOptions) {
    super();
    this.defaults = options.defaults ?? {};
    this.lastGoodFile = `${options.projectFile ?? options.userFile}.last-good.json`;
  }

  private readFile(file: string): { value: unknown | null; issue?: ValidationIssue } {
    if (!fs.existsSync(file)) return { value: null };
    try {
      return { value: JSON.parse(fs.readFileSync(file, "utf8")) as unknown };
    } catch {
      return {
        value: null,
        issue: { path: file, message: "配置文件不是合法 JSON" },
      };
    }
  }

  private readLastGood(): AppConfig | null {
    const { value: candidate } = this.readFile(this.lastGoodFile);
    if (!candidate || configIssues(candidate).length > 0) return null;
    return candidate as AppConfig;
  }

  private mergeWithDefaults(cfg: unknown): AppConfig {
    return deepMerge(this.defaults as unknown as AppConfig, cfg as AppConfig);
  }

  load(): ConfigLoadResult {
    const user = this.readFile(this.options.userFile);
    const project = this.options.projectFile
      ? this.readFile(this.options.projectFile)
      : { value: null };
    const readIssues = [user.issue, project.issue].filter(
      (issue): issue is ValidationIssue => issue !== undefined,
    );
    const userRaw = user.value;
    const projectRaw = project.value;
    if (readIssues.length > 0) {
      const lastGood = this.lastGood ?? this.readLastGood();
      return {
        config: lastGood ?? this.mergeWithDefaults({}),
        warnings: readIssues,
        source: "fallback",
      };
    }
    if (!userRaw && !projectRaw) {
      const fallback = this.mergeWithDefaults({});
      const issues = configIssues(fallback);
      if (issues.length > 0) {
        const lastGood = this.lastGood ?? this.readLastGood();
        return {
          config: lastGood ?? fallback,
          warnings: issues,
          source: "fallback",
        };
      }
      this.lastGood = fallback;
      return { config: fallback, warnings: [], source: "loaded" };
    }

    const merged = this.mergeWithDefaults(deepMerge(userRaw ?? {}, projectRaw ?? {}));
    const issues = configIssues(merged);
    if (issues.length > 0) {
      log.warn({ issues }, "配置校验失败，回退上次可用配置（fail-safe）");
      const lastGood = this.lastGood ?? this.readLastGood();
      return {
        config: lastGood ?? this.mergeWithDefaults({}),
        warnings: issues,
        source: "fallback",
      };
    }

    this.lastGood = merged;
    atomicWriteJson(this.lastGoodFile, merged);
    return { config: merged, warnings: [], source: "loaded" };
  }

  /** Validate before activation, then persist the user configuration atomically. */
  save(config: AppConfig): ConfigLoadResult {
    const issues = configIssues(config);
    if (issues.length > 0) {
      return {
        config: this.lastGood ?? this.readLastGood() ?? this.mergeWithDefaults({}),
        warnings: issues,
        source: "fallback",
      };
    }
    atomicWriteJson(this.options.userFile, config);
    atomicWriteJson(this.lastGoodFile, config);
    this.lastGood = config;
    return { config, warnings: [], source: "loaded" };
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
