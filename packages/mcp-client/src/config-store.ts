// McpConfigStore：三渠道同源（UI/CLI/文件）、用户级+项目级合并、热加载 diff（MCP 分册 §3.1/§3.5）。
import * as fs from "fs";
import * as path from "path";
import { EventEmitter } from "events";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isCredentialFieldName, parseVaultRef } from "./secrets";
import { watch, type FSWatcher } from "chokidar";
import { createLogger } from "@jira/shared-telemetry";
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

/** Validate legacy shape without granting permission to persist its plaintext credentials. */
function validateLegacyShape(raw: unknown): void {
  const sanitized: unknown = structuredClone(raw);
  if (isMergeableObject(sanitized) && Array.isArray(sanitized.servers)) {
    for (const server of sanitized.servers) {
      if (!isMergeableObject(server)) continue;
      for (const section of ["headers", "env"]) {
        const fields = server[section];
        if (!isMergeableObject(fields)) continue;
        for (const [key, value] of Object.entries(fields)) {
          if (
            isCredentialFieldName(key) &&
            typeof value === "string" &&
            parseVaultRef(value) === null
          ) {
            fields[key] = "vault://legacy-validation-placeholder";
          }
        }
      }
      if (typeof server.auth === "string" && parseVaultRef(server.auth) === null) {
        server.auth = "vault://legacy-validation-placeholder";
      }
    }
  }
  if (validateMcpConfig(sanitized).length > 0) {
    throw new Error("遗留凭证迁移拒绝：原配置含非凭证校验错误");
  }
}

function isSecretOnlyChange(before: unknown, after: unknown, keys: string[] = []): boolean {
  if (isDeepStrictEqual(before, after)) return true;
  const credentialPath =
    keys[0] === "servers" &&
    ((keys.length === 3 && keys[2] === "auth") ||
      (keys.length === 4 &&
        (keys[2] === "headers" || keys[2] === "env") &&
        isCredentialFieldName(keys[3]!)));
  if (credentialPath && typeof before === "string" && typeof after === "string") {
    return parseVaultRef(before) === null && parseVaultRef(after) !== null;
  }
  if (!isMergeableObject(before) || !isMergeableObject(after)) {
    if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length)
      return false;
    return before.every((value, index) =>
      isSecretOnlyChange(value, after[index], [...keys, String(index)]),
    );
  }
  if (!isDeepStrictEqual(Object.keys(before).sort(), Object.keys(after).sort())) return false;
  return Object.keys(before).every((key) =>
    isSecretOnlyChange(before[key], after[key], [...keys, key]),
  );
}

export class McpConfigStore extends EventEmitter {
  private lastGood: McpConfig | null = null;
  private watcher: FSWatcher | null = null;
  private watcherReady: Promise<void> | null = null;
  private stopWatchingFlight: Promise<void> | null = null;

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
      this.lastGood = empty;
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

  /**
   * Host-only legacy migration. Never reads load()'s fallback or accepts general config edits.
   * Project overlays are rejected rather than flattened into the user file. The transformer may
   * write credentials to a local vault; it must not log them or send them over the network.
   * Vault writes cannot be rolled back here if the file changes while the transformer is awaiting.
   */
  async migrateLegacySecrets(transform: (raw: unknown) => Promise<unknown>): Promise<boolean> {
    if (this.projectFile !== undefined) {
      throw new Error("遗留凭证迁移不支持 project 配置；不会覆盖或合并项目配置");
    }
    let original: Buffer;
    try {
      original = fs.readFileSync(this.userFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new Error("遗留凭证迁移无法读取原配置");
    }
    let raw: unknown;
    try {
      raw = JSON.parse(original.toString("utf8")) as unknown;
    } catch {
      throw new Error("遗留凭证迁移拒绝：原配置不是有效 JSON");
    }
    validateLegacyShape(raw);
    let transformed: unknown;
    try {
      const result = await transform(structuredClone(raw));
      transformed = JSON.parse(JSON.stringify(result)) as unknown;
      if (!isDeepStrictEqual(result, transformed)) throw new Error("non-JSON transform");
    } catch {
      throw new Error("遗留凭证转换失败，原配置未修改");
    }
    if (isDeepStrictEqual(raw, transformed)) return false;
    if (!isSecretOnlyChange(raw, transformed)) {
      throw new Error("遗留凭证迁移只允许将现有凭证字面值替换为有效 vault:// 引用");
    }
    if (validateMcpConfig(transformed).length > 0) {
      throw new Error("遗留凭证迁移结果未通过完整配置校验");
    }
    const next = transformed as McpConfig;
    const temporary = `${this.userFile}.migration-${randomUUID()}.tmp`;
    let temporaryCreated = false;
    try {
      fs.writeFileSync(temporary, JSON.stringify(next, null, 2), { flag: "wx", mode: 0o600 });
      temporaryCreated = true;
      // No await between byte comparison and atomic replacement. Concurrent host calls serialize
      // here; external editors observed after the transformation cause a closed failure.
      if (!fs.readFileSync(this.userFile).equals(original)) {
        throw new Error("config changed");
      }
      fs.renameSync(temporary, this.userFile);
    } catch {
      throw new Error("遗留凭证迁移提交失败或原配置已变更；未应用迁移");
    } finally {
      if (temporaryCreated && fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
    this.lastGood = next;
    this.emit("change", { config: next, diff: ["servers"] });
    return true;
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
    if (this.watcher) return this.watcher;
    const files = [this.userFile];
    if (this.projectFile) files.push(this.projectFile);
    const watcher = watch(files, {
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 200 },
    });
    watcher.on("all", () => {
      const prev = this.lastGood;
      let result: McpConfigLoadResult;
      try {
        result = this.load();
      } catch (err) {
        log.warn({ err }, "mcp 配置热加载失败，保留上次可用配置");
        return;
      }
      if (prev && result.source === "loaded") {
        const diff = Object.keys(result.config).filter(
          (key) =>
            JSON.stringify((prev as unknown as Record<string, unknown>)[key]) !==
            JSON.stringify((result.config as unknown as Record<string, unknown>)[key]),
        );
        if (diff.length > 0) this.emit("change", { config: result.config, diff });
      }
    });
    this.watcher = watcher;
    this.watcherReady = new Promise<void>((resolve, reject) => {
      watcher.once("ready", resolve);
      watcher.once("error", reject);
    });
    return watcher;
  }

  async startWatching(): Promise<void> {
    await this.stopWatchingFlight;
    this.startWatch();
    await this.watcherReady;
  }

  stopWatching(): Promise<void> {
    if (this.stopWatchingFlight) return this.stopWatchingFlight;
    const watcher = this.watcher;
    this.watcher = null;
    this.watcherReady = null;
    if (!watcher) return Promise.resolve();
    const stopping = watcher.close().finally(() => {
      if (this.stopWatchingFlight === stopping) this.stopWatchingFlight = null;
    });
    this.stopWatchingFlight = stopping;
    return stopping;
  }

  get last(): McpConfig | null {
    return this.lastGood;
  }
}
