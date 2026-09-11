import * as fs from "fs";
import { randomUUID } from "crypto";
import * as path from "path";
import { TypedError, type ApplicationSkillCapability } from "@mx/shared-ipc";
import type { ProviderProfileSnapshot } from "@mx/core-config";
import { createLogger } from "@mx/shared-telemetry";
import {
  AgentRegistry,
  Router,
  buildContext,
  createBuiltinAgents,
  loadDeclarative,
  parseResult,
  runToolLoop,
  AgentRuntimeRegistry,
  CodexSdkRuntime,
  ClaudeAgentSdkRuntime,
} from "@mx/agent-runtime";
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
  WorkflowToolGateway,
} from "@mx/agent-runtime";
import type { DeclarativeManifest } from "@mx/agent-runtime";
import {
  rankCatalogSkills,
  selectCatalogSkill,
  type SkillCatalogEntry,
  type SkillCatalogProvider,
} from "./agent-skill-catalog";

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

interface AgentState {
  version: 2;
  entries: Record<string, AgentStateEntry>;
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
  analyze(input: AgentExecutionInput, agentIds: string[]): Promise<AgentResult[]>;
  /** Cancels only an in-memory executor instance registered for this task. */
  cancelTask?(taskId: string): void;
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
  capabilityAuthority: {
    agentAllowList: ApplicationSkillCapability[];
    taskGate: ApplicationSkillCapability[];
  };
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
  maxTurns?: number;
  maxCallsPerTool?: number;
}

export interface AgentServiceOptions {
  skillCatalog?: SkillCatalogProvider;
  onSkillActivation?: (event: AgentSkillActivationEvent) => void;
  toolLoop?: AgentToolLoopOptions;
  runtimeRegistry?: AgentRuntimeRegistry;
  workflowGateway?:
    WorkflowToolGateway | ((input: AgentExecutionInput) => WorkflowToolGateway | undefined);
  onRuntimeEvent?: (event: AgentRuntimeEvent) => void | Promise<void>;
}

const DEFAULT_STATE: AgentState = { version: 2, entries: {} };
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

function resultFor(agent: Agent, ctx: AgentContext): AgentResult {
  const summary = ctx.evidence.summary || ctx.ticket.description || ctx.ticket.title;
  const sourceRepository = (
    ctx.tools as { sourceRepository?: { id: string; path: string } } | undefined
  )?.sourceRepository;
  const suspects = (ctx.evidence.stackFrames ?? [])
    .map((frame) => {
      const match = frame.match(/(.+\.(?:kt|java|ts|tsx|js|jsx|py|cpp|c|m|mm)):(\d+)/);
      if (!match || !sourceRepository) return null;
      const candidate = match[1].replace(/^\/+/, "");
      const absolute = path.resolve(sourceRepository.path, candidate);
      if (
        !absolute.startsWith(path.resolve(sourceRepository.path) + path.sep) ||
        !fs.existsSync(absolute)
      ) {
        return null;
      }
      return {
        repoId: sourceRepository.id,
        file: path.relative(sourceRepository.path, absolute),
        line: Number(match[2]),
        hitBy: "symbol" as const,
        score: 0.7,
        evidence: frame,
      };
    })
    .filter((suspect): suspect is NonNullable<typeof suspect> => suspect !== null);
  const skillRefs = (ctx.skills ?? []).map(
    (skill) => `skill:${skill.id}@${skill.sha256.slice(0, 12)}`,
  );
  const evidenceRefs = ["summary", `ticket:${ctx.ticket.key}`, ...skillRefs];
  const skillSummary = ctx.skills?.length
    ? `，已动态加载 Skill：${ctx.skills.map((skill) => skill.id).join("、")}`
    : "";
  return {
    agentId: agent.descriptor.id,
    hypotheses: [
      {
        id: `${agent.descriptor.id}-H1`,
        statement: `${agent.descriptor.name}：${summary}`,
        confidence: 0.55,
        evidenceRefs: ["summary"],
        excluded: false,
      },
    ],
    suspects,
    planDraft: {
      strategy: `${agent.descriptor.name}只读分析`,
      summary: `${agent.descriptor.name}已根据工单证据和已选源码目录完成分析${skillSummary}。`,
      rootCause: summary,
      files: suspects.map((suspect) => suspect.file),
      risk: "当前为本地确定性 Agent 执行结果；请在 G1 人工确认前复核。",
      testPlan: "根据复现步骤补充针对性回归验证。",
    },
    confidence: 0.55,
    evidenceRefs,
  };
}

function createLocalAnalyzer(): Analyzer {
  return { analyze: async (agent, ctx) => resultFor(agent, ctx) };
}

export class AgentService implements AgentExecutionService {
  private state: AgentState;
  private registry = new AgentRegistry();
  private readonly analyzer = createLocalAnalyzer();
  private readonly router = new Router();
  private readonly runtimeRegistry: AgentRuntimeRegistry;
  private readonly activeRuntimes = new Map<
    string,
    Set<{ provider: AgentRuntimeProvider; runId: string }>
  >();
  private readonly activeToolLoops = new Map<
    string,
    { executor: ToolLoopExecutor; cancelled: boolean; runId: string }
  >();

