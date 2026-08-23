// 冒烟自检与产出校验（Agent 分册 §4.3/§9）：AgentResult 结构 + evidenceRefs 真实性。
import type { AgentContext, AgentResult } from "./types";

export interface ResultIssue {
  path: string;
  message: string;
}

export function validateResult(result: AgentResult, ctx: AgentContext): ResultIssue[] {
  const issues: ResultIssue[] = [];
  if (!result.agentId) issues.push({ path: "/agentId", message: "缺少 agentId" });
  if (typeof result.confidence !== "number" || result.confidence < 0 || result.confidence > 1) {
    issues.push({ path: "/confidence", message: "置信度需在 0~1" });
  }
  const knownRefs = collectRefs(ctx);
  for (const h of result.hypotheses ?? []) {
    for (const ref of h.evidenceRefs ?? []) {
      if (!knownRefs.has(ref))
        issues.push({ path: "/hypotheses", message: "证据引用不存在: " + ref });
    }
  }
  for (const ref of result.evidenceRefs ?? []) {
    if (!knownRefs.has(ref))
      issues.push({ path: "/evidenceRefs", message: "证据引用不存在: " + ref });
  }
  return issues;
}

function collectRefs(ctx: AgentContext): Set<string> {
  const refs = new Set<string>();
  refs.add("ticket:" + ctx.ticket.key);
  refs.add("summary");
  const e = ctx.evidence;
  for (const k of ["exceptionType", "errorCodes", "source"] as const) {
    for (const v of e[k] ?? []) refs.add(k + ":" + v);
  }
  for (const frame of e.stackFrames ?? []) refs.add("frame:" + frame);
  return refs;
}

export function smokeAgent(
  agentId: string,
  analyze: (ctx: AgentContext) => Promise<AgentResult>,
  ctx: AgentContext,
): Promise<ResultIssue[]> {
  void agentId;
  return analyze(ctx).then((r) => validateResult(r, ctx));
}
