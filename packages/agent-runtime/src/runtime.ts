import { EventEmitter } from "events";
import { deepCloneAndFreeze } from "./context";

export type AgentRuntimeSandboxMode = "read-only" | "workspace-write";

export interface AgentRuntimeCapabilities {
  streamGranularity: "none" | "items" | "text-delta";
  resume: "none" | "thread";
  steer: boolean;
  permissionInteraction: "none" | "policy-only" | "interactive";
  plan: boolean;
  usage: boolean;
  /** Tool enforcement, not proof of a hostile-process OS sandbox. */
  toolIsolation: "unknown" | "runtime-native" | "gateway-only";
}

export interface WorkflowToolGateway {
  /** Stable task-scoped MCP server name. */
  id: string;
  command: string;
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  /** Host-enforced tool names; the gateway must enforce this list too. */
  allowedTools: readonly string[];
}

/** Only the MCP child may receive this exact Electron host-launcher exception. */
export function isWorkflowGatewayEnvEntry(key: string, value: unknown): value is string {
  return (
    typeof value === "string" &&
    !value.includes("\0") &&
    (/^WORKFLOW_[A-Z0-9_]+$/.test(key) || (key === "ELECTRON_RUN_AS_NODE" && value === "1"))
  );
}

export interface AgentRuntimeRecovery {
  runId: string;
  threadId: string;
  resumable: true;
}

export interface AgentRuntimeMetadata {
  providerId: string;
  sdkVersion?: string;
  /** Host-resolved model identity; never accepted from model output. */
  model?: string;
  /** Actual local CLI version reported by the configured executable. */
  cliVersion?: string;
  /** Immutable repository HEAD captured before the runtime starts. */
  gitHead?: string;
  sandboxMode: AgentRuntimeSandboxMode;
  workingDirectory?: string;
  configHash: string;
  capabilities?: Readonly<AgentRuntimeCapabilities>;
}

export type AgentRuntimeEvent =
  | {
      type: "started";
      taskId: string;
      runId: string;
      agentId: string;
      metadata?: AgentRuntimeMetadata;
      at: string;
    }
  | {
      type: "thread";
      taskId: string;
      runId: string;
      threadId: string;
      at: string;
    }
  | {
      type: "item";
      taskId: string;
      runId: string;
      itemType: string;
      summary: string;
      at: string;
    }
  | {
      type: "permission.requested";
      taskId: string;
      runId: string;
      permission: "read" | "write" | "bash" | "network" | "mcp" | "external-process";
      toolName: string;
      inputSummary: string;
      at: string;
    }
  | {
      type: "permission.denied";
      taskId: string;
      runId: string;
      toolName: string;
      errorCode: "E_AGENT_RUNTIME_PERMISSION_DENIED";
      at: string;
    }
  | {
      type: "turn.completed";
      taskId: string;
      runId: string;
      usage?: AgentRuntimeUsage;
      at: string;
    }
  | {
      type: "egress.requested" | "egress.sent" | "egress.completed" | "egress.failed";
      taskId: string;
      runId: string;
      providerId: string;
      profileId?: string;
      snapshotId?: string;
      boundary: "provider.run" | "provider.resume" | "tool-loop.turn";
      destinationClass: "codex" | "claude" | "model-transport";
      fallbackUsed?: string[];
      dataClasses: Array<"ticket-metadata" | "evidence-summary" | "source-metadata" | "tool-input">;
      at: string;
    }
  | {
      type: "completed" | "failed" | "cancelled";
      taskId: string;
      runId: string;
      threadId?: string;
      errorCode?: string;
      at: string;
    };

export interface AgentRuntimeUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningOutputTokens?: number;
}

export interface AgentRuntimeProfileSnapshot {
  snapshotId: string;
  profileId: string;
  profileRevision: number;
  providerName: string;
  model?: string;
  transport: string;
  runtime: string;
  configHash: string;
}