  constructor(
    private readonly agentsDir: string,
    private readonly stateFile: string,
    private readonly options: AgentServiceOptions = {},
  ) {
    this.state = this.loadState();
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
        AgentState | AgentStateV1;
      if (parsed.version === 2 && parsed.entries && typeof parsed.entries === "object") {
        return parsed;
      }
      if (parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
        return {
          version: 2,
          entries: Object.fromEntries(
            Object.entries(parsed.entries).map(([id, entry]) => [
              id,
              { ...entry, binding: { ...DEFAULT_BINDING } },
            ]),
          ),
        };
      }
    } catch {
      // 首次使用按默认状态创建。
    }
    return { ...DEFAULT_STATE, entries: {} };
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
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
    for (const manifest of this.userManifests()) {
      const state = this.stateOf(manifest.id);
      if (!state.deleted && state.enabled)
        this.registry.register(loadDeclarative(manifest, this.analyzer));
    }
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
    const context = buildContext(input).ctx;
    return this.router.route(this.registry, context);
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

  private runtimeGatewayFor(input: AgentExecutionInput): WorkflowToolGateway | undefined {
    const gateway = this.options.workflowGateway;
    return typeof gateway === "function" ? gateway(input) : gateway;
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
      workflowGateway: this.runtimeGatewayFor(input),
      ...(runtimeProfileSnapshot ? { providerProfileSnapshot: runtimeProfileSnapshot } : {}),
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
    await this.emitRuntimeEvent(input, {
      type: "egress.requested",
      ...egressBase,
      at: new Date().toISOString(),
    });
    let result;
    try {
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
    }
    const runtime = {
      providerId: provider.id,
      runId: result.runId,
      ...(result.threadId ? { threadId: result.threadId } : {}),
      status: result.status,
      ...(result.metadata ? { metadata: result.metadata } : {}),
    } as const;
    if (result.status !== "completed") {
      return {
        agentId: agent.descriptor.id,
        runtime,
        hypotheses: [],
        suspects: [],
        confidence: 0,
        evidenceRefs: [`runtime:${result.runId}`, `runtime:${result.errorCode ?? result.status}`],
      };
    }
    try {
      const parsed = parseResult(agent.descriptor.id, result.finalResponse);
      return {
        ...parsed,
        runtime,
        evidenceRefs: [...parsed.evidenceRefs, `runtime:${result.runId}`],
      };
    } catch (error) {
      log.warn(
        { agentId: agent.descriptor.id, runId: result.runId, error },
        "Agent Runtime 未返回合法 AgentResult",
      );
      return {
        agentId: agent.descriptor.id,
        runtime: { ...runtime, status: "failed" },
        hypotheses: [],
        suspects: [],
        confidence: 0,
        evidenceRefs: [`runtime:${result.runId}`, "runtime:invalid-agent-result"],
      };
    }
  }

  private async analyzeWithToolLoop(
    agent: Agent,
    context: AgentContext,
    input: AgentExecutionInput,
  ): Promise<AgentResult> {
    const toolLoop = this.options.toolLoop;
    if (!toolLoop) return agent.analyze(context);
    const runId = input.toolLoopRecovery?.resumable
      ? input.toolLoopRecovery.runId
      : `agent-${input.taskId}-${agent.descriptor.id}-${randomUUID()}`;
    const selection = await this.toolLoopSelection(agent, input);
    const scope: AgentToolLoopScope = {
      ...selection,
      taskId: input.taskId,
      runId,
      agentId: agent.descriptor.id,
      capabilityAuthority: this.applicationSkillCapabilityAuthority(agent, input),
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
    const executor = toolLoop.executorFactory
      ? await toolLoop.executorFactory(scope)
      : toolLoop.executor;
    if (!executor) throw new TypedError("E_INTERNAL", "Agent Tool Loop 缺少 Host Tool Executor");
    const prompt = (agent.descriptor as unknown as { prompt?: string }).prompt ?? "";
    const control = { executor, cancelled: false, runId };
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
    if (result.status === "failed") {
      log.warn(
        { agentId: agent.descriptor.id, runId: result.runId, stopReason: result.stopReason },
        "配置的 Tool Loop Provider 不可用，不以本地 Analyzer 掩盖失败",
      );
      return {
        agentId: agent.descriptor.id,
        hypotheses: [],
        suspects: [],
        confidence: 0,
        evidenceRefs: [`tool-loop:${result.runId}`, `tool-loop:${result.stopReason}`],
      };
    }
    try {
      const parsed = parseResult(agent.descriptor.id, result.lastAssistantText);
      return { ...parsed, evidenceRefs: [...parsed.evidenceRefs, `tool-loop:${result.runId}`] };
    } catch (error) {
      log.warn(
        { agentId: agent.descriptor.id, runId: result.runId, stopReason: result.stopReason, error },
        "Tool Loop 未返回可解析的 AgentResult，不以本地 Analyzer 掩盖 Provider 输出错误",
      );
      return {
        agentId: agent.descriptor.id,
        hypotheses: [],
        suspects: [],
        confidence: 0,
        evidenceRefs: [`tool-loop:${result.runId}`, "tool-loop:invalid-agent-result"],
      };
    }
  }

  cancelTask(taskId: string): void {
    const control = this.activeToolLoops.get(taskId);
    if (control) {
      control.cancelled = true;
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
    const context = buildContext({
      ...input,
      tools: { sourceRepository: input.sourceRepository },
    }).ctx;
    const agents = this.registry.resolve(agentIds);
    return Promise.all(
      agents.map(async (agent) => {
        if (agent.descriptor.runtime) return this.analyzeWithRuntime(agent, context, input);
        if (this.options.toolLoop) return this.analyzeWithToolLoop(agent, context, input);
        const skill = await this.skillFor(agent, input);
        const local = await agent.analyze(skill ? { ...context, skills: [skill] } : context);
        return { ...local, evidenceRefs: [...local.evidenceRefs, "tool-loop:not-configured"] };
      }),
    );
  }
}
