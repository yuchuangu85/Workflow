import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import {
  ClaudeAgentSdkRuntime,
  CodexSdkRuntime,
  type AgentRuntimeProvider,
} from "@jira/agent-runtime";
import {
  isVaultRef,
  nativeProviderProfiles,
  ProviderProfileStore,
  type LlmConfig,
  type ProviderProfile,
  type ProviderProfileSnapshot,
  type Vault,
} from "@jira/core-config";
import {
  TypedError,
  type SaveApplicationSkillProviderDto,
  type ApplicationSkillProviderListDto,
} from "@jira/shared-ipc";

/** Model transport synchronization must never overwrite an explicitly configured Agent Runtime. */
export function applicationSkillProviderStore(file: string, llm?: LlmConfig): ProviderProfileStore {
  const store = new ProviderProfileStore(file);
  for (const draft of nativeProviderProfiles(llm)) {
    const previous = store.get(draft.id);
    if (!previous || previous.runtime === "none") store.sync(draft);
  }
  return store;
}

export async function saveApplicationSkillProvider(
  file: string,
  vault: Vault,
  input: SaveApplicationSkillProviderDto,
): Promise<ApplicationSkillProviderListDto["providers"][number]> {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.id) ||
    !input.name.trim() ||
    input.name.length > 200 ||
    !["codex-sdk", "claude-agent-sdk"].includes(input.runtime) ||
    typeof input.enabled !== "boolean"
  ) {
    throw new TypedError("E_VALIDATION", "Agent Profile 身份或 Runtime 无效");
  }
  if (input.apiKey !== undefined && input.credentialRef !== undefined)
    throw new TypedError("E_VALIDATION", "apiKey 与 credentialRef 不能同时指定");
  const store = new ProviderProfileStore(file);
  const previous = store.get(input.id);
  if (previous?.runtime === "none" || previous?.runtime === "in-process")
    throw new TypedError("E_CONFLICT", "此 ID 已属于 Model Transport，SDK Profile 请使用独立 ID");
  let localProxy = false;
  const selectedEndpoint = input.endpoint ?? previous?.endpoint;
  if (selectedEndpoint) {
    let endpoint: URL;
    try {
      endpoint = new URL(selectedEndpoint);
    } catch {
      throw new TypedError("E_VALIDATION", "Agent endpoint 无效");
    }
    localProxy = ["localhost", "127.0.0.1"].includes(endpoint.hostname);
    if (
      endpoint.username ||
      endpoint.password ||
      endpoint.hash ||
      endpoint.search ||
      (endpoint.protocol !== "https:" && !(localProxy && endpoint.protocol === "http:"))
    ) {
      throw new TypedError(
        "E_VALIDATION",
        "Agent endpoint 只允许 HTTPS 或显式本地代理，不允许内嵌凭证",
      );
    }
  }
  let credentialRef = input.credentialRef ?? previous?.credentialRef;
  let newEntry: string | undefined;
  if (credentialRef && !isVaultRef(credentialRef))
    throw new TypedError("E_VALIDATION", "credentialRef 必须是 Vault 引用");
  if (input.apiKey !== undefined) {
    if (!input.apiKey.trim() || input.apiKey.length > 8192)
      throw new TypedError("E_VALIDATION", "Agent API Key 无效");
    newEntry = `application-skill-${input.id}-${randomUUID()}`;
    await vault.set(newEntry, input.apiKey.trim());
    credentialRef = `vault://${newEntry}`;
  }
  if (input.enabled && !credentialRef && !localProxy)
    throw new TypedError("E_AUTH", "启用 SDK Profile 前需要配置应用凭证或显式本地代理");
  try {
    const current = new ProviderProfileStore(file);
    if (current.get(input.id)?.configHash !== previous?.configHash)
      throw new TypedError("E_CONFLICT", "Agent Profile 在配置过程中已变化，请重新读取");
    const profile = current.save({
      ...(previous ?? {}),
      id: input.id,
      name: input.name.trim(),
      runtime: input.runtime,
      transport: "none",
      source: localProxy ? "local-proxy" : "native-config",
      providerName: input.runtime === "codex-sdk" ? "codex-local" : "claude-agent-sdk",
      enabled: input.enabled,
      ...(input.model ? { model: input.model } : {}),
      ...(selectedEndpoint ? { endpoint: selectedEndpoint } : {}),
      ...(credentialRef ? { credentialRef } : {}),
    });
    return {
      id: profile.id,
      name: profile.name,
      runtime: profile.runtime,
      enabled: profile.enabled,
    };
  } catch (error) {
    if (newEntry) await vault.delete(newEntry).catch(() => undefined);
    throw error;
  }
}

