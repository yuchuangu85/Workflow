import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { TypedError } from "@jira/shared-ipc";
import type { LlmConfig, LlmProvider } from "./types";

/** Where a Workflow provider profile came from. External private databases are never a source. */
export type ProviderProfileSource = "native-config" | "imported-profile" | "local-proxy";

/** Model transport is deliberately independent from Agent Runtime. */
export type ModelTransport = NonNullable<LlmProvider["protocol"]> | "http" | "cli" | "none";

export type AgentRuntimeKind = "none" | "in-process" | "codex-sdk" | "claude-agent-sdk";

export interface ProviderFallbackPolicy {
  enabled: boolean;
  providerIds: string[];
  /** Cross-vendor fallback is never implicit. */
  requireExplicitApproval: true;
}

/** Public, non-secret provider metadata. Credentials are vault references only. */
export interface ProviderProfile {
  id: string;
  name: string;
  source: ProviderProfileSource;
  transport: ModelTransport;
  runtime: AgentRuntimeKind;
  providerName: string;
  model?: string;
  endpoint?: string;
  sdkVersion?: string;
  cliVersion?: string;
  credentialRef?: string;
  revision: number;
  configHash: string;
  expiresAt?: string;
  enabled: boolean;
  metadata?: Record<string, string>;
}

export type ProviderProfileDraft = Omit<ProviderProfile, "revision" | "configHash"> & {
  revision?: number;
  configHash?: string;
};

export interface ExternalDataBoundary {
  jira: boolean;
  logs: boolean;
  source: boolean;
  network: boolean;
}

export interface ProviderProfileSnapshot {
  snapshotId: string;
  capturedAt: string;
  profileId: string;
  profileRevision: number;
  source: ProviderProfileSource;
  transport: ModelTransport;
  runtime: AgentRuntimeKind;
  providerName: string;
  model?: string;
  endpoint?: string;
  sdkVersion?: string;
  cliVersion?: string;
  expiresAt?: string;
  configHash: string;
  permissions: string[];
  mcpTools: string[];
  skillIds: string[];
  externalDataBoundary: ExternalDataBoundary;
  fallback: ProviderFallbackPolicy;
}

export interface ProviderProfileSnapshotService {
  capture(): ProviderProfileSnapshot | undefined;
}

