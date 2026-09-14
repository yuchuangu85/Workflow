import { describe, expect, it } from "vitest";
import { validateResult } from "../src/validate";
import type { AgentContext } from "../src/types";

const ctx: AgentContext = {
  taskId: "task-1",
  ticket: { key: "MX-1", title: "Crash" },
  evidence: {
    summary: "host summary",
    refs: ["log:main.log"],
    errorCodes: ["E42"],
  },
  skills: [
    {
      id: "crash-triage",
      name: "Crash triage",
      description: "triage",
      source: "host:skill:1",
      sha256: "a".repeat(64),
      instructions: "inspect",
    },
  ],
};

const result = {
  agentId: "crash",
  hypotheses: [
    {
      id: "H1",
      statement: "root cause",
      confidence: 0.8,
      evidenceRefs: ["ticket:MX-1", "log:main.log", "skill:crash-triage"],
      excluded: false,
    },
  ],
  suspects: [],
  confidence: 0.8,
  evidenceRefs: ["summary", "errorCodes:E42"],
};

describe("validateResult", () => {
  it("对 unknown 输入 fail closed 而不抛异常", () => {
    for (const value of [null, undefined, 1, "bad", [], { hypotheses: "bad" }]) {
      expect(() => validateResult(value, ctx, "crash")).not.toThrow();
      expect(validateResult(value, ctx, "crash").length).toBeGreaterThan(0);
    }
  });

  it("拒绝 NaN、错误 agentId 和非数组字段", () => {
    const malformed = {
      ...result,
      agentId: "foreign",
      confidence: Number.NaN,
      hypotheses: {},
      suspects: "none",
      evidenceRefs: "summary",
    };
    const issues = validateResult(malformed, ctx, "crash");
    expect(issues.some((issue) => issue.path === "/agentId")).toBe(true);
    expect(issues.some((issue) => issue.path === "/confidence")).toBe(true);
    expect(issues.some((issue) => issue.path === "/hypotheses")).toBe(true);
    expect(issues.some((issue) => issue.path === "/suspects")).toBe(true);
    expect(issues.some((issue) => issue.path === "/evidenceRefs")).toBe(true);
  });

  it("只接受宿主 context 中的 ticket/evidence/activated skill refs", () => {
    expect(validateResult(result, ctx, "crash")).toEqual([]);

    for (const fabricated of [
      "runtime:run-1",
      "tool-loop:call-1",
      "skill:not-activated",
      "source:repo:src/Main.kt:1",
    ]) {
      const issues = validateResult({ ...result, evidenceRefs: [fabricated] }, ctx, "crash");
      expect(issues.some((issue) => issue.message.includes(fabricated))).toBe(true);
    }
  });
});
