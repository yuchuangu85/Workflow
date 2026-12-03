import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  getRuntimeCapabilities,
  isWorkflowGatewayEnvEntry,
  prepareRuntimeInput,
  type AgentRuntimeCapabilities,
} from "./runtime";
import type {
  AgentRuntimeEvent,
  AgentRuntimeInput,
  AgentRuntimeProvider,
  AgentRuntimeResult,
  AgentRuntimeUsage,
  WorkflowToolGateway,
} from "./runtime";

interface CodexTurnLike {
  finalResponse: string;
  usage: {
    input_tokens: number;
    output_tokens: number;
    reasoning_output_tokens: number;
  } | null;
}

interface CodexThreadLike {
  readonly id: string | null;
  run(
    input: string,
    options?: { outputSchema?: unknown; signal?: AbortSignal },
  ): Promise<CodexTurnLike>;
}

interface CodexClientLike {
  startThread(options?: Record<string, unknown>): CodexThreadLike;
  resumeThread(id: string, options?: Record<string, unknown>): CodexThreadLike;
}

export interface CodexSdkRuntimeOptions {
  codexPathOverride?: string;
  baseUrl?: string;
  apiKey?: string;
  config?: Record<string, unknown>;
  configOverrides?: string[];
  env?: Record<string, string>;
  defaultTimeoutMs?: number;
  sdkVersion?: string;
  /** Write access is disabled unless a separate host policy explicitly enables it. */
  allowWriteSandbox?: boolean;
  clientFactory?: (options: Record<string, unknown>) => Promise<CodexClientLike>;
  now?: () => string;
  /** Host/test seam; defaults to invoking the configured Codex executable with --version. */
  resolveCliVersion?: (command: string) => string | undefined;
  /** Host/test seam; defaults to resolving the immutable Git HEAD for the task workspace. */
  resolveGitHead?: (workingDirectory: string) => string | undefined;
}

interface ActiveRun {
  controller: AbortController;
  cancelRequested: boolean;
}

function assertGateway(gateway: WorkflowToolGateway): void {
  if (!/^[A-Za-z0-9._-]+$/.test(gateway.id)) {
    throw new Error("E_WORKFLOW_GATEWAY_INVALID_ID");
  }
  if (!gateway.command.trim() || gateway.command.includes("\0")) {
    throw new Error("E_WORKFLOW_GATEWAY_INVALID_COMMAND");
  }
  if (gateway.args.some((arg) => arg.includes("\0"))) {
    throw new Error("E_WORKFLOW_GATEWAY_INVALID_ARGS");
  }
  if (gateway.allowedTools.length === 0) {
    throw new Error("E_WORKFLOW_GATEWAY_EMPTY_ALLOWLIST");
  }
  if (
    gateway.env &&
    Object.entries(gateway.env).some(([key, value]) => !isWorkflowGatewayEnvEntry(key, value))
  ) {
    throw new Error("E_WORKFLOW_GATEWAY_ENV_DENIED");
  }
}

/** Builds the task-scoped Codex MCP configuration without exposing host secrets. */
export function buildCodexGatewayConfig(gateway: WorkflowToolGateway): Record<string, unknown> {
  assertGateway(gateway);
  return {
    mcp_servers: {
      [gateway.id]: {
        command: gateway.command,
        args: [...gateway.args],
        env: {
          ...(gateway.env ?? {}),
          WORKFLOW_ALLOWED_TOOLS: gateway.allowedTools.join(","),
        },
      },
    },
  };
}

function usageOf(value: CodexTurnLike): AgentRuntimeUsage | undefined {
  if (!value.usage) return undefined;
  return {
    inputTokens: value.usage.input_tokens,
    outputTokens: value.usage.output_tokens,
    reasoningOutputTokens: value.usage.reasoning_output_tokens,
  };
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error && (error.name === "AbortError" || /aborted|abort/i.test(error.message))
  );
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function configHash(value: unknown): string {
  return createHash("sha256").update(stableJson(value)).digest("hex");
}

function probeEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "WINDIR", "PATHEXT"] as const) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

function defaultCliVersion(command: string): string | undefined {
  try {
    const result = spawnSync(command, ["--version"], {
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
      shell: false,
      env: probeEnvironment(),
    });
    if (result.status !== 0 || result.error) return undefined;
    const value = `${result.stdout ?? ""}`.trim().split(/\r?\n/, 1)[0]?.trim();
    return value && value.length <= 128 ? value : undefined;
  } catch {
    return undefined;
  }
}

