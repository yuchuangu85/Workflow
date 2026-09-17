import * as fs from "fs";
import { randomUUID } from "crypto";
import * as path from "path";
import { TypedError, type ApplicationSkillCapability } from "@jira/shared-ipc";
import type { ProviderProfileSnapshot } from "@jira/core-config";
import { createLogger } from "@jira/shared-telemetry";
import {
  AgentRegistry,
  AgentBus,
  createLlmAnalyzer,
  validateResult,
  Router,
  buildContext,
  createBuiltinAgents,
  loadDeclarative,
  loadPluginFile,
  parseResult,
  runToolLoop,
  AgentRuntimeRegistry,
  CodexSdkRuntime,
  ClaudeAgentSdkRuntime,
} from "@jira/agent-runtime";
import type {
  Agent,
  AgentContext,
  AgentDescriptor,
  AgentResult,
  Analyzer,
  EvidenceBundle,
  RouteDecision,
  ToolLoopEvent,
  ToolLoopExecutor,
  ToolLoopProvider,
  AgentRuntimeProvider,
  ToolLoopPrivateEvent,
  ToolLoopRecoveryPlan,
  AgentRuntimeEvent,
  AgentRuntimeRecovery,
  WorkflowGatewayApprovalGate,
  WorkflowGatewayCapability,
  WorkflowToolGateway,
} from "@jira/agent-runtime";
import type {
  LoadPluginFileOptions,
  DeclarativeManifest,
  AgentBusEvent,
} from "@jira/agent-runtime";
import type { LlmClient } from "@jira/llm-client";
import { HandoffController } from "@jira/task-core";
import {
  rankCatalogSkills,
  selectCatalogSkill,
  type SkillCatalogEntry,
  type SkillCatalogProvider,
} from "./agent-skill-catalog";
import type { AgentWorkflowGatewayRuntime, WorkflowGatewayLease } from "./workflow-gateway-runtime";

const log = createLogger("app.agent-service");

export type AgentSkillMode = "pinned" | "automatic" | "none";

export interface AgentSkillBinding {
  mode: AgentSkillMode;
  /** A pinned binding is a logical Application Skill id, never a filesystem path. */
  pinnedSkillId?: string;
}

export interface AgentSkillCandidateMetadata {
  id: string;
  name: string;
  description: string;
  score?: number;
  matchedTerms?: string[];
}

export interface AgentEntryView {
  id: string;
  name: string;
  version: string;
  category: string[];
  description: string;
  level: "builtin" | "user";
  status: "enabled" | "disabled" | "trashed";
  binding: AgentSkillBinding;
  manifest: DeclarativeManifest;
}

interface AgentStateEntry {
  enabled: boolean;
  deleted: boolean;
  binding?: AgentSkillBinding;
}

interface AgentStateV1 {
  version: 1;
  entries: Record<string, { enabled: boolean; deleted: boolean }>;
}

interface AgentStateV2 {
  version: 2;
  entries: Record<string, AgentStateEntry>;
}

interface AgentState {
  version: 3;
  entries: Record<string, AgentStateEntry>;
  routePreferences: Record<string, string>;
}

export interface AgentExecutionInput {
  taskId: string;
  ticket: {
    key: string;
    title: string;
    type?: string | null;
    description?: string | null;
    environment?: string | null;
  };
  evidence: EvidenceBundle;
  sourceRepository?: { id: string; path: string };
  history?: Array<{ at: string; actor: "human" | "ai"; note: string }>;
  /** Host-only task gate. Missing means Python-only; elevated capability requires an explicit gate. */
  applicationSkillTaskCapabilities?: readonly ApplicationSkillCapability[];
  /** Host-attested, run-scoped approval for exceptional read tools (for example git.diff). */
  approvedReadTools?: readonly string[];
  /** Host-attested elevated Workflow capabilities; model/Agent declarations never grant these. */
  workflowGatewayTaskCapabilities?: readonly WorkflowGatewayCapability[];
  /** Approved Workflow task gates used to authorize the capability-to-gate matrix. */
  workflowGatewayApprovedGates?: readonly WorkflowGatewayApprovalGate[];
  /** The TaskRunner persists each loop event before the Provider can receive a later Turn. */
  onToolLoopEvent?: (
    event: ToolLoopEvent,
    privateEvent?: ToolLoopPrivateEvent,
  ) => void | Promise<void>;
  /** Host-private checkpoint selected by TaskRunner after a restart. */
  toolLoopRecovery?: ToolLoopRecoveryPlan;
  /** Persisted only for an actual Application Skill activation attempt. */
  onSkillActivation?: (event: AgentSkillActivationEvent) => void | Promise<void>;
  /** Optional host checkpoint used to resume a Codex thread after restart. */
  runtimeRecovery?: AgentRuntimeRecovery;
  /** Runtime events are emitted for UI/audit/checkpoint integration. */
  onRuntimeEvent?: (event: AgentRuntimeEvent) => void | Promise<void>;
  /** Immutable Provider/Profile identity captured by TaskRunner before execution. */
  providerProfileSnapshot?: ProviderProfileSnapshot;
}

export interface AgentExecutionService {
  route(input: AgentExecutionInput): Promise<RouteDecision>;
  /** Purely validates and calculates an explicit human route against the enabled registry. */
  overrideRoute?(input: AgentExecutionInput, agentIds: string[], note?: string): RouteDecision;
  /** Commits a verified task's manual primary route as durable evidence-keyword preferences. */
  commitRoutePreference?(input: AgentExecutionInput, primaryAgentId: string): void;
  analyze(input: AgentExecutionInput, agentIds: string[]): Promise<AgentResult[]>;
  /** Cancels only an in-memory executor instance registered for this task. */
  cancelTask?(taskId: string): void;
  /** Host-attested references, never copied from unvalidated model output. */
  evidenceRefs?(taskId: string): readonly string[];
}

export interface AgentSkillActivationEvent {
  taskId: string;
  agentId: string;
  status: "activated" | "failed";
  mode: AgentSkillMode;
  skillId: string;
  skillVersion?: string;
  /** Snapshot id only when a local Application Skill Root created one. */
  activationId?: string;
  sha256?: string;
  repairAction?: AgentSkillRepairAction;
  errorCode?: string;
}

export type AgentSkillRepairAction =
  "grant_trust" | "prepare_environment" | "configure_python" | "rescan_or_fix_root";

export interface AgentSkillSelectionPlan {
  mode: AgentSkillMode;
  selectionReason: string;
  catalogSize: number;
  candidates: AgentSkillCandidateMetadata[];
  /** The selected logical ids are the only ids that executor may activate. */
  allowedSkillIds: string[];
  pinnedSkillId?: string;
}

export interface AgentToolLoopScope extends AgentSkillSelectionPlan {
  taskId: string;
  runId: string;
  agentId: string;
  /** Category matrix for the registered read-only Toolbox. */
  agentCategories: string[];
  capabilityAuthority: {
    agentAllowList: ApplicationSkillCapability[];
    taskGate: ApplicationSkillCapability[];
  };
  /** Host-attested approvals. Provider prompts and messages never receive this value. */
  approvedReadTools: string[];
  /** Host-private complete history and pending call policy for a resumed run. */
  recovery?: ToolLoopRecoveryPlan;
}

