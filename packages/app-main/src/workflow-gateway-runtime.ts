import { createHash, randomUUID } from "node:crypto";
import {
  WorkflowGatewayHostPort,
  WorkflowGatewayServer,
  type WorkflowGatewayApprovalGate,
  type WorkflowGatewayCapability,
  type WorkflowGatewayRouteDefinition,
  type WorkflowGatewayRouteHandler,
  type WorkflowToolGateway,
  type ToolLoopExecutor,
} from "@jira/agent-runtime";
import {
  TOOLBOX_DEFINITIONS,
  type ToolboxPortContext,
  type ToolboxPorts,
  type ToolboxToolName,
} from "@jira/toolbox";
import type { ApplicationSkillActivationDto, ApplicationSkillCapability, ApplicationSkillToolRunDto } from "@jira/shared-ipc";
import type { ApplicationSkillActivationService } from "@jira/skill-runtime";
import type { ApplicationSkillToolRunner } from "./application-skill-tool-runner";
import { LOG_ACQUISITION_TOOL_DEFINITIONS } from "./log-acquisition-agent";
import { APPLICATION_SKILL_TOOL_DEFINITIONS } from "./application-skill-tool-loop";
import { BUILTIN_APPLICATION_SKILL_ROOT_ID, JIRA_LOG_DOWNLOADER_SKILL_NAME, JIRA_LOG_DOWNLOADER_SKILL_MD } from "./builtin-application-skills";

export const APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL = "jira.downloadSkillLogs";
export const BUILTIN_JIRA_LOG_DOWNLOADER_SKILL_ID = `${BUILTIN_APPLICATION_SKILL_ROOT_ID}/${JIRA_LOG_DOWNLOADER_SKILL_NAME}`;

/** Native binding is reserved for the shipped instruction-only Skill, not names supplied by imports. */
export function isBuiltinJiraLogDownloaderActivation(activation: ApplicationSkillActivationDto): boolean {
  const canonicalInstructions = JIRA_LOG_DOWNLOADER_SKILL_MD.slice(
    JIRA_LOG_DOWNLOADER_SKILL_MD.indexOf("# Jira Log Downloader"),
  ).trim();
  return activation.skillId === BUILTIN_JIRA_LOG_DOWNLOADER_SKILL_ID &&
    activation.name === JIRA_LOG_DOWNLOADER_SKILL_NAME && activation.instructions === canonicalInstructions &&
    activation.resources.length === 0 && activation.tools.length === 0;
}

const DEFAULT_ALLOWED_CAPABILITIES: readonly WorkflowGatewayCapability[] = ["read"];
const ROUTE_NAMES = [
  "jira.getIssue",
  "jira.search",
  "jira.getAttachment",
  "source.read",
  "source.search",
  "skill.catalog",
  "skill.load",
  "skill.read",
  "python.run",
  APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL,
] as const;

export type ProductionWorkflowGatewayTool = (typeof ROUTE_NAMES)[number] | "jira.listLogAttachments" | "jira.downloadLogs";

