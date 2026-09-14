// 重复问题检测（主设计 D13 + UI §5.3）：特征抽取 → 召回（向量+规则加权）→ 判定 → 聚类。
import type { EmbeddingProvider } from "@jira/source-index";
import { createLogger } from "@jira/shared-telemetry";

const log = createLogger("dup.detect");

export interface TicketFeature {
  key: string;
  title: string;
  description: string;
  components: string[];
  labels: string[];
  errorCodes: string[];
  vector: number[];
}

export interface Candidate {
  key: string;
  /** 向量余弦相似度。 */
  similarity: number;
  /** 规则加权加分（同组件/同错误码/同标签）。 */
  ruleBonus: number;
  totalScore: number;
  reasons: string[];
}

export type DupRelation = "duplicate" | "related" | "unrelated";

export interface DupDecision {
  a: string;
  b: string;
  relation: DupRelation;
  confidence: number;
  reason: string;
  differences: string[];
}

export interface DupGroup {
  id: string;
  representative: string;
  members: string[];
  confidence: number;
}

export interface FindResult {
  groups: DupGroup[];
  decisions: DupDecision[];
  candidates: Array<{ base: string; items: Candidate[] }>;
}

export interface Judger {
  judge(a: TicketFeature, b: TicketFeature, candidate: Candidate): Promise<DupDecision>;
}

// 文本友好确定性 embedding（字符 bigram + 词 token 加权，djb2 哈希）：
// 中文整词 token 与 bigram 重叠使相似标题获得高余弦相似度；保证同文同向量。
function djb2(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i += 1) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return h >>> 0;
}

export class TextEmbeddingProvider implements EmbeddingProvider {
  readonly model = "text-token-hash";
  readonly version = "1";
  readonly dimensions = 256;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => {
      const v = new Array<number>(this.dimensions).fill(0);
      const norm = t.toLowerCase();
      for (let i = 0; i < norm.length - 1; i += 1) {
        v[djb2(norm[i] + norm[i + 1]) % this.dimensions] += 1;
      }
      for (const w of norm.split(/[^a-z0-9]+/)) {
        if (w) v[djb2(w) % this.dimensions] += 3;
      }
      const total = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
      return v.map((x) => x / total);
    });
  }
}

/** 确定性 embedding（保证同文同向量；测试与降级场景）。 */
export function defaultEmbedding(): EmbeddingProvider {
  return new TextEmbeddingProvider();
}

// —— 特征抽取（UI §5.3：标题 + 描述 + 组件/标签 + 错误码正则）——
const ERROR_CODE_RE = /\b(E[A-Z_]{2,}|HTTP \d{3})\b/g;

export function extractFeature(t: {
  key: string;
  title: string;
  descriptionMd?: string | null;
  components?: string[];
  labels?: string[];
}): TicketFeature {
  const text = (t.title ?? "") + "\n" + (t.descriptionMd ?? "");
  const codes = new Set<string>();
  let m: RegExpExecArray | null;
  ERROR_CODE_RE.lastIndex = 0;
  while ((m = ERROR_CODE_RE.exec(text))) codes.add(m[1]);
  return {
    key: t.key,
    title: t.title ?? "",
    description: t.descriptionMd ?? "",
    components: t.components ?? [],
    labels: t.labels ?? [],
    errorCodes: [...codes],
    vector: [],
  };
}

// —— 召回：向量余弦 Top-K + 规则加权（同组件/同错误码/同标签）——
export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

export function ruleBonus(
  a: TicketFeature,
  b: TicketFeature,
): { bonus: number; reasons: string[] } {
  let bonus = 0;
  const reasons: string[] = [];
  const sharedComp = a.components.filter((c) => b.components.includes(c));
  if (sharedComp.length > 0) {
    bonus += 2;
    reasons.push("同组件: " + sharedComp.join(","));
  }
  const sharedCodes = a.errorCodes.filter((c) => b.errorCodes.includes(c));
  if (sharedCodes.length > 0) {
    bonus += 3;
    reasons.push("同错误码: " + sharedCodes.join(","));
  }
  const sharedLabels = a.labels.filter((l) => b.labels.includes(l));
  if (sharedLabels.length > 0) {
    bonus += 1;
    reasons.push("同标签: " + sharedLabels.join(","));
  }
  return { bonus, reasons };
}

export interface RecallOptions {
  topK?: number;
  /** 分数下限（低于此分不进入候选）。 */
  minScore?: number;
}

export async function recall(
  base: TicketFeature,
  pool: TicketFeature[],
  opts: RecallOptions = {},
): Promise<Candidate[]> {
  const topK = opts.topK ?? 10;
  const minScore = opts.minScore ?? 0.25;
  const out: Candidate[] = [];
  for (const other of pool) {
    if (other.key === base.key) continue;
    const similarity = cosine(base.vector, other.vector);
    const { bonus, reasons } = ruleBonus(base, other);
    const totalScore = similarity + bonus * 0.05;
    if (totalScore < minScore) continue;
    out.push({ key: other.key, similarity, ruleBonus: bonus, totalScore, reasons });
  }
  return out.sort((x, y) => y.totalScore - x.totalScore).slice(0, topK);
}

// —— 规则降级判定（无 LLM 时）：分数阈值 + 标题重叠 ——
function titleOverlap(a: string, b: string): number {
  const ta = new Set(
    a
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1),
  );
  const tb = new Set(
    b
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1),
  );
  if (ta.size === 0 || tb.size === 0) return 0;
  let hit = 0;
  for (const w of ta) if (tb.has(w)) hit += 1;
  return hit / Math.max(ta.size, tb.size);
}

