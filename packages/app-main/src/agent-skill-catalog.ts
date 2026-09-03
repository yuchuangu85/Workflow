import { createHash } from "crypto";
import * as os from "os";
import * as path from "path";
import type { AgentSkillContext, EvidenceBundle } from "@mx/agent-runtime";
import type { ToolCallRequest, ToolCallResult } from "@mx/mcp-client";
import {
  ApplicationSkillCatalog,
  type ApplicationSkillRootStoreReader,
} from "./application-skill-catalog";
import { ApplicationSkillActivationService } from "./application-skill-activation";

export interface SkillCatalogEntry {
  id: string;
  name: string;
  description: string;
  source: string;
}

export interface SkillCatalogLoadOptions {
  /** Task/run identity scopes an immutable local Application Skill snapshot. */
  scopeId?: string;
}

export interface SkillCatalogProvider {
  list(): Promise<SkillCatalogEntry[]>;
  load(entry: SkillCatalogEntry, options?: SkillCatalogLoadOptions): Promise<AgentSkillContext>;
}

/** @deprecated Use ApplicationSkillRootStoreReader for the catalog boundary. */
export type SkillRootStoreReader = ApplicationSkillRootStoreReader;

export interface SkillMcpToolEntry {
  serverId: string;
  tool: string;
  enabled: boolean;
}

/** Agent Skill Loader 只需要 MCP 的只读工具目录与调用面，测试无需启动真实子进程。 */
export interface SkillMcpClient {
  listTools(filter?: { serverId?: string; enabledOnly?: boolean }): SkillMcpToolEntry[];
  call(request: ToolCallRequest): Promise<ToolCallResult>;
}

/**
 * Read-only Agent provider backed by the explicit-root catalog. The catalog
 * re-scans before every list/load operation, so an entry cannot survive a
 * disabled Root, a conflict, a path escape, or a changed package on disk.
 */
export class LocalSkillRootProvider implements SkillCatalogProvider {
  private readonly catalog: ApplicationSkillCatalog;
  private readonly activation: ApplicationSkillActivationService;

  constructor(
    roots: SkillRootStoreReader,
    options: { maxSkillBytes?: number; snapshotsRoot?: string } = {},
  ) {
    this.catalog = new ApplicationSkillCatalog(roots, { maxSkillBytes: options.maxSkillBytes ?? DEFAULT_MAX_SKILL_BYTES });
    this.activation = new ApplicationSkillActivationService(
      roots,
      options.snapshotsRoot ?? path.join(os.tmpdir(), "mx-application-skill-activations"),
    );
  }

  private candidates(): SkillCatalogEntry[] {
    return this.catalog.loadable().map((catalogEntry) => ({
      id: catalogEntry.id,
      name: catalogEntry.name,
      description: catalogEntry.description,
      // Catalog callers never receive a user filesystem path; the actual source
      // is resolved again by the activation service immediately before copying.
      source: `application-skill:${catalogEntry.id}`,
    }));
  }

  async list(): Promise<SkillCatalogEntry[]> {
    return this.candidates();
  }

  async load(entry: SkillCatalogEntry, options: SkillCatalogLoadOptions = {}): Promise<AgentSkillContext> {
    const candidate = this.candidates().find(
      (item) => item.id === entry.id && item.source === entry.source,
    );
    if (!candidate) {
      throw new Error(`Application Skill 不再来自显式启用且可用的 Root: ${entry.id}`);
    }
    const snapshot = this.activation.loadSkill({ skillId: candidate.id, scopeId: options.scopeId ?? "agent-runtime" });
    return {
      id: snapshot.skillId,
      name: snapshot.name,
      description: snapshot.description,
      ...(snapshot.version ? { version: snapshot.version } : {}),
      // The selected-skill audit receives this logical ID, never an absolute source path.
      source: `application-skill:${snapshot.activationId}`,
      sha256: snapshot.bundleHash,
      instructions: snapshot.instructions,
      // Script source remains a snapshot resource and is never injected by default.
    };
  }
}

export interface AgentSkillLoaderMcpProviderOptions {
  /** 显式信任边界：只有这个已启用 MCP 服务可以向 Agent 注入 Skill。 */
  serverId: string;
  maxSkillBytes?: number;
}

interface AgentSkillLoaderListItem {
  name?: unknown;
  description?: unknown;
}

const DEFAULT_MAX_SKILL_BYTES = 512 * 1024;
const MCP_SKILL_LOADER_PREFIX = "mcp-skill-loader:";

function mcpCatalogIdentity(serverId: string, skillName: string): string {
  return `${MCP_SKILL_LOADER_PREFIX}${encodeURIComponent(serverId)}/${encodeURIComponent(skillName)}`;
}

