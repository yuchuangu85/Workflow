import { randomUUID } from "crypto";
import type { LlmToolDefinition } from "@jira/llm-client";
import type {
  AgentToolCall,
  AgentToolExecution,
  ToolLoopExecutionContext,
  ToolLoopExecutor,
} from "@jira/agent-runtime";
import {
  ApplicationSkillActivationError,
  type ApplicationSkillActivationService,
} from "@jira/skill-runtime";
import { ApplicationSkillRuntimeError } from "./application-skill-runtime";
import { ApplicationSkillToolRunError } from "./application-skill-tool-runner";
import type {
  ApplicationSkillToolExecutionAuthority,
  ApplicationSkillToolOwnership,
  ApplicationSkillToolRunner,
} from "./application-skill-tool-runner";

export const APPLICATION_SKILL_READ_ONLY_TOOL_DEFINITIONS: readonly LlmToolDefinition[] = [
  {
    name: "list_skills",
    description: "List advertised Application Skill metadata. This never reveals local root paths.",
    inputSchema: { type: "object", additionalProperties: false },
  },
  {
    name: "load_skill",
    description: "Create an immutable activation snapshot for one advertised Application Skill.",
    inputSchema: {
      type: "object",
      properties: { skillId: { type: "string", minLength: 1 } },
      required: ["skillId"],
      additionalProperties: false,
    },
  },
  {
    name: "read_skill_resource",
    description: "Read one declared non-script resource from an existing immutable Skill activation snapshot.",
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

/** The only write-like capability in the Agent Tool Loop; the host still owns process execution. */
export const APPLICATION_SKILL_TOOL_DEFINITIONS: readonly LlmToolDefinition[] = [
  ...APPLICATION_SKILL_READ_ONLY_TOOL_DEFINITIONS,
  {
    name: "run_skill_script",
    description:
      "Run one declared Python Tool from a previously loaded advertised Skill activation.",
    inputSchema: {
      type: "object",
      properties: {
        activationId: { type: "string", minLength: 1 },
        toolName: { type: "string", minLength: 1 },
        input: {},
      },
      required: ["activationId", "toolName", "input"],
      additionalProperties: false,
    },
  },
  {
    name: "download_jira_logs",
    description:
      "Use the host bridge to the canonical jira-agent jira-log-downloader JSON Skill after activation. Credentials, URLs, and the output root remain host controlled; no alternative downloader is used.",
    inputSchema: {
      type: "object",
      properties: {
        activationId: { type: "string", minLength: 1 },
        defectId: { type: "string", pattern: "^[A-Za-z][A-Za-z0-9_]*-[0-9]+$" },
        listOnly: { type: "boolean" },
        allowLargeFiles: { type: "boolean" },
        extractArchives: { type: "boolean" },
      },
      required: ["activationId", "defectId"],
      additionalProperties: false,
    },
  },
];

const READ_ONLY_APPLICATION_SKILL_TOOLS = new Set(
  APPLICATION_SKILL_READ_ONLY_TOOL_DEFINITIONS.map((tool) => tool.name),
);
const APPLICATION_SKILL_TOOLS = new Set(
  APPLICATION_SKILL_TOOL_DEFINITIONS.map((tool) => tool.name),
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

function kindFor(call: AgentToolCall): "read" | "script" {
  return call.name === "run_skill_script" || call.name === "download_jira_logs" ? "script" : "read";
}

export function isNativeJiraLogDownloaderSkill(skillId: string, name?: string): boolean {
  return (
    name === "jira-log-downloader" ||
    skillId === "jira-log-downloader" ||
    skillId.endsWith("/jira-log-downloader")
  );
}

export interface NativeJiraLogDownloaderPort {
  run(input: {
    defectId: string;
    listOnly?: boolean;
    allowLargeFiles?: boolean;
    extractArchives?: boolean;
  }): Promise<unknown>;
}

function failed(
  call: AgentToolCall,
  errorCode: string,
  summary: string,
  output?: unknown,
): AgentToolExecution {
  return {
    kind: kindFor(call),
    callId: call.callId,
    toolName: call.name,
    ok: false,
    summary,
    errorCode,
    retryable: false,
    ...(output === undefined ? {} : { output }),
  };
}

function executionError(call: AgentToolCall, error: unknown): AgentToolExecution {
  if (
    error instanceof ApplicationSkillActivationError ||
    error instanceof ApplicationSkillRuntimeError ||
    error instanceof ApplicationSkillToolRunError
  ) {
    return failed(
      call,
      error.code,
      kindFor(call) === "script"
        ? "Application Skill script did not run"
        : "Application Skill read failed",
    );
  }
  return failed(
    call,
    "E_TOOL_EXECUTION",
    kindFor(call) === "script"
      ? "Application Skill script did not run"
      : "Application Skill read failed",
  );
}

/**
 * Compatibility executor for Issue #7 configuration. It has no Script runner
 * and therefore remains appropriate for read-only-only callers.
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

export interface ApplicationSkillScopedToolExecutorOptions {
  /** Logical IDs selected before Provider execution. Nothing else can be activated. */
  allowedSkillIds: readonly string[];
  /** Logical activation ids recovered from private durable Tool results. */
  restoredActivations?: readonly { activationId: string; skillId: string }[];
  /** Metadata was already advertised in the system prompt; list_skills returns the same bounded view. */
  capabilityAuthority?: ApplicationSkillToolExecutionAuthority;
  advertisedSkills?: readonly {
    id: string;
    name: string;
    description: string;
    score?: number;
    matchedTerms?: string[];
  }[];
  /** Fixed host-native integration for the imported jira-log-downloader Skill. */
  jiraLogDownloader?: NativeJiraLogDownloaderPort;
}

/**
 * Per-run executor that enforces the selection plan. It binds `run_skill_script`
 * to a successful `load_skill` activation and deliberately strips stderr and
 * filesystem data from the result sent to the Provider.
 */
export class ApplicationSkillScopedToolExecutor implements ToolLoopExecutor {
  private readonly allowed: Set<string>;
  private readonly activations = new Map<string, string>();
  private readonly nativeJiraLogDownloaderActivations = new Set<string>();
  private readonly active = new Map<string, Set<ApplicationSkillToolOwnership>>();

  constructor(
    private readonly activation: ApplicationSkillActivationService,
    private readonly runner: ApplicationSkillToolRunner,
    private readonly options: ApplicationSkillScopedToolExecutorOptions,
  ) {
    this.allowed = new Set(options.allowedSkillIds);
    for (const activation of options.restoredActivations ?? []) {
      if (!this.allowed.has(activation.skillId)) continue;
      this.activations.set(activation.activationId, activation.skillId);
      const advertised = options.advertisedSkills?.find((skill) => skill.id === activation.skillId);
      if (isNativeJiraLogDownloaderSkill(activation.skillId, advertised?.name)) {
        this.nativeJiraLogDownloaderActivations.add(activation.activationId);
      }
    }
  }

  private alternatives(): Array<{
    id: string;
    name: string;
    description: string;
    score?: number;
    matchedTerms?: string[];
  }> {
    return [...(this.options.advertisedSkills ?? [])];
  }

  private unavailable(call: AgentToolCall, code: string, summary: string): AgentToolExecution {
    return failed(call, code, summary, {
      alternatives: this.alternatives(),
      fallback: "read_only_or_no_skill",
    });
  }

  describeCall(call: AgentToolCall): { kind: "read" | "script"; idempotent: boolean } {
    if (call.name === "download_jira_logs") return { kind: "script", idempotent: false };
    if (call.name !== "run_skill_script") return { kind: "read", idempotent: false };
    const input = record(call.input);
    const activationId = requiredString(input, "activationId");
    const toolName = requiredString(input, "toolName");
    const skillId = activationId ? this.activations.get(activationId) : undefined;
    if (!skillId || !toolName) return { kind: "script", idempotent: false };
    try {
      const runner = this.runner as ApplicationSkillToolRunner & {
        isIdempotent?: ApplicationSkillToolRunner["isIdempotent"];
      };
      return {
        kind: "script",
        idempotent:
          typeof runner.isIdempotent === "function" && runner.isIdempotent({ skillId, toolName }),
      };
    } catch {
      return { kind: "script", idempotent: false };
    }
  }

  cancel(context: ToolLoopExecutionContext): boolean {
    const active = this.active.get(context.runId);
    if (!active) return false;
    let cancelled = false;
    for (const ownership of active) cancelled = this.runner.cancelOwned(ownership) || cancelled;
    return cancelled;
  }

  private remember(
    context: ToolLoopExecutionContext,
    ownership: ApplicationSkillToolOwnership,
  ): void {
    const calls = this.active.get(context.runId) ?? new Set<ApplicationSkillToolOwnership>();
    calls.add(ownership);
    this.active.set(context.runId, calls);
  }

  private forget(
    context: ToolLoopExecutionContext,
    ownership: ApplicationSkillToolOwnership,
  ): void {
    const calls = this.active.get(context.runId);
    if (!calls) return;
    calls.delete(ownership);
    if (calls.size === 0) this.active.delete(context.runId);
  }

  async execute(
    call: AgentToolCall,
    context: ToolLoopExecutionContext,
  ): Promise<AgentToolExecution> {
    if (!APPLICATION_SKILL_TOOLS.has(call.name)) {
      return this.unavailable(call, "E_UNKNOWN_TOOL", "Unknown Application Skill tool");
    }
    const input = record(call.input);
    if (!input)
      return this.unavailable(call, "E_TOOL_INPUT_INVALID", `${call.name} input must be an object`);

    try {
      if (call.name === "list_skills") {
        const listed = this.activation
          .listSkills()
          .filter((skill) => this.allowed.has(skill.id))
          .map((skill) => {
            const advertised = this.options.advertisedSkills?.find(
              (candidate) => candidate.id === skill.id,
            );
            return {
              id: skill.id,
              name: skill.name,
              description: skill.description,
              ...(advertised?.score === undefined ? {} : { score: advertised.score }),
              ...(advertised?.matchedTerms === undefined
                ? {}
                : { matchedTerms: advertised.matchedTerms }),
            };
          });
        return {
          kind: "read",
          callId: call.callId,
          toolName: call.name,
          ok: true,
          output: listed,
          summary: `${listed.length} advertised Application Skill${listed.length === 1 ? "" : "s"} listed`,
        };
      }

      if (call.name === "load_skill") {
        const skillId = requiredString(input, "skillId");
        if (!skillId)
          return this.unavailable(call, "E_TOOL_INPUT_INVALID", "load_skill requires skillId");
        if (!this.allowed.has(skillId)) {
          return this.unavailable(
            call,
            "E_SKILL_NOT_ADVERTISED",
            "Requested Application Skill was not advertised for this run",
          );
        }
        const activation = this.activation.loadSkill({
          skillId,
          scopeId: context.taskId ?? context.runId,
        });
        this.activations.set(activation.activationId, activation.skillId);
        const nativeJiraLogDownloader = isNativeJiraLogDownloaderSkill(
          activation.skillId,
          activation.name,
        );
        if (nativeJiraLogDownloader) {
          this.nativeJiraLogDownloaderActivations.add(activation.activationId);
        }
        const output = nativeJiraLogDownloader
          ? {
              ...activation,
              instructions: [
                activation.instructions,
                "Host binding: do not execute bundled Python via generic tools. Call download_jira_logs with this activationId and the requested defectId. The host invokes the canonical jira-agent download Skill in JSON mode with environment-only credentials, configured storage and progress. Raw attachments are retained; unsupported links and extraction are not silently handled by another downloader.",
              ].filter(Boolean).join("\n\n"),
              hostTools: ["download_jira_logs"],
            }
          : activation;
        return {
          kind: "read",
          callId: call.callId,
          toolName: call.name,
          ok: true,
          output,
          summary: `Application Skill ${activation.skillId} activated with ${activation.resources.length} resources`,
        };
      }

      const activationId = requiredString(input, "activationId");
      if (!activationId || !this.activations.has(activationId)) {
        return this.unavailable(
          call,
          "E_SKILL_ACTIVATION_REQUIRED",
          "A successful load_skill activation is required for this run",
        );
      }

      if (call.name === "read_skill_resource") {
        const resourcePath = requiredString(input, "path");
        if (!resourcePath)
          return this.unavailable(
            call,
            "E_TOOL_INPUT_INVALID",
            "read_skill_resource requires path",
          );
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
      }

      if (call.name === "download_jira_logs") {
        const defectId = requiredString(input, "defectId");
        if (!this.nativeJiraLogDownloaderActivations.has(activationId)) {
          return this.unavailable(call, "E_SKILL_NATIVE_TOOL_DENIED", "download_jira_logs requires the jira-log-downloader Skill activation");
        }
        if (!defectId) {
          return this.unavailable(call, "E_TOOL_INPUT_INVALID", "download_jira_logs requires defectId");
        }
        if (!this.options.jiraLogDownloader) {
          return this.unavailable(call, "E_SKILL_RUNTIME_UNAVAILABLE", "The native Jira log downloader is not configured");
        }
        const result = await this.options.jiraLogDownloader.run({
          defectId,
          ...(typeof input.listOnly === "boolean" ? { listOnly: input.listOnly } : {}),
          ...(typeof input.allowLargeFiles === "boolean" ? { allowLargeFiles: input.allowLargeFiles } : {}),
          ...(typeof input.extractArchives === "boolean" ? { extractArchives: input.extractArchives } : {}),
        });
        if (record(result)?.status === "incomplete") {
          return failed(call, "E_DOWNLOAD_INCOMPLETE", "jira-log-downloader finished with unavailable or incomplete files; no automatic replay", result);
        }
        return {
          kind: "script",
          idempotent: false,
          callId: call.callId,
          toolName: call.name,
          ok: true,
          output: result,
          summary: input.listOnly === true
            ? `Jira attachment inventory for ${defectId.toUpperCase()} listed; no download performed`
            : `Jira logs for ${defectId.toUpperCase()} downloaded by the canonical jira-log-downloader Skill`,
        };
      }

      const toolName = requiredString(input, "toolName");
      if (!toolName || !("input" in input)) {
        return this.unavailable(
          call,
          "E_TOOL_INPUT_INVALID",
          "run_skill_script requires activationId, toolName, and input",
        );
      }
      const skillId = this.activations.get(activationId)!;
      const ownership: ApplicationSkillToolOwnership = {
        taskId: context.taskId ?? context.runId,
        runId: context.runId,
        callId: call.callId,
        token: randomUUID(),
      };
      this.remember(context, ownership);
      let run;
      try {
        const runner = this.runner as ApplicationSkillToolRunner & {
          start?: ApplicationSkillToolRunner["start"];
        };
        const toolInput = {
          taskId: context.taskId ?? context.runId,
          skillId,
          toolName,
          input: input.input,
        };
        run =
          typeof runner.start === "function"
            ? await runner.start(toolInput, ownership, this.options.capabilityAuthority).result
            : await this.runner.run(toolInput);
      } finally {
        this.forget(context, ownership);
      }
      const runner = this.runner as ApplicationSkillToolRunner & {
        isIdempotent?: ApplicationSkillToolRunner["isIdempotent"];
      };
      return {
        kind: "script",
        idempotent:
          typeof runner.isIdempotent === "function" && runner.isIdempotent({ skillId, toolName }),
        callId: call.callId,
        toolName: call.name,
        ok: true,
        output: {
          runId: run.runId,
          skillId: run.skillId,
          toolName: run.toolName,
          ok: true,
          result: run.result,
          artifacts: run.artifacts,
          durationMs: run.durationMs,
          backend: run.backend,
        },
        summary: `Application Skill script ${run.toolName} completed with ${run.artifacts.length} artifact${run.artifacts.length === 1 ? "" : "s"}`,
      };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "E_SKILL_TOOL_TERMINATION_UNCONFIRMED") throw error;
      const result = executionError(call, error);
      return result.ok
        ? result
        : {
            ...result,
            output: {
              alternatives: this.alternatives(),
              fallback: "read_only_or_no_skill",
            },
          };
    }
  }
}
