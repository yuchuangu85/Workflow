/** Production assembly for the LLM-backed, host-owned Application Skill Tool Loop. */
import * as path from "path";
import {
  FileVault,
  isVaultRef,
  llmProviderFromProfile,
  nativeProviderProfiles,
  ProviderProfileStore,
  SkillRootStore,
} from "@jira/core-config";
import type { AppConfig, LlmConfig, Vault } from "@jira/core-config";
import { createLlmToolLoopProvider } from "@jira/agent-runtime";
import { LlmClient, type LlmAuditEvent, type LlmToolDefinition, type LlmUsageEvent } from "@jira/llm-client";
import { CompositeToolExecutor, ToolboxRegistry, TOOLBOX_DEFINITIONS, type ToolboxAuditSink, type ToolboxPorts, type ToolboxResultStore, type ToolboxToolName } from "@jira/toolbox";
import {
  AgentSkillBlockedError,
  type AgentSkillRepairAction,
  type AgentToolLoopOptions,
  type AgentToolLoopScope,
} from "./agent-service";
import { ApplicationSkillActivationService } from "@jira/skill-runtime";
import {
  ApplicationSkillRuntimeError,
  ApplicationSkillRuntimeService,
} from "./application-skill-runtime";
import { ApplicationSkillToolRunner } from "./application-skill-tool-runner";
import { AppMainWorkflowGatewayRuntime } from "./workflow-gateway-runtime";
import { readAppConfig } from "./app-config-store";
import {
  ApplicationSkillScopedToolExecutor,
  APPLICATION_SKILL_TOOL_DEFINITIONS,
  isNativeJiraLogDownloaderSkill,
  type NativeJiraLogDownloaderPort,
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
export interface ConfiguredAgentNativeTools {
  jiraLogDownloader?: NativeJiraLogDownloaderPort;
  onLlmAudit?: (event: LlmAuditEvent) => void;
  onLlmUsage?: (event: LlmUsageEvent) => void;
  /** Host-owned maximum Toolbox result tokens for the current run. */
  maxToolResultTokens?: () => number | undefined;
  /** Registered read-only Toolbox ports. Omitted only in explicitly constrained host assemblies. */
  toolbox?: { ports: ToolboxPorts; audit?: ToolboxAuditSink; resultStore?: ToolboxResultStore };
}

export function createConfiguredAgentToolLoop(
  config: AppConfig,
  configFile: string,
  vault: Vault,
  snapshotsRoot: string,
  nativeTools: ConfiguredAgentNativeTools = {},
): AgentToolLoopOptions | undefined {
  const llm = configuredLlm(config, configFile);
  if (!llm) return undefined;
  try {
    const client = new LlmClient({
      providers: llm.providers,
      defaultProviderId: llm.default,
      allowExternalApi: llm.allowExternalApi ?? false,
      allowedExternalOrigins: llm.allowedExternalOrigins,
      pricingUsdPerMillionTokens: llm.pricingUsdPerMillionTokens,
      resolveVault: (ref) => resolveVault(vault, ref),
      ...(llm.fallback ? { fallback: llm.fallback } : {}),
      allowedCliCommands: llm.allowedCliCommands ?? [],
      onAudit: nativeTools.onLlmAudit,
      onUsage: nativeTools.onLlmUsage,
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
    const workflowGatewayRuntime = nativeTools.toolbox
      ? new AppMainWorkflowGatewayRuntime({
          toolbox: nativeTools.toolbox.ports,
          skills: activation,
          python: runner,
        })
      : undefined;
    return {
      llm: client,
      provider: createLlmToolLoopProvider({
        client,
        tools: [
          ...APPLICATION_SKILL_TOOL_DEFINITIONS,
          ...(nativeTools.toolbox ? (TOOLBOX_DEFINITIONS as readonly LlmToolDefinition[]) : []),
        ],
        providerId: llm.default,
      }),
      providerId: llm.default,
      ...(workflowGatewayRuntime ? { workflowGatewayRuntime } : {}),
      executorFactory: (scope) => {
        const applicationSkills = new ApplicationSkillScopedToolExecutor(activation, runner, {
          allowedSkillIds: scope.allowedSkillIds,
          capabilityAuthority: scope.capabilityAuthority,
          advertisedSkills: scope.candidates,
          restoredActivations: recoveredActivations(scope),
          jiraLogDownloader: nativeTools.jiraLogDownloader,
        });
        if (!nativeTools.toolbox) return applicationSkills;
        return new CompositeToolExecutor(
          new ToolboxRegistry(nativeTools.toolbox.ports, {
            agentId: scope.agentId,
            agentCategories: scope.agentCategories,
            taskId: scope.taskId,
            traceId: scope.runId,
            approvedTools: scope.approvedReadTools as ToolboxToolName[],
            audit: nativeTools.toolbox.audit,
            resultStore: nativeTools.toolbox.resultStore,
            ...(nativeTools.maxToolResultTokens?.() === undefined
              ? {}
              : { maxResultBytes: Math.max(1, Math.floor(nativeTools.maxToolResultTokens()! * 4)) }),
          }),
          applicationSkills,
        );
      },
      preflightPinnedSkill: (scope) => {
        try {
          const pinned = scope.candidates.find((candidate) => candidate.id === scope.pinnedSkillId);
          if (isNativeJiraLogDownloaderSkill(scope.pinnedSkillId!, pinned?.name)) {
            if (!nativeTools.jiraLogDownloader) {
              throw new ApplicationSkillRuntimeError(
                "E_SKILL_RUNTIME_UNAVAILABLE",
                "原生 Jira 日志下载接口未配置",
              );
            }
            return;
          }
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
  nativeTools: ConfiguredAgentNativeTools = {},
): AgentToolLoopOptions | undefined {
  try {
    return createConfiguredAgentToolLoop(
      readAppConfig(configFile),
      configFile,
      vault,
      snapshotsRoot,
      nativeTools,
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
  nativeTools: ConfiguredAgentNativeTools = {},
): AgentToolLoopOptions | undefined {
  return createConfiguredAgentToolLoopFromFile(
    configFile,
    new FileVault(vaultDir),
    snapshotsRoot,
    nativeTools,
  );
}
