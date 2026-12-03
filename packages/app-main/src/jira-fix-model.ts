// Optional owner-selected inference, not a generic "run a model" operation. No default
// provider, CLI, fallback, tool loop, Jira credential or client URL crosses this boundary.
import { createHash } from "node:crypto";
import type { Vault } from "@jira/core-config";
import type { AuditWriter } from "@jira/core-storage";
import { redactText } from "@jira/shared-telemetry";
import { LlmClient } from "@jira/llm-client";
import type { AgentProfileBinding } from "@jira/shared-ipc";
import type { ManagedSkillRequest } from "@workflow/independent-jira-agent/managed";
import { loadAppConfig } from "./app-config-store";

const blocked = () =>
  Object.assign(new Error("托管分析的本机模型绑定无效或已变更"), { code: "E_FIX_MODEL" });
function binding(configFile: string) {
  const id = process.env.MX_AGENT_FIX_MODEL_PROVIDER;
  const origin = process.env.MX_AGENT_FIX_MODEL_ORIGIN;
  if (id === undefined && origin === undefined) return undefined;
  if (!id || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id) || !origin) throw blocked();
  const config = loadAppConfig(configFile);
  if (config.source !== "loaded" || config.warnings.length) throw blocked();
  const llm = config.config.llm;
  const provider = llm?.providers.find((p) => p.id === id);
  if (
    !provider ||
    provider.kind !== "api" ||
    !provider.baseUrl ||
    !provider.model ||
    provider.apiKey !== "vault://jira-fix-local-model" ||
    (provider.protocol && provider.protocol !== "openai-compatible")
  )
    throw blocked();
  let url: URL;
  try {
    url = new URL(provider.baseUrl);
  } catch {
    throw blocked();
  }
  if (
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.origin !== origin ||
    (llm?.allowedExternalOrigins && !llm.allowedExternalOrigins.includes(origin))
  )
    throw blocked();
  // Copy only settings actually used by this specific backend. The origin must be pinned by
  // the owner separately from mutable application settings. Never forward arbitrary provider.env or Vault references.
  const spec = {
    id,
    kind: "api" as const,
    protocol: "openai-compatible" as const,
    model: provider.model,
    baseUrl: url.href,
    apiKey: "vault://jira-fix-local-model",
  };
  return {
    spec,
    hash: createHash("sha256")
      .update(JSON.stringify(["fix-local-json-v1", spec]))
      .digest("hex"),
  };
}

export function createJiraFixLocalModel(
  configFile: string,
  audit: Pick<AuditWriter, "append">,
  vault: Pick<Vault, "get">,
):
  | { profile: AgentProfileBinding; displayLabel: string; invoke: (request: Omit<ManagedSkillRequest, "role">) => Promise<unknown> }
  | undefined {
  const selected = binding(configFile);
  if (!selected) return undefined;
  const client = new LlmClient({
    providers: [selected.spec],
    defaultProviderId: selected.spec.id,
    allowExternalApi: false,
    allowedExternalOrigins: [new URL(selected.spec.baseUrl).origin],
    resolveVault(ref) {
      if (ref !== "vault://jira-fix-local-model" || binding(configFile)?.hash !== selected.hash)
        throw blocked();
      return vault.get("jira-fix-local-model");
    },
    onAudit(event) {
      audit.append({ actor: "system", action: event.type, payload: event });
    },
  });
  // Show only host configuration, never a URL path/query, free-form model string or credential.
  const name = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(selected.spec.model) && !selected.spec.model.includes("://")
    ? selected.spec.model : "(custom model)";
  return {
    displayLabel: redactText(`${selected.spec.id} / ${name} / ${new URL(selected.spec.baseUrl).origin}`),
    profile: { id: "host-jira-fix-local-model", revision: 1, configHash: selected.hash },
    async invoke(request) {
      request.signal?.throwIfAborted();
      if (binding(configFile)?.hash !== selected.hash) throw blocked();
      const response = await client.chat(
        [
          {
            role: "system",
            content:
              request.instructions +
              "\nReturn a single JSON object matching this schema. Never reproduce log contents or secrets in summary fields.\n" +
              JSON.stringify(request.schema),
          },
          { role: "user", content: JSON.stringify(request.input) },
        ],
        { signal: request.signal, retries: 0, timeoutMs: 60_000, maxTokens: 4096, temperature: 0 },
      );
      if (Buffer.byteLength(response.content) > 256 * 1024) throw blocked();
      return JSON.parse(response.content);
    },
  };
}
