import { describe, expect, it } from "vitest";
import { validateAgentResult } from "../src/validate-result";

const base = {
  agentId: "agent",
  hypotheses: [
    {
      id: "H1",
      statement: "root cause",
      confidence: 0.8,
      evidenceRefs: ["summary"],
      excluded: false,
    },
  ],
  suspects: [
    {
      repoId: "repo",
      file: "src/Main.kt",
      line: 1,
      hitBy: "symbol" as const,
      score: 0.8,
      evidence: "Main",
    },
  ],
  planDraft: {
    strategy: "fix",
    summary: "summary",
    rootCause: "cause",
    files: ["src/Main.kt"],
    risk: "low",
    testPlan: "test",
    patch: "diff --git a/src/Main.kt b/src/Main.kt",
  },
  confidence: 0.8,
  evidenceRefs: ["summary"],
};

const context = {
  repositoryId: "repo",
  evidence: { summary: "log summary", refs: ["log:actual.log"] },
  ticket: { key: "MX-1" },
  skills: [{ id: "repair-skill" }],
  expectedAgentId: "agent",
};

describe("AgentResult strict validation", () => {
  it("accepts a complete result with host evidence and patch", () => {
    expect(
      validateAgentResult(
        {
          ...base,
          evidenceRefs: ["ticket:MX-1", "log:actual.log", "skill:repair-skill"],
        },
        context,
      ),
    ).toMatchObject({ agentId: "agent" });
  });

  it("composes base validation including exact agent identity", () => {
    expect(() =>
      validateAgentResult({ ...base, agentId: "foreign" }, context),
    ).toThrow("agentId");
    expect(() =>
      validateAgentResult({ ...base, confidence: Number.NaN }, context),
    ).toThrow("confidence");
  });

  it("rejects missing patch, empty suspects, and fabricated evidence", () => {
    expect(() =>
      validateAgentResult(
        { ...base, planDraft: { ...base.planDraft, patch: "" } },
        context,
      ),
    ).toThrow("patch");
    expect(() => validateAgentResult({ ...base, suspects: [] }, context)).toThrow("suspects");
    expect(() =>
      validateAgentResult({ ...base, evidenceRefs: ["log:missing.log"] }, context),
    ).toThrow("不存在的证据");
  });

  it("does not trust runtime/tool prefixes or source refs asserted by suspects", () => {
    for (const fabricated of [
      "runtime:run-1",
      "tool-loop:call-1",
      "skill:not-activated",
      "source:repo:src/Main.kt:1",
      "file:src/Main.kt:1",
    ]) {
      expect(() =>
        validateAgentResult({ ...base, evidenceRefs: [fabricated] }, context),
      ).toThrow("不存在的证据");
    }
  });
});