export interface ProviderProfileSnapshotOptions {
  permissions?: readonly string[];
  mcpTools?: readonly string[];
  skillIds?: readonly string[];
  externalDataBoundary?: Partial<ExternalDataBoundary>;
  fallback?: ProviderFallbackPolicy;
  now?: Date;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VAULT_REF = /^vault:\/\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SECRET_KEY = /(api[_-]?key|token|secret|password|authorization|bearer|cookie|oauth|session)/i;
const DEFAULT_BOUNDARY: ExternalDataBoundary = {
  jira: true,
  logs: true,
  source: true,
  network: false,
};

function assertId(value: string, label: string): void {
  if (!ID.test(value)) throw new TypedError("E_VALIDATION", `${label} 非法`);
}

function sortedPublicValue(value: unknown, key?: string): unknown {
  if (key && SECRET_KEY.test(key)) return "<redacted>";
  if (Array.isArray(value)) return value.map((item) => sortedPublicValue(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((name) => [name, sortedPublicValue((value as Record<string, unknown>)[name], name)]),
    );
  }
  return value;
}

export function stableConfigHash(value: unknown): string {
  const canonical = JSON.stringify(sortedPublicValue(value));
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function assertNoSecrets(value: unknown, pathName = "profile"): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecrets(item, `${pathName}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY.test(key) && key !== "credentialRef") {
      throw new TypedError("E_VALIDATION", `Profile 不得包含敏感字段: ${pathName}.${key}`);
    }
    assertNoSecrets(item, `${pathName}.${key}`);
  }
}

function validateDraft(input: ProviderProfileDraft): void {
  assertId(input.id, "Profile id");
  if (!input.name.trim()) throw new TypedError("E_VALIDATION", "Profile name 不能为空");
  if (input.credentialRef && !VAULT_REF.test(input.credentialRef)) {
    throw new TypedError("E_VALIDATION", "credentialRef 必须是 vault:// 引用");
  }
  if (input.endpoint) {
    let url: URL;
    try {
      url = new URL(input.endpoint);
    } catch {
      throw new TypedError("E_VALIDATION", "Profile endpoint 非法");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new TypedError("E_VALIDATION", "Profile endpoint 只支持 http(s)");
    }
  }
  if (input.expiresAt && Number.isNaN(Date.parse(input.expiresAt))) {
    throw new TypedError("E_VALIDATION", "Profile expiresAt 必须是 ISO 日期");
  }
  if (input.source === "local-proxy" && !input.endpoint) {
    throw new TypedError("E_VALIDATION", "local-proxy Profile 必须配置 endpoint");
  }
  if (input.source === "local-proxy" && input.endpoint) {
    const host = new URL(input.endpoint).hostname.toLowerCase();
    if (!(host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]")) {
      throw new TypedError("E_PERMISSION", "local-proxy Profile 只允许回环地址");
    }
  }
  if (input.runtime !== "none" && input.transport !== "none") {
    throw new TypedError(
      "E_VALIDATION",
      "Model Transport 与 Agent Runtime 必须分离；runtime Profile 的 transport 必须为 none",
    );
  }
  if (input.runtime === "none" && input.transport === "none") {
    throw new TypedError("E_VALIDATION", "Profile 必须声明 Model Transport 或 Agent Runtime");
  }
  assertNoSecrets(input);
}

function publicProfile(profile: ProviderProfile): ProviderProfile {
  return JSON.parse(JSON.stringify(profile)) as ProviderProfile;
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  return Object.freeze(value);
}

function profileHashInput(profile: ProviderProfileDraft): Record<string, unknown> {
  const rest = { ...profile } as Record<string, unknown>;
  delete rest.configHash;
  delete rest.revision;
  return rest;
}

function profileFromNative(provider: LlmProvider): ProviderProfileDraft {
  if (provider.kind !== "api" && provider.kind !== "cli") {
    throw new TypedError(
      "E_VALIDATION",
      "旧版 sdk Provider 已废弃；Model Transport 使用 api/cli，Codex/Claude 使用独立 Agent Runtime",
    );
  }
  const transport: ModelTransport =
    provider.kind === "cli"
      ? "cli"
      : provider.protocol === "anthropic" ||
          provider.protocol === "openai-compatible" ||
          provider.protocol === "openai-responses"
        ? provider.protocol
        : "http";
  const metadata: Record<string, string> = {};
  if (provider.credentialScheme) metadata.credentialScheme = provider.credentialScheme;
  if (provider.timeoutMs !== undefined) metadata.timeoutMs = String(provider.timeoutMs);
  if (provider.maxTokens !== undefined) metadata.maxTokens = String(provider.maxTokens);
  if (provider.temperature !== undefined) metadata.temperature = String(provider.temperature);
  if (provider.command) metadata.command = provider.command;
  if (provider.args?.length) metadata.args = JSON.stringify([...provider.args]);
  if (provider.cliInputFormat) metadata.cliInputFormat = provider.cliInputFormat;
  if (provider.cliOutputFormat) metadata.cliOutputFormat = provider.cliOutputFormat;
  if (provider.cliPromptArgument !== undefined)
    metadata.cliPromptArgument = String(provider.cliPromptArgument);
  return {
    id: provider.id,
    name: provider.provider?.trim() || provider.id,
    source: "native-config",
    transport,
    runtime: "none",
    providerName: provider.provider?.trim() || provider.id,
    ...(provider.model ? { model: provider.model } : {}),
    ...(provider.baseUrl ? { endpoint: provider.baseUrl } : {}),
    ...(provider.sdkVersion ? { sdkVersion: provider.sdkVersion } : {}),
    ...(provider.cliVersion ? { cliVersion: provider.cliVersion } : {}),
    ...(provider.apiKey
      ? VAULT_REF.test(provider.apiKey)
        ? { credentialRef: provider.apiKey }
        : (() => {
            throw new TypedError("E_VALIDATION", "native Provider 的 apiKey 必须是 vault:// 引用");
          })()
      : {}),
    enabled: true,
    ...(Object.keys(metadata).length ? { metadata } : {}),
  };
}

export function providerProfileFromLlmProvider(provider: LlmProvider): ProviderProfileDraft {
  return profileFromNative(provider);
}

export function nativeProviderProfiles(config?: LlmConfig): ProviderProfileDraft[] {
  return (config?.providers ?? []).map(profileFromNative);
}

export function llmProviderFromProfile(profile: ProviderProfile): LlmProvider {
  if (profile.runtime !== "none" || profile.transport === "none") {
    throw new TypedError("E_VALIDATION", "Agent Runtime Profile 不能作为 Model Transport 使用");
  }
  const credentialScheme = profile.metadata?.credentialScheme;
  if (credentialScheme !== undefined && (credentialScheme !== "bearer" || profile.transport !== "anthropic")) {
    throw new TypedError("E_VALIDATION", "Profile credential scheme does not match its transport");
  }
  if (profile.transport === "cli") {
    const command = profile.metadata?.command;
    if (!command) throw new TypedError("E_VALIDATION", "CLI Profile 缺少 command metadata");
    let args: string[] | undefined;
    if (profile.metadata?.args) {
      try {
        const parsed = JSON.parse(profile.metadata.args) as unknown;
        if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string"))
          throw new Error();
        args = parsed;
      } catch {
        throw new TypedError("E_VALIDATION", "CLI Profile args metadata 非法");
      }
    }
    const cliInputFormat = profile.metadata?.cliInputFormat;
    if (
      cliInputFormat !== undefined &&
      cliInputFormat !== "text" &&
      cliInputFormat !== "messages-json"
    ) {
      throw new TypedError("E_VALIDATION", "CLI Profile cliInputFormat metadata 非法");
    }
    const cliOutputFormat = profile.metadata?.cliOutputFormat;
    if (
      cliOutputFormat !== undefined &&
      !["auto", "text", "json", "claude-json", "codex-jsonl"].includes(cliOutputFormat)
    ) {
      throw new TypedError("E_VALIDATION", "CLI Profile cliOutputFormat metadata 非法");
    }
    const cliPromptArgument = profile.metadata?.cliPromptArgument;
    if (
      cliPromptArgument !== undefined &&
      cliPromptArgument !== "true" &&
      cliPromptArgument !== "false"
    ) {
      throw new TypedError("E_VALIDATION", "CLI Profile cliPromptArgument metadata 非法");
    }
    return {
      id: profile.id,
      kind: "cli",
      command,
      ...(args ? { args } : {}),
      ...(profile.model ? { model: profile.model } : {}),
      ...(profile.cliVersion ? { cliVersion: profile.cliVersion } : {}),
      ...(cliInputFormat
        ? { cliInputFormat: cliInputFormat as LlmProvider["cliInputFormat"] }
        : {}),
      ...(cliOutputFormat
        ? { cliOutputFormat: cliOutputFormat as LlmProvider["cliOutputFormat"] }
        : {}),
      ...(cliPromptArgument !== undefined
        ? { cliPromptArgument: cliPromptArgument === "true" }
        : {}),
    };
  }
  return {
    id: profile.id,
    kind: "api",
    protocol:
      profile.transport === "anthropic" || profile.transport === "openai-responses"
        ? profile.transport
        : "openai-compatible",
    ...(profile.endpoint ? { baseUrl: profile.endpoint } : {}),
    ...(profile.credentialRef ? { apiKey: profile.credentialRef } : {}),
    ...(credentialScheme ? { credentialScheme } : {}),
    ...(profile.providerName ? { provider: profile.providerName } : {}),
    ...(profile.model ? { model: profile.model } : {}),
    ...(profile.sdkVersion ? { sdkVersion: profile.sdkVersion } : {}),
  };
}

function snapshotHash(snapshot: Omit<ProviderProfileSnapshot, "snapshotId">): string {
  return stableConfigHash(snapshot);
}

export class ProviderProfileStore {
  private profiles = new Map<string, ProviderProfile>();

  constructor(
    private readonly file: string,
    initial: readonly ProviderProfileDraft[] = [],
  ) {
    this.load();
    for (const profile of initial) this.sync(profile);
  }

  private load(): void {
    try {
      if (!fs.existsSync(this.file)) return;
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const profile = item as ProviderProfile;
        try {
          validateDraft(profile);
          if (
            !Number.isSafeInteger(profile.revision) ||
            profile.revision < 1 ||
            !/^[a-f0-9]{64}$/.test(profile.configHash) ||
            profile.configHash !== stableConfigHash(profileHashInput(profile))
          )
            continue;
          this.profiles.set(profile.id, publicProfile(profile));
        } catch {
          // Invalid imported state is ignored; callers remain fail-closed.
        }
      }
    } catch {
      // Corrupt profile state must not make the host start with an unsafe profile.
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.list(), null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  list(): ProviderProfile[] {
    return [...this.profiles.values()].sort((a, b) => a.id.localeCompare(b.id)).map(publicProfile);
  }

  get(id: string): ProviderProfile | undefined {
    return this.profiles.has(id) ? publicProfile(this.profiles.get(id)!) : undefined;
  }

  save(input: ProviderProfileDraft): ProviderProfile {
    validateDraft(input);
    const previous = this.profiles.get(input.id);
    const hash = stableConfigHash(profileHashInput(input));
    const revision = previous
      ? previous.configHash === hash
        ? previous.revision
        : previous.revision + 1
      : 1;
    const profile: ProviderProfile = {
      ...input,
      revision,
      configHash: hash,
    };
    this.profiles.set(profile.id, publicProfile(profile));
    this.persist();
    return publicProfile(profile);
  }

  /** Native config is synchronized without copying credentials or importing external databases. */
  sync(input: ProviderProfileDraft): ProviderProfile {
    return this.save(input);
  }

  import(input: ProviderProfileDraft): ProviderProfile {
    if (input.source !== "imported-profile" && input.source !== "local-proxy") {
      throw new TypedError(
        "E_VALIDATION",
        "导入 Profile 的 source 必须是 imported-profile 或 local-proxy",
      );
    }
    return this.save(input);
  }

  delete(id: string): void {
    if (!this.profiles.delete(id))
      throw new TypedError("E_NOT_FOUND", "Provider Profile 不存在", id);
    this.persist();
  }

  resolveActive(id: string, now = new Date()): ProviderProfile {
    const profile = this.get(id);
    if (!profile) throw new TypedError("E_NOT_FOUND", "Provider Profile 不存在", id);
    if (!profile.enabled) throw new TypedError("E_PERMISSION", "Provider Profile 已禁用", id);
    if (profile.expiresAt && Date.parse(profile.expiresAt) <= now.getTime()) {
      throw new TypedError("E_PERMISSION", "Provider Profile 已过期", id);
    }
    return profile;
  }

  createSnapshot(
    id: string,
    options: ProviderProfileSnapshotOptions = {},
  ): ProviderProfileSnapshot {
    const profile = this.resolveActive(id, options.now);
    const capturedAt = (options.now ?? new Date()).toISOString();
    const snapshotWithoutId: Omit<ProviderProfileSnapshot, "snapshotId"> = {
      capturedAt,
      profileId: profile.id,
      profileRevision: profile.revision,
      source: profile.source,
      transport: profile.transport,
      runtime: profile.runtime,
      providerName: profile.providerName,
      ...(profile.model ? { model: profile.model } : {}),
      ...(profile.endpoint ? { endpoint: profile.endpoint } : {}),
      ...(profile.sdkVersion ? { sdkVersion: profile.sdkVersion } : {}),
      ...(profile.cliVersion ? { cliVersion: profile.cliVersion } : {}),
      ...(profile.expiresAt ? { expiresAt: profile.expiresAt } : {}),
      configHash: profile.configHash,
      permissions: [...new Set(options.permissions ?? ["read"])].sort(),
      mcpTools: [...new Set(options.mcpTools ?? [])].sort(),
      skillIds: [...new Set(options.skillIds ?? [])].sort(),
      externalDataBoundary: { ...DEFAULT_BOUNDARY, ...options.externalDataBoundary },
      fallback: {
        enabled: options.fallback?.enabled ?? false,
        providerIds: [...new Set(options.fallback?.providerIds ?? [])].sort(),
        requireExplicitApproval: true,
      },
    };
    if (snapshotWithoutId.fallback.enabled && snapshotWithoutId.fallback.providerIds.length === 0) {
      throw new TypedError("E_VALIDATION", "启用 fallback 时必须显式列出 providerIds");
    }
    if (snapshotWithoutId.fallback.enabled) {
      for (const fallbackId of snapshotWithoutId.fallback.providerIds) {
        if (!this.get(fallbackId)) {
          throw new TypedError("E_VALIDATION", "fallback provider 不存在: " + fallbackId);
        }
      }
    }
    const hash = snapshotHash(snapshotWithoutId);
    return deepFreeze({
      snapshotId: `provider-snapshot-${hash.slice(0, 24)}`,
      ...snapshotWithoutId,
    });
  }
}

export function providerProfileSnapshotFromLlm(
  config: LlmConfig,
  file: string,
  options: ProviderProfileSnapshotOptions = {},
): ProviderProfileSnapshot {
  const profiles = nativeProviderProfiles(config);
  const store = new ProviderProfileStore(file, profiles);
  return store.createSnapshot(config.default, {
    ...options,
    fallback: config.fallback ?? options.fallback,
  });
}
