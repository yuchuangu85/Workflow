import type { LlmToolDefinition } from "@mx/llm-client";
import type {
  AgentToolCall,
  AgentToolExecution,
  ToolLoopExecutionContext,
  ToolLoopExecutor,
} from "@mx/agent-runtime";
import { ApplicationSkillActivationError } from "./application-skill-activation";
import type { ApplicationSkillActivationService } from "./application-skill-activation";

export const APPLICATION_SKILL_READ_ONLY_TOOL_DEFINITIONS: readonly LlmToolDefinition[] = [
  {
    name: "list_skills",
    description: "List configured Application Skill metadata. This never reveals local root paths.",
    inputSchema: { type: "object", additionalProperties: false },
  },
  {
    name: "load_skill",
    description: "Create an immutable activation snapshot for one Application Skill.",
    inputSchema: {
      type: "object",
      properties: { skillId: { type: "string", minLength: 1 } },
      required: ["skillId"],
      additionalProperties: false,
    },
  },
  {
    name: "read_skill_resource",
    description: "Read one declared resource from an existing immutable Skill activation snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        activationId: { type: "string", minLength: 1 },
        path: { type: "string", minLength: 1 },
      },
      required: ["activationId", "path"],
      additionalProperties: false,
    },
  },
];

const READ_ONLY_APPLICATION_SKILL_TOOLS = new Set(
  APPLICATION_SKILL_READ_ONLY_TOOL_DEFINITIONS.map((tool) => tool.name),
);

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function requiredString(
  value: Record<string, unknown> | undefined,
  field: string,
): string | undefined {
  const candidate = value?.[field];
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : undefined;
}

function failed(call: AgentToolCall, errorCode: string, summary: string): AgentToolExecution {
  return {
    kind: "read",
    callId: call.callId,
    toolName: call.name,
    ok: false,
    summary,
    errorCode,
    retryable: false,
  };
}

function executionError(call: AgentToolCall, error: unknown): AgentToolExecution {
  if (error instanceof ApplicationSkillActivationError) {
    return failed(call, error.code, "Application Skill read failed");
  }
  return failed(call, "E_TOOL_EXECUTION", "Application Skill read failed");
}

/**
 * Host-only adapter for the Tool Loop's progressive Application Skill reads.
 * It deliberately contains no Script Tool runner: a Provider can request only
 * catalog metadata, immutable activation data, and declared snapshot resources.
 */
export class ApplicationSkillReadOnlyToolExecutor implements ToolLoopExecutor {
  constructor(private readonly activation: ApplicationSkillActivationService) {}

  async execute(
    call: AgentToolCall,
    context: ToolLoopExecutionContext,
  ): Promise<AgentToolExecution> {
    if (!READ_ONLY_APPLICATION_SKILL_TOOLS.has(call.name)) {
      return failed(call, "E_UNKNOWN_TOOL", "Unknown Application Skill tool");
    }
    const input = record(call.input);
    try {
      if (call.name === "list_skills") {
        if (!input)
          return failed(call, "E_TOOL_INPUT_INVALID", "list_skills input must be an object");
        const skills = this.activation.listSkills();
        return {
          kind: "read",
          callId: call.callId,
          toolName: call.name,
          ok: true,
          output: skills,
          summary: `${skills.length} Application Skill${skills.length === 1 ? "" : "s"} listed`,
        };
      }

      if (call.name === "load_skill") {
        const skillId = requiredString(input, "skillId");
        if (!skillId) return failed(call, "E_TOOL_INPUT_INVALID", "load_skill requires skillId");
        const scopeId = context.taskId ?? context.runId;
        const activation = this.activation.loadSkill({ skillId, scopeId });
        return {
          kind: "read",
          callId: call.callId,
          toolName: call.name,
          ok: true,
          output: activation,
          summary: `Application Skill ${activation.skillId} activated with ${activation.resources.length} resources`,
        };
      }

      const activationId = requiredString(input, "activationId");
      const resourcePath = requiredString(input, "path");
      if (!activationId || !resourcePath) {
        return failed(
          call,
          "E_TOOL_INPUT_INVALID",
          "read_skill_resource requires activationId and path",
        );
      }
      const resource = this.activation.readSkillResource({ activationId, path: resourcePath });
      return {
        kind: "read",
        callId: call.callId,
        toolName: call.name,
        ok: true,
        output: resource,
        summary:
          resource.kind === "text"
            ? `Read text resource ${resource.path} (${resource.bytes} bytes)`
            : `Read artifact resource ${resource.path} (${resource.bytes} bytes)`,
      };
    } catch (error) {
      return executionError(call, error);
    }
  }
}
