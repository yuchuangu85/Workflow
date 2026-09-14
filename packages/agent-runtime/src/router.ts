// Router（Agent 分册 §5）：L1 规则 + 偏好加权 → L2 LLM 分类 → RouteDecision；人工改派。
import { createLogger } from "@jira/shared-telemetry";
import type { LlmClient } from "@jira/llm-client";
import type { AgentRegistry } from "./registry";
import type { AgentContext, EvidenceBundle } from "./types";

const log = createLogger("agents.router");

export interface RouteDecision {
  primary: string[];
  parallel?: string[];
  confidence: number;
  reason: string;
  source: "l1" | "l2" | "override";
  evidenceRefs: string[];
}

export interface RouterOptions {
  llm?: LlmClient;
  providerId?: string;
  preferences?: Map<string, string>;
  l1Gap?: number;
  l2Confidence?: number;
}

function refsOf(evidence: EvidenceBundle): string[] {
  const out = evidence.summary === undefined ? [] : ["summary"];
  for (const k of ["exceptionType", "errorCodes", "source"] as const) {
    for (const v of evidence[k] ?? []) out.push(k + ":" + v);
  }
  for (const f of evidence.stackFrames ?? []) out.push("frame:" + f);
  return out;
}

export class Router {
  constructor(private readonly options: RouterOptions = {}) {}

  async route(
    registry: AgentRegistry,
    ctx: AgentContext,
    options?: { signal?: AbortSignal },
  ): Promise<RouteDecision> {
    throwIfAborted(options?.signal);
    const gap = this.options.l1Gap ?? 0.2;
    const scores = registry.match(ctx.evidence);
    // 偏好加权：命中偏好模式的目标 Agent +2。
    const prefs = this.options.preferences;
    if (prefs) {
      for (const s of scores) {
        for (const [pattern, agentId] of prefs) {
          if (ctx.evidence.keywords?.some((k) => k.includes(pattern)) && agentId === s.agentId) {
            s.score += 2;
          }
        }
      }
    }
    scores.sort((a, b) => b.score - a.score);
    if (scores.length > 0 && (scores.length === 1 || scores[0].score - scores[1].score >= gap)) {
      return {
        primary: [scores[0].agentId],
        confidence: 0.9,
        reason: "L1 命中: " + scores[0].hits.join(","),
        source: "l1",
        evidenceRefs: refsOf(ctx.evidence),
      };
    }
    if (!this.options.llm) {
      const fallback = scores[0]?.agentId ?? (registry.get("general") ? "general" : undefined);
      if (!fallback) throw new Error("没有可路由的已启用 Agent");
      log.warn("无 L2 分类器，回退 L1 最高分或 general");
      return {
        primary: [fallback],
        confidence: scores[0] ? 0.5 : 0.2,
        reason: "L1 弱命中回退",
        source: "l1",
        evidenceRefs: refsOf(ctx.evidence),
      };
    }
    return this.classifyL2(registry, ctx, options);
  }

  private async classifyL2(
    registry: AgentRegistry,
    ctx: AgentContext,
    options?: { signal?: AbortSignal },
  ): Promise<RouteDecision> {
    const catalog = registry
      .list()
      .map((d) => ({ id: d.id, name: d.name, description: d.description, category: d.category }))
      .filter((d) => d.id !== "general");
    const system =
      '你是工单故障分类器。根据证据从目录中选主分析 Agent（可含并行候选）。严格输出 JSON：{"primary":["id"],"parallel":["id"],"confidence":0.8,"reason":"理由"}。id 必须来自目录。';
    const user = JSON.stringify({ catalog, evidence: ctx.evidence, ticket: ctx.ticket });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      throwIfAborted(options?.signal);
      try {
        const r = await this.options.llm!.chat(
          [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          {
            providerId: this.options.providerId,
            temperature: 0,
            ...(options?.signal ? { signal: options.signal } : {}),
          },
        );
        throwIfAborted(options?.signal);
        const parsed = JSON.parse(extractJson(r.content)) as {
          primary?: string[];
          parallel?: string[];
          confidence?: number;
          reason?: string;
        };
        if (
          !parsed ||
          !Array.isArray(parsed.primary) ||
          (parsed.parallel !== undefined && !Array.isArray(parsed.parallel)) ||
          typeof parsed.confidence !== "number" ||
          !Number.isFinite(parsed.confidence) ||
          parsed.confidence < 0 ||
          parsed.confidence > 1 ||
          (parsed.reason !== undefined && typeof parsed.reason !== "string")
        )
          throw new Error("L2 输出结构非法");
        const valid = [...parsed.primary, ...(parsed.parallel ?? [])].every((id) =>
          registry.list().some((d) => d.id === id),
        );
        if ((parsed.primary ?? []).length > 0 && valid) {
          return {
            primary: parsed.primary!,
            parallel: parsed.parallel,
            confidence: parsed.confidence ?? 0.7,
            reason: parsed.reason ?? "",
            source: "l2",
            evidenceRefs: refsOf(ctx.evidence),
          };
        }
        throw new Error("L2 输出非法");
      } catch (err) {
        if (options?.signal?.aborted) throwIfAborted(options.signal);
        log.warn({ attempt, err }, "L2 分类失败，重试/回退");
      }
    }
    if (!registry.get("general")) throw new Error("L2 失败且 general 未启用");
    return {
      primary: ["general"],
      confidence: 0.3,
      reason: "L2 失败回退 general",
      source: "l2",
      evidenceRefs: refsOf(ctx.evidence),
    };
  }

  // 人工改派：override 决策 + 记录偏好（关键字 → 目标 Agent）。
  override(ctx: AgentContext, agentIds: string[], note?: string): RouteDecision {
    const prefs = this.options.preferences;
    if (prefs && ctx.evidence.keywords?.length) {
      for (const k of ctx.evidence.keywords) prefs.set(k, agentIds[0] ?? "");
    }
    return {
      primary: agentIds,
      confidence: 1,
      reason: note ?? "人工改派",
      source: "override",
      evidenceRefs: refsOf(ctx.evidence),
    };
  }
}

function extractJson(text: string): string {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) return fence[1].trim();
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) return text.slice(first, last + 1);
  return text;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  throw signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted", "AbortError");
}
