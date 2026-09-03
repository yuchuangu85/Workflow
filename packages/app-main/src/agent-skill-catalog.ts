import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import type { SkillRootView } from "@mx/core-config";
import type { AgentSkillContext, EvidenceBundle } from "@mx/agent-runtime";
import type { ToolCallRequest, ToolCallResult } from "@mx/mcp-client";
import {
  discoverPythonSkillAssets,
  discoverSkillDirectories,
  findSkillDirectory,
} from "./skill-python-assets";

export interface SkillCatalogEntry {
  id: string;
  name: string;
  description: string;
  source: string;
}

export interface SkillCatalogProvider {
  list(): Promise<SkillCatalogEntry[]>;
  load(entry: SkillCatalogEntry): Promise<AgentSkillContext>;
}

/** Explicit Root configuration is the only local discovery authority. */
export interface SkillRootStoreReader {
  list(): SkillRootView[];
}

interface LocalSkillCandidate {
  entry: SkillCatalogEntry;
  root: SkillRootView;
  content: string;
  metadata: Map<string, string>;
  body: string;
}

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

function localNameKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

function sameRootRank(a: SkillRootView, b: SkillRootView): boolean {
  return a.scope === b.scope && a.priority === b.priority;
}

function readLocalSkillFile(directory: string, maxSkillBytes: number): string {
  const skillFile = path.join(directory, "SKILL.md");
  const stat = fs.lstatSync(skillFile);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`SKILL.md 必须是普通文件: ${directory}`);
  }
  if (stat.size > maxSkillBytes) {
    throw new Error(`Skill 超过 ${maxSkillBytes} 字节限制: ${directory}`);
  }
  return fs.readFileSync(skillFile, "utf8");
}

/**
 * Native read-only Application Skill catalog. It scans only persisted, enabled,
 * available Root paths; Codex, Claude, plugin caches and PATH are never inputs.
 */
export class LocalSkillRootProvider implements SkillCatalogProvider {
  private readonly maxSkillBytes: number;

  constructor(
    private readonly roots: SkillRootStoreReader,
    options: { maxSkillBytes?: number } = {},
  ) {
    this.maxSkillBytes = options.maxSkillBytes ?? DEFAULT_MAX_SKILL_BYTES;
  }

  private candidates(): LocalSkillCandidate[] {
    const winners = new Map<string, LocalSkillCandidate>();
    const conflicts = new Set<string>();

    for (const root of this.roots.list()) {
      if (!root.enabled || root.status !== "available") continue;
      let rootPath: string;
      try {
        rootPath = fs.realpathSync(root.path);
      } catch {
        continue;
      }

      let directories: string[];
      try {
        directories = discoverSkillDirectories(rootPath, { maxDepth: 4 });
      } catch {
        continue;
      }
      for (const directory of directories) {
        try {
          const content = readLocalSkillFile(directory, this.maxSkillBytes);
          const { metadata, body } = splitSkillDocument(content);
          if (!body) continue;
          const name = metadata.get("name") || path.basename(directory);
          const description = metadata.get("description") || "";
          const relative = path.relative(rootPath, directory).split(path.sep).join("/") || ".";
          const candidate: LocalSkillCandidate = {
            entry: {
              id: `${root.id}/${relative}`,
              name,
              description,
              source: directory,
            },
            root,
            content,
            metadata,
            body,
          };
          const key = localNameKey(name);
          if (conflicts.has(key)) continue;
          const current = winners.get(key);
          if (!current) {
            winners.set(key, candidate);
          } else if (sameRootRank(current.root, root)) {
            winners.delete(key);
            conflicts.add(key);
          }
        } catch {
          // Invalid/unreadable packages are not catalog candidates.
        }
      }
    }

    return [...winners.values()];
  }

  async list(): Promise<SkillCatalogEntry[]> {
    return this.candidates().map((candidate) => candidate.entry);
  }

  async load(entry: SkillCatalogEntry): Promise<AgentSkillContext> {
    const candidate = this.candidates().find(
      (item) => item.entry.id === entry.id && item.entry.source === entry.source,
    );
    if (!candidate) {
      throw new Error(`Application Skill 不再来自显式启用且可用的 Root: ${entry.id}`);
    }
    const scripts = discoverPythonSkillAssets(candidate.entry.source);
    return {
      id: candidate.entry.id,
      name: candidate.metadata.get("name") || candidate.entry.name,
      description: candidate.metadata.get("description") || candidate.entry.description,
      version: candidate.metadata.get("version"),
      source: candidate.entry.source,
      sha256: createHash("sha256").update(candidate.content).digest("hex"),
      instructions: candidate.body,
      ...(scripts.length > 0 ? { scripts } : {}),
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
  source_root?: unknown;
}

const DEFAULT_MAX_SKILL_BYTES = 512 * 1024;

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
      const id = item.name.trim();
      if (byId.has(id)) continue;
      byId.set(id, {
        id,
        name: id,
        description: typeof item.description === "string" ? item.description.trim() : "",
        source: typeof item.source_root === "string" ? item.source_root : "",
      });
    }
    return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async load(entry: SkillCatalogEntry): Promise<AgentSkillContext> {
    if (!this.available()) throw new Error(`Skill MCP 服务未就绪: ${this.options.serverId}`);
    const result = await this.client.call({
      serverId: this.options.serverId,
      tool: "read_skill",
      args: { skill_name: entry.id },
    });
    const content = textResult(result, "read_skill");
    if (Buffer.byteLength(content, "utf8") > this.maxSkillBytes) {
      throw new Error(`Skill 超过 ${this.maxSkillBytes} 字节限制: ${entry.id}`);
    }
    const { metadata, body } = splitSkillDocument(content);
    if (!body) throw new Error(`Skill 正文为空: ${entry.id}`);
    const skillDirectory = findSkillDirectory(entry.source, entry.id);
    const scripts = skillDirectory ? discoverPythonSkillAssets(skillDirectory) : [];
    return {
      id: entry.id,
      name: metadata.get("name") || entry.name,
      description: metadata.get("description") || entry.description,
      version: metadata.get("version"),
      source: entry.source,
      sha256: createHash("sha256").update(content).digest("hex"),
      instructions: body,
      ...(scripts.length > 0 ? { scripts } : {}),
    };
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

/** 保守的确定性选择：无正相关或最高分并列时不注入 Skill。 */
export function selectCatalogSkill(
  entries: SkillCatalogEntry[],
  input: SkillSelectionInput,
): CatalogSkillSelection | null {
  const terms = weightedTerms(input);
  const scored = entries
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
    .sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));
  if (scored.length === 0) return null;
  if (scored[1]?.score === scored[0].score) return null;
  return scored[0];
}
