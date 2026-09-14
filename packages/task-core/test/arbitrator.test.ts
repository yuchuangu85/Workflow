import { describe, expect, it } from "vitest";
import { arbitrate } from "../src/arbitrator";
import type { AgentResult } from "@jira/agent-runtime";

const mk = (agentId: string, over: Partial<AgentResult> = {}): AgentResult => ({
  agentId,
  hypotheses: [
    { id: "H1", statement: "x", confidence: 0.8, evidenceRefs: ["summary"], excluded: false },
  ],
  suspects: [],
  confidence: 0.8,
  evidenceRefs: ["summary"],
  ...over,
});

describe("Arbitrator（S12）", () => {
  it("五维加权择优（证据+方案完整者胜出）", () => {
    const weak = mk("a");
    const strong = mk("b", {
      evidenceRefs: ["summary", "exceptionType:NPE", "frame:x"],
      planDraft: {
        strategy: "A",
        summary: "s",
        rootCause: "r",
        files: ["a.kt"],
        risk: "低",
        testPlan: "t",
      },
    });
    const out = arbitrate({ results: [weak, strong], caseSimilarity: new Map([["b", 1]]) });
    expect(out.winner?.agentId).toBe("b");
    expect(out.scores[0].total).toBeGreaterThan(out.scores[1].total);
    expect(Object.keys(out.scores[0].detail).length).toBe(5);
  });
});
