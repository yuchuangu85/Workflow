import * as fs from "fs";
import { randomUUID } from "crypto";
import * as path from "path";
import { TypedError } from "@mx/shared-ipc";
import { createLogger } from "@mx/shared-telemetry";
import {
  AgentRegistry,
  Router,
  buildContext,
  createBuiltinAgents,
  loadDeclarative,
  parseResult,
  runToolLoop,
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
} from "@mx/agent-runtime";
import type { DeclarativeManifest } from "@mx/agent-runtime";
import {
  selectCatalogSkill,
  type SkillCatalogProvider,
} from "./agent-skill-catalog";

const log = createLogger("app.agent-service");

export interface AgentEntryView {
  id: string;
  name: string;
  version: string;
  category: string[];
  description: string;
  level: "builtin" | "user";
  status: "enabled" | "disabled" | "trashed";
  manifest: DeclarativeManifest;
}

interface AgentState {
  version: 1;
  entries: Record<string, { enabled: boolean; deleted: boolean }>;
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
  /** The TaskRunner persists each loop event before the Provider can receive a later Turn. */
  onToolLoopEvent?: (event: ToolLoopEvent) => void | Promise<void>;
}

export interface AgentExecutionService {
  route(input: AgentExecutionInput): Promise<RouteDecision>;
  analyze(input: AgentExecutionInput, agentIds: string[]): Promise<AgentResult[]>;
}

export interface AgentSkillSelectionEvent {
  taskId: string;
  agentId: string;
  status: "selected" | "none" | "error";
  catalogSize?: number;
  skillId?: string;
  skillVersion?: string;
  source?: string;
  sha256?: string;
  score?: number;
  matchedTerms?: string[];
  scripts?: Array<{ path: string; sha256: string; size: number }>;
  error?: string;
}

export interface AgentToolLoopOptions {
  /** Provider requests Turns only; it never receives the local executor. */
  provider: ToolLoopProvider;
  /** Host-owned executor; Issue #6 wires this to read-only Application Skill operations. */
  executor: ToolLoopExecutor;
  maxTurns?: number;
  maxCallsPerTool?: number;
}

export interface AgentServiceOptions {
  skillCatalog?: SkillCatalogProvider;
  onSkillSelection?: (event: AgentSkillSelectionEvent) => void;
  toolLoop?: AgentToolLoopOptions;
}