/** A pinned Skill is an explicit dependency, so host readiness failure pauses the task. */
export class AgentSkillBlockedError extends Error {
  constructor(
    public readonly details: {
      agentId: string;
      skillId: string;
      reasonCode: string;
      repairAction: AgentSkillRepairAction;
      selection: AgentSkillSelectionPlan;
    },
  ) {
    super("Pinned Application Skill is not ready");
    this.name = "AgentSkillBlockedError";
  }
}

export interface AgentToolLoopOptions {
  llm?: LlmClient;
  /** Provider requests Turns only; it never receives the local executor. */
  provider: ToolLoopProvider;
  /** Logical Model Transport provider id; distinct from Agent Runtime provider ids. */
  providerId?: string;
  /** Legacy static host-owned executor, retained for isolated tests and compatibility. */
  executor?: ToolLoopExecutor;
  /** Creates a host-owned executor bound to this run's advertised Skill ids. */
  executorFactory?: (scope: AgentToolLoopScope) => ToolLoopExecutor | Promise<ToolLoopExecutor>;
  /** Runs before the first Provider turn for pinned Skills only; it must never prepare/install. */
  preflightPinnedSkill?: (scope: AgentToolLoopScope) => void | Promise<void>;
  /** Production task-scoped gateway for SDK runtimes; it never enters Provider prompts. */
  workflowGatewayRuntime?: AgentWorkflowGatewayRuntime;
  maxTurns?: number;
  maxCallsPerTool?: number;
}

export interface AgentServiceOptions {
  llm?: LlmClient;
  providerId?: string;
  /** Trusted host seam, never loaded from a user manifest. */
  analyzer?: Analyzer;
  onAgentEvent?: (event: AgentBusEvent) => void;
  skillCatalog?: SkillCatalogProvider;
  onSkillActivation?: (event: AgentSkillActivationEvent) => void;
  toolLoop?: AgentToolLoopOptions;
  runtimeRegistry?: AgentRuntimeRegistry;
  workflowGateway?:
    | WorkflowToolGateway
    | ((
        input: AgentExecutionInput,
        policy?: AgentDescriptor["tools"],
      ) => WorkflowToolGateway | undefined);
  /** Preferred production seam. The legacy static gateway above remains test-compatible. */
  workflowGatewayRuntime?: AgentWorkflowGatewayRuntime;
  onRuntimeEvent?: (event: AgentRuntimeEvent) => void | Promise<void>;
}

const DEFAULT_STATE: AgentState = { version: 3, entries: {}, routePreferences: {} };
const DEFAULT_BINDING: AgentSkillBinding = { mode: "automatic" };

function descriptorManifest(descriptor: AgentDescriptor): DeclarativeManifest {
  return {
    agentManifest: 1,
    id: descriptor.id,
    name: descriptor.name,
    version: descriptor.version,
    category: descriptor.category,
    description: descriptor.description,
    match: descriptor.match,
    tools: descriptor.tools,
    parallelizable: descriptor.parallelizable,
    handoff: descriptor.handoff,
    model: descriptor.model,
    prompt: descriptor.prompt ?? "内置 Agent",
    runtime: descriptor.runtime,
  };
}

function validateManifest(manifest: unknown): asserts manifest is DeclarativeManifest {
  const candidate = manifest as Partial<DeclarativeManifest> | null;
  if (
    !candidate ||
    candidate.agentManifest !== 1 ||
    !candidate.id?.trim() ||
    !candidate.name?.trim() ||
    !candidate.version?.trim() ||
    !candidate.description?.trim() ||
    !candidate.prompt?.trim() ||
    !Array.isArray(candidate.category) ||
    candidate.category.some((category) => typeof category !== "string" || !category.trim()) ||
    (candidate.runtime !== undefined &&
      (!candidate.runtime ||
        typeof candidate.runtime !== "object" ||
        typeof candidate.runtime.provider !== "string" ||
        !candidate.runtime.provider.trim() ||
        (candidate.runtime.mode !== undefined &&
          candidate.runtime.mode !== "read-only" &&
          candidate.runtime.mode !== "workspace-write")))
  ) {
    throw new TypedError(
      "E_VALIDATION",
      "Agent 清单必须包含 agentManifest、id、名称、版本、分类、描述和 prompt",
    );
  }
}

function safeDirectoryName(id: string): string {
  const name = id.trim();
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === "." || name === "..") {
    throw new TypedError("E_VALIDATION", "Agent id 仅支持字母、数字、点、下划线和连字符");
  }
  return name;
}

export class AgentService implements AgentExecutionService {
  private state: AgentState;
  private registry = new AgentRegistry();
  private readonly plugins = new Map<string, Agent>();
  private readonly analyzer: Analyzer;
  private readonly router: Router;
  private readonly routePreferences: Map<string, string>;
  private readonly bus = new AgentBus();
  private readonly handoff = new HandoffController(3);
  private readonly receipts = new Map<string, Set<string>>();
  private readonly runtimeRegistry: AgentRuntimeRegistry;
  private readonly activeRuntimes = new Map<
    string,
    Set<{ provider: AgentRuntimeProvider; runId: string }>
  >();
  private readonly activeToolLoops = new Map<
    string,
    { executor: ToolLoopExecutor; cancelled: boolean; controller: AbortController; runId: string }
  >();
  private readonly activeTaskControllers = new Map<string, Set<AbortController>>();

  constructor(
    private readonly agentsDir: string,
    private readonly stateFile: string,
    private readonly options: AgentServiceOptions = {},
  ) {
    this.state = this.loadState();
    this.routePreferences = new Map(Object.entries(this.state.routePreferences));
    const llm = options.llm ?? options.toolLoop?.llm;
    const providerId = options.providerId ?? options.toolLoop?.providerId;
    this.router = new Router({ llm, providerId, preferences: this.routePreferences });
    this.analyzer =
      options.analyzer ??
      (llm
        ? createLlmAnalyzer(llm, { providerId })
        : {
            analyze: async () => {
              throw new TypedError("E_AUTH", "未配置 LLM Analyzer 或受控 Agent Runtime");
            },
          });
    if (options.onAgentEvent) this.bus.on("event", options.onAgentEvent);
    this.runtimeRegistry = options.runtimeRegistry ?? new AgentRuntimeRegistry();
    if (!options.runtimeRegistry && !this.runtimeRegistry.get("codex-local")) {
      this.runtimeRegistry.register(new CodexSdkRuntime());
    }
    if (!options.runtimeRegistry && !this.runtimeRegistry.get("claude-agent-sdk")) {
      // Claude requires an explicit host-selected API key/provider. The unconfigured
      // provider remains discoverable but fails closed with E_CLAUDE_AUTH_REQUIRED.
      this.runtimeRegistry.register(new ClaudeAgentSdkRuntime());
    }
    this.reload();
  }

