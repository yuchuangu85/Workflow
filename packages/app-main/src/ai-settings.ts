import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  ProviderProfileStore,
  type LlmConfig,
  type ProviderProfile,
  type Vault,
} from "@jira/core-config";
import { LlmClient, type LlmAuditEvent, type LlmUsageEvent } from "@jira/llm-client";
import {
  AI_SETTINGS_CHANNELS,
  TypedError,
  type AiAgentKind,
  type AiConnectionDetection,
  type AiConnectionProfile,
  type AiConnectionProtocol,
  type AiSettingsView,
} from "@jira/shared-ipc";
import { detectLocalAiConnection, type LocalAiConnection } from "./ai-local-connection";
import type { IpcMainHandlePort } from "./ipc-security";

const MANAGED_ID = /^workflow-ai-[a-f0-9-]{36}$/;
export function isAiSettingsProfileId(id: unknown): id is string {
  return typeof id === "string" && MANAGED_ID.test(id);
}

const TOKEN_LIFETIME_MS = 5 * 60_000;
const MAX_CONNECTIONS = 32;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const AGENTS = new Set(["codex", "claude", "pi"]);
const PROTOCOLS = new Set(["openai-responses", "openai-compatible", "anthropic"]);

function payloadOf(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new TypedError("E_VALIDATION", "AI 设置载荷无效");
  return raw as Record<string, unknown>;
}

function text(raw: unknown, field: string, limit: number): string {
  if (
    typeof raw !== "string" ||
    !raw.trim() ||
    raw.length > limit ||
    [...raw].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  )
    throw new TypedError("E_VALIDATION", `${field} 无效`);
  return raw.trim();
}

function agentOf(raw: unknown): AiAgentKind {
  if (typeof raw !== "string" || !AGENTS.has(raw))
    throw new TypedError("E_VALIDATION", "AI Agent 无效");
  return raw as AiAgentKind;
}

function protocolOf(raw: unknown): AiConnectionProtocol {
  if (typeof raw !== "string" || !PROTOCOLS.has(raw))
    throw new TypedError("E_VALIDATION", "AI API 协议无效");
  return raw as AiConnectionProtocol;
}

function endpointOf(raw: unknown): { baseUrl: string; origin: string; loopback: boolean } {
  try {
    const input = text(raw, "API 地址", 2048);
    const url = new URL(input);
    const loopback = LOOPBACK.has(url.hostname);
    if (
      url.username ||
      url.password ||
      input.includes("?") ||
      input.includes("#") ||
      (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))
    )
      throw new Error();
    return { baseUrl: url.href.replace(/\/+$/, ""), origin: url.origin, loopback };
  } catch {
    throw new TypedError(
      "E_VALIDATION",
      "API 地址仅支持 HTTPS 或回环 HTTP，不允许附带凭证、查询或片段",
    );
  }
}

function exposesCredential(value: string, key?: string): boolean {
  return !!key && (value === key || (key.length >= 12 && value.includes(key)));
}

function projectProfile(profile: ProviderProfile): AiConnectionProfile | undefined {
  if (
    !MANAGED_ID.test(profile.id) ||
    !profile.enabled ||
    profile.runtime !== "none" ||
    !profile.model ||
    !profile.endpoint ||
    !AGENTS.has(profile.metadata?.workflowAiAgent ?? "") ||
    !PROTOCOLS.has(profile.transport)
  )
    return undefined;
  const endpoint = endpointOf(profile.endpoint);
  const scheme = profile.metadata?.credentialScheme;
  if (
    scheme !== undefined &&
    (scheme !== "bearer" ||
      !endpoint.loopback ||
      profile.transport !== "anthropic" ||
      profile.metadata?.workflowAiAgent !== "claude" ||
      !profile.credentialRef)
  )
    return undefined;
  if (
    !endpoint.loopback &&
    (profile.metadata?.externalConsentOrigin !== endpoint.origin || !profile.credentialRef)
  )
    return undefined;
  return {
    id: profile.id,
    name: profile.name,
    agent: profile.metadata!.workflowAiAgent as AiAgentKind,
    protocol: profile.transport as AiConnectionProtocol,
    baseUrl: endpoint.baseUrl,
    model: profile.model,
    hasApiKey: !!profile.credentialRef,
    ...(profile.metadata?.credentialScheme === "bearer"
      ? { credentialScheme: "bearer" as const }
      : {}),
  };
}

