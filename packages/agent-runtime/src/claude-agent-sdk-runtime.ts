import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { HookCallback, HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import {
  getRuntimeCapabilities,
  CONVERSATION_READ_TOOLS,
  isWorkflowGatewayEnvEntry,
  prepareRuntimeInput,
  type AgentRuntimeCapabilities,
} from "./runtime";
import type {
  AgentRuntimeEvent,
  AgentRuntimeInput,
  AgentRuntimeMetadata,
  AgentRuntimeProvider,
  AgentRuntimeResult,
  AgentRuntimeUsage,
  WorkflowToolGateway,
} from "./runtime";

type ClaudeSettingSource = "project";

export type ClaudeAgentSdkAuth =
  | { kind: "api-key"; apiKey: string }
  | { kind: "enterprise-provider"; env: Record<string, string> }
  | { kind: "local-proxy"; baseUrl: string; apiKey?: string };

interface ClaudeSdkMessage {
  type?: string;
  subtype?: string;
  session_id?: string;
  sessionId?: string;
  claude_code_version?: string;
  apiKeySource?: string;
  apiProvider?: string;
  tool_use_result?: unknown;
  message?: {
    content?: Array<{
      type?: string;
      text?: string;
      name?: string;
      id?: string;
      input?: Record<string, unknown>;
      tool_use_id?: string;
      is_error?: boolean;
      content?: unknown;
    }>;
  };
  result?: string;
  is_error?: boolean;
  structured_output?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number };
  permission_denials?: Array<{
    tool_name?: string;
    tool_use_id?: string;
    tool_input?: Record<string, unknown>;
  }>;
  tool_name?: string;
  tool_use_id?: string;
  tool_input?: Record<string, unknown>;
  tools?: string[];
  mcp_servers?: Array<{ name?: string; status?: string }>;
  skills?: string[];
  plugins?: Array<{ name?: string; path?: string }>;
  permissionMode?: string;
}

function hasReadableLogText(content: unknown): boolean {
  const texts = typeof content === "string" ? [content] : Array.isArray(content)
    ? content.flatMap(block => block?.type === "text" && typeof block.text === "string" ? [block.text] : [])
    : [];
  return texts.some(text => text.trim().length > 0) && texts.every(text =>
    !text.includes("\0") && !/^[ \t]*(?:\d+\t)?%TSD-Header/u.test(text),
  );
}

function nativeLogPage(value: unknown, approvedFile: string) {
  const result = value as { type?: unknown; file?: {
    filePath?: unknown; content?: unknown; startLine?: unknown; numLines?: unknown;
  } } | undefined;
  const file = result?.file;
  if (result?.type !== "text" || file?.filePath !== approvedFile || typeof file.content !== "string" ||
      typeof file.startLine !== "number" || !Number.isSafeInteger(file.startLine) || file.startLine < 1 ||
      typeof file.numLines !== "number" || file.numLines < 1 || Buffer.byteLength(file.content) > 256 * 1024 ||
      !hasReadableLogText(file.content)) return undefined;
  const lines = file.content.split(/\r\n?|\n/);
  if (lines.length === file.numLines + 1 && lines.at(-1) === "") lines.pop();
  if (lines.length !== file.numLines) return undefined;
  return { file: approvedFile, startLine: file.startLine, lines };
}

interface ClaudeQuery {
  [Symbol.asyncIterator](): AsyncIterator<ClaudeSdkMessage>;
  close(): void;
}

interface ClaudeQueryOptions {
  abortController?: AbortController;
  cwd?: string;
  resume?: string;
  model?: string;
  maxTurns?: number;
  outputFormat?: { type: "json_schema"; schema: unknown };
  settingSources: ClaudeSettingSource[];
  strictMcpConfig: true;
  mcpServers: Record<string, Record<string, unknown>>;
  permissionMode: "dontAsk" | "default";
  permissionPrompts: "host";
  tools: string[];
  allowedTools?: string[];
  disallowedTools: string[];
  plugins: [];
  hooks: Partial<Record<string, HookCallbackMatcher[]>>;
  skills: string[];
  persistSession: boolean;
  env: Record<string, string>;
  canUseTool: (
    toolName: string,
    input: Record<string, unknown>,
    options: { signal: AbortSignal },
  ) => Promise<{ behavior: "allow" | "deny"; message?: string }>;
}

interface ClaudeSdkModule {
  query(params: { prompt: string; options: ClaudeQueryOptions }): ClaudeQuery;
}