  private loadState(): AgentState {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as
        AgentState | AgentStateV2 | AgentStateV1;
      if (parsed.version === 3 && parsed.entries && typeof parsed.entries === "object") {
        return {
          version: 3,
          entries: parsed.entries,
          routePreferences:
            parsed.routePreferences && typeof parsed.routePreferences === "object"
              ? Object.fromEntries(
                  Object.entries(parsed.routePreferences).filter(
                    ([keyword, agentId]) =>
                      keyword.length > 0 && typeof agentId === "string" && agentId.length > 0,
                  ),
                )
              : {},
        };
      }
      if (parsed.version === 2 && parsed.entries && typeof parsed.entries === "object") {
        return { version: 3, entries: parsed.entries, routePreferences: {} };
      }
      if (parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
        return {
          version: 3,
          entries: Object.fromEntries(
            Object.entries(parsed.entries).map(([id, entry]) => [
              id,
              { ...entry, binding: { ...DEFAULT_BINDING } },
            ]),
          ),
          routePreferences: {},
        };
      }
    } catch {
      // 首次使用按默认状态创建。
    }
    return { ...DEFAULT_STATE, entries: {}, routePreferences: {} };
  }

  private persist(): void {
    const directory = path.dirname(this.stateFile);
    fs.mkdirSync(directory, { recursive: true });
    const temporary = path.join(
      directory,
      `.${path.basename(this.stateFile)}.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      fs.writeFileSync(temporary, JSON.stringify(this.state, null, 2));
      fs.renameSync(temporary, this.stateFile);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  private stateOf(id: string): AgentStateEntry {
    const entry = this.state.entries[id];
    return entry
      ? { ...entry, binding: entry.binding ?? { ...DEFAULT_BINDING } }
      : { enabled: true, deleted: false, binding: { ...DEFAULT_BINDING } };
  }

  private bindingFor(id: string): AgentSkillBinding {
    return this.stateOf(id).binding ?? { ...DEFAULT_BINDING };
  }

  private userManifests(): DeclarativeManifest[] {
    if (!fs.existsSync(this.agentsDir)) return [];
    const manifests: DeclarativeManifest[] = [];
    for (const entry of fs.readdirSync(this.agentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestFile = path.join(this.agentsDir, entry.name, "manifest.json");
      if (!fs.existsSync(manifestFile)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as unknown;
        validateManifest(manifest);
        manifests.push(manifest);
      } catch {
        // 非法文件不进入运行时与管理列表，避免单个文件影响其他 Agent。
      }
    }
    return manifests;
  }

  private allEntries(): AgentEntryView[] {
    const builtins = createBuiltinAgents(this.analyzer).map((agent) => ({
      ...agent.descriptor,
      level: "builtin" as const,
      manifest: descriptorManifest(agent.descriptor),
    }));
    const users = this.userManifests().map((manifest) => ({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      category: manifest.category,
      description: manifest.description,
      level: "user" as const,
      manifest,
    }));
    const seen = new Set<string>();
    return [...builtins, ...users]
      .filter((entry) => (seen.has(entry.id) ? false : (seen.add(entry.id), true)))
      .map((entry) => {
        const state = this.stateOf(entry.id);
        return {
          ...entry,
          status: state.deleted ? "trashed" : state.enabled ? "enabled" : "disabled",
          binding: state.binding ?? { ...DEFAULT_BINDING },
        };
      });
  }

  private reload(): void {
    this.registry = new AgentRegistry();
    for (const builtin of createBuiltinAgents(this.analyzer)) {
      const state = this.stateOf(builtin.descriptor.id);
      if (!state.deleted && state.enabled) this.registry.register(builtin);
    }
    for (const plugin of this.plugins.values()) this.registry.register(plugin);
    for (const manifest of this.userManifests()) {
      const state = this.stateOf(manifest.id);
      if (!state.deleted && state.enabled)
        this.registry.register(loadDeclarative(manifest, this.analyzer));
    }
  }

  /** Explicit trusted-host entry point; never accepts renderer IPC/plugin auto-discovery. */
  async registerPlugin(file: string, options: LoadPluginFileOptions): Promise<void> {
    if (
      this.allEntries().some((entry) => entry.id === options.expectedAgentId) ||
      this.plugins.has(options.expectedAgentId)
    ) {
      throw new TypedError("E_VALIDATION", "Agent id 重复: " + options.expectedAgentId);
    }
    const agent = await loadPluginFile(file, options);
    try {
      // Recheck after asynchronous sandbox metadata import, including disabled manifests.
      if (
        this.registry.get(agent.descriptor.id) ||
        this.allEntries().some((entry) => entry.id === agent.descriptor.id)
      )
        throw new TypedError("E_VALIDATION", "Agent id 重复");
      this.registry.register(agent);
      this.plugins.set(agent.descriptor.id, agent);
    } catch (error) {
      await agent.deactivate?.();
      throw error;
    }
  }

  async unregisterPlugin(agentId: string): Promise<void> {
    const agent = this.plugins.get(agentId);
    if (!agent) return;
    this.registry.unregister(agentId);
    this.plugins.delete(agentId);
    await agent.deactivate?.();
  }

  list(): AgentEntryView[] {
    return this.allEntries();
  }

  setSkillBinding(id: string, binding: AgentSkillBinding): { ok: true } {
    if (!this.allEntries().some((entry) => entry.id === id)) {
      throw new TypedError("E_NOT_FOUND", "Agent 不存在");
    }
    if (binding.mode !== "pinned" && binding.mode !== "automatic" && binding.mode !== "none") {
      throw new TypedError("E_VALIDATION", "Skill 绑定模式无效");
    }
    const pinnedSkillId = binding.pinnedSkillId?.trim();
    if (binding.mode === "pinned" && !pinnedSkillId) {
      throw new TypedError("E_VALIDATION", "Pinned Skill 必须选择一个 Application Skill");
    }
    if (binding.mode !== "pinned" && pinnedSkillId) {
      throw new TypedError("E_VALIDATION", "只有 Pinned 模式可以保存 Skill id");
    }
    const previous = this.stateOf(id);
    this.state.entries[id] = {
      ...previous,
      binding:
        binding.mode === "pinned" ? { mode: "pinned", pinnedSkillId } : { mode: binding.mode },
    };
    this.persist();
    return { ok: true };
  }

  save(manifest: unknown): { id: string } {
    validateManifest(manifest);
    if (this.plugins.has(manifest.id))
      throw new TypedError("E_VALIDATION", "Agent id 已被插件占用");
    const existing = this.allEntries().find((entry) => entry.id === manifest.id);
    if (existing?.level === "builtin") throw new TypedError("E_CONFLICT", "不能覆盖内置 Agent");
    const directory = path.join(this.agentsDir, safeDirectoryName(manifest.id));
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2));
    const previous = this.stateOf(manifest.id);
    this.state.entries[manifest.id] = { enabled: previous.enabled, deleted: false };
    this.persist();
    this.reload();
    return { id: manifest.id };
  }

  setEnabled(id: string, enabled: boolean): { ok: true } {
    if (!this.allEntries().some((entry) => entry.id === id)) {
      throw new TypedError("E_NOT_FOUND", "Agent 不存在: " + id);
    }
    const state = this.stateOf(id);
    if (state.deleted) throw new TypedError("E_TASK_STATE", "回收站中的 Agent 请先恢复");
    this.state.entries[id] = { enabled, deleted: false };
    this.persist();
    this.reload();
    return { ok: true };
  }

  delete(id: string): { ok: true } {
    if (!this.allEntries().some((entry) => entry.id === id)) {
      throw new TypedError("E_NOT_FOUND", "Agent 不存在: " + id);
    }
    this.state.entries[id] = { enabled: false, deleted: true };
    this.persist();
    this.reload();
    return { ok: true };
  }

  restore(id: string): { ok: true } {
    if (!this.allEntries().some((entry) => entry.id === id)) {
      throw new TypedError("E_NOT_FOUND", "Agent 不存在: " + id);
    }
    this.state.entries[id] = { enabled: false, deleted: false };
    this.persist();
    this.reload();
    return { ok: true };
  }

  purge(id: string): { ok: true } {
    const entry = this.allEntries().find((item) => item.id === id);
    if (!entry) throw new TypedError("E_NOT_FOUND", "Agent 不存在: " + id);
    if (entry.level === "builtin")
      throw new TypedError("E_VALIDATION", "内置 Agent 不支持永久删除");
    fs.rmSync(path.join(this.agentsDir, safeDirectoryName(id)), { recursive: true, force: true });
    delete this.state.entries[id];
    this.persist();
    this.reload();
    return { ok: true };
  }

  export(id: string): string {
    const entry = this.allEntries().find((item) => item.id === id);
    if (!entry) throw new TypedError("E_NOT_FOUND", "Agent 不存在: " + id);
    return JSON.stringify(entry.manifest, null, 2);
  }

  import(content: string): { imported: number; conflicts: Array<{ id: string }> } {
    let manifest: unknown;
    try {
      manifest = JSON.parse(content);
    } catch {
      throw new TypedError("E_VALIDATION", "Agent 备份格式无效");
    }
    validateManifest(manifest);
    if (this.allEntries().some((entry) => entry.id === manifest.id && entry.status !== "trashed")) {
      return { imported: 0, conflicts: [{ id: manifest.id }] };
    }
    this.save(manifest);
    this.setEnabled(manifest.id, false);
    return { imported: 1, conflicts: [] };
  }

  async importDirectory(selectDirectory: () => Promise<string | null>): Promise<{
    canceled: boolean;
    imported: number;
    conflicts: Array<{ id: string }>;
    sourcePath?: string;
    id?: string;
  }> {
    const directory = await selectDirectory();
    if (!directory) return { canceled: true, imported: 0, conflicts: [] };
    const file = path.join(directory, "manifest.json");
    if (!fs.existsSync(file))
      throw new TypedError("E_NOT_FOUND", "Agent 文件夹必须包含 manifest.json");
    const result = this.import(fs.readFileSync(file, "utf8"));
    const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as DeclarativeManifest;
    return { canceled: false, ...result, sourcePath: directory, id: manifest.id };
  }

  async route(input: AgentExecutionInput): Promise<RouteDecision> {
    const controller = this.registerTaskController(input.taskId);
    try {
      const context = buildContext(input).ctx;
      const decision = await this.router.route(this.registry, context, {
        signal: controller.signal,
      });
      throwIfAborted(controller.signal);
      this.registry.resolve([...decision.primary, ...(decision.parallel ?? [])]);
      return decision;
    } finally {
      this.releaseTaskController(input.taskId, controller);
    }
  }

  overrideRoute(input: AgentExecutionInput, agentIds: string[], note?: string): RouteDecision {
    const selected = [...new Set(agentIds.map((id) => id.trim()))];
    if (selected.length === 0 || selected.some((id) => !id)) {
      throw new TypedError("E_VALIDATION", "Agent 选择不能为空");
    }
    const unavailable = selected.find((id) => !this.registry.get(id));
    if (unavailable) {
      throw new TypedError("E_NOT_FOUND", `Agent 不存在或未启用: ${unavailable}`);
    }
    this.registry.resolve(selected);
    return this.router.override(buildContext(input).ctx, selected, note);
  }

  commitRoutePreference(input: AgentExecutionInput, primaryAgentId: string): void {
    const agentId = primaryAgentId.trim();
    if (!agentId || !this.registry.get(agentId)) {
      throw new TypedError("E_NOT_FOUND", `Agent 不存在或未启用: ${agentId || primaryAgentId}`);
    }
    const keywords = [
      ...new Set((input.evidence.keywords ?? []).map((keyword) => keyword.trim())),
    ].filter(Boolean);
    if (keywords.length === 0) return;

    const nextPreferences = new Map(this.routePreferences);
    for (const keyword of keywords) nextPreferences.set(keyword, agentId);
    const previousState = this.state;
    this.state = {
      ...this.state,
      routePreferences: Object.fromEntries(nextPreferences),
    };
    try {
      this.persist();
    } catch (error) {
      this.state = previousState;
      throw error;
    }
    this.routePreferences.clear();
    for (const [keyword, preferredAgentId] of nextPreferences) {
      this.routePreferences.set(keyword, preferredAgentId);
    }
  }

  private async emitSkillActivation(
    input: AgentExecutionInput,
    event: AgentSkillActivationEvent,
  ): Promise<void> {
    await this.options.onSkillActivation?.(event);
    await input.onSkillActivation?.(event);
  }

  private selectionInput(agent: Agent, input: AgentExecutionInput) {
    return {
      agent: agent.descriptor,
      ticket: input.ticket,
      evidence: input.evidence,
      history: input.history,
    };
  }

  private blocked(
    agent: Agent,
    skillId: string,
    reasonCode: string,
    selection: AgentSkillSelectionPlan,
  ): AgentSkillBlockedError {
    const repairAction: AgentSkillRepairAction =
      reasonCode === "E_SKILL_GRANT_REQUIRED" || reasonCode === "E_SKILL_GRANT_INVALID"
        ? "grant_trust"
        : reasonCode === "E_SKILL_ENVIRONMENT_REQUIRED"
          ? "prepare_environment"
          : reasonCode === "E_SKILL_PYTHON_NOT_CONFIGURED" ||
              reasonCode === "E_SKILL_PYTHON_INVALID"
            ? "configure_python"
            : "rescan_or_fix_root";
    return new AgentSkillBlockedError({
      agentId: agent.descriptor.id,
      skillId,
      reasonCode,
      repairAction,
      selection,
    });
  }

  private async toolLoopSelection(
    agent: Agent,
    input: AgentExecutionInput,
  ): Promise<AgentSkillSelectionPlan> {
    const binding = this.bindingFor(agent.descriptor.id);
    if (binding.mode === "none") {
      return {
        mode: "none",
        selectionReason: "Agent is configured for no Application Skill.",
        catalogSize: 0,
        candidates: [],
        allowedSkillIds: [],
      };
    }

    const catalog = this.options.skillCatalog;
    if (!catalog) {
      const plan: AgentSkillSelectionPlan = {
        mode: binding.mode,
        selectionReason: "No Application Skill catalog is configured.",
        catalogSize: 0,
        candidates: [],
        allowedSkillIds: [],
        ...(binding.mode === "pinned" ? { pinnedSkillId: binding.pinnedSkillId } : {}),
      };
      if (binding.mode === "pinned" && binding.pinnedSkillId) {
        throw this.blocked(agent, binding.pinnedSkillId, "E_SKILL_NOT_FOUND", plan);
      }
      return plan;
    }

    let entries: SkillCatalogEntry[];
    try {
      entries = await catalog.list();
    } catch {
      if (binding.mode === "pinned" && binding.pinnedSkillId) {
        const plan: AgentSkillSelectionPlan = {
          mode: "pinned",
          selectionReason: "Pinned Application Skill catalog could not be read.",
          catalogSize: 0,
          candidates: [],
          allowedSkillIds: [],
          pinnedSkillId: binding.pinnedSkillId,
        };
        throw this.blocked(agent, binding.pinnedSkillId, "E_SKILL_NOT_FOUND", plan);
      }
      return {
        mode: "automatic",
        selectionReason: "Application Skill catalog is unavailable; continue without a Skill.",
        catalogSize: 0,
        candidates: [],
        allowedSkillIds: [],
      };
    }

    if (binding.mode === "pinned") {
      const skillId = binding.pinnedSkillId!;
      const entry = entries.find((candidate) => candidate.id === skillId);
      if (!entry) {
        const plan: AgentSkillSelectionPlan = {
          mode: "pinned",
          selectionReason: "Pinned Application Skill is no longer available from a ready Root.",
          catalogSize: entries.length,
          candidates: [],
          allowedSkillIds: [],
          pinnedSkillId: skillId,
        };
        throw this.blocked(agent, skillId, "E_SKILL_NOT_FOUND", plan);
      }
      return {
        mode: "pinned",
        selectionReason: "Pinned by the Agent configuration; no alternate Skill is advertised.",
        catalogSize: entries.length,
        candidates: [{ id: entry.id, name: entry.name, description: entry.description }],
        allowedSkillIds: [entry.id],
        pinnedSkillId: entry.id,
      };
    }

    const ranked = rankCatalogSkills(entries, this.selectionInput(agent, input), 20);
    return {
      mode: "automatic",
      selectionReason: ranked.length
        ? "Top deterministic metadata candidates matched Agent, ticket, evidence, and recent history."
        : "No relevant Application Skill candidate matched the available Agent and ticket evidence.",
      catalogSize: entries.length,
      candidates: ranked.map((candidate) => ({
        id: candidate.entry.id,
        name: candidate.entry.name,
        description: candidate.entry.description,
        score: candidate.score,
        matchedTerms: candidate.matchedTerms,
      })),
      allowedSkillIds: ranked.map((candidate) => candidate.entry.id),
    };
  }

  private async skillFor(agent: Agent, input: AgentExecutionInput) {
    const binding = this.bindingFor(agent.descriptor.id);
    const catalog = this.options.skillCatalog;
    if (!catalog || binding.mode === "none") return undefined;
    let selected: { entry: SkillCatalogEntry; score?: number; matchedTerms: string[] } | undefined;
    let catalogSize = 0;
    try {
      const entries = await catalog.list();
      catalogSize = entries.length;
      selected =
        binding.mode === "pinned"
          ? entries.find((entry) => entry.id === binding.pinnedSkillId)
            ? {
                entry: entries.find((entry) => entry.id === binding.pinnedSkillId)!,
                score: undefined,
                matchedTerms: ["pinned"],
              }
            : undefined
          : (selectCatalogSkill(entries, this.selectionInput(agent, input)) ?? undefined);
      if (!selected) {
        if (binding.mode === "pinned" && binding.pinnedSkillId) {
          const plan: AgentSkillSelectionPlan = {
            mode: "pinned",
            selectionReason: "Pinned Application Skill is no longer available from a ready Root.",
            catalogSize: entries.length,
            candidates: [],
            allowedSkillIds: [],
            pinnedSkillId: binding.pinnedSkillId,
          };
          throw this.blocked(agent, binding.pinnedSkillId, "E_SKILL_NOT_FOUND", plan);
        }
        return undefined;
      }
      const skill = await catalog.load(selected.entry, { scopeId: input.taskId });
      const activationId = skill.source.startsWith("application-skill:")
        ? skill.source.slice("application-skill:".length)
        : undefined;
      await this.emitSkillActivation(input, {
        taskId: input.taskId,
        agentId: agent.descriptor.id,
        status: "activated",
        mode: binding.mode,
        skillId: skill.id,
        skillVersion: skill.version,
        ...(activationId ? { activationId } : {}),
        sha256: skill.sha256,
      });
      return skill;
    } catch (error) {
      if (error instanceof AgentSkillBlockedError) {
        await this.emitSkillActivation(input, {
          taskId: input.taskId,
          agentId: agent.descriptor.id,
          status: "failed",
          mode: error.details.selection.mode,
          skillId: error.details.skillId,
          repairAction: error.details.repairAction,
          errorCode: error.details.reasonCode,
        });
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (binding.mode === "pinned" && binding.pinnedSkillId) {
        const plan: AgentSkillSelectionPlan = {
          mode: "pinned",
          selectionReason: "Pinned Application Skill could not be loaded from its Root.",
          catalogSize,
          candidates: [],
          allowedSkillIds: [],
          pinnedSkillId: binding.pinnedSkillId,
        };
        const blocked = this.blocked(agent, binding.pinnedSkillId, "E_SKILL_NOT_FOUND", plan);
        await this.emitSkillActivation(input, {
          taskId: input.taskId,
          agentId: agent.descriptor.id,
          status: "failed",
          mode: plan.mode,
          skillId: binding.pinnedSkillId,
          repairAction: blocked.details.repairAction,
          errorCode: blocked.details.reasonCode,
        });
        throw blocked;
      }
      log.warn(
        { agentId: agent.descriptor.id, error: message, skillId: selected?.entry.id },
        "动态 Skill 激活失败，降级为无 Skill 分析",
      );
      if (selected) {
        await this.emitSkillActivation(input, {
          taskId: input.taskId,
          agentId: agent.descriptor.id,
          status: "failed",
          mode: binding.mode,
          skillId: selected.entry.id,
        });
      }
      return undefined;
    }
  }

  private applicationSkillCapabilityAuthority(
    agent: Agent,
    input: AgentExecutionInput,
  ): { agentAllowList: ApplicationSkillCapability[]; taskGate: ApplicationSkillCapability[] } {
    const known = new Set<ApplicationSkillCapability>([
      "python",
      "network",
      "secrets",
      "externalProcess",
    ]);
    const declared = agent.descriptor.tools?.capabilities;
    const agentAllowList = (declared ?? ["python"]).filter(
      (capability): capability is ApplicationSkillCapability =>
        known.has(capability as ApplicationSkillCapability),
    );
    const taskGate = (input.applicationSkillTaskCapabilities ?? ["python"]).filter(
      (capability): capability is ApplicationSkillCapability => known.has(capability),
    );
    return {
      agentAllowList: [...new Set(agentAllowList)].sort(),
      taskGate: [...new Set(taskGate)].sort(),
    };
  }

  private runtimeGatewayFor(
    input: AgentExecutionInput,
    agent?: Agent,
  ): WorkflowToolGateway | undefined {
    if (!agent) return undefined;
    const configured = this.options.workflowGateway;
    const gateway =
      typeof configured === "function" ? configured(input, agent.descriptor.tools) : configured;
    if (!gateway) return undefined;
    const profileTools = input.providerProfileSnapshot?.mcpTools;
    const allowedTools = gateway.allowedTools.filter(
      (name) =>
        this.toolAllowed(agent, name, input.approvedReadTools) &&
        (!profileTools || profileTools.includes(name)),
    );
    return allowedTools.length
      ? { ...gateway, args: [...gateway.args], env: { ...gateway.env }, allowedTools }
      : undefined;
  }

  private workflowGatewayRuntime(): AgentWorkflowGatewayRuntime | undefined {
    return this.options.workflowGatewayRuntime ?? this.options.toolLoop?.workflowGatewayRuntime;
  }

  private async openRuntimeGateway(
    input: AgentExecutionInput,
    agent: Agent,
    runId: string,
  ): Promise<{ gateway?: WorkflowToolGateway; lease?: WorkflowGatewayLease }> {
    const runtime = this.workflowGatewayRuntime();
    if (!runtime) return { gateway: this.runtimeGatewayFor(input, agent) };
    const profileTools = input.providerProfileSnapshot?.mcpTools;
    const allowedTools = runtime.tools.filter(
      (name) => this.toolDeclared(agent, name) && (!profileTools || profileTools.includes(name)),
    );
    if (allowedTools.length === 0) return {};
    const lease = await runtime.open({
      taskId: input.taskId,
      runId,
      agentId: agent.descriptor.id,
      allowedTools,
      capabilityAuthority: this.applicationSkillCapabilityAuthority(agent, input),
      workflowAuthority: {
        approvedCapabilities: ["read", ...(input.workflowGatewayTaskCapabilities ?? [])],
        approvedGates: input.workflowGatewayApprovedGates ?? [],
        approvalRequiredTools: allowedTools.filter((name) =>
          this.toolRequiresApproval(agent, name),
        ),
        approvedTools: allowedTools.filter((name) =>
          (input.approvedReadTools ?? []).some((pattern) => this.toolPatternMatches(pattern, name)),
        ),
      },
    });
    return { gateway: lease.gateway, lease };
  }

  private runtimeProfileSnapshot(
    input: AgentExecutionInput,
    providerId: string,
  ): AgentExecutionInput["providerProfileSnapshot"] {
    const runtime = providerId.toLowerCase().includes("claude")
      ? "claude-agent-sdk"
      : providerId.toLowerCase().includes("codex")
        ? "codex-sdk"
        : undefined;
    return runtime && input.providerProfileSnapshot?.runtime === runtime
      ? input.providerProfileSnapshot
      : undefined;
  }

  private async emitRuntimeEvent(
    input: AgentExecutionInput,
    event: AgentRuntimeEvent,
  ): Promise<void> {
    await Promise.all([this.options.onRuntimeEvent?.(event), input.onRuntimeEvent?.(event)]);
  }

  private async analyzeWithRuntime(
    agent: Agent,
    context: AgentContext,
    input: AgentExecutionInput,
  ): Promise<AgentResult> {
    const runtimeConfig = agent.descriptor.runtime;
    if (!runtimeConfig) return agent.analyze(context);
    const provider = this.runtimeRegistry.get(runtimeConfig.provider);
    if (!provider) {
      throw new TypedError("E_NOT_FOUND", `Agent Runtime 不可用: ${runtimeConfig.provider}`);
    }
    const runtimeProfileSnapshot = this.runtimeProfileSnapshot(input, provider.id);
    const recovery = input.runtimeRecovery;
    const runId = recovery?.runId ?? `agent-${input.taskId}-${agent.descriptor.id}-${randomUUID()}`;
    const openedGateway = await this.openRuntimeGateway(input, agent, runId);
    const workflowGateway = openedGateway.gateway;
    const runtimeInput = {
      taskId: input.taskId,
      runId,
      agentId: agent.descriptor.id,
      prompt: [
        agent.descriptor.prompt ?? "",
        "你是 Workflow 中的只读 Agent。只能通过已提供的 Workflow MCP Gateway 调用 Jira、Skill、Python 和源码工具；不得绕过 Gateway 直接访问凭证或修改源码。",
        "请严格返回符合 AgentResult JSON contract 的 JSON，不要输出 Markdown 包裹。",
        JSON.stringify({
          ticket: context.ticket,
          evidence: context.evidence,
          history: context.history ?? [],
          sourceRepository: input.sourceRepository,
        }),
      ]
        .filter(Boolean)
        .join("\n\n"),
      sourceRepository: input.sourceRepository,
      ...(recovery?.threadId ? { threadId: recovery.threadId } : {}),
      sandboxMode: runtimeConfig.mode ?? "read-only",
      workingDirectory: input.sourceRepository?.path,
      outputSchema: {
        type: "object",
        required: ["agentId", "hypotheses", "suspects", "confidence", "evidenceRefs"],
      },
      workflowGateway,
      ...(runtimeProfileSnapshot
        ? {
            providerProfileSnapshot: {
              ...runtimeProfileSnapshot,
              mcpTools: workflowGateway?.allowedTools ?? [],
            },
          }
        : {}),
      onEvent: (event: AgentRuntimeEvent) => this.emitRuntimeEvent(input, event),
    };
    const controls = this.activeRuntimes.get(input.taskId) ?? new Set();
    const control = { provider, runId };
    controls.add(control);
    this.activeRuntimes.set(input.taskId, controls);
    const egressBoundary: "provider.run" | "provider.resume" =
      recovery && provider.resume ? "provider.resume" : "provider.run";
    const destinationClass: "codex" | "claude" | "model-transport" = provider.id.includes("claude")
      ? "claude"
      : provider.id.includes("codex")
        ? "codex"
        : "model-transport";
    const egressBase = {
      taskId: input.taskId,
      runId,
      providerId: provider.id,
      ...(runtimeProfileSnapshot
        ? {
            profileId: runtimeProfileSnapshot.profileId,
            snapshotId: runtimeProfileSnapshot.snapshotId,
          }
        : {}),
      boundary: egressBoundary,
      destinationClass,
      dataClasses: [
        "ticket-metadata",
        "evidence-summary",
        "source-metadata",
        "tool-input",
      ] as Array<"ticket-metadata" | "evidence-summary" | "source-metadata" | "tool-input">,
    };
    let result;
    try {
      await this.emitRuntimeEvent(input, {
        type: "egress.requested",
        ...egressBase,
        at: new Date().toISOString(),
      });
      await this.emitRuntimeEvent(input, {
        type: "egress.sent",
        ...egressBase,
        at: new Date().toISOString(),
      });
      result =
        recovery && provider.resume
          ? await provider.resume(runtimeInput, recovery.threadId)
          : await provider.execute(runtimeInput);
      await this.emitRuntimeEvent(input, {
        type: "egress.completed",
        ...egressBase,
        at: new Date().toISOString(),
      });
    } catch (error) {
      await this.emitRuntimeEvent(input, {
        type: "egress.failed",
        ...egressBase,
        at: new Date().toISOString(),
      });
      throw error;
    } finally {
      controls.delete(control);
      if (controls.size === 0) this.activeRuntimes.delete(input.taskId);
      await openedGateway.lease?.close();
    }
    const runtime = {
      providerId: provider.id,
      runId: result.runId,
      ...(result.threadId ? { threadId: result.threadId } : {}),
      status: result.status,
      ...(result.metadata ? { metadata: result.metadata } : {}),
    } as const;
    if (result.status !== "completed")
      throw new TypedError(
        "E_VALIDATION",
        `Agent Runtime 未成功完成: ${result.errorCode ?? result.status}`,
      );
    const parsed = parseResult(agent.descriptor.id, result.finalResponse);
    this.assertResult(parsed, context, agent.descriptor.id);
    this.recordRef(input.taskId, `runtime:${result.runId}`);
    return {
      ...parsed,
      runtime,
      evidenceRefs: [...parsed.evidenceRefs, `runtime:${result.runId}`],
    };
  }

  private async analyzeWithToolLoop(
    agent: Agent,
    context: AgentContext,
    input: AgentExecutionInput,
  ): Promise<AgentResult> {
    const toolLoop = this.options.toolLoop;
    if (!toolLoop) return agent.analyze(context);
    const requestedProvider = agent.descriptor.model?.provider;
    if (requestedProvider && requestedProvider !== toolLoop.providerId) {
      throw new TypedError(
        "E_VALIDATION",
        "Agent model.provider 与配置的 Tool Loop provider 不一致: " + requestedProvider,
      );
    }
    const runId = input.toolLoopRecovery?.resumable
      ? input.toolLoopRecovery.runId
      : `agent-${input.taskId}-${agent.descriptor.id}-${randomUUID()}`;
    const selection = await this.toolLoopSelection(agent, input);
    const scope: AgentToolLoopScope = {
      ...selection,
      taskId: input.taskId,
      runId,
      agentId: agent.descriptor.id,
      agentCategories: [...agent.descriptor.category],
      capabilityAuthority: this.applicationSkillCapabilityAuthority(agent, input),
      approvedReadTools: [...new Set(input.approvedReadTools ?? [])],
      ...(input.toolLoopRecovery?.resumable ? { recovery: input.toolLoopRecovery } : {}),
    };
    if (selection.mode === "pinned" && toolLoop.preflightPinnedSkill) {
      try {
        await toolLoop.preflightPinnedSkill(scope);
      } catch (error) {
        const blocked =
          error instanceof AgentSkillBlockedError
            ? error
            : this.blocked(
                agent,
                selection.pinnedSkillId!,
                "E_SKILL_RUNTIME_UNAVAILABLE",
                selection,
              );
        await this.emitSkillActivation(input, {
          taskId: input.taskId,
          agentId: agent.descriptor.id,
          status: "failed",
          mode: selection.mode,
          skillId: blocked.details.skillId,
          errorCode: blocked.details.reasonCode,
          repairAction: blocked.details.repairAction,
        });
        throw blocked;
      }
    }
    const hostExecutor = toolLoop.executorFactory
      ? await toolLoop.executorFactory(scope)
      : toolLoop.executor;
    if (!hostExecutor)
      throw new TypedError("E_INTERNAL", "Agent Tool Loop 缺少 Host Tool Executor");
    const executor = this.scopedExecutor(agent, hostExecutor, scope.approvedReadTools);
    const prompt = (agent.descriptor as unknown as { prompt?: string }).prompt ?? "";
    const control = { executor, cancelled: false, controller: new AbortController(), runId };
    this.activeToolLoops.set(input.taskId, control);
    let result;
    try {
      result = await runToolLoop({
        runId,
        taskId: input.taskId,
        provider: toolLoop.provider,
        executor,
        ...(toolLoop.maxTurns === undefined ? {} : { maxTurns: toolLoop.maxTurns }),
        ...(toolLoop.maxCallsPerTool === undefined
          ? {}
          : { maxCallsPerTool: toolLoop.maxCallsPerTool }),
        ...(input.toolLoopRecovery?.resumable ? { recovery: input.toolLoopRecovery } : {}),
        isCancelled: () => control.cancelled,
        signal: control.controller.signal,
        persistence: {
          append: async (event, privateEvent) => input.onToolLoopEvent?.(event, privateEvent),
        },
        onProviderTurn: async ({ phase, turn, providerId, fallbackUsed }) => {
          const destinationClass: "codex" | "claude" | "model-transport" =
            toolLoop.provider.constructor?.name?.toLowerCase().includes("claude")
              ? "claude"
              : "model-transport";
          await this.emitRuntimeEvent(input, {
            type:
              phase === "requested"
                ? "egress.requested"
                : phase === "sent"
                  ? "egress.sent"
                  : phase === "completed"
                    ? "egress.completed"
                    : "egress.failed",
            taskId: input.taskId,
            runId,
            providerId: providerId ?? toolLoop.providerId ?? "tool-loop",
            ...(fallbackUsed ? { fallbackUsed: [...fallbackUsed] } : {}),
            ...(input.providerProfileSnapshot
              ? {
                  profileId: input.providerProfileSnapshot.profileId,
                  snapshotId: input.providerProfileSnapshot.snapshotId,
                }
              : {}),
            boundary: "tool-loop.turn",
            destinationClass,
            dataClasses: ["ticket-metadata", "evidence-summary", "source-metadata", "tool-input"],
            at: new Date().toISOString(),
          });
          void turn;
        },
        initialMessages: [
          {
            role: "system",
            content: [
              prompt,
              `Advertised Application Skill metadata (maximum 20): ${JSON.stringify(selection.candidates)}`,
              "Only request list_skills, load_skill, read_skill_resource, or run_skill_script when needed. The host executes requests; do not claim activation or local execution until a successful Tool Result confirms it.",
              selection.mode === "automatic"
                ? "If a candidate load or script fails, you may choose another advertised candidate, continue read-only, or finish with no Skill. Never use an unadvertised Skill."
                : "The pinned Skill is the only advertised Skill. A failed Tool Result is not a successful activation; continue read-only only when the result permits it.",
              "Finish with the existing AgentResult JSON contract.",
            ]
              .filter(Boolean)
              .join("\n\n"),
          },
          {
            role: "user",
            content: JSON.stringify({
              ticket: context.ticket,
              evidence: context.evidence,
              history: context.history ?? [],
            }),
          },
        ],
      });
    } finally {
      if (this.activeToolLoops.get(input.taskId) === control)
        this.activeToolLoops.delete(input.taskId);
    }
    if (result.status !== "completed")
      throw new TypedError("E_VALIDATION", `Agent Tool Loop 未完成: ${result.stopReason}`);
    const parsed = parseResult(agent.descriptor.id, result.lastAssistantText);
    this.assertResult(parsed, context, agent.descriptor.id);
    this.recordRef(input.taskId, `tool-loop:${result.runId}`);
    return { ...parsed, evidenceRefs: [...parsed.evidenceRefs, `tool-loop:${result.runId}`] };
  }

  evidenceRefs(taskId: string): readonly string[] {
    return Object.freeze([...(this.receipts.get(taskId) ?? [])]);
  }

  private recordRef(taskId: string, ref: string): void {
    const refs = this.receipts.get(taskId) ?? new Set<string>();
    refs.add(ref);
    this.receipts.set(taskId, refs);
  }

  private assertResult(result: AgentResult, context: AgentContext, expectedAgentId: string): void {
    if (result && typeof result === "object" && "runtime" in result)
      throw new TypedError("E_VALIDATION", "Agent 不得自行声明宿主 runtime 回执");
    const issues = validateResult(result, context, expectedAgentId);
    if (issues.length)
      throw new TypedError(
        "E_VALIDATION",
        "AgentResult 校验失败: " +
          issues.map((issue) => `${issue.path}: ${issue.message}`).join("; "),
      );
  }

  private toolPatternMatches(pattern: string, name: string): boolean {
    return pattern === name || (pattern.endsWith(".*") && name.startsWith(pattern.slice(0, -1)));
  }

  private toolDeclared(agent: Agent, name: string): boolean {
    const policy = agent.descriptor.tools;
    return (
      Boolean(policy?.allow?.some((pattern) => this.toolPatternMatches(pattern, name))) &&
      !policy?.deny?.some((pattern) => this.toolPatternMatches(pattern, name))
    );
  }

  private toolRequiresApproval(agent: Agent, name: string): boolean {
    return Boolean(
      agent.descriptor.tools?.requiresApproval?.some((pattern) =>
        this.toolPatternMatches(pattern, name),
      ),
    );
  }

  private toolAllowed(
    agent: Agent,
    name: string,
    approvedReadTools: readonly string[] = [],
  ): boolean {
    return (
      this.toolDeclared(agent, name) &&
      (!this.toolRequiresApproval(agent, name) ||
        approvedReadTools.some((pattern) => this.toolPatternMatches(pattern, name)))
    );
  }

  private scopedExecutor(
    agent: Agent,
    host: ToolLoopExecutor,
    approvedReadTools: readonly string[] = [],
  ): ToolLoopExecutor {
    return {
      describeCall: (call, ctx) =>
        this.toolAllowed(agent, call.name, approvedReadTools)
          ? (host.describeCall?.(call, ctx) ?? { kind: "script", idempotent: false })
          : { kind: "read", idempotent: true },
      execute: (call, ctx) =>
        this.toolAllowed(agent, call.name, approvedReadTools)
          ? host.execute(call, ctx)
          : Promise.resolve({
              callId: call.callId,
              toolName: call.name,
              kind: "read",
              ok: false,
              summary: "Agent 工具权限拒绝",
              errorCode: "E_PERMISSION",
              retryable: false,
            }),
      cancel: (ctx) => host.cancel?.(ctx),
    };
  }

  private registerTaskController(taskId: string): AbortController {
    const controller = new AbortController();
    const controllers = this.activeTaskControllers.get(taskId) ?? new Set<AbortController>();
    controllers.add(controller);
    this.activeTaskControllers.set(taskId, controllers);
    return controller;
  }

  private releaseTaskController(taskId: string, controller: AbortController): void {
    const controllers = this.activeTaskControllers.get(taskId);
    if (!controllers) return;
    controllers.delete(controller);
    if (controllers.size === 0) this.activeTaskControllers.delete(taskId);
  }

  cancelTask(taskId: string): void {
    for (const controller of this.activeTaskControllers.get(taskId) ?? []) {
      controller.abort();
    }
    const control = this.activeToolLoops.get(taskId);
    if (control) {
      control.cancelled = true;
      control.controller.abort();
      try {
        control.executor.cancel?.({ runId: control.runId, taskId });
      } catch {
        // The running Tool Loop observes cancellation and records interruption; never widen cleanup.
      }
    }
    for (const { provider, runId } of this.activeRuntimes.get(taskId) ?? []) {
      void provider.cancel(runId).catch((error) => {
        log.warn({ taskId, runId, error }, "Agent Runtime 取消失败");
      });
    }
  }

  async analyze(input: AgentExecutionInput, agentIds: string[]): Promise<AgentResult[]> {
    if (!agentIds.length) throw new TypedError("E_VALIDATION", "Agent 选择不能为空");
    const controller = this.registerTaskController(input.taskId);
    try {
      const selected = this.registry.resolve([...new Set(agentIds)]);
      const capabilities = Object.fromEntries(
        this.registry.list().map((descriptor) => [descriptor.id, descriptor.handoff]),
      );
      const results = new Map<string, AgentResult>();
      const executed = new Map<string, Promise<AgentResult>>();
      const run = (agent: Agent, chainInput: AgentExecutionInput): Promise<AgentResult> => {
        const cached = executed.get(agent.descriptor.id);
        if (cached) return cached;
        const flight = Promise.resolve().then(async () => {
          const context = buildContext({
            ...chainInput,
            tools: { sourceRepository: chainInput.sourceRepository },
          }).ctx;
          this.bus.emitEvent({
            type: "agent.start",
            agentId: agent.descriptor.id,
            taskId: input.taskId,
          });
          try {
            let result: AgentResult;
            if (this.plugins.has(agent.descriptor.id)) {
              result = await agent.analyze(context, { signal: controller.signal });
              this.assertResult(result, context, agent.descriptor.id);
            } else if (agent.descriptor.runtime)
              result = await this.analyzeWithRuntime(agent, context, chainInput);
            else if (this.options.toolLoop)
              result = await this.analyzeWithToolLoop(agent, context, chainInput);
            else {
              const skill = await this.skillFor(agent, chainInput);
              const enriched = skill
                ? buildContext({ ...chainInput, tools: context.tools, skills: [skill] }).ctx
                : context;
              result = await agent.analyze(enriched, { signal: controller.signal });
              this.assertResult(result, enriched, agent.descriptor.id);
              if (skill) {
                this.recordRef(input.taskId, `skill:${skill.id}`);
                this.recordRef(input.taskId, `skill:${skill.id}@${skill.sha256.slice(0, 12)}`);
              }
            }
            throwIfAborted(controller.signal);
            this.bus.emitEvent({
              type: "agent.finish",
              agentId: agent.descriptor.id,
              taskId: input.taskId,
              confidence: result.confidence,
            });
            return result;
          } catch (error) {
            this.bus.emitEvent({
              type: "agent.error",
              agentId: agent.descriptor.id,
              taskId: input.taskId,
              error: error instanceof Error ? error.message : String(error),
            });
            throw error;
          }
        });
        executed.set(agent.descriptor.id, flight);
        return flight;
      };
      // Serial orchestration honors non-parallelizable manifests and deterministic handoff order.
      for (const initial of selected) {
        let agent = initial;
        let chain = [initial.descriptor.id];
        let chainInput = input;
        while (true) {
          const result = await run(agent, chainInput);
          const request = result.handoffRequest;
          if (!request) {
            results.set(agent.descriptor.id, result);
            break;
          }
          const decision = this.handoff.request(
            agent.descriptor.id,
            request.toAgentId,
            capabilities,
            chain,
            request.reason,
          );
          if (!decision.accepted)
            throw new TypedError("E_PERMISSION", "Agent 移交被拒: " + decision.reason);
          chain = decision.chain;
          this.bus.emitEvent({
            type: "agent.handoff",
            taskId: input.taskId,
            fromAgentId: agent.descriptor.id,
            toAgentId: request.toAgentId,
            chain,
          });
          agent = this.registry.resolve([request.toAgentId])[0]!;
          chainInput = {
            ...input,
            history: [
              ...(input.history ?? []),
              {
                at: new Date().toISOString(),
                actor: "ai",
                note: `Handoff: ${request.reason}; ${JSON.stringify(request.payload)}`,
              },
            ],
          };
        }
      }
      return [...results.values()];
    } finally {
      this.releaseTaskController(input.taskId, controller);
    }
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted", "AbortError");
}
