/** Production assembly for the LLM-backed, host-owned Application Skill Tool Loop. */
import * as fs from "fs";
import { FileVault, isVaultRef, SkillRootStore } from "@mx/core-config";
import type { AppConfig, Vault } from "@mx/core-config";
import { createLlmToolLoopProvider } from "@mx/agent-runtime";
import { LlmClient } from "@mx/llm-client";
import type { AgentToolLoopOptions } from "./agent-service";
import { ApplicationSkillActivationService } from "./application-skill-activation";
import {
  ApplicationSkillReadOnlyToolExecutor,
  APPLICATION_SKILL_READ_ONLY_TOOL_DEFINITIONS,
} from "./application-skill-tool-loop";

function configuredLlm(config: AppConfig): NonNullable<AppConfig["llm"]> | undefined {
  const llm = config.llm;
  if (!llm?.default?.trim() || !Array.isArray(llm.providers) || llm.providers.length === 0) {
    return undefined;
  }
  return llm.providers.some((provider) => provider.id === llm.default) ? llm : undefined;
}

function resolveVault(vault: Vault, ref: string): Promise<string> {
  if (!isVaultRef(ref)) return Promise.reject(new Error("LLM vault 引用格式无效"));
  return vault.get(ref.slice("vault://".length));
}

/**
 * Builds only the two host-owned Tool Loop ports: a Provider adapter and the
 * read-only Application Skill executor. No provider gains runtime, trust, or
 * task-gate capability through this composition.
 */
export function createConfiguredAgentToolLoop(
  config: AppConfig,
  configFile: string,
  vault: Vault,
  snapshotsRoot: string,
): AgentToolLoopOptions | undefined {
  const llm = configuredLlm(config);
  if (!llm) return undefined;
  try {
    const client = new LlmClient({
      providers: llm.providers,
      defaultProviderId: llm.default,
      allowExternalApi: llm.allowExternalApi,
      resolveVault: (ref) => resolveVault(vault, ref),
    });
    const activation = new ApplicationSkillActivationService(
      new SkillRootStore(configFile),
      snapshotsRoot,
    );
    return {
      provider: createLlmToolLoopProvider({
        client,
        tools: APPLICATION_SKILL_READ_ONLY_TOOL_DEFINITIONS,
        providerId: llm.default,
      }),
      executor: new ApplicationSkillReadOnlyToolExecutor(activation),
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
    return createConfiguredAgentToolLoop(parsed as AppConfig, configFile, vault, snapshotsRoot);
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
  return createConfiguredAgentToolLoopFromFile(configFile, new FileVault(vaultDir), snapshotsRoot);
}