/** Credentials are selected by the host profile, never by Skill text or an execution payload. */
export async function createApplicationSkillSdkProvider(
  profile: ProviderProfile,
  snapshot: ProviderProfileSnapshot,
  vault: Vault,
  home: string,
): Promise<AgentRuntimeProvider | undefined> {
  if (profile.runtime !== "codex-sdk" && profile.runtime !== "claude-agent-sdk") return undefined;
  if (
    !profile.enabled ||
    profile.id !== snapshot.profileId ||
    profile.revision !== snapshot.profileRevision ||
    profile.configHash !== snapshot.configHash
  ) {
    throw new TypedError("E_CONFLICT", "Agent Profile 已变化，请重新发起 Skill 调用");
  }
  let apiKey: string | undefined;
  if (profile.credentialRef) {
    if (!isVaultRef(profile.credentialRef))
      throw new TypedError("E_AUTH", "Agent 凭证必须由应用 Vault 提供");
    apiKey = await vault.get(profile.credentialRef.slice("vault://".length));
  }
  if (!apiKey?.trim() && profile.source !== "local-proxy") {
    throw new TypedError(
      "E_AUTH",
      "请为应用 Agent Profile 配置凭证；Skill 调用不会隐式使用个人 CLI 登录状态",
    );
  }
  const runtimeHome = path.join(home, "agent-runtimes", profile.id);
  fs.mkdirSync(runtimeHome, { recursive: true, mode: 0o700 });
  if (profile.runtime === "claude-agent-sdk") {
    if (profile.source === "local-proxy" && !profile.endpoint)
      throw new TypedError("E_VALIDATION", "本地代理 Profile 缺少 endpoint");
    return new ClaudeAgentSdkRuntime({
      auth: profile.endpoint
        ? { kind: "local-proxy", baseUrl: profile.endpoint, ...(apiKey ? { apiKey } : {}) }
        : { kind: "api-key", apiKey: apiKey! },
      ...(profile.model ? { model: profile.model } : {}),
      configDirectory: runtimeHome,
      settingSources: [],
    });
  }
  const env: Record<string, string> = {};
  for (const name of [
    "PATH",
    "SYSTEMROOT",
    "WINDIR",
    "PATHEXT",
    "TMP",
    "TEMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
  ]) {
    if (process.env[name]) env[name] = process.env[name]!;
  }
  env.HOME = runtimeHome;
  env.USERPROFILE = runtimeHome;
  env.CODEX_HOME = runtimeHome;
  const config: Record<string, unknown> = profile.model ? { model: profile.model } : {};
  if (profile.endpoint) {
    config.model_provider = "workflow";
    config.model_providers = {
      workflow: {
        name: profile.name,
        base_url: profile.endpoint,
        wire_api: "responses",
        requires_openai_auth: false,
        ...(apiKey ? { env_key: "WORKFLOW_MODEL_API_KEY" } : {}),
      },
    };
    if (apiKey) env.WORKFLOW_MODEL_API_KEY = apiKey;
  }
  return new CodexSdkRuntime({
    ...(profile.endpoint ? { baseUrl: profile.endpoint } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(Object.keys(config).length ? { config } : {}),
    env,
  });
}