const DEFAULT_STATE: AgentState = { version: 1, entries: {} };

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
    prompt: "内置 Agent",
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
    candidate.category.some((category) => typeof category !== "string" || !category.trim())
  ) {
    throw new TypedError("E_VALIDATION", "Agent 清单必须包含 agentManifest、id、名称、版本、分类、描述和 prompt");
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
  const sourceRepository = (ctx.tools as { sourceRepository?: { id: string; path: string } } | undefined)
    ?.sourceRepository;
  const suspects = (ctx.evidence.stackFrames ?? [])
    .map((frame) => {
      const match = frame.match(/(.+\.(?:kt|java|ts|tsx|js|jsx|py|cpp|c|m|mm)):(\d+)/);
      if (!match || !sourceRepository) return null;
      const candidate = match[1].replace(/^\/+/, "");
      const absolute = path.resolve(sourceRepository.path, candidate);
      if (!absolute.startsWith(path.resolve(sourceRepository.path) + path.sep) || !fs.existsSync(absolute)) {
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

  constructor(
    private readonly agentsDir: string,
    private readonly stateFile: string,
    private readonly options: AgentServiceOptions = {},
  ) {
    this.state = this.loadState();
    this.reload();
  }

  private loadState(): AgentState {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as AgentState;
      if (parsed.version === 1 && parsed.entries) return parsed;
    } catch {
      // 首次使用按默认状态创建。
    }
    return { ...DEFAULT_STATE, entries: {} };
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
  }

  private stateOf(id: string): { enabled: boolean; deleted: boolean } {
    return this.state.entries[id] ?? { enabled: true, deleted: false };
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
      if (!state.deleted && state.enabled) this.registry.register(loadDeclarative(manifest, this.analyzer));
    }
  }

  list(): AgentEntryView[] {
    return this.allEntries();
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
    if (entry.level === "builtin") throw new TypedError("E_VALIDATION", "内置 Agent 不支持永久删除");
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
    if (!fs.existsSync(file)) throw new TypedError("E_NOT_FOUND", "Agent 文件夹必须包含 manifest.json");
    const result = this.import(fs.readFileSync(file, "utf8"));
    const manifest = JSON.parse(fs.readFileSync(file, "utf8")) as DeclarativeManifest;
    return { canceled: false, ...result, sourcePath: directory, id: manifest.id };
  }

  async route(input: AgentExecutionInput): Promise<RouteDecision> {
    const context = buildContext(input).ctx;
    return this.router.route(this.registry, context);
  }

  private async skillFor(agent: Agent, input: AgentExecutionInput) {
    const catalog = this.options.skillCatalog;
    if (!catalog) return undefined;
    try {
      const entries = await catalog.list();
      const selection = selectCatalogSkill(entries, {
        agent: agent.descriptor,
        ticket: input.ticket,
        evidence: input.evidence,
        history: input.history,
      });
      if (!selection) {
        this.options.onSkillSelection?.({
          taskId: input.taskId,
          agentId: agent.descriptor.id,
          status: "none",
          catalogSize: entries.length,
        });
        return undefined;
      }
      const skill = await catalog.load(selection.entry, { scopeId: input.taskId });
      this.options.onSkillSelection?.({
        taskId: input.taskId,
        agentId: agent.descriptor.id,
        status: "selected",
        catalogSize: entries.length,
        skillId: skill.id,
        skillVersion: skill.version,
        source: skill.source,
        sha256: skill.sha256,
        score: selection.score,
        matchedTerms: selection.matchedTerms,
        scripts: skill.scripts?.map(({ path, sha256, size }) => ({ path, sha256, size })),
      });
      return skill;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.warn({ agentId: agent.descriptor.id, error: message }, "动态 Skill 加载失败，降级为无 Skill 分析");
      this.options.onSkillSelection?.({
        taskId: input.taskId,
        agentId: agent.descriptor.id,
        status: "error",
        error: message,
      });
      return undefined;
    }
  }

  private async analyzeWithToolLoop(
    agent: Agent,
    context: AgentContext,
    input: AgentExecutionInput,
  ): Promise<AgentResult> {
    const toolLoop = this.options.toolLoop;
    if (!toolLoop) return agent.analyze(context);
    const prompt = (agent.descriptor as unknown as { prompt?: string }).prompt ?? "";
    const result = await runToolLoop({
      runId: `agent-${input.taskId}-${agent.descriptor.id}-${randomUUID()}`,
      taskId: input.taskId,
      provider: toolLoop.provider,
      executor: toolLoop.executor,
      ...(toolLoop.maxTurns === undefined ? {} : { maxTurns: toolLoop.maxTurns }),
      ...(toolLoop.maxCallsPerTool === undefined ? {} : { maxCallsPerTool: toolLoop.maxCallsPerTool }),
      persistence: { append: async (event) => input.onToolLoopEvent?.(event) },
      initialMessages: [
        {
          role: "system",
          content: [
            prompt,
            "Only request list_skills, load_skill, or read_skill_resource when needed. The host executes requests; do not claim local execution.",
            "Finish with the existing AgentResult JSON contract.",
          ]
            .filter(Boolean)
            .join("\n\n"),
        },
        {
          role: "user",
          content: JSON.stringify({ ticket: context.ticket, evidence: context.evidence, history: context.history ?? [] }),
        },
      ],
    });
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

  async analyze(input: AgentExecutionInput, agentIds: string[]): Promise<AgentResult[]> {
    const context = buildContext({ ...input, tools: { sourceRepository: input.sourceRepository } }).ctx;
    const agents = this.registry.resolve(agentIds);
    return Promise.all(
      agents.map(async (agent) => {
        if (this.options.toolLoop) return this.analyzeWithToolLoop(agent, context, input);
        const skill = await this.skillFor(agent, input);
        const local = await agent.analyze(skill ? { ...context, skills: [skill] } : context);
        return { ...local, evidenceRefs: [...local.evidenceRefs, "tool-loop:not-configured"] };
      }),
    );
  }
}