function skillNameFromMcpCatalogIdentity(serverId: string, entry: SkillCatalogEntry): string {
  const prefix = `${MCP_SKILL_LOADER_PREFIX}${encodeURIComponent(serverId)}/`;
  if (!entry.id.startsWith(prefix) || entry.source !== entry.id) {
    throw new Error(`MCP Skill 条目不属于已配置的只读 Catalog: ${entry.id}`);
  }
  const encoded = entry.id.slice(prefix.length);
  try {
    const skillName = decodeURIComponent(encoded);
    if (!skillName.trim() || mcpCatalogIdentity(serverId, skillName) !== entry.id) throw new Error();
    return skillName;
  } catch {
    throw new Error(`MCP Skill 条目无效: ${entry.id}`);
  }
}

function textResult(result: ToolCallResult, tool: string): string {
  if (!result.ok) throw new Error(result.error?.message ?? `${tool} 调用失败`);
  if (typeof result.data !== "string") throw new Error(`${tool} 未返回文本`);
  return result.data;
}

function splitSkillDocument(content: string): {
  metadata: Map<string, string>;
  body: string;
} {
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const metadata = new Map<string, string>();
  if (frontmatter) {
    for (const line of frontmatter[1].split(/\r?\n/)) {
      const match = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.+?)\s*$/);
      if (!match) continue;
      metadata.set(match[1], match[2].replace(/^(["'])(.*)\1$/, "$2"));
    }
  }
  return { metadata, body: content.slice(frontmatter?.[0].length ?? 0).trim() };
}

/**
 * 适配 back1ply/agent-skill-loader 的 list_skills/read_skill 工具。
 * 不调用 install_skill，任务执行路径保持只读；每次 list 都由服务端重新扫描目录。
 */
export class AgentSkillLoaderMcpProvider implements SkillCatalogProvider {
  private readonly maxSkillBytes: number;

  constructor(
    private readonly client: SkillMcpClient,
    private readonly options: AgentSkillLoaderMcpProviderOptions,
  ) {
    this.maxSkillBytes = options.maxSkillBytes ?? DEFAULT_MAX_SKILL_BYTES;
  }

  private available(): boolean {
    const tools = this.client
      .listTools({ serverId: this.options.serverId, enabledOnly: true })
      .filter((entry) => entry.serverId === this.options.serverId && entry.enabled);
    const names = new Set(tools.map((entry) => entry.tool));
    return names.has("list_skills") && names.has("read_skill");
  }

  async list(): Promise<SkillCatalogEntry[]> {
    if (!this.available()) return [];
    const result = await this.client.call({
      serverId: this.options.serverId,
      tool: "list_skills",
      args: {},
    });
    const raw = JSON.parse(textResult(result, "list_skills")) as unknown;
    if (!Array.isArray(raw)) return [];

    const byId = new Map<string, SkillCatalogEntry>();
    for (const item of raw as AgentSkillLoaderListItem[]) {
      if (typeof item.name !== "string" || !item.name.trim()) continue;
      const name = item.name.trim();
      const identity = mcpCatalogIdentity(this.options.serverId, name);
      if (byId.has(identity)) continue;
      byId.set(identity, {
        id: identity,
        name,
        description: typeof item.description === "string" ? item.description.trim() : "",
        // MCP metadata never becomes a local path or a Script execution authority.
        source: identity,
      });
    }
    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async load(entry: SkillCatalogEntry): Promise<AgentSkillContext> {
    if (!this.available()) throw new Error(`Skill MCP 服务未就绪: ${this.options.serverId}`);
    const skillName = skillNameFromMcpCatalogIdentity(this.options.serverId, entry);
    const result = await this.client.call({
      serverId: this.options.serverId,
      tool: "read_skill",
      args: { skill_name: skillName },
    });
    const content = textResult(result, "read_skill");
    if (Buffer.byteLength(content, "utf8") > this.maxSkillBytes) {
      throw new Error(`Skill 超过 ${this.maxSkillBytes} 字节限制: ${entry.id}`);
    }
    const { metadata, body } = splitSkillDocument(content);
    if (!body) throw new Error(`Skill 正文为空: ${entry.id}`);
    return {
      id: entry.id,
      name: metadata.get("name") || entry.name,
      description: metadata.get("description") || entry.description,
      version: metadata.get("version"),
      source: entry.source,
      sha256: createHash("sha256").update(content).digest("hex"),
      instructions: body,
    };
  }
}

/**
 * Local Roots are required. Explicitly configured remote catalogs are optional
 * read-only metadata providers: their outages are isolated and cannot alter
 * local Root state or route Script execution to MCP content.
 */
export class LocalFirstSkillCatalogProvider implements SkillCatalogProvider {
  private readonly entries = new Map<string, SkillCatalogProvider>();

  constructor(
    private readonly local: SkillCatalogProvider,
    private readonly optional: readonly SkillCatalogProvider[] = [],
  ) {}

  private key(entry: SkillCatalogEntry): string {
    return `${entry.id}\u0000${entry.source}`;
  }

  async list(): Promise<SkillCatalogEntry[]> {
    const localEntries = await this.local.list();
    const listed = new Map<string, SkillCatalogEntry>();
    this.entries.clear();
    for (const entry of localEntries) {
      listed.set(this.key(entry), entry);
      this.entries.set(this.key(entry), this.local);
    }
    for (const provider of this.optional) {
      try {
        for (const entry of await provider.list()) {
          const key = this.key(entry);
          if (listed.has(key)) continue;
          listed.set(key, entry);
          this.entries.set(key, provider);
        }
      } catch {
        // Optional MCP catalog errors must not change local Root availability.
      }
    }
    return [...listed.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async load(entry: SkillCatalogEntry, options?: SkillCatalogLoadOptions): Promise<AgentSkillContext> {
    let provider = this.entries.get(this.key(entry));
    if (!provider) {
      await this.list();
      provider = this.entries.get(this.key(entry));
    }
    if (!provider) throw new Error(`Application Skill 不在当前 Catalog 中: ${entry.id}`);
    return provider.load(entry, options);
  }
}

export interface SkillSelectionInput {
  agent: {
    id: string;
    name: string;
    description: string;
    category: string[];
  };
  ticket: {
    title: string;
    type?: string | null;
    description?: string | null;
  };
  evidence: EvidenceBundle;
  history?: Array<{ note: string }>;
}

export interface CatalogSkillSelection {
  entry: SkillCatalogEntry;
  score: number;
  matchedTerms: string[];
}

const STOP_TERMS = new Set([
  "agent",
  "skill",
  "general",
  "通用",
  "分析",
  "问题",
  "故障",
  "定位",
  "处理",
  "使用",
]);

function normalized(value: string): string {
  return value.trim().toLocaleLowerCase();
}

function termsOf(value: string): string[] {
  const text = normalized(value);
  if (!text) return [];
  const terms = new Set<string>();
  const add = (term: string): void => {
    const candidate = normalized(term);
    if (candidate.length >= 2 && candidate.length <= 64 && !STOP_TERMS.has(candidate)) {
      terms.add(candidate);
    }
  };
  for (const token of text.split(/[^\p{L}\p{N}]+/u)) add(token);
  for (const match of text.matchAll(/[\p{Script=Han}]{2,}/gu)) {
    const phrase = match[0];
    if (phrase.length <= 12) add(phrase);
    for (let index = 0; index < phrase.length - 1; index += 1) add(phrase.slice(index, index + 2));
  }
  return [...terms];
}

function weightedTerms(input: SkillSelectionInput): Map<string, number> {
  const weights = new Map<string, number>();
  const add = (value: string | null | undefined, weight: number): void => {
    if (!value) return;
    for (const term of termsOf(value)) weights.set(term, Math.max(weights.get(term) ?? 0, weight));
  };
  add(input.agent.id, 6);
  add(input.agent.name, 4);
  add(input.agent.description, 2);
  for (const category of input.agent.category) add(category, 3);
  add(input.ticket.title, 4);
  add(input.ticket.type, 3);
  add(input.ticket.description, 1);
  for (const keyword of input.evidence.keywords ?? []) add(keyword, 6);
  for (const type of input.evidence.exceptionType ?? []) add(type, 6);
  for (const code of input.evidence.errorCodes ?? []) add(code, 6);
  for (const source of input.evidence.source ?? []) add(source, 2);
  add(input.evidence.summary, 2);
  add(input.history?.at(-1)?.note, 1);
  return weights;
}

/**
 * Deterministic metadata-only candidate ranking. Scores are intentionally local
 * and reproducible: the model receives the pre-ranked entries, never a root or
 * SKILL.md contents. Stable id ordering makes ties auditable and testable.
 */
export function rankCatalogSkills(
  entries: readonly SkillCatalogEntry[],
  input: SkillSelectionInput,
  maxCandidates = 20,
): CatalogSkillSelection[] {
  const terms = weightedTerms(input);
  const cap = Math.max(0, Math.min(20, Math.trunc(maxCandidates)));
  if (cap === 0) return [];
  return entries
    .map((entry) => {
      const name = normalized(entry.name);
      const description = normalized(entry.description);
      let score = 0;
      const matchedTerms: string[] = [];
      for (const [term, weight] of terms) {
        let matched = false;
        if (name === term) {
          score += 8 * weight;
          matched = true;
        } else if (name.includes(term)) {
          score += 4 * weight;
          matched = true;
        }
        if (description.includes(term)) {
          score += 2 * weight;
          matched = true;
        }
        if (matched) matchedTerms.push(term);
      }
      return { entry, score, matchedTerms };
    })
    .filter((selection) => selection.score >= 8)
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id))
    .slice(0, cap);
}

/**
 * Conservative deterministic local-analysis selection: ambiguity remains a
 * no-Skill result. Tool Loop callers use rankCatalogSkills instead so that the
 * Provider may choose among the bounded advertised alternatives.
 */
export function selectCatalogSkill(
  entries: SkillCatalogEntry[],
  input: SkillSelectionInput,
): CatalogSkillSelection | null {
  const ranked = rankCatalogSkills(entries, input, 20);
  if (ranked.length === 0) return null;
  if (ranked[1]?.score === ranked[0].score) return null;
  return ranked[0];
}
