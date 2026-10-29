import { TypedError, type AgentRequest } from "@jira/shared-ipc";
import type { AgentAdapter } from "./agent-run-service";
import type { AgentCapabilityHandler, AgentCapabilityAuthorization } from "./agent-capability-journal";
import type { ApplicationSkillServices } from "./application-skill-services";
import type { CapabilityIntent } from "@jira/shared-ipc";

/** A host tool adapter, not an imported executable or an additional script executor. */
export function createProductionToolAgent(skills: ApplicationSkillServices): {
  adapter: AgentAdapter;
  handlers: AgentCapabilityHandler[];
  authorize(intent: CapabilityIntent): AgentCapabilityAuthorization;
} {
  const scope = (intent: CapabilityIntent) => {
    const { skillId, toolName, bundleHash } = intent.scope;
    if (intent.capability !== "skill.runTool" || typeof skillId !== "string" || typeof toolName !== "string" || typeof bundleHash !== "string" ||
        Object.keys(intent.scope).some((key) => !["skillId", "toolName", "bundleHash"].includes(key)))
      throw new TypedError("E_PERMISSION", "Skill execution requires an exact declared tool and bundle identity");
    const prepared = skills.runtime.preparedExecution({ skillId, toolName });
    if (prepared.bundleHash !== bundleHash) throw new TypedError("E_PERMISSION", "Skill bundle or trust identity changed");
    return { prepared, skillId, toolName };
  };
  return {
    adapter: {
      id: "workflow-skill-tool", version: "1",
      capabilities: { cancel: true, input: false, permission: true, resume: false, steer: false },
      inputSchema: { type: "object", additionalProperties: false, required: ["skillId", "toolName", "bundleHash", "input"], properties: {
        skillId: { type: "string", minLength: 1, maxLength: 256 }, toolName: { type: "string", minLength: 1, maxLength: 256 },
        bundleHash: { type: "string", minLength: 1, maxLength: 256 }, input: {},
      } },
      outputSchema: { type: "object", additionalProperties: false, required: ["receiptId", "result"], properties: { receiptId: { type: "string" }, result: {} } },
      async execute(request, context) {
        const input = request.input as { skillId: string; toolName: string; bundleHash: string; input: unknown };
        const receipt = await context.executeCapability({ schemaVersion: 1, commandId: "declared-skill-tool", toolInvocationId: "declared-skill-tool-1",
          capability: "skill.runTool", scope: { skillId: input.skillId, toolName: input.toolName, bundleHash: input.bundleHash }, input: input.input });
        if (receipt.status !== "completed") throw new TypedError("E_PERMISSION", "Skill invocation was not authorized/completed; inspect its persisted receipt");
        return { receiptId: receipt.id, result: receipt.result };
      },
    },
    handlers: [{ capability: "skill.runTool", effect: "write", requiresPermission: true, inputSchema: {},
      async execute(intent, input, { signal }) {
        const { prepared, skillId, toolName } = scope(intent);
        const execution = skills.runner.start({ taskId: intent.agentRunId, skillId, toolName, input }, undefined,
          { agentAllowList: prepared.grantedCapabilities, taskGate: prepared.grantedCapabilities });
        const abort = () => execution.cancel();
        signal.addEventListener("abort", abort, { once: true });
        try {
          if (signal.aborted) abort();
          const result = await execution.result;
          return { runId: result.runId, ok: result.ok, result: result.result, artifacts: result.artifacts };
        } finally { signal.removeEventListener("abort", abort); }
      },
    }],
    authorize: (intent) => {
      try { scope(intent); return { allowed: true }; } catch { return { allowed: false }; }
    },
  };
}

/** Explicit generic manager. All children go through the same AgentRun owner. */
export function createManagerAgentAdapter(): AgentAdapter {
  return {
    id: "workflow-manager", version: "1",
    capabilities: { cancel: true, input: false, permission: false, resume: false, steer: false },
    inputSchema: { type: "object", additionalProperties: false, required: ["calls", "failurePolicy"], properties: {
      calls: { type: "array", minItems: 1, maxItems: 32, items: { type: "object" } }, failurePolicy: { enum: ["all", "settled"] },
    } },
    outputSchema: { type: "object", required: ["children"], additionalProperties: false, properties: { children: { type: "array" } } },
    execute: async (request, context) => {
      const { calls, failurePolicy } = request.input as { calls: AgentRequest[]; failurePolicy: "all" | "settled" };
      return { children: await context.delegate(calls, failurePolicy) };
    },
  };
}
