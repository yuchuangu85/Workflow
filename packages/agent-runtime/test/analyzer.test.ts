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

  it("只注入已激活 Skill 的说明，不注入遗留 Python 源码", async () => {
    let systemPrompt = "";
    const llm = {
      chat: async (messages: Array<{ role: string; content: string }>) => {
        systemPrompt = messages.find((message) => message.role === "system")?.content ?? "";
        return {
          content: JSON.stringify({
            agentId: "crash",
            hypotheses: [],
            confidence: 0.5,
            evidenceRefs: ["summary"],
          }),
          providerId: "t",
          model: null,
          usage: { promptTokens: 0, completionTokens: 0 },
          latencyMs: 1,
          fallbackUsed: [],
        };
      },
    };
    const analyzer = createLlmAnalyzer(llm as never);
    const crash = createBuiltinAgents(analyzer).find((agent) => agent.descriptor.id === "crash")!;

    await crash.analyze({
      ...ctx,
      skills: [
        {
          id: "android-crash-triage",
          name: "android-crash-triage",
          description: "Android 崩溃分析",
          source: "application-skill:activation-1",
          version: "1.0.0",
          sha256: "b".repeat(64),
          instructions: "先检查 tombstone 与崩溃线程。",
          // Legacy input must be ignored even if an old caller bypasses TypeScript.
          scripts: [
            {
              path: "scripts/triage.py",
              content: "print('triage')",
              sha256: "c".repeat(64),
              size: 15,
            },
          ],
        } as never,
      ],
    });

    expect(systemPrompt).toContain("android-crash-triage");
    expect(systemPrompt).toContain("先检查 tombstone 与崩溃线程。");
    expect(systemPrompt).toContain("资源只能通过宿主授权的快照工具读取");
    expect(systemPrompt).not.toContain("scripts/triage.py");
    expect(systemPrompt).not.toContain("print('triage')");
    expect(systemPrompt).not.toContain("application-skill:activation-1");
  });
});