export interface WorkflowGatewayTaskScope {
  taskId: string;
  runId: string;
  agentId: string;
  allowedTools: readonly string[];
  /** Host-selected IDs only. Missing scope denies all Application Skills. */
  applicationSkills?: {
    mode: "none" | "pinned" | "automatic";
    allowedSkillIds: readonly string[];
    pinnedSkillId?: string;
    activations?: readonly { activationId: string; skillId: string }[];
  };
  signal?: AbortSignal;
  /** Host-only receipt sink. Never serialized into a model prompt or child config. */
  onToolResult?: (result: ApplicationSkillToolRunDto) => void | Promise<void>;
  /** Host-attested built-in snapshot and its existing scoped executor; never accepted from a child. */
  nativeJiraDownloader?: {
    activation: ApplicationSkillActivationDto;
    execute: ToolLoopExecutor["execute"];
  };
  /** Host-only N2 executor. Absent for analysis Agents and never serialized to a child. */
  logAcquisition?: {
    invoke(name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  };
  capabilityAuthority?: {
    agentAllowList: readonly ApplicationSkillCapability[];
    taskGate: readonly ApplicationSkillCapability[];
  };
  /** Host-attested Workflow authority. Agent/model declarations cannot populate it. */
  workflowAuthority?: {
    approvedCapabilities: readonly WorkflowGatewayCapability[];
    approvedGates: readonly WorkflowGatewayApprovalGate[];
    approvalRequiredTools: readonly string[];
    approvedTools: readonly string[];
  };
}

export interface WorkflowGatewayLease {
  gateway: WorkflowToolGateway;
  close(): Promise<void>;
}

export interface AgentWorkflowGatewayRuntime {
  readonly tools: readonly string[];
  open(scope: WorkflowGatewayTaskScope): Promise<WorkflowGatewayLease>;
  close(): Promise<void>;
}

interface ExtraRoute {
  definition: WorkflowGatewayRouteDefinition;
  handler: WorkflowGatewayRouteHandler;
}

export interface WorkflowGatewayRuntimeOptions {
  toolbox?: Pick<ToolboxPorts, "jira" | "source">;
  skills?: Pick<ApplicationSkillActivationService, "listSkills" | "loadSkill" | "readSkillResource">;
  python?: Pick<ApplicationSkillToolRunner, "start">;
  /** Host effects enabled for every task gateway. Production omits this and stays read-only. */
  allowedCapabilities?: readonly WorkflowGatewayCapability[];
  timeoutMs?: number;
  maxMessageBytes?: number;
  nodeExecutable?: string;
  /** Host-only extension seam used by bounded integrations; routes still pass capability enforcement. */
  extraRoutes?: readonly ExtraRoute[];
}

function definition(name: ToolboxToolName): (typeof TOOLBOX_DEFINITIONS)[number] {
  const found = TOOLBOX_DEFINITIONS.find((candidate) => candidate.name === name);
  if (!found) throw new Error(`E_GATEWAY_TOOLBOX_DEFINITION_MISSING:${name}`);
  return found;
}

function gatewayDefinition(
  name: string,
  source: ToolboxToolName,
  kind: "jira" | "source",
  capabilities: readonly WorkflowGatewayCapability[] = ["read"],
): WorkflowGatewayRouteDefinition {
  const tool = definition(source);
  return {
    name,
    kind,
    description: tool.description,
    inputSchema: tool.inputSchema,
    capabilities,
  };
}

function portContext(
  scope: WorkflowGatewayTaskScope,
  signal: AbortSignal,
): ToolboxPortContext {
  return {
    taskId: scope.taskId,
    traceId: scope.runId,
    signal,
  };
}

function activationScope(scope: WorkflowGatewayTaskScope): string {
  const digest = createHash("sha256")
    .update(scope.taskId)
    .update("\0")
    .update(scope.runId)
    .digest("hex")
    .slice(0, 32);
  return `gateway-${digest}`;
}

function taskGatewayId(scope: WorkflowGatewayTaskScope): string {
  const digest = createHash("sha256")
    .update(scope.taskId)
    .update("\0")
    .update(scope.runId)
    .digest("hex")
    .slice(0, 16);
  return `workflow-${digest}`;
}

/**
 * Host-owned task gateway. Child runtimes receive only the loopback bootstrap config;
 * Toolbox/Skill objects, repository paths, Vault and DB handles never cross the boundary.
 */
export class AppMainWorkflowGatewayRuntime implements AgentWorkflowGatewayRuntime {
  readonly tools: readonly string[];
  private readonly active = new Set<WorkflowGatewayServer>();
  private readonly activeIdentities = new Set<string>();
  private readonly nativeOperations = new Set<Promise<unknown>>();

  constructor(private readonly options: WorkflowGatewayRuntimeOptions) {
    this.tools = Object.freeze([
      ...ROUTE_NAMES,
      ...LOG_ACQUISITION_TOOL_DEFINITIONS.map((tool) => tool.name),
      ...(options.extraRoutes ?? []).map((route) => route.definition.name),
    ]);
  }

