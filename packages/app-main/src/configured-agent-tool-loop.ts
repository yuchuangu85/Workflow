/** Production assembly for the LLM-backed, host-owned Application Skill Tool Loop. */
import * as fs from "fs";
import * as path from "path";
import {
  FileVault,
  isVaultRef,
  llmProviderFromProfile,
  nativeProviderProfiles,
  ProviderProfileStore,
  SkillRootStore,
} from "@mx/core-config";
import type { AppConfig, LlmConfig, Vault } from "@mx/core-config";
import { createLlmToolLoopProvider } from "@mx/agent-runtime";
import { LlmClient } from "@mx/llm-client";
import {
  AgentSkillBlockedError,
  type AgentSkillRepairAction,
  type AgentToolLoopOptions,
  type AgentToolLoopScope,
} from "./agent-service";
import { ApplicationSkillActivationService } from "./application-skill-activation";
import {
  ApplicationSkillRuntimeError,
  ApplicationSkillRuntimeService,
} from "./application-skill-runtime";
import { ApplicationSkillToolRunner } from "./application-skill-tool-runner";
import {
  ApplicationSkillScopedToolExecutor,
  APPLICATION_SKILL_TOOL_DEFINITIONS,
} from "./application-skill-tool-loop";

function configuredLlm(config: AppConfig, configFile: string): LlmConfig | undefined {
  const llm = config.llm;
  if (!llm?.default?.trim() || !Array.isArray(llm.providers)) return undefined;
  const profileStore = new ProviderProfileStore(
    path.join(path.dirname(configFile), "provider-profiles.json"),
    nativeProviderProfiles(llm),
  );
  const nativeIds = new Set(llm.providers.map((provider) => provider.id));
  const importedProviders = profileStore
    .list()
    .filter(
      (profile) => !nativeIds.has(profile.id) && profile.enabled && profile.runtime === "none",
    )
    .flatMap((profile) => {
      try {
        return [llmProviderFromProfile(profile)];
      } catch {
        return [];
      }
    });
  const providers = [...llm.providers, ...importedProviders];
  return providers.some((provider) => provider.id === llm.default)
    ? { ...llm, providers }
    : undefined;
}

function resolveVault(vault: Vault, ref: string): Promise<string> {
  if (!isVaultRef(ref)) return Promise.reject(new Error("LLM vault 引用格式无效"));
  return vault.get(ref.slice("vault://".length));
}

function repairAction(code: string): AgentSkillRepairAction {
  if (code === "E_SKILL_GRANT_REQUIRED" || code === "E_SKILL_GRANT_INVALID") return "grant_trust";
  if (code === "E_SKILL_ENVIRONMENT_REQUIRED") return "prepare_environment";
  if (code === "E_SKILL_PYTHON_NOT_CONFIGURED" || code === "E_SKILL_PYTHON_INVALID")
    return "configure_python";
  return "rescan_or_fix_root";
}

function blocked(
  scope: AgentToolLoopScope,
  error: ApplicationSkillRuntimeError,
): AgentSkillBlockedError {
  return new AgentSkillBlockedError({
    agentId: scope.agentId,
    skillId: scope.pinnedSkillId!,
    reasonCode: error.code,
    repairAction: repairAction(error.code),
    selection: scope,
  });
}

function recoveredActivations(
  scope: AgentToolLoopScope,
): Array<{ activationId: string; skillId: string }> {
  const seen = new Set<string>();
  return (scope.recovery?.messages ?? []).flatMap((message) => {
    const result = message.toolResult;
    const output = result?.output;
    if (
      !result?.ok ||
      result.toolName !== "load_skill" ||
      !output ||
      typeof output !== "object" ||
      Array.isArray(output)
    )
      return [];
    const activation = output as Record<string, unknown>;
    if (
      typeof activation.activationId !== "string" ||
      typeof activation.skillId !== "string" ||
      seen.has(activation.activationId)
    )
      return [];
    seen.add(activation.activationId);
    return [{ activationId: activation.activationId, skillId: activation.skillId }];
  });
}

/**
 * Builds only the Provider and per-run host executors. The Provider receives
 * Tool definitions and normalized results, never runtime, trust, paths, or
 * task-gate capability. Script execution is enabled only after an AgentService
 * selection plan scopes the executor to advertised logical Skill IDs.
 */
export function createConfiguredAgentToolLoop(
  config: AppConfig,
  configFile: string,
  vault: Vault,
  snapshotsRoot: string,
): AgentToolLoopOptions | undefined {
  const llm = configuredLlm(config, configFile);
  if (!llm) return undefined;
  try {
    const client = new LlmClient({
      providers: llm.providers,
      defaultProviderId: llm.default,
      allowExternalApi: llm.allowExternalApi ?? false,
      resolveVault: (ref) => resolveVault(vault, ref),
      ...(llm.fallback ? { fallback: llm.fallback } : {}),
    });
    const root = path.dirname(configFile);
    const roots = new SkillRootStore(configFile);
    const activation = new ApplicationSkillActivationService(roots, snapshotsRoot);
    const runtime = new ApplicationSkillRuntimeService(
      roots,
      snapshotsRoot,
      path.join(root, "application-skill-trust-grants.json"),
      path.join(root, "application-skill-environments"),
    );
    const runner = new ApplicationSkillToolRunner(runtime, path.join(root, "task-artifacts"));
    return {
      provider: createLlmToolLoopProvider({
        client,
        tools: APPLICATION_SKILL_TOOL_DEFINITIONS,
        providerId: llm.default,
      }),
      providerId: llm.default,
      executorFactory: (scope) =>
        new ApplicationSkillScopedToolExecutor(activation, runner, {
          allowedSkillIds: scope.allowedSkillIds,
          capabilityAuthority: scope.capabilityAuthority,
          advertisedSkills: scope.candidates,
          restoredActivations: recoveredActivations(scope),
        }),
      preflightPinnedSkill: (scope) => {
        try {
          runtime.preparedExecution({ skillId: scope.pinnedSkillId! });
        } catch (error) {
          if (error instanceof ApplicationSkillRuntimeError) throw blocked(scope, error);
          throw error;
        }
      },
      ...(config.skills?.limits?.maxAgentTurns === undefined
        ? {}
        : { maxTurns: config.skills.limits.maxAgentTurns }),
      ...(config.skills?.limits?.maxToolCallsPerTool === undefined
        ? {}
        : { maxCallsPerTool: config.skills.limits.maxToolCallsPerTool }),
    };
  } catch {
    // Invalid local configuration means no usable LLM is configured. Do not log config values.
    return undefined;
  }
}

/** Reads the application config defensively so malformed optional LLM config cannot block startup. */
export function createConfiguredAgentToolLoopFromFile(
  configFile: string,
  vault: Vault,
  snapshotsRoot: string,
): AgentToolLoopOptions | undefined {
  try {
    if (!fs.existsSync(configFile)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(configFile, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return createConfiguredAgentToolLoop(
      parsed as AppConfig,
      configFile,
      vault,
      snapshotsRoot,
    );
  } catch {
    return undefined;
  }
}

/** Convenience for Electron assembly, kept exportable for focused production-wiring tests. */
export function createConfiguredAgentToolLoopFromWorkspace(
  configFile: string,
  vaultDir: string,
  snapshotsRoot: string,
): AgentToolLoopOptions | undefined {
  return createConfiguredAgentToolLoopFromFile(
    configFile,
    new FileVault(vaultDir),
    snapshotsRoot,
  );
}
