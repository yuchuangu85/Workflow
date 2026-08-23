// L1 规则引擎（Agent 分册 §5.1）：逐 Agent 评估 MatchRule，输出得分与命中子句（可解释）。
import type { EvidenceBundle, MatchRule, MatchScore, RuleClause } from "./types";

function clauseHit(clause: RuleClause, evidence: EvidenceBundle): { hit: boolean; label: string } {
  const keyMap: Record<RuleClause["field"], keyof EvidenceBundle> = {
    exceptionType: "exceptionType",
    keyword: "keywords",
    errorCode: "errorCodes",
    stackPattern: "stackFrames",
    source: "source",
  };
  const key = keyMap[clause.field];
  const values = evidence[key] ?? [];
  const matched = (clause.in ?? []).filter((v) => values.includes(v));
  const hit = matched.length > 0;
  return { hit, label: clause.field + ":" + matched.join(",") };
}

export function evaluateMatch(
  agentId: string,
  rule: MatchRule,
  evidence: EvidenceBundle,
): MatchScore {
  const hits: string[] = [];
  let score = 0;
  const allOf = rule.allOf ?? [];
  const anyOf = rule.anyOf ?? [];
  for (const clause of allOf) {
    const r = clauseHit(clause, evidence);
    if (r.hit) {
      hits.push(r.label);
      score += 2;
    } else {
      return { agentId, score: 0, hits };
    }
  }
  for (const clause of anyOf) {
    const r = clauseHit(clause, evidence);
    if (r.hit) {
      hits.push(r.label);
      score += 1;
    }
  }
  return { agentId, score, hits };
}
