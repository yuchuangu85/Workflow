import { describe, expect, it } from "vitest";
import { createLlmAnalyzer, parseResult } from "../src/analyzer";
import { createBuiltinAgents } from "../src/builtin/agents";
import type { AgentContext } from "../src/types";

const ctx: AgentContext = {
  taskId: "t1",
  ticket: { key: "MX-1", title: "启动崩溃" },
  evidence: { exceptionType: ["NullPointerException"] },
};

const validResult = {
  agentId: "crash",
  hypotheses: [
    {
      id: "H1",
      statement: "x",
      confidence: 0.8,
      evidenceRefs: ["exceptionType:NullPointerException"],
      excluded: false,
    },
  ],
  suspects: [],
  confidence: 0.8,
  evidenceRefs: ["exceptionType:NullPointerException"],
};

describe("LLM Analyzer（S11）", () => {
  it("解析完整 LLM JSON（含代码块提取），允许 handoff 分析无 repair plan/suspects", () => {
    const parsed = parseResult("crash", `\`\`\`json\n${JSON.stringify(validResult)}\n\`\`\``);
    expect(parsed).toEqual(validResult);
  });

  it("拒绝 malformed、foreign agentId，且不伪造缺失数组", () => {
    expect(() => parseResult("crash", JSON.stringify({ ...validResult, agentId: "foreign" }))).toThrow(
      "agentId",
    );
    expect(() =>
      parseResult("crash", JSON.stringify({ ...validResult, confidence: Number.NaN })),
    ).toThrow("confidence");
    const missingSuspects = {
      agentId: validResult.agentId,
      hypotheses: validResult.hypotheses,
      confidence: validResult.confidence,
      evidenceRefs: validResult.evidenceRefs,
    };
    expect(() => parseResult("crash", JSON.stringify(missingSuspects))).toThrow("suspects");
    expect(() =>
      parseResult("crash", JSON.stringify({ ...validResult, untrusted: true })),
    ).toThrow("未知顶层字段");
    expect(() =>
      parseResult("crash", JSON.stringify({
        ...validResult,
        runtime: {
          providerId: "model-claimed",
          runId: "untrusted-run",
          status: "completed",
        },
      })),
    ).toThrow("runtime");
    expect(() => parseResult("crash", "not-json")).toThrow();
  });

  it("analyze 使用 manifest prompt，并把宿主 tools/sourceRepository 快照放入 user prompt", async () => {
    let systemPrompt = "";
    let userPrompt: unknown;
    const llm = {
      chat: async (messages: Array<{ role: string; content: string }>) => {
        systemPrompt = messages.find((message) => message.role === "system")?.content ?? "";
        userPrompt = JSON.parse(
          messages.find((message) => message.role === "user")?.content ?? "null",
        ) as unknown;
        return {
          content: JSON.stringify({
            ...validResult,
            suspects: [
              {
                repoId: "repo-main",
                file: "src/Main.kt",
                line: 42,
                hitBy: "semantic",
                score: 0.8,
                evidence: "host snapshot",
              },
            ],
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
    const result = await crash.analyze({
      ...ctx,
      tools: {
        sourceRepository: {
          id: "repo-main",
          path: "/host/snapshots/repo-main",
        },
      },
    });
    expect(systemPrompt).toContain(crash.descriptor.prompt);
    expect(userPrompt).toMatchObject({
      tools: {
        sourceRepository: {
          id: "repo-main",
          path: "/host/snapshots/repo-main",
        },
      },
    });
    expect(result.suspects).toEqual([
      expect.objectContaining({ repoId: "repo-main", file: "src/Main.kt", line: 42 }),
    ]);
  });


  it("descriptor provider 覆盖默认 provider，并在 chat 前拒绝未知 provider", async () => {
    const providerCalls: Array<{ providerId?: string }> = [];
    let chatCalls = 0;
    const llm = {
      listProviders: () => ["host-default", "agent-provider"],
      chat: async (_messages: unknown, options: { providerId?: string }) => {
        chatCalls += 1;
        providerCalls.push(options);
        return {
          content: JSON.stringify(validResult),
          providerId: options.providerId ?? "host-default",
          model: null,
          usage: { promptTokens: 0, completionTokens: 0 },
          latencyMs: 1,
          fallbackUsed: [],
        };
      },
    };
    const analyzer = createLlmAnalyzer(llm as never, { providerId: "host-default" });
    const crash = createBuiltinAgents(analyzer).find((agent) => agent.descriptor.id === "crash")!;
    crash.descriptor.model = { ...crash.descriptor.model, provider: "agent-provider" };

    await expect(crash.analyze(ctx)).resolves.toMatchObject({ agentId: "crash" });
    expect(providerCalls).toEqual([expect.objectContaining({ providerId: "agent-provider" })]);

    crash.descriptor.model = { ...crash.descriptor.model, provider: "missing-provider" };
    await expect(crash.analyze(ctx)).rejects.toThrow("missing-provider");
    expect(chatCalls).toBe(1);
  });

  it("LLM errors and fabricated context refs fail closed without fallback result", async () => {
    const failingLlm = { chat: async () => Promise.reject(new Error("offline")) };
    const analyzer = createLlmAnalyzer(failingLlm as never);
    const crash = createBuiltinAgents(analyzer).find((agent) => agent.descriptor.id === "crash")!;
    await expect(crash.analyze(ctx)).rejects.toThrow("offline");

    const fabricatedLlm = {
      chat: async () => ({
        content: JSON.stringify({ ...validResult, evidenceRefs: ["runtime:run-1"] }),
        providerId: "t",
        model: null,
        usage: { promptTokens: 0, completionTokens: 0 },
        latencyMs: 1,
        fallbackUsed: [],
      }),
    };
    const fabricatedAnalyzer = createLlmAnalyzer(fabricatedLlm as never);
    const fabricatedCrash = createBuiltinAgents(fabricatedAnalyzer).find(
      (agent) => agent.descriptor.id === "crash",
    )!;
    await expect(fabricatedCrash.analyze(ctx)).rejects.toThrow("不存在的证据");
  });

  it("只注入已激活 Skill 的说明，不注入遗留 Python 源码", async () => {
    let systemPrompt = "";
    const llm = {
      chat: async (messages: Array<{ role: string; content: string }>) => {
        systemPrompt = messages.find((message) => message.role === "system")?.content ?? "";
        return {
          content: JSON.stringify(validResult),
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
