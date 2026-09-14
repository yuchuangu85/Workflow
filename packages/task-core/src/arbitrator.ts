// Arbitrator（Agent 分册 §6.3）：五维加权仲裁（证据 40 / 自洽 25 / 影响面 15 / 可测 10 / 案例 10）。
import type { AgentResult } from "@jira/agent-runtime";

export interface ArbitrationInput {
  results: AgentResult[];
  caseSimilarity?: Map<string, number>;
}

export interface ArbitrationOutput {
  winner: AgentResult | null;
  scores: Array<{ agentId: string; total: number; detail: Record<string, number> }>;
  reason: string;
}

export function arbitrate(input: ArbitrationInput): ArbitrationOutput {
  const scored = input.results.map((r) => {
    const evidenceStrength = Math.min(
      1,
      (r.evidenceRefs.length + r.hypotheses.reduce((s, h) => s + h.evidenceRefs.length, 0)) / 5,
    );
    const selfConsistency =
      r.planDraft && r.hypotheses.length > 0 && r.planDraft.rootCause ? 1 : 0.4;
    const impactMin = 1 - Math.min(1, (r.planDraft?.files.length ?? 0) / 5);
    const testability = r.planDraft?.testPlan ? 1 : 0.3;
    const caseSimilarity = input.caseSimilarity?.get(r.agentId) ?? 0.5;
    const detail = { evidenceStrength, selfConsistency, impactMin, testability, caseSimilarity };
    const total =
      evidenceStrength * 0.4 +
      selfConsistency * 0.25 +
      impactMin * 0.15 +
      testability * 0.1 +
      caseSimilarity * 0.1;
    return { agentId: r.agentId, total: Number(total.toFixed(3)), detail, result: r };
  });
  scored.sort((a, b) => b.total - a.total);
  const winner = scored[0]?.result ?? null;
  return {
    winner,
    scores: scored.map(({ agentId, total, detail }) => ({ agentId, total, detail })),
    reason: winner ? "择优: " + winner.agentId + "（总分最高）" : "无候选结果",
  };
}