  async open(scope: WorkflowGatewayTaskScope): Promise<WorkflowGatewayLease> {
    const allowedTools = [...new Set(scope.allowedTools)].filter((name) =>
      this.tools.includes(name),
    );
    if (allowedTools.length === 0) throw new Error("E_GATEWAY_EMPTY_ALLOWLIST");
    const identityKey = `${scope.taskId}\0${scope.runId}`;
    if (this.activeIdentities.has(identityKey)) throw new Error("E_GATEWAY_IDENTITY_ACTIVE");

    const nativeOperations = new Set<Promise<unknown>>();
    const hostPort = this.createHostPort(scope, nativeOperations);
    const server = new WorkflowGatewayServer({
      identity: {
        gatewayId: taskGatewayId(scope),
        taskId: scope.taskId,
        runId: scope.runId,
      },
      hostPort,
      allowedTools,
      ...(scope.logAcquisition ? { timeoutMs: 300_000 }
        : scope.nativeJiraDownloader ? { timeoutMs: this.options.timeoutMs ?? 300_000 }
        : this.options.timeoutMs === undefined ? {} : { timeoutMs: this.options.timeoutMs }),
      ...(this.options.maxMessageBytes === undefined
        ? {}
        : { maxMessageBytes: this.options.maxMessageBytes }),
      ...(this.options.nodeExecutable === undefined
        ? {}
        : { nodeExecutable: this.options.nodeExecutable }),
    });
    this.active.add(server);
    this.activeIdentities.add(identityKey);
    let closing: Promise<void> | undefined;
    try {
      const gateway = await server.start();
      return {
        gateway,
        close: () => closing ??= (async () => {
          try { await server.stop(); } finally {
            // Disconnecting the SDK cannot abort an already-running native download.
            try { await Promise.allSettled([...nativeOperations]); } finally {
              this.active.delete(server);
              this.activeIdentities.delete(identityKey);
            }
          }
        })(),
      };
    } catch (error) {
      this.active.delete(server);
      this.activeIdentities.delete(identityKey);
      await server.stop().catch(() => undefined);
      throw error;
    }
  }

  async close(): Promise<void> {
    const active = [...this.active];
    this.active.clear();
    this.activeIdentities.clear();
    try { await Promise.all(active.map((server) => server.stop())); } finally {
      await Promise.allSettled([...this.nativeOperations]);
    }
  }

