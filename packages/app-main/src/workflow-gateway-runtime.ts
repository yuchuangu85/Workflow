import { createHash, randomUUID } from "node:crypto";
import {
  WorkflowGatewayHostPort,
  WorkflowGatewayServer,
  type WorkflowGatewayApprovalGate,
  type WorkflowGatewayCapability,
  type WorkflowGatewayRouteDefinition,
  type WorkflowGatewayRouteHandler,
  type WorkflowToolGateway,
} from "@jira/agent-runtime";
import {
  TOOLBOX_DEFINITIONS,
  type ToolboxPortContext,
  type ToolboxPorts,
  type ToolboxToolName,
} from "@jira/toolbox";
import type { ApplicationSkillCapability } from "@jira/shared-ipc";
import type { ApplicationSkillActivationService } from "@jira/skill-runtime";
import type { ApplicationSkillToolRunner } from "./application-skill-tool-runner";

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
] as const;

export type ProductionWorkflowGatewayTool = (typeof ROUTE_NAMES)[number];

export interface WorkflowGatewayTaskScope {
  taskId: string;
  runId: string;
  agentId: string;
  allowedTools: readonly string[];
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
  toolbox: Pick<ToolboxPorts, "jira" | "source">;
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

  constructor(private readonly options: WorkflowGatewayRuntimeOptions) {
    this.tools = Object.freeze([
      ...ROUTE_NAMES,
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

    const hostPort = this.createHostPort(scope);
    const server = new WorkflowGatewayServer({
      identity: {
        gatewayId: taskGatewayId(scope),
        taskId: scope.taskId,
        runId: scope.runId,
      },
      hostPort,
      allowedTools,
      ...(this.options.timeoutMs === undefined ? {} : { timeoutMs: this.options.timeoutMs }),
      ...(this.options.maxMessageBytes === undefined
        ? {}
        : { maxMessageBytes: this.options.maxMessageBytes }),
      ...(this.options.nodeExecutable === undefined
        ? {}
        : { nodeExecutable: this.options.nodeExecutable }),
    });
    this.active.add(server);
    this.activeIdentities.add(identityKey);
    let closed = false;
    try {
      const gateway = await server.start();
      return {
        gateway,
        close: async () => {
          if (closed) return;
          closed = true;
          this.active.delete(server);
          this.activeIdentities.delete(identityKey);
          await server.stop();
        },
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
    await Promise.all(active.map((server) => server.stop()));
  }

  private createHostPort(scope: WorkflowGatewayTaskScope): WorkflowGatewayHostPort {
    const hostPort = new WorkflowGatewayHostPort({
      allowedCapabilities: this.options.allowedCapabilities ?? DEFAULT_ALLOWED_CAPABILITIES,
      approvedCapabilities: scope.workflowAuthority?.approvedCapabilities ?? ["read"],
      approvedGates: scope.workflowAuthority?.approvedGates ?? [],
      approvalRequiredTools: scope.workflowAuthority?.approvalRequiredTools ?? [],
      approvedTools: scope.workflowAuthority?.approvedTools ?? [],
    });
    const toolboxContext = (signal: AbortSignal) => portContext(scope, signal);

    hostPort.register(
      gatewayDefinition("jira.getIssue", "jira.getIssue", "jira"),
      (input, context) => this.options.toolbox.jira.getIssue(input, toolboxContext(context.signal)),
    );
    hostPort.register(
      gatewayDefinition("jira.search", "jira.search", "jira"),
      (input, context) => this.options.toolbox.jira.search(input, toolboxContext(context.signal)),
    );
    hostPort.register(
      gatewayDefinition(
        "jira.getAttachment",
        "jira.listAttachments",
        "jira",
      ),
      (input, context) =>
        this.options.toolbox.jira.listAttachments(input, toolboxContext(context.signal)),
    );
    hostPort.register(
      gatewayDefinition("source.read", "source.readFile", "source"),
      (input, context) => this.options.toolbox.source.readFile(input, toolboxContext(context.signal)),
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
      (input, context) =>
        this.options.toolbox.source.locate(
          { kind: "semantic", ...input },
          toolboxContext(context.signal),
        ),
    );

    const activations = new Map<string, string>();
    if (this.options.skills) {
      hostPort.register(
        {
          name: "skill.catalog",
          kind: "skill",
          description: "List enabled Application Skill metadata without source paths.",
          inputSchema: { type: "object", additionalProperties: false },
        },
        () => this.options.skills!.listSkills(),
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
          if (!activations.has(activationId)) throw new Error("E_GATEWAY_SKILL_SCOPE_DENIED");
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
          if (!skillId) throw new Error("E_GATEWAY_SKILL_SCOPE_DENIED");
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
          context.signal.addEventListener("abort", cancel, { once: true });
          try {
            return await execution.result;
          } finally {
            context.signal.removeEventListener("abort", cancel);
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