export interface AgentRuntimeInput {
  /** Host-selected boundary. Conversation entry points always force this value. */
  purpose?: "task" | "conversation";
  taskId: string;
  runId: string;
  agentId: string;
  prompt: string;
  sourceRepository?: { id: string; path: string };
  threadId?: string;
  sandboxMode?: AgentRuntimeSandboxMode;
  workingDirectory?: string;
  /** Host-only exact file grants for the Claude log-analysis lane. Never accepts renderer/model input. */
  approvedLogFiles?: readonly string[];
  /** Verified native Read pages for the host's evidence pipeline. Never persisted as runtime events. */
  onLogReadPage?: (page: { file: string; startLine: number; lines: readonly string[] }) => void;
  /** The task may contain private evidence. Start a fresh session without a transcript or resume binding. */
  privateSession?: boolean;
  outputSchema?: unknown;
  workflowGateway?: WorkflowToolGateway;
  /** Host-frozen, non-secret Provider/Profile identity for execute and resume. */
  providerProfileSnapshot?: AgentRuntimeProfileSnapshot;
  timeoutMs?: number;
  onEvent?: (event: AgentRuntimeEvent) => void | Promise<void>;
}

export interface AgentRuntimeResult {
  status: "completed" | "failed" | "cancelled";
  runId: string;
  threadId?: string;
  finalResponse: string;
  /** Successful native reads; no tool body or transcript. */
  readLogFiles?: readonly string[];
  usage?: AgentRuntimeUsage;
  metadata?: AgentRuntimeMetadata;
  errorCode?: string;
}

export interface AgentRuntimeProvider {
  readonly id: string;
  readonly capabilities?: Readonly<AgentRuntimeCapabilities>;
  execute(input: AgentRuntimeInput): Promise<AgentRuntimeResult>;
  cancel(runId: string): Promise<void>;
  resume?(input: AgentRuntimeInput, threadId: string): Promise<AgentRuntimeResult>;
  steer?(runId: string, input: string): Promise<void>;
}

export const CONVERSATION_READ_TOOLS: readonly string[] = Object.freeze([
  "source.read",
  "source.search",
  "source.list",
  "jira.getIssue",
  "jira.search",
  "jira.getAttachment",
]);

/** Missing declarations and absent methods never manufacture Runtime capabilities. */
export function getRuntimeCapabilities(
  provider: AgentRuntimeProvider,
): Readonly<AgentRuntimeCapabilities> {
  const declared = provider.capabilities;
  return Object.freeze({
    streamGranularity:
      declared?.streamGranularity === "items" || declared?.streamGranularity === "text-delta"
        ? declared.streamGranularity
        : "none",
    resume:
      declared?.resume === "thread" && typeof provider.resume === "function" ? "thread" : "none",
    steer: declared?.steer === true && typeof provider.steer === "function",
    permissionInteraction:
      declared?.permissionInteraction === "policy-only" ||
      declared?.permissionInteraction === "interactive"
        ? declared.permissionInteraction
        : "none",
    plan: declared?.plan === true,
    usage: declared?.usage === true,
    toolIsolation:
      declared?.toolIsolation === "gateway-only" || declared?.toolIsolation === "runtime-native"
        ? declared.toolIsolation
        : "unknown",
  });
}

