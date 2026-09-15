import { EventEmitter } from "events";

export type AgentRuntimeSandboxMode = "read-only" | "workspace-write";

export interface WorkflowToolGateway {
  /** Stable task-scoped MCP server name. */
  id: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  /** Host-enforced tool names; the gateway must enforce this list too. */
  allowedTools: string[];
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
  taskId: string;
  runId: string;
  agentId: string;
  prompt: string;
  sourceRepository?: { id: string; path: string };
  threadId?: string;
  sandboxMode?: AgentRuntimeSandboxMode;
  workingDirectory?: string;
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
  usage?: AgentRuntimeUsage;
  metadata?: AgentRuntimeMetadata;
  errorCode?: string;
}

export interface AgentRuntimeProvider {
  readonly id: string;
  execute(input: AgentRuntimeInput): Promise<AgentRuntimeResult>;
  cancel(runId: string): Promise<void>;
  resume?(input: AgentRuntimeInput, threadId: string): Promise<AgentRuntimeResult>;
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
}