export class RuleJudger implements Judger {
  async judge(a: TicketFeature, b: TicketFeature, candidate: Candidate): Promise<DupDecision> {
    const overlap = titleOverlap(a.title, b.title);
    const score = candidate.totalScore;
    const differences: string[] = [];
    if (
      !a.components.every((c) => b.components.includes(c)) &&
      !b.components.every((c) => a.components.includes(c))
    ) {
      differences.push("组件差异");
    }
    let relation: DupRelation;
    let confidence: number;
    if (score >= 0.75 && overlap >= 0.5) {
      relation = "duplicate";
      confidence = Math.min(0.98, score);
    } else if (score >= 0.5 || overlap >= 0.4) {
      relation = "related";
      confidence = Math.min(0.9, score);
    } else {
      relation = "unrelated";
      confidence = Math.max(0.3, 1 - score);
    }
    return {
      a: a.key,
      b: b.key,
      relation,
      confidence,
      reason:
        "规则判定：相似度 " +
        score.toFixed(2) +
        " · 标题重叠 " +
        overlap.toFixed(2) +
        " · " +
        (candidate.reasons.join("; ") || "无规则命中"),
      differences,
    };
  }
}

// —— LLM 判定（可选注入）：逐对判定重复/相关/无关 + 理由/置信度/差异点 ——
export interface LlmJudgeOptions {
  /** 判定函数：输入两单信息，返回结构化决策（JSON）。 */
  judgeFn: (
    a: TicketFeature,
    b: TicketFeature,
    candidate: Candidate,
  ) => Promise<DupDecision | null>;
}

export class LlmJudger implements Judger {
  constructor(private readonly opts: LlmJudgeOptions) {}

  async judge(a: TicketFeature, b: TicketFeature, candidate: Candidate): Promise<DupDecision> {
    try {
      const out = await this.opts.judgeFn(a, b, candidate);
      if (out) return out;
    } catch (err) {
      log.warn({ a: a.key, b: b.key, err }, "LLM 判定失败，回退规则");
    }
    return new RuleJudger().judge(a, b, candidate);
  }
}

// —— 聚类：duplicate 判定对连通成组（代表 = key 字典序最小）——
export function clusterGroups(decisions: DupDecision[]): DupGroup[] {
  const union = new Map<string, string>();
  const find = (x: string): string => {
    const p = union.get(x);
    if (!p || p === x) return x;
    const root = find(p);
    union.set(x, root);
    return root;
  };
  const keys = new Set<string>();
  for (const d of decisions) {
    keys.add(d.a);
    keys.add(d.b);
    if (!union.has(d.a)) union.set(d.a, d.a);
    if (!union.has(d.b)) union.set(d.b, d.b);
    if (d.relation === "duplicate") {
      union.set(find(d.a), find(d.b));
    }
  }
  const buckets = new Map<string, string[]>();
  for (const k of keys) {
    const root = find(k);
    const list = buckets.get(root) ?? [];
    list.push(k);
    buckets.set(root, list);
  }
  const groups: DupGroup[] = [];
  for (const members of buckets.values()) {
    if (members.length < 2) continue;
    members.sort();
    const reps = decisions.filter(
      (d) => d.relation === "duplicate" && members.includes(d.a) && members.includes(d.b),
    );
    const confidence =
      reps.length > 0 ? reps.reduce((s, d) => s + d.confidence, 0) / reps.length : 0;
    groups.push({
      id: "grp_" + members.join("_"),
      representative: members[0],
      members,
      confidence: Math.round(confidence * 100) / 100,
    });
  }
  return groups;
}

// —— 门面：findDuplicates(base, pool) → 召回 + 判定 + 聚类 ——
export interface DetectOptions {
  topK?: number;
  minScore?: number;
  judger?: Judger;
}

export async function findDuplicates(
  base: TicketFeature,
  pool: TicketFeature[],
  opts: DetectOptions = {},
): Promise<FindResult> {
  const candidates = await recall(base, pool, { topK: opts.topK, minScore: opts.minScore });
  const judger = opts.judger ?? new RuleJudger();
  const byKey = new Map<string, TicketFeature>();
  for (const f of pool) byKey.set(f.key, f);
  const decisions: DupDecision[] = [];
  for (const c of candidates) {
    const b = byKey.get(c.key);
    if (!b) continue;
    decisions.push(await judger.judge(base, b, c));
  }
  return {
    groups: clusterGroups(decisions),
    decisions,
    candidates: [{ base: base.key, items: candidates }],
  };
}

/** 批量模式：对池内每个 base 找重复并合并组（去重）。 */
export async function findDuplicatesBatch(
  pool: TicketFeature[],
  opts: DetectOptions = {},
): Promise<FindResult> {
  const decisions: DupDecision[] = [];
  const seen = new Set<string>();
  const allCandidates: Array<{ base: string; items: Candidate[] }> = [];
  for (const base of pool) {
    const candidates = await recall(base, pool, { topK: opts.topK, minScore: opts.minScore });
    allCandidates.push({ base: base.key, items: candidates });
    const judger = opts.judger ?? new RuleJudger();
    const byKey = new Map<string, string>();
    for (const f of pool) byKey.set(f.key, f.key);
    for (const c of candidates) {
      const pair = [base.key, c.key].sort().join("|");
      if (seen.has(pair)) continue;
      seen.add(pair);
      const b = pool.find((f) => f.key === c.key);
      if (!b) continue;
      void byKey;
      decisions.push(await judger.judge(base, b, c));
    }
  }
  return {
    groups: clusterGroups(decisions),
    decisions,
    candidates: allCandidates,
  };
}