export interface ClaudeAgentSdkRuntimeOptions {
  /** Explicitly selected credential/provider; consumer OAuth state is never used. */
  auth?: ClaudeAgentSdkAuth;
  model?: string;
  sdkVersion?: string;
  configDirectory?: string;
  settingSources?: readonly ClaudeSettingSource[];
  skills?: readonly string[];
  /** Host callbacks only; command/prompt hooks and project/user hooks are rejected. */
  hostHooks?: Partial<Record<string, HookCallbackMatcher[]>>;
  allowHostHooks?: boolean;
  defaultTimeoutMs?: number;
  /** Reserved for a future separately reviewed write-capability policy. */
  allowWriteSandbox?: boolean;
  /** Test seam and host-controlled SDK adapter; avoids importing the ESM SDK in unit tests. */
  clientFactory?: (params: {
    prompt: string;
    options: ClaudeQueryOptions;
  }) => ClaudeQuery | Promise<ClaudeQuery>;
  now?: () => string;
}

interface ActiveRun {
  controller: AbortController;
  query?: ClaudeQuery;
  cancelRequested: boolean;
}

const CONSUMER_AUTH_SOURCES = new Set([
  "oauth",
  "user",
  "project",
  "org",
  "temporary",
  "/login managed key",
]);
const SAFE_ENV_KEYS = new Set(["PATH", "TMPDIR", "LANG", "SystemRoot", "WINDIR"]);
const ENTERPRISE_ENV_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_REGION",
  "AWS_PROFILE",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "VERTEXAI_PROJECT",
  "VERTEXAI_LOCATION",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
]);
const READ_ONLY_GATEWAY_TOOLS = new Set([
  "source.read",
  "source.search",
  "source.list",
  "jira.getIssue",
  "jira.search",
  "jira.getAttachment",
  "skill.load",
  "skill.catalog",
  "skill.read",
]);
// These exact task routes still require the host's token, allowlist and capability gates.
const TASK_GATEWAY_TOOLS = new Set([
  ...READ_ONLY_GATEWAY_TOOLS,
  "python.run",
  "jira.downloadSkillLogs",
]);

const DISALLOWED_TOOLS = [
  "Bash",
  "Edit",
  "Write",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "Computer",
];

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

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error && (error.name === "AbortError" || /aborted|abort/i.test(error.message))
  );
}

function authKind(auth: ClaudeAgentSdkAuth | undefined): string {
  return auth?.kind ?? "none";
}

function assertAuth(auth: ClaudeAgentSdkAuth | undefined): void {
  if (!auth) throw new Error("E_CLAUDE_AUTH_REQUIRED");
  if (auth.kind === "api-key" && !auth.apiKey.trim()) throw new Error("E_CLAUDE_AUTH_REQUIRED");
  if (auth.kind === "enterprise-provider") {
    const keys = Object.keys(auth.env);
    if (keys.length === 0 || keys.some((key) => !ENTERPRISE_ENV_KEYS.has(key))) {
      throw new Error("E_CLAUDE_AUTH_ENV_DENIED");
    }
  }
  if (auth.kind === "local-proxy") {
    let url: URL;
    try {
      url = new URL(auth.baseUrl);
    } catch {
      throw new Error("E_CLAUDE_PROXY_URL_INVALID");
    }
    const local =
      url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "::1";
    if (!local && url.protocol !== "https:") throw new Error("E_CLAUDE_PROXY_URL_INVALID");
    if (auth.apiKey !== undefined && !auth.apiKey.trim()) throw new Error("E_CLAUDE_AUTH_REQUIRED");
  }
}

function assertGateway(gateway: WorkflowToolGateway, purpose: AgentRuntimeInput["purpose"]): void {
  if (!/^[A-Za-z0-9._-]+$/.test(gateway.id)) throw new Error("E_WORKFLOW_GATEWAY_INVALID_ID");
  if (!gateway.command.trim() || gateway.command.includes("\0")) {
    throw new Error("E_WORKFLOW_GATEWAY_INVALID_COMMAND");
  }
  if (gateway.args.some((arg) => arg.includes("\0")))
    throw new Error("E_WORKFLOW_GATEWAY_INVALID_ARGS");
  if (gateway.allowedTools.length === 0) throw new Error("E_WORKFLOW_GATEWAY_EMPTY_ALLOWLIST");
  if (
    gateway.allowedTools.some((tool) =>
      purpose === "conversation"
        ? !CONVERSATION_READ_TOOLS.includes(tool)
        : !TASK_GATEWAY_TOOLS.has(tool),
    )
  ) {
    throw new Error("E_AGENT_RUNTIME_PERMISSION_DENIED");
  }
  if (
    gateway.env &&
    Object.entries(gateway.env).some(([key, value]) => !isWorkflowGatewayEnvEntry(key, value))
  ) {
    throw new Error("E_WORKFLOW_GATEWAY_ENV_DENIED");
  }
}