function defaultGitHead(workingDirectory: string): string | undefined {
  try {
    const result = spawnSync("git", ["-C", workingDirectory, "rev-parse", "--verify", "HEAD"], {
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
      shell: false,
      env: probeEnvironment(),
    });
    if (result.status !== 0 || result.error) return undefined;
    const value = `${result.stdout ?? ""}`.trim();
    return /^[a-f0-9]{40,64}$/i.test(value) ? value.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

export class CodexSdkRuntime implements AgentRuntimeProvider {
  readonly id = "codex-local";
  readonly capabilities: Readonly<AgentRuntimeCapabilities> = Object.freeze({
    streamGranularity: "none",
    resume: "thread",
    steer: false,
    permissionInteraction: "none",
    plan: false,
    usage: true,
    toolIsolation: "runtime-native",
  });
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly now: () => string;

  constructor(private readonly options: CodexSdkRuntimeOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async execute(input: AgentRuntimeInput): Promise<AgentRuntimeResult> {
    if (input.approvedLogFiles !== undefined) {
      throw new Error("E_CODEX_SCOPED_LOG_READ_UNSUPPORTED");
    }
    input = prepareRuntimeInput(this, input);
    const existing = this.activeRuns.get(input.runId);
    if (existing) throw new Error("E_AGENT_RUNTIME_DUPLICATE_RUN");
    const controller = new AbortController();
    const active: ActiveRun = { controller, cancelRequested: false };
    this.activeRuns.set(input.runId, active);
    let thread: CodexThreadLike | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const metadata = this.metadata(input);
    try {
      await this.emit(input, {
        type: "started",
        taskId: input.taskId,
        runId: input.runId,
        agentId: input.agentId,
        metadata,
        at: this.now(),
      });
      const threadOptions = this.threadOptions(input);
      const client = await this.loadClient(input);
      thread = input.threadId
        ? client.resumeThread(input.threadId, threadOptions)
        : client.startThread(threadOptions);
      const timeoutMs = input.timeoutMs ?? this.options.defaultTimeoutMs ?? 10 * 60 * 1000;
      timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);
      const turn = await thread.run(input.prompt, {
        ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
        signal: controller.signal,
      });
      const threadId = thread.id ?? input.threadId;
      if (threadId) await this.emitThread(input, threadId);
      if (active.cancelRequested) return this.cancelled(input, threadId);
      if (timedOut) return this.failed(input, threadId, "E_AGENT_RUNTIME_TIMEOUT");
      await this.emit(input, {
        type: "turn.completed",
        taskId: input.taskId,
        runId: input.runId,
        ...(usageOf(turn) ? { usage: usageOf(turn) } : {}),
        at: this.now(),
      });
      const result: AgentRuntimeResult = {
        status: "completed",
        runId: input.runId,
        ...(threadId ? { threadId } : {}),
        finalResponse: turn.finalResponse,
        ...(usageOf(turn) ? { usage: usageOf(turn) } : {}),
        metadata,
      };
      await this.emit(input, {
        type: "completed",
        taskId: input.taskId,
        runId: input.runId,
        ...(threadId ? { threadId } : {}),
        at: this.now(),
      });
      return result;
    } catch (error) {
      const threadId = thread?.id ?? input.threadId;
      if (threadId && !input.threadId) await this.emitThread(input, threadId);
      if (active.cancelRequested || (isAbortError(error) && !timedOut)) {
        return this.cancelled(input, threadId);
      }
      const errorCode = timedOut
        ? "E_AGENT_RUNTIME_TIMEOUT"
        : error instanceof Error && /^E_[A-Z0-9_]+$/.test(error.message)
          ? error.message
          : "E_AGENT_RUNTIME_FAILED";
      return this.failed(input, threadId, errorCode);
    } finally {
      if (timeout) clearTimeout(timeout);
      this.activeRuns.delete(input.runId);
    }
  }

  async resume(input: AgentRuntimeInput, threadId: string): Promise<AgentRuntimeResult> {
    return this.execute({ ...input, threadId });
  }

  async cancel(runId: string): Promise<void> {
    const active = this.activeRuns.get(runId);
    if (!active) return;
    active.cancelRequested = true;
    active.controller.abort();
  }

  private async cancelled(
    input: AgentRuntimeInput,
    threadId?: string,
  ): Promise<AgentRuntimeResult> {
    await this.emit(input, {
      type: "cancelled",
      taskId: input.taskId,
      runId: input.runId,
      ...(threadId ? { threadId } : {}),
      errorCode: "E_AGENT_RUNTIME_CANCELLED",
      at: this.now(),
    });
    return {
      status: "cancelled",
      runId: input.runId,
      ...(threadId ? { threadId } : {}),
      finalResponse: "",
      metadata: this.metadata(input),
      errorCode: "E_AGENT_RUNTIME_CANCELLED",
    };
  }

  private async failed(
    input: AgentRuntimeInput,
    threadId: string | undefined,
    errorCode: string,
  ): Promise<AgentRuntimeResult> {
    await this.emit(input, {
      type: "failed",
      taskId: input.taskId,
      runId: input.runId,
      ...(threadId ? { threadId } : {}),
      errorCode,
      at: this.now(),
    });
    return {
      status: "failed",
      runId: input.runId,
      ...(threadId ? { threadId } : {}),
      finalResponse: "",
      metadata: this.metadata(input),
      errorCode,
    };
  }

  private metadata(input: AgentRuntimeInput) {
    const command = this.options.codexPathOverride ?? "codex";
    const cliVersion = (this.options.resolveCliVersion ?? defaultCliVersion)(command);
    const gitHead = input.workingDirectory
      ? (this.options.resolveGitHead ?? defaultGitHead)(input.workingDirectory)
      : undefined;
    const model = input.providerProfileSnapshot?.model;
    return {
      providerId: this.id,
      sdkVersion: this.options.sdkVersion ?? "0.154.0",
      ...(model ? { model } : {}),
      ...(cliVersion ? { cliVersion } : {}),
      ...(gitHead ? { gitHead } : {}),
      sandboxMode: input.sandboxMode ?? "read-only",
      ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
      configHash: configHash({
        config: this.options.config ?? {},
        configOverrides: this.options.configOverrides ?? [],
        workflowGateway: input.workflowGateway
          ? { id: input.workflowGateway.id, allowedTools: input.workflowGateway.allowedTools }
          : undefined,
      }),
      capabilities: getRuntimeCapabilities(this),
    };
  }

  private threadOptions(input: AgentRuntimeInput): Record<string, unknown> {
    const requested = input.sandboxMode ?? "read-only";
    if (requested === "workspace-write" && !this.options.allowWriteSandbox) {
      throw new Error("E_AGENT_RUNTIME_WRITE_SANDBOX_DENIED");
    }
    return {
      threadSource: "workflow",
      sandboxMode: requested,
      ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
      approvalPolicy: "never",
      networkAccessEnabled: false,
      webSearchMode: "disabled",
    };
  }

  private async emit(input: AgentRuntimeInput, event: AgentRuntimeEvent): Promise<void> {
    try {
      await input.onEvent?.(event);
    } catch {
      // Event/audit observers must not make the Agent execution itself fail.
    }
  }

  private async emitThread(input: AgentRuntimeInput, threadId: string): Promise<void> {
    await this.emit(input, {
      type: "thread",
      taskId: input.taskId,
      runId: input.runId,
      threadId,
      at: this.now(),
    });
  }

  private async loadClient(input: AgentRuntimeInput): Promise<CodexClientLike> {
    const gatewayConfig = input.workflowGateway
      ? buildCodexGatewayConfig(input.workflowGateway)
      : undefined;
    const config = {
      ...(this.options.config ?? {}),
      ...(gatewayConfig ?? {}),
      ...(this.options.config?.mcp_servers || gatewayConfig?.mcp_servers
        ? {
            mcp_servers: {
              ...((this.options.config?.mcp_servers as Record<string, unknown> | undefined) ?? {}),
              ...((gatewayConfig?.mcp_servers as Record<string, unknown> | undefined) ?? {}),
            },
          }
        : {}),
    };
    const codexOptions: Record<string, unknown> = {
      ...(this.options.codexPathOverride
        ? { codexPathOverride: this.options.codexPathOverride }
        : {}),
      ...(this.options.baseUrl ? { baseUrl: this.options.baseUrl } : {}),
      ...(this.options.apiKey ? { apiKey: this.options.apiKey } : {}),
      ...(Object.keys(config).length > 0 ? { config } : {}),
      ...(this.options.configOverrides ? { configOverrides: this.options.configOverrides } : {}),
      ...(this.options.env ? { env: this.options.env } : {}),
    };
    if (this.options.clientFactory) return this.options.clientFactory(codexOptions);
    // The repository is CommonJS while @openai/codex-sdk is ESM. Keep this import lazy.
    const load = new Function("specifier", "return import(specifier)") as (
      specifier: string,
    ) => Promise<{ Codex: new (options?: Record<string, unknown>) => CodexClientLike }>;
    const { Codex } = await load("@openai/codex-sdk");
    return new Codex(codexOptions);
  }
}