/** Capture policy before observers or SDK startup can mutate a host-supplied DTO. */
export function prepareRuntimeInput(
  provider: AgentRuntimeProvider,
  input: AgentRuntimeInput,
): AgentRuntimeInput {
  if (input.purpose !== undefined && input.purpose !== "task" && input.purpose !== "conversation") {
    throw new Error("E_AGENT_RUNTIME_INVALID_PURPOSE");
  }
  if (input.purpose !== "conversation") return input;
  if (getRuntimeCapabilities(provider).toolIsolation !== "gateway-only") {
    throw new Error("E_AGENT_RUNTIME_CONVERSATION_UNSUPPORTED");
  }
  const gateway = input.workflowGateway;
  if (
    (input.sandboxMode ?? "read-only") !== "read-only" ||
    !gateway ||
    !Array.isArray(gateway.allowedTools) ||
    gateway.allowedTools.length === 0 ||
    gateway.allowedTools.length > CONVERSATION_READ_TOOLS.length ||
    gateway.allowedTools.some((tool) => !CONVERSATION_READ_TOOLS.includes(tool)) ||
    new Set(gateway.allowedTools).size !== gateway.allowedTools.length
  ) {
    throw new Error("E_AGENT_RUNTIME_CONVERSATION_PERMISSION_DENIED");
  }
  if (
    !/^[A-Za-z0-9._-]{1,128}$/.test(gateway.id) ||
    typeof gateway.command !== "string" ||
    !gateway.command.trim() ||
    gateway.command.includes("\0") ||
    !Array.isArray(gateway.args) ||
    gateway.args.length > 64 ||
    gateway.args.some((arg) => typeof arg !== "string" || arg.includes("\0")) ||
    (gateway.env &&
      Object.entries(gateway.env).some(
        ([key, value]) => !isWorkflowGatewayEnvEntry(key, value),
      ))
  ) {
    throw new Error("E_AGENT_RUNTIME_CONVERSATION_PERMISSION_DENIED");
  }
  return Object.freeze({
    ...input,
    purpose: "conversation",
    sandboxMode: "read-only",
    workflowGateway: Object.freeze({
      ...gateway,
      args: Object.freeze([...gateway.args]),
      allowedTools: Object.freeze([...gateway.allowedTools]),
      ...(gateway.env ? { env: Object.freeze({ ...gateway.env }) } : {}),
    }),
    ...(input.sourceRepository
      ? { sourceRepository: Object.freeze({ ...input.sourceRepository }) }
      : {}),
    ...(input.providerProfileSnapshot
      ? { providerProfileSnapshot: deepCloneAndFreeze(input.providerProfileSnapshot) }
      : {}),
    ...(input.outputSchema === undefined
      ? {}
      : { outputSchema: deepCloneAndFreeze(input.outputSchema) }),
  });
}

/** Registry for host-approved Agent Runtime providers. */
export class AgentRuntimeRegistry extends EventEmitter {
  private readonly providers = new Map<string, AgentRuntimeProvider>();

  register(provider: AgentRuntimeProvider): void {
    if (!provider.id.trim()) throw new Error("Agent Runtime provider id 不能为空");
    if (this.providers.has(provider.id)) {
      throw new Error("Agent Runtime provider id 重复: " + provider.id);
    }
    this.providers.set(provider.id, provider);
    this.emit("registered", provider.id);
  }

  unregister(id: string): void {
    if (this.providers.delete(id)) this.emit("unregistered", id);
  }

  get(id: string): AgentRuntimeProvider | undefined {
    return this.providers.get(id);
  }

  require(id: string): AgentRuntimeProvider {
    const provider = this.get(id);
    if (!provider) throw new Error("Agent Runtime provider 不存在: " + id);
    return provider;
  }

  list(): string[] {
    return [...this.providers.keys()].sort();
  }

  capabilities(id: string): Readonly<AgentRuntimeCapabilities> {
    return getRuntimeCapabilities(this.require(id));
  }

  /** Trusted host entry, never selected by model output or a caller's purpose flag. */
  async executeConversation(
    id: string,
    input: Omit<AgentRuntimeInput, "purpose">,
  ): Promise<AgentRuntimeResult> {
    const provider = this.require(id);
    const scoped = prepareRuntimeInput(provider, { ...input, purpose: "conversation" });
    if (scoped.threadId) {
      if (getRuntimeCapabilities(provider).resume !== "thread" || !provider.resume) {
        throw new Error("E_AGENT_RUNTIME_CONVERSATION_UNSUPPORTED");
      }
      return provider.resume(scoped, scoped.threadId);
    }
    return provider.execute(scoped);
  }
}