interface AiSettingsOptions {
  profilesFile: string;
  selectionFile: string;
  vault: Vault;
  detect?: (agent: AiAgentKind) => LocalAiConnection;
  now?: () => number;
  allowedOrigins?: () => readonly string[] | undefined;
  onLlmAudit?: (event: LlmAuditEvent) => void;
  onLlmUsage?: (event: LlmUsageEvent) => void;
}

export class AiSettingsService {
  private pending = new Map<
    string,
    {
      agent: AiAgentKind;
      protocol: AiConnectionProtocol;
      endpoint: string;
      key: string;
      credentialScheme?: "bearer";
      expires: number;
    }
  >();
  private mutations: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: AiSettingsOptions) {}

  private store(): ProviderProfileStore {
    return new ProviderProfileStore(this.options.profilesFile);
  }

  private mutate<T>(action: () => T | Promise<T>): Promise<T> {
    const result = this.mutations.then(action);
    this.mutations = result.catch(() => undefined);
    return result;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private readSelection(): string | null {
    try {
      const value: unknown = JSON.parse(fs.readFileSync(this.options.selectionFile, "utf8"));
      if (value === null || this.owns(value)) return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    }
    throw new TypedError("E_VALIDATION", "AI 连接选择文件无效");
  }

  private writeSelection(id: string | null): void {
    const file = this.options.selectionFile;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(id) + "\n", { mode: 0o600 });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }

  owns(id: unknown): id is string {
    return isAiSettingsProfileId(id);
  }

  selectedId(): string | null {
    return this.readSelection();
  }

  get(): AiSettingsView {
    const profiles = this.store()
      .list()
      .flatMap((profile) => {
        try {
          const value = projectProfile(profile);
          return value ? [value] : [];
        } catch {
          return [];
        }
      });
    return { selectedId: this.selectedId(), profiles };
  }

  private requireProfile(id: unknown, store = this.store()): ProviderProfile {
    const profile = this.owns(id) ? store.get(id) : undefined;
    if (!profile || !projectProfile(profile))
      throw new TypedError("E_NOT_FOUND", "AI 连接已删除或不可用");
    return profile;
  }

  detect(raw: unknown): AiConnectionDetection {
    const agent = agentOf(payloadOf(raw).agent);
    const local = (this.options.detect ?? detectLocalAiConnection)(agent);
    let baseUrl = "";
    const warnings = [...local.warnings];
    if (local.baseUrl && !exposesCredential(local.baseUrl, local.apiKey)) {
      try {
        baseUrl = endpointOf(local.baseUrl).baseUrl;
      } catch {
        warnings.push(
          "The detected endpoint is not eligible for import; enter a supported API URL.",
        );
      }
    }
    const protocol = protocolOf(local.protocol);
    const now = this.now();
    for (const [id, item] of this.pending) if (item.expires <= now) this.pending.delete(id);
    let importToken: string | undefined;
    const credentialScheme = local.credentialScheme;
    const eligibleCredential =
      credentialScheme === undefined ||
      (credentialScheme === "bearer" &&
        agent === "claude" &&
        protocol === "anthropic" &&
        !!baseUrl &&
        endpointOf(baseUrl).loopback);
    if (baseUrl && local.apiKey && eligibleCredential) {
      while (this.pending.size >= MAX_CONNECTIONS)
        this.pending.delete(this.pending.keys().next().value!);
      importToken = randomUUID();
      this.pending.set(importToken, {
        agent,
        protocol,
        endpoint: baseUrl,
        key: local.apiKey,
        ...(credentialScheme ? { credentialScheme } : {}),
        expires: now + TOKEN_LIFETIME_MS,
      });
    }
    return {
      agent,
      protocol,
      baseUrl,
      ...(local.model && !exposesCredential(local.model, local.apiKey)
        ? { model: local.model }
        : {}),
      hasApiKey: !!importToken,
      ...(importToken ? { importToken, ...(credentialScheme ? { credentialScheme } : {}) } : {}),
      warnings,
    };
  }

  save(raw: unknown): Promise<AiSettingsView> {
    return this.mutate(async () => {
      const input = payloadOf(raw);
      const store = this.store();
      const before = input.id === undefined ? undefined : this.requireProfile(input.id, store);
      if (!before && this.get().profiles.length >= MAX_CONNECTIONS)
        throw new TypedError("E_VALIDATION", "已达到 AI 连接数量上限");
      const id = before?.id ?? `workflow-ai-${randomUUID()}`;
      const name = text(input.name, "连接名称", 120);
      const model = text(input.model, "模型", 256);
      const agent = agentOf(input.agent);
      const protocol = protocolOf(input.protocol);
      const { baseUrl, origin, loopback } = endpointOf(input.baseUrl);
      this.assertAllowedOrigin(origin);
      if (!loopback && input.allowExternal !== true)
        throw new TypedError("E_PERMISSION", "请确认允许所选连接向该 API 地址发送任务数据");
      const oldView = before && projectProfile(before);
      const sameDestination =
        oldView &&
        oldView.agent === agent &&
        oldView.protocol === protocol &&
        oldView.baseUrl === baseUrl;
      let key = input.apiKey === undefined ? undefined : text(input.apiKey, "API Key", 8192);
      let token: string | undefined;
      // A manually supplied API key uses the protocol default; only an opaque import handle
      // can select the Claude gateway's Bearer scheme for this exact destination.
      let credentialScheme = !key && sameDestination ? oldView?.credentialScheme : undefined;
      if (input.importToken !== undefined) {
        if (key) throw new TypedError("E_VALIDATION", "自动读取和手动输入凭证不能同时使用");
        token = text(input.importToken, "自动读取凭证句柄", 64);
        const detected = this.pending.get(token);
        if (
          !detected ||
          detected.expires <= this.now() ||
          detected.agent !== agent ||
          detected.protocol !== protocol ||
          detected.endpoint !== baseUrl
        )
          throw new TypedError(
            "E_CONFLICT",
            "自动读取的凭证已过期或 API 地址已更改，请重新检测或手动输入",
          );
        key = text(detected.key, "本地凭据", 8192);
        credentialScheme = detected.credentialScheme;
      }
      if (before?.credentialRef && !sameDestination && !key)
        throw new TypedError(
          "E_AUTH",
          "API 地址或协议已变更，请重新提供凭证，或新建无凭证的本地连接",
        );
      let credentialRef = sameDestination ? before?.credentialRef : undefined;
      if (!loopback && !key && !credentialRef)
        throw new TypedError("E_AUTH", "请提供 API Key，用户登录会话不会被导入");
      if (key && [name, model, baseUrl].some((field) => exposesCredential(field, key)))
        throw new TypedError("E_VALIDATION", "API Key 不可写入公开连接字段");
      let freshEntry: string | undefined;
      try {
        if (key) {
          freshEntry = `${id}-${randomUUID()}`;
          await this.options.vault.set(freshEntry, key);
          credentialRef = `vault://${freshEntry}`;
        }
        // Reload after asynchronous Vault work: another settings surface may have written the store.
        const current = this.store();
        if (current.get(id)?.configHash !== before?.configHash)
          throw new TypedError("E_CONFLICT", "AI 连接已变化，请重新读取");
        current.save({
          id,
          name,
          model,
          endpoint: baseUrl,
          enabled: true,
          runtime: "none",
          transport: protocol,
          providerName: agent,
          source: loopback ? "local-proxy" : "native-config",
          metadata: {
            workflowAiAgent: agent,
            ...(credentialScheme ? { credentialScheme } : {}),
            ...(!loopback ? { externalConsentOrigin: origin } : {}),
          },
          ...(credentialRef ? { credentialRef } : {}),
        });
      } catch (error) {
        if (freshEntry) await this.options.vault.delete(freshEntry).catch(() => undefined);
        throw error;
      }
      if (token) this.pending.delete(token);
      if (before?.credentialRef && before.credentialRef !== credentialRef)
        await this.deleteCredential(before.id, before.credentialRef);
      return this.get();
    });
  }

  select(raw: unknown): Promise<AiSettingsView> {
    return this.mutate(() => {
      const { id } = payloadOf(raw);
      if (id !== null) this.requireProfile(id);
      this.writeSelection(id as string | null);
      return this.get();
    });
  }

  remove(raw: unknown): Promise<AiSettingsView> {
    return this.mutate(async () => {
      const store = this.store();
      const profile = this.requireProfile(payloadOf(raw).id, store);
      if (this.selectedId() === profile.id) this.writeSelection(null);
      store.delete(profile.id);
      if (profile.credentialRef) await this.deleteCredential(profile.id, profile.credentialRef);
      return this.get();
    });
  }

  private async deleteCredential(id: string, ref: string): Promise<void> {
    if (ref.startsWith(`vault://${id}-`))
      await this.options.vault.delete(ref.slice("vault://".length)).catch(() => undefined);
  }

  private assertAllowedOrigin(origin: string): void {
    const policy = this.options.allowedOrigins?.();
    if (policy && !policy.includes(origin))
      throw new TypedError("E_PERMISSION", "API 地址不在 Workflow 配置的外发允许列表中");
  }

  llm(id: string, expectedHash?: string): LlmConfig {
    const profile = this.requireProfile(id);
    if (expectedHash !== undefined && profile.configHash !== expectedHash)
      throw new TypedError("E_CONFLICT", "任务的 AI 连接在启动后已修改；请使用新连接重新启动任务");
    const { baseUrl, origin, loopback } = endpointOf(profile.endpoint);
    this.assertAllowedOrigin(origin);
    return {
      default: id,
      allowExternalApi: !loopback,
      allowedExternalOrigins: [origin],
      providers: [
        {
          id,
          kind: "api",
          protocol: protocolOf(profile.transport),
          baseUrl,
          model: profile.model,
          provider: profile.providerName,
          ...(profile.credentialRef ? { apiKey: profile.credentialRef } : {}),
          ...(profile.metadata?.credentialScheme === "bearer"
            ? { credentialScheme: "bearer" }
            : {}),
        },
      ],
    };
  }

  client(id: string, options: { model?: string; timeoutMs: number; expectedHash?: string }): LlmClient {
    const { providers, allowExternalApi, allowedExternalOrigins } = this.llm(id, options.expectedHash);
    return new LlmClient({
      providers: providers.map((provider) => ({
        ...provider,
        ...(options.model ? { model: options.model } : {}),
        timeoutMs: options.timeoutMs,
      })),
      defaultProviderId: id,
      allowExternalApi,
      allowedExternalOrigins,
      resolveVault: (ref) => this.options.vault.get(ref.slice("vault://".length)),
      onAudit: this.options.onLlmAudit,
      onUsage: this.options.onLlmUsage,
    });
  }

  async test(raw: unknown): Promise<{ ok: true }> {
    const { id } = this.requireProfile(payloadOf(raw).id);
    const client = this.client(id, { timeoutMs: 15_000 });
    // This test sends no Workflow tasks, source, logs, or local settings content.
    const result = await client.chat([{ role: "user", content: "Reply with only OK." }], {
      retries: 0,
    });
    if (!result.content.trim()) throw new TypedError("E_VALIDATION", "模型未返回文本");
    return { ok: true };
  }
}

export function registerAiSettingsHandlers(
  ipc: IpcMainHandlePort,
  service: AiSettingsService,
): void {
  ipc.handle(AI_SETTINGS_CHANNELS.get, () => service.get());
  ipc.handle(AI_SETTINGS_CHANNELS.detect, (_event, raw) => service.detect(raw));
  ipc.handle(AI_SETTINGS_CHANNELS.save, (_event, raw) => service.save(raw));
  ipc.handle(AI_SETTINGS_CHANNELS.select, (_event, raw) => service.select(raw));
  ipc.handle(AI_SETTINGS_CHANNELS.test, (_event, raw) => service.test(raw));
  ipc.handle(AI_SETTINGS_CHANNELS.remove, (_event, raw) => service.remove(raw));
}
