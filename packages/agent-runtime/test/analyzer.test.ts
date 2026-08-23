import { describe, expect, it } from "vitest";
import { createLlmAnalyzer, parseResult } from "../src/analyzer";
import { createBuiltinAgents } from "../src/builtin/agents";
import type { AgentContext } from "../src/types";

const ctx: AgentContext = {
  taskId: "t1",
  ticket: { key: "MX-1", title: "启动崩溃" },
  evidence: { exceptionType: ["NullPointerException"] },
};

describe("LLM Analyzer（S11）", () => {
  it("解析 LLM JSON 为 AgentResult（含代码块提取）", () => {
    const parsed = parseResult(
      "crash",
      '\u0060\u0060\u0060json\n{"agentId":"crash","hypotheses":[{"id":"H1","statement":"x","confidence":0.8,"evidenceRefs":["summary"],"excluded":false}],"confidence":0.8,"evidenceRefs":["summary"]}\n\u0060\u0060\u0060',
    );
    expect(parsed.agentId).toBe("crash");
    expect(parsed.hypotheses[0].statement).toBe("x");
    expect(parsed.evidenceRefs).toContain("summary");
  });

  it("analyze 经 fake LLM 产出带证据 AgentResult（验收：样例日志 → 带证据产出）", async () => {
    const llm = {
      chat: async () => ({
        content: JSON.stringify({
          agentId: "crash",
          hypotheses: [
            {
              id: "H1",
              statement: "空指针",
              confidence: 0.9,
              evidenceRefs: ["summary"],
              excluded: false,
            },
          ],
          confidence: 0.9,
          evidenceRefs: ["summary"],
        }),
        providerId: "t",
        model: null,
        usage: { promptTokens: 0, completionTokens: 0 },
        latencyMs: 1,
        fallbackUsed: [],
      }),
    };
    const analyzer = createLlmAnalyzer(llm as never);
    const agents = createBuiltinAgents(analyzer);
    const crash = agents.find((a) => a.descriptor.id === "crash")!;
    const result = await crash.analyze(ctx);
    expect(result.agentId).toBe("crash");
    expect(result.evidenceRefs).toContain("summary");
    expect(result.hypotheses[0].confidence).toBe(0.9);
  });
});