  private createHostPort(scope: WorkflowGatewayTaskScope, nativeOperations: Set<Promise<unknown>>): WorkflowGatewayHostPort {
    // A declared script tool still needs explicit Workflow approval and the
    // runner's intersection of Agent, task, tool and Trust Grant authority.
    const pythonApproved = Boolean(
      this.options.python &&
      ["python", "externalProcess"].some((capability) =>
        scope.capabilityAuthority?.agentAllowList.includes(capability as ApplicationSkillCapability) &&
        scope.capabilityAuthority.taskGate.includes(capability as ApplicationSkillCapability)) &&
      scope.workflowAuthority?.approvedCapabilities.includes("command") &&
      scope.workflowAuthority.approvedCapabilities.includes("python-external-process"),
    );
    const hostPort = new WorkflowGatewayHostPort({
      allowedCapabilities: this.options.allowedCapabilities ?? (pythonApproved
        ? [...DEFAULT_ALLOWED_CAPABILITIES, "command", "python-external-process"]
        : DEFAULT_ALLOWED_CAPABILITIES),
      approvedCapabilities: scope.workflowAuthority?.approvedCapabilities ?? ["read"],
      approvedGates: scope.workflowAuthority?.approvedGates ?? [],
      approvalRequiredTools: scope.workflowAuthority?.approvalRequiredTools ?? [],
      approvedTools: scope.workflowAuthority?.approvedTools ?? [],
    });
    const toolboxContext = (signal: AbortSignal) => portContext(scope, signal);
    if (scope.logAcquisition) {
      for (const tool of LOG_ACQUISITION_TOOL_DEFINITIONS) {
        hostPort.register({
          name: tool.name,
          kind: "jira",
          description: tool.description,
          inputSchema: tool.inputSchema as Record<string, unknown>,
          // Jira reads may materialize private task artifacts. The task port separately
          // enforces exact attachment consent; no general filesystem write is granted.
          capabilities: ["read"],
        }, (input, context) => scope.logAcquisition!.invoke(tool.name, input, context.signal));
      }
    }

    const toolbox = this.options.toolbox;
    if (toolbox) {
      hostPort.register(
        gatewayDefinition("jira.getIssue", "jira.getIssue", "jira"),
        (input, context) => toolbox.jira.getIssue(input, toolboxContext(context.signal)),
      );
      hostPort.register(
        gatewayDefinition("jira.search", "jira.search", "jira"),
        (input, context) => toolbox.jira.search(input, toolboxContext(context.signal)),
      );
      hostPort.register(
        gatewayDefinition("jira.getAttachment", "jira.listAttachments", "jira"),
        (input, context) => toolbox.jira.listAttachments(input, toolboxContext(context.signal)),
      );
      hostPort.register(
        gatewayDefinition("source.read", "source.readFile", "source"),
        (input, context) => toolbox.source.readFile(input, toolboxContext(context.signal)),
      );
      hostPort.register(
        {
          ...gatewayDefinition("source.search", "source.locate", "source"),
          inputSchema: {
            type: "object",
            properties: {
              query: { type: "string", minLength: 1, maxLength: 4096 },
              kind: { type: "string", enum: ["symbol", "semantic"], default: "semantic" },
              topK: { type: "integer", minimum: 1, maximum: 20, default: 10 },
              repos: {
                type: "array",
                items: { type: "string", minLength: 1, maxLength: 128 },
                maxItems: 50,
              },
            },
            required: ["query"],
            additionalProperties: false,
          },
        },
        (input, context) => toolbox.source.locate(
          { kind: "semantic", ...input }, toolboxContext(context.signal),
        ),
      );
    }

    const selection = scope.applicationSkills;
    const allowedSkills = new Set(selection?.mode === "none" ? [] :
      (selection?.allowedSkillIds ?? []).filter((id) =>
        selection?.mode !== "pinned" || id === selection.pinnedSkillId));
    const activations = new Map<string, string>();
    for (const activation of selection?.activations ?? []) {
      if (allowedSkills.has(activation.skillId))
        activations.set(activation.activationId, activation.skillId);
    }
    const native = scope.nativeJiraDownloader;
    const nativeEnabled = Boolean(native && selection?.mode === "pinned" &&
      selection.pinnedSkillId === BUILTIN_JIRA_LOG_DOWNLOADER_SKILL_ID &&
      allowedSkills.size === 1 && allowedSkills.has(BUILTIN_JIRA_LOG_DOWNLOADER_SKILL_ID) &&
      activations.get(native.activation.activationId) === BUILTIN_JIRA_LOG_DOWNLOADER_SKILL_ID &&
      isBuiltinJiraLogDownloaderActivation(native.activation));
    if (nativeEnabled) {
      const tool = APPLICATION_SKILL_TOOL_DEFINITIONS.find((definition) => definition.name === "download_jira_logs")!;
      hostPort.register({
        name: APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL, kind: "jira", description: tool.description,
        inputSchema: tool.inputSchema as Record<string, unknown>, capabilities: ["read"], timeoutMs: 300_000,
      }, async (input, context) => {
        const signal = scope.signal ? AbortSignal.any([scope.signal, context.signal]) : context.signal;
        if (signal.aborted) throw signal.reason ?? new Error("E_GATEWAY_CANCELLED");
        if (input.activationId !== native!.activation.activationId)
          throw new Error("E_GATEWAY_SKILL_SCOPE_DENIED");
        const operation = native!.execute({ callId: context.identity.requestId, name: "download_jira_logs", input },
          { taskId: scope.taskId, runId: scope.runId });
        nativeOperations.add(operation);
        this.nativeOperations.add(operation);
        try {
          const result = await operation;
          if (signal.aborted) throw signal.reason ?? new Error("E_GATEWAY_CANCELLED");
          if (!result.ok) throw new Error(result.errorCode ?? "E_SKILL_NATIVE_TOOL_DENIED");
          return result.output;
        } finally {
          nativeOperations.delete(operation);
          this.nativeOperations.delete(operation);
        }
      });
    }
    if (this.options.skills) {
      hostPort.register(
        {
          name: "skill.catalog",
          kind: "skill",
          description: "List enabled Application Skill metadata without source paths.",
          inputSchema: { type: "object", additionalProperties: false },
        },
        () => this.options.skills!.listSkills().filter((skill) => allowedSkills.has(skill.id)),
      );
      hostPort.register(
        {
          name: "skill.load",
          kind: "skill",
          description: "Create an immutable task-scoped Application Skill snapshot.",
          inputSchema: {
            type: "object",
            properties: { skillId: { type: "string", minLength: 1, maxLength: 160 } },
            required: ["skillId"],
            additionalProperties: false,
          },
        },
        (input) => {
          if (!allowedSkills.has(String(input.skillId)))
            throw new Error("E_GATEWAY_SKILL_SCOPE_DENIED");
          if (nativeEnabled && input.skillId === BUILTIN_JIRA_LOG_DOWNLOADER_SKILL_ID)
            return native!.activation;
          const activation = this.options.skills!.loadSkill({
            skillId: String(input.skillId),
            scopeId: activationScope(scope),
          });
          activations.set(activation.activationId, activation.skillId);
          return activation;
        },
      );
      hostPort.register(
        {
          name: "skill.read",
          kind: "skill",
          description: "Read one resource from an activation created by this task gateway.",
          inputSchema: {
            type: "object",
            properties: {
              activationId: { type: "string", minLength: 1, maxLength: 160 },
              path: { type: "string", minLength: 1, maxLength: 4096 },
            },
            required: ["activationId", "path"],
            additionalProperties: false,
          },
        },
        (input) => {
          const activationId = String(input.activationId);
          const skillId = activations.get(activationId);
          if (!skillId || !allowedSkills.has(skillId)) throw new Error("E_GATEWAY_SKILL_SCOPE_DENIED");
          return this.options.skills!.readSkillResource({
            activationId,
            path: String(input.path),
          });
        },
      );
    }

    if (this.options.python) {
      hostPort.register(
        {
          name: "python.run",
          kind: "python",
          description: "Run a declared Python tool from a task-owned Skill activation.",
          inputSchema: {
            type: "object",
            properties: {
              activationId: { type: "string", minLength: 1, maxLength: 160 },
              toolName: { type: "string", minLength: 1, maxLength: 160 },
              input: {},
            },
            required: ["activationId", "toolName", "input"],
            additionalProperties: false,
          },
          capabilities: ["read", "command", "python-external-process"],
        },
        async (input, context) => {
          const activationId = String(input.activationId);
          const skillId = activations.get(activationId);
          if (!skillId || !allowedSkills.has(skillId)) throw new Error("E_GATEWAY_SKILL_SCOPE_DENIED");
          const signal = scope.signal
            ? AbortSignal.any([scope.signal, context.signal]) : context.signal;
          if (signal.aborted) throw signal.reason ?? new Error("E_SKILL_TOOL_CANCELLED");
          const execution = this.options.python!.start(
            {
              taskId: scope.taskId,
              skillId,
              toolName: String(input.toolName),
              input: input.input,
            },
            {
              taskId: scope.taskId,
              runId: scope.runId,
              callId: context.identity.requestId,
              token: randomUUID(),
            },
            scope.capabilityAuthority ?? { agentAllowList: [], taskGate: [] },
          );
          const cancel = () => execution.cancel();
          signal.addEventListener("abort", cancel, { once: true });
          if (signal.aborted) cancel();
          try {
            const result = await execution.result;
            await scope.onToolResult?.(result);
            return { runId: result.runId, skillId: result.skillId, toolName: result.toolName,
              ok: result.ok, result: result.result, artifacts: result.artifacts,
              durationMs: result.durationMs, backend: result.backend };
          } finally {
            signal.removeEventListener("abort", cancel);
          }
        },
      );
    }

    for (const route of this.options.extraRoutes ?? []) {
      hostPort.register(route.definition, route.handler);
    }
    return hostPort;
  }
}