function gatewayConfig(gateway: WorkflowToolGateway, purpose: AgentRuntimeInput["purpose"]): {
  servers: Record<string, Record<string, unknown>>;
  tools: string[];
} {
  assertGateway(gateway, purpose);
  const tools = gateway.allowedTools.map((tool) => `mcp__${gateway.id}__${tool}`);
  return {
    servers: {
      [gateway.id]: {
        command: gateway.command,
        args: [...gateway.args],
        env: {
          ...(gateway.env ?? {}),
          WORKFLOW_ALLOWED_TOOLS: gateway.allowedTools.join(","),
        },
        tools: gateway.allowedTools.map((name) => ({ name, permission_policy: "always_ask" })),
      },
    },
    tools,
  };
}

function rejectUnsafeProjectSettings(cwd: string | undefined): void {
  if (!cwd) return;
  const file = path.join(cwd, ".claude", "settings.json");
  if (!fs.existsSync(file)) return;
  let settings: unknown;
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error("E_CLAUDE_PROJECT_SETTINGS_UNSAFE");
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("E_CLAUDE_PROJECT_SETTINGS_UNSAFE");
  }
  const dangerous = [
    "hooks",
    "enabledPlugins",
    "plugins",
    "mcpServers",
    "permissions",
    "apiKeyHelper",
    "proxyAuthHelper",
    "awsCredentialExport",
    "awsAuthRefresh",
    "gcpAuthRefresh",
    "env",
  ];
  if (dangerous.some((key) => Object.prototype.hasOwnProperty.call(settings, key))) {
    throw new Error("E_CLAUDE_PROJECT_SETTINGS_UNSAFE");
  }
}

function createConfigDirectory(requested: string | undefined): string {
  const directory = requested
    ? path.resolve(requested)
    : fs.mkdtempSync(path.join(os.tmpdir(), "workflow-claude-agent-sdk-"));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(directory).isSymbolicLink())
    throw new Error("E_CLAUDE_CONFIG_DIRECTORY_INVALID");
  fs.chmodSync(directory, 0o700);
  return directory;
}

function validateStartupContract(
  message: ClaudeSdkMessage,
  input: AgentRuntimeInput,
  options: ClaudeAgentSdkRuntimeOptions,
): void {
  const source = message.apiKeySource;
  if (
    source &&
    (CONSUMER_AUTH_SOURCES.has(source) || (source === "none" && options.auth?.kind === "api-key"))
  ) {
    throw new Error("E_CLAUDE_CONSUMER_AUTH_DENIED");
  }
  if (source && options.auth?.kind === "api-key" && source !== "ANTHROPIC_API_KEY") {
    throw new Error("E_CLAUDE_AUTH_SOURCE_MISMATCH");
  }
  if (
    source &&
    options.auth?.kind === "local-proxy" &&
    source !== "ANTHROPIC_API_KEY" &&
    source !== "none"
  ) {
    throw new Error("E_CLAUDE_AUTH_SOURCE_MISMATCH");
  }
  if (
    source &&
    options.auth?.kind === "enterprise-provider" &&
    source !== "ANTHROPIC_API_KEY" &&
    source !== "none"
  ) {
    throw new Error("E_CLAUDE_AUTH_SOURCE_MISMATCH");
  }
  const expected = input.workflowGateway
    ? gatewayConfig(input.workflowGateway, input.purpose)
    : { servers: {}, tools: [] };
  if (input.approvedLogFiles) expected.tools = ["Read"];
  const expectedPermissionMode = input.purpose === "conversation" || input.approvedLogFiles ? "default" : "dontAsk";
  if (message.permissionMode && message.permissionMode !== expectedPermissionMode) {
    throw new Error("E_CLAUDE_EFFECTIVE_CONFIG_DENIED");
  }
  if (message.plugins && message.plugins.length > 0)
    throw new Error("E_CLAUDE_EFFECTIVE_CONFIG_DENIED");
  if (
    message.tools &&
    [...message.tools].sort().join("\0") !== [...expected.tools].sort().join("\0")
  ) {
    throw new Error("E_CLAUDE_EFFECTIVE_CONFIG_DENIED");
  }
  if (
    message.mcp_servers &&
    [...message.mcp_servers]
      .map((server) => server.name)
      .sort()
      .join("\0") !== Object.keys(expected.servers).sort().join("\0")
  ) {
    throw new Error("E_CLAUDE_EFFECTIVE_CONFIG_DENIED");
  }
  const expectedSkills = options.skills ?? [];
  if (
    message.skills &&
    [...message.skills].sort().join("\0") !== [...expectedSkills].sort().join("\0")
  ) {
    throw new Error("E_CLAUDE_EFFECTIVE_CONFIG_DENIED");
  }
}

function buildEnv(auth: ClaudeAgentSdkAuth, configDirectory: string): Record<string, string> {
  const env: Record<string, string> = {
    CLAUDE_CONFIG_DIR: configDirectory,
    // Keep the SDK subprocess away from the consumer's ~/.claude credentials/config.
    HOME: configDirectory,
    USERPROFILE: configDirectory,
    CLAUDE_AGENT_SDK_CLIENT_APP: "workflow-agent-runtime",
  };
  for (const key of SAFE_ENV_KEYS) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  if (auth.kind === "api-key") env.ANTHROPIC_API_KEY = auth.apiKey;
  if (auth.kind === "local-proxy") {
    env.ANTHROPIC_BASE_URL = auth.baseUrl;
    if (auth.apiKey) env.ANTHROPIC_API_KEY = auth.apiKey;
  }
  if (auth.kind === "enterprise-provider") {
    Object.assign(env, auth.env);
  }
  return env;
}

function permissionFor(
  toolName: string,
): "read" | "mcp" | "write" | "bash" | "network" | "external-process" {
  if (toolName.startsWith("mcp__")) return "mcp";
  if (/^(Read|Glob|Grep)$/.test(toolName)) return "read";
  if (/^(Edit|Write|NotebookEdit)$/.test(toolName)) return "write";
  if (toolName === "Bash") return "bash";
  if (/^(WebFetch|WebSearch)$/.test(toolName)) return "network";
  return "external-process";
}

function assertHostHooks(
  hooks: Partial<Record<string, HookCallbackMatcher[]>> | undefined,
  allowed: boolean | undefined,
): Partial<Record<string, HookCallbackMatcher[]>> {
  if (!hooks) return {};
  if (!allowed) throw new Error("E_CLAUDE_HOOKS_NOT_AUTHORIZED");
  for (const matchers of Object.values(hooks)) {
    if (
      !Array.isArray(matchers) ||
      matchers.some(
        (matcher) =>
          !matcher ||
          !Array.isArray(matcher.hooks) ||
          matcher.hooks.some((callback) => typeof callback !== "function"),
      )
    ) {
      throw new Error("E_CLAUDE_HOOKS_COMMAND_DENIED");
    }
  }
  return hooks;
}

function inputSummary(input: Record<string, unknown>): string {
  const redact = (value: string): string =>
    value
      .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gi, "[REDACTED]")
      .replace(/Bearer\s+[^\s"']+/gi, "Bearer [REDACTED]");
  const summarize = (key: string, value: unknown): unknown => {
    if (/key|token|secret|password|authorization|credential/i.test(key)) return "[REDACTED]";
    if (typeof value === "string") return redact(value).slice(0, 160);
    if (Array.isArray(value)) return `[${value.length} items]`;
    if (value && typeof value === "object") return `{${Object.keys(value).slice(0, 20).join(",")}}`;
    return typeof value;
  };
  return JSON.stringify(
    Object.fromEntries(Object.entries(input).map(([key, value]) => [key, summarize(key, value)])),
  );
}

function usageOf(message: ClaudeSdkMessage): AgentRuntimeUsage | undefined {
  if (!message.usage) return undefined;
  const inputTokens = message.usage.input_tokens;
  const outputTokens = message.usage.output_tokens;
  if (typeof inputTokens !== "number" || typeof outputTokens !== "number") return undefined;
  return { inputTokens, outputTokens };
}

function hasHostExtensions(options: ClaudeAgentSdkRuntimeOptions): boolean {
  return Object.keys(options.hostHooks ?? {}).length > 0 || (options.skills?.length ?? 0) > 0;
}

function assertConversationExtensions(
  input: AgentRuntimeInput,
  options: ClaudeAgentSdkRuntimeOptions,
): void {
  if (input.purpose === "conversation" && hasHostExtensions(options)) {
    throw new Error("E_AGENT_RUNTIME_CONVERSATION_PERMISSION_DENIED");
  }
}

export function buildClaudeQueryOptions(
  input: AgentRuntimeInput,
  options: ClaudeAgentSdkRuntimeOptions,
  controller: AbortController,
  onPermission: (
    toolName: string,
    toolInput: Record<string, unknown>,
    behavior: "allow" | "deny",
  ) => Promise<void>,
): ClaudeQueryOptions {
  const conversation = input.purpose === "conversation";
  const logRead = input.approvedLogFiles !== undefined;
  if (input.privateSession && (conversation || input.workflowGateway || input.threadId || input.workingDirectory ||
    input.sandboxMode !== "read-only" || hasHostExtensions(options))) {
    throw new Error("E_AGENT_RUNTIME_PRIVATE_SESSION_SCOPE_INVALID");
  }
  if (logRead && (conversation || input.workflowGateway || input.threadId ||
    input.sandboxMode !== "read-only" || hasHostExtensions(options) || !input.approvedLogFiles?.length ||
    input.approvedLogFiles.some(file => !path.isAbsolute(file) || path.normalize(file) !== file))) {
    throw new Error("E_AGENT_RUNTIME_LOG_READ_SCOPE_INVALID");
  }
  assertAuth(options.auth);
  const configuredSources = [...(options.settingSources ?? ["project"])] as string[];
  if (configuredSources.some((source) => source !== "project"))
    throw new Error("E_CLAUDE_SETTING_SOURCE_DENIED");
  assertConversationExtensions(input, options);
  const sources = conversation || logRead || input.privateSession ? [] : configuredSources;
  if (input.sandboxMode === "workspace-write" && !options.allowWriteSandbox) {
    throw new Error("E_AGENT_RUNTIME_WRITE_SANDBOX_DENIED");
  }
  const configDirectory =
    options.configDirectory ?? path.join(os.tmpdir(), "workflow-claude-agent-sdk");
  if (!conversation) rejectUnsafeProjectSettings(input.workingDirectory);
  const gateway = input.workflowGateway
    ? gatewayConfig(input.workflowGateway, input.purpose)
    : { servers: {}, tools: [] };
  const allowedTools = logRead ? ["Read"] : gateway.tools;
  const logFileVersions = new Map(input.approvedLogFiles?.map(file => {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || path.relative(file, fs.realpathSync(file))) {
      throw new Error("E_AGENT_RUNTIME_LOG_READ_SCOPE_INVALID");
    }
    return [file, [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")] as const;
  }));
  const toolAllowed = (name: string, value: unknown): boolean => {
    if (!allowedTools.includes(name)) return false;
    if (!logRead) return true;
    const file = (value as { file_path?: unknown } | undefined)?.file_path;
    if (typeof file !== "string" || !logFileVersions.has(file)) return false;
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      return stat.isFile() && stat.nlink === 1n && !path.relative(file, fs.realpathSync(file)) &&
        logFileVersions.get(file) === [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    } catch { return false; }
  };
  const canUseTool = async (
    toolName: string,
    toolInput: Record<string, unknown>,
    permissionOptions: { signal: AbortSignal },
  ) => {
    const allowed =
      toolAllowed(toolName, toolInput) &&
      !permissionOptions.signal.aborted &&
      !controller.signal.aborted;
    try {
      await onPermission(toolName, toolInput, allowed ? "allow" : "deny");
    } catch (error) {
      if (conversation) controller.abort(new Error("E_AGENT_RUNTIME_AUDIT_PERSIST_FAILED"));
      throw error;
    }
    if (allowed && !permissionOptions.signal.aborted && !controller.signal.aborted) {
      return { behavior: "allow" as const };
    }
    return {
      behavior: "deny" as const,
      message: "Workflow 默认策略拒绝该工具；仅允许宿主明确提供的作用域内 Gateway 工具。",
    };
  };
  // PreToolUse also runs for SDK-auto-approved reads that skip canUseTool.
  const conversationToolGuard: HookCallback = async (hookInput, _toolUseId, hookOptions) => {
    if (
      hookInput.hook_event_name === "PreToolUse" &&
      toolAllowed(hookInput.tool_name, hookInput.tool_input) &&
      !hookOptions.signal.aborted &&
      !controller.signal.aborted
    )
      return {};
    const name = hookInput.hook_event_name === "PreToolUse" ? hookInput.tool_name : "unknown";
    const value =
      hookInput.hook_event_name === "PreToolUse" &&
      hookInput.tool_input &&
      typeof hookInput.tool_input === "object" &&
      !Array.isArray(hookInput.tool_input)
        ? (hookInput.tool_input as Record<string, unknown>)
        : {};
    try {
      await onPermission(name, value, "deny");
    } catch {
      controller.abort(new Error("E_AGENT_RUNTIME_AUDIT_PERSIST_FAILED"));
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "Only host-approved read operations are allowed for this run.",
      },
    };
  };
  return {
    abortController: controller,
    ...(input.workingDirectory ? { cwd: input.workingDirectory } : {}),
    ...(input.threadId ? { resume: input.threadId } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(logRead ? { maxTurns: 32 } : {}),
    ...(input.outputSchema
      ? { outputFormat: { type: "json_schema", schema: input.outputSchema } }
      : {}),
    settingSources: sources as ClaudeSettingSource[],
    strictMcpConfig: true,
    mcpServers: gateway.servers,
    permissionMode: conversation || logRead ? "default" : "dontAsk",
    permissionPrompts: "host",
    tools: conversation ? [] : allowedTools,
    ...(allowedTools.length > 0 ? { allowedTools: logRead ? ["Read"] : [] } : {}),
    disallowedTools: [
      ...DISALLOWED_TOOLS,
      ...(conversation ? ["Read", "Glob", "Grep", "LS", "NotebookRead", "Skill", "TodoWrite"] : []),
    ],
    plugins: [],
    hooks: conversation || logRead
      ? { PreToolUse: [{ hooks: [conversationToolGuard] }] }
      : assertHostHooks(options.hostHooks, options.allowHostHooks),
    skills: options.skills ? [...options.skills] : [],
    persistSession: !logRead && !input.privateSession,
    env: buildEnv(options.auth!, configDirectory),
    canUseTool,
  };
}

export class ClaudeAgentSdkRuntime implements AgentRuntimeProvider {
  readonly id = "claude-agent-sdk";
  readonly capabilities: Readonly<AgentRuntimeCapabilities>;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly now: () => string;
  private readonly configDirectory: string;

  constructor(private readonly options: ClaudeAgentSdkRuntimeOptions = {}) {
    this.capabilities = Object.freeze({
      streamGranularity: "items",
      resume: "thread",
      steer: false,
      permissionInteraction: "policy-only",
      plan: false,
      usage: true,
      toolIsolation: hasHostExtensions(options) ? "unknown" : "gateway-only",
    });
    this.now = options.now ?? (() => new Date().toISOString());
    this.configDirectory = createConfigDirectory(options.configDirectory);
  }

  async execute(input: AgentRuntimeInput): Promise<AgentRuntimeResult> {
    assertConversationExtensions(input, this.options);
    input = prepareRuntimeInput(this, input);
    if (this.activeRuns.has(input.runId)) throw new Error("E_AGENT_RUNTIME_DUPLICATE_RUN");
    const controller = new AbortController();
    const active: ActiveRun = { controller, cancelRequested: false };
    this.activeRuns.set(input.runId, active);
    let threadId = input.threadId;
    let emittedThreadId: string | undefined;
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let sdkVersion = this.options.sdkVersion;
    let finalResponse = "";
    let usage: AgentRuntimeUsage | undefined;
    let lastResult: ClaudeSdkMessage | undefined;
    const readsById = new Map<string, string>();
    const successfulReads = new Set<string>();
    try {
      const metadata = this.metadata(input, sdkVersion);
      await this.emitRequired(input, {
        type: "started",
        taskId: input.taskId,
        runId: input.runId,
        agentId: input.agentId,
        metadata,
        at: this.now(),
      });
      const timeoutMs = input.timeoutMs ?? this.options.defaultTimeoutMs ?? 10 * 60 * 1000;
      timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
        active.query?.close();
      }, timeoutMs);
      if (input.threadId) this.assertSessionBinding(input, input.threadId);
      const runtimeOptions = { ...this.options, configDirectory: this.configDirectory };
      const params = {
        prompt: input.prompt,
        options: buildClaudeQueryOptions(
          input,
          runtimeOptions,
          controller,
          async (toolName, toolInput, behavior) => {
            await this.emitRequired(input, {
              type: "permission.requested",
              taskId: input.taskId,
              runId: input.runId,
              permission: permissionFor(toolName),
              toolName,
              inputSummary: inputSummary(toolInput),
              at: this.now(),
            });
            if (behavior === "deny") {
              await this.emitRequired(input, {
                type: "permission.denied",
                taskId: input.taskId,
                runId: input.runId,
                toolName,
                errorCode: "E_AGENT_RUNTIME_PERMISSION_DENIED",
                at: this.now(),
              });
            }
          },
        ),
      };
      const query = await this.loadQuery(params);
      active.query = query;
      if (controller.signal.aborted) {
        query.close();
        if (active.cancelRequested) return this.cancelled(input, threadId, sdkVersion);
        return this.failed(input, threadId, "E_AGENT_RUNTIME_TIMEOUT", sdkVersion);
      }
      for await (const message of query) {
        if (message.session_id) {
          threadId = message.session_id;
          if (threadId !== emittedThreadId) {
            emittedThreadId = threadId;
            await this.emitThread(input, threadId);
            if (!input.approvedLogFiles && !input.privateSession) this.persistSessionBinding(input, threadId);
          }
        }
        if (message.claude_code_version) sdkVersion = message.claude_code_version;
        if (message.type === "system" && message.subtype === "init") {
          validateStartupContract(message, input, this.options);
        }
        for (const block of message.message?.content ?? []) {
          if (!input.approvedLogFiles && !input.privateSession && message.type === "assistant" && block.type === "text" && block.text) {
            finalResponse += block.text;
            await this.emit(input, {
              type: "item",
              taskId: input.taskId,
              runId: input.runId,
              itemType: "assistant",
              summary: block.text.slice(0, 500),
              at: this.now(),
            });
          }
          if (block.type === "tool_use" && block.name) {
            const file = block.input?.file_path;
            if (block.id && block.name === "Read" && typeof file === "string" && input.approvedLogFiles?.includes(file)) {
              readsById.set(block.id, file);
            }
            await this.emitRequired(input, {
              type: "item",
              taskId: input.taskId,
              runId: input.runId,
              itemType: "mcp.tool.requested",
              summary: block.name,
              at: this.now(),
            });
          }
          if (block.type === "tool_result" && message.type === "user") {
            const file = readsById.get(block.tool_use_id ?? "");
            if (file && block.is_error !== true && hasReadableLogText(block.content)) {
              successfulReads.add(file);
              if (input.onLogReadPage && message.message?.content?.length === 1) {
                const page = nativeLogPage(message.tool_use_result, file);
                if (page) input.onLogReadPage(page);
              }
            }
            if (file) readsById.delete(block.tool_use_id!);
            await this.emitRequired(input, {
              type: "item",
              taskId: input.taskId,
              runId: input.runId,
              itemType: "mcp.tool.result",
              summary: block.tool_use_id ?? "tool_result",
              at: this.now(),
            });
          }
        }
        if (
          message.type === "system" &&
          message.subtype === "permission_denied" &&
          message.tool_name
        ) {
          await this.emitRequired(input, {
            type: "permission.denied",
            taskId: input.taskId,
            runId: input.runId,
            toolName: message.tool_name,
            errorCode: "E_AGENT_RUNTIME_PERMISSION_DENIED",
            at: this.now(),
          });
        }
        if (message.type === "result") {
          lastResult = message;
          threadId = message.session_id ?? threadId;
          if (threadId && threadId !== emittedThreadId) {
            emittedThreadId = threadId;
            await this.emitThread(input, threadId);
            if (!input.approvedLogFiles && !input.privateSession) this.persistSessionBinding(input, threadId);
          }
          if ((input.approvedLogFiles || input.privateSession) && message.structured_output !== undefined)
            finalResponse = JSON.stringify(message.structured_output);
          else if (typeof message.result === "string") finalResponse = message.result;
          else if (message.structured_output !== undefined)
            finalResponse = JSON.stringify(message.structured_output);
          usage = usageOf(message);
          for (const denial of message.permission_denials ?? []) {
            if (denial.tool_name) {
              await this.emitRequired(input, {
                type: "permission.denied",
                taskId: input.taskId,
                runId: input.runId,
                toolName: denial.tool_name,
                errorCode: "E_AGENT_RUNTIME_PERMISSION_DENIED",
                at: this.now(),
              });
            }
          }
        }
      }
      if (
        controller.signal.reason instanceof Error &&
        controller.signal.reason.message === "E_AGENT_RUNTIME_AUDIT_PERSIST_FAILED"
      ) {
        return this.failed(input, threadId, "E_AGENT_RUNTIME_AUDIT_PERSIST_FAILED", sdkVersion);
      }
      if (timedOut) return this.failed(input, threadId, "E_AGENT_RUNTIME_TIMEOUT", sdkVersion);
      if (!lastResult) {
        if (controller.signal.aborted && active.cancelRequested)
          return this.cancelled(input, threadId);
        return this.failed(input, threadId, "E_CLAUDE_NO_RESULT", sdkVersion);
      }
      if (controller.signal.aborted) {
        if (active.cancelRequested) return this.cancelled(input, threadId, sdkVersion);
        return this.failed(input, threadId, "E_AGENT_RUNTIME_TIMEOUT", sdkVersion);
      }
      if (lastResult.subtype !== "success" || lastResult.is_error === true) {
        if (controller.signal.aborted && active.cancelRequested)
          return this.cancelled(input, threadId);
        return this.failed(
          input,
          threadId,
          timedOut ? "E_AGENT_RUNTIME_TIMEOUT" : "E_CLAUDE_AGENT_FAILED",
          sdkVersion,
        );
      }
      await this.emitRequired(input, {
        type: "turn.completed",
        taskId: input.taskId,
        runId: input.runId,
        ...(usage ? { usage } : {}),
        at: this.now(),
      });
      const result: AgentRuntimeResult = {
        status: "completed",
        runId: input.runId,
        ...(threadId ? { threadId } : {}),
        finalResponse,
        ...(input.approvedLogFiles ? { readLogFiles: [...successfulReads] } : {}),
        ...(usage ? { usage } : {}),
        metadata: this.metadata(input, sdkVersion),
      };
      await this.emitRequired(input, {
        type: "completed",
        taskId: input.taskId,
        runId: input.runId,
        ...(threadId ? { threadId } : {}),
        at: this.now(),
      });
      return result;
    } catch (error) {
      if (
        (error instanceof Error && error.message === "E_AGENT_RUNTIME_AUDIT_PERSIST_FAILED") ||
        (controller.signal.reason instanceof Error &&
          controller.signal.reason.message === "E_AGENT_RUNTIME_AUDIT_PERSIST_FAILED")
      ) {
        return this.failed(input, threadId, "E_AGENT_RUNTIME_AUDIT_PERSIST_FAILED", sdkVersion);
      }
      if (controller.signal.aborted && active.cancelRequested)
        return this.cancelled(input, threadId, sdkVersion);
      const errorCode = timedOut
        ? "E_AGENT_RUNTIME_TIMEOUT"
        : error instanceof Error && /^E_[A-Z0-9_]+$/.test(error.message)
          ? error.message
          : isAbortError(error)
            ? "E_AGENT_RUNTIME_CANCELLED"
            : "E_CLAUDE_AGENT_FAILED";
      return this.failed(input, threadId, errorCode, sdkVersion);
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
    active.query?.close();
  }

  private metadata(input: AgentRuntimeInput, sdkVersion?: string): AgentRuntimeMetadata {
    return {
      providerId: this.id,
      sdkVersion: sdkVersion ?? this.options.sdkVersion ?? "0.3.267",
      sandboxMode: input.sandboxMode ?? "read-only",
      ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
      configHash: configHash({
        ...(input.purpose === "conversation"
          ? {
              purpose: "conversation",
              readPolicyVersion: 1,
              providerProfileSnapshot: input.providerProfileSnapshot,
              sourceRepository: input.sourceRepository,
            }
          : {}),
        auth: authKind(this.options.auth),
        model: this.options.model,
        settingSources:
          input.purpose === "conversation" ? [] : (this.options.settingSources ?? ["project"]),
        skills: this.options.skills ?? [],
        hooks: Object.keys(this.options.hostHooks ?? {}).sort(),
        workflowGateway: input.workflowGateway
          ? { id: input.workflowGateway.id, allowedTools: input.workflowGateway.allowedTools }
          : undefined,
      }),
      capabilities: getRuntimeCapabilities(this),
    };
  }

  private persistSessionBinding(input: AgentRuntimeInput, threadId: string): void {
    try {
      const directory = path.join(this.configDirectory, "workflow-bindings");
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const binding = {
        taskId: input.taskId,
        agentId: input.agentId,
        threadId,
        configHash: this.metadata(input).configHash,
        ...(input.workingDirectory ? { workingDirectory: input.workingDirectory } : {}),
      };
      const file = path.join(directory, `${configHash(threadId)}.json`);
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(binding), { mode: 0o600 });
      fs.renameSync(temporary, file);
    } catch {
      throw new Error("E_CLAUDE_SESSION_BINDING_PERSIST_FAILED");
    }
  }

  private assertSessionBinding(input: AgentRuntimeInput, threadId: string): void {
    const file = path.join(
      this.configDirectory,
      "workflow-bindings",
      `${configHash(threadId)}.json`,
    );
    try {
      const binding = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      if (
        binding.threadId !== threadId ||
        binding.taskId !== input.taskId ||
        binding.agentId !== input.agentId ||
        binding.configHash !== this.metadata(input).configHash ||
        binding.workingDirectory !== input.workingDirectory
      )
        throw new Error();
    } catch {
      throw new Error("E_CLAUDE_SESSION_BINDING_DENIED");
    }
  }

  private async loadQuery(params: {
    prompt: string;
    options: ClaudeQueryOptions;
  }): Promise<ClaudeQuery> {
    if (this.options.clientFactory) return this.options.clientFactory(params);
    const load = new Function("specifier", "return import(specifier)") as (
      specifier: string,
    ) => Promise<ClaudeSdkModule>;
    const sdk = await load("@anthropic-ai/claude-agent-sdk");
    return sdk.query(params);
  }

  private async emitRequired(input: AgentRuntimeInput, event: AgentRuntimeEvent): Promise<void> {
    try {
      await input.onEvent?.(event);
    } catch {
      throw new Error("E_AGENT_RUNTIME_AUDIT_PERSIST_FAILED");
    }
  }

  private async emit(input: AgentRuntimeInput, event: AgentRuntimeEvent): Promise<void> {
    try {
      await input.onEvent?.(event);
    } catch {
      // Runtime observers must not change Agent execution semantics.
    }
  }

  private async emitThread(input: AgentRuntimeInput, threadId: string): Promise<void> {
    await this.emitRequired(input, {
      type: "thread",
      taskId: input.taskId,
      runId: input.runId,
      threadId,
      at: this.now(),
    });
  }

  private async cancelled(
    input: AgentRuntimeInput,
    threadId?: string,
    sdkVersion?: string,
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
      metadata: this.metadata(input, sdkVersion),
      errorCode: "E_AGENT_RUNTIME_CANCELLED",
    };
  }

  private async failed(
    input: AgentRuntimeInput,
    threadId: string | undefined,
    errorCode: string,
    sdkVersion?: string,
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
      metadata: this.metadata(input, sdkVersion),
      errorCode,
    };
  }
}
