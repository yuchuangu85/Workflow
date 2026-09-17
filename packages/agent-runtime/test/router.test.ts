import { describe, expect, it, vi } from "vitest";
import { createBuiltinAgents } from "../src/builtin/agents";
import { AgentRegistry } from "../src/registry";
import { Router } from "../src/router";
import type { AgentContext, Analyzer, MatchScore } from "../src/types";

const fakeAnalyzer: Analyzer = {
  analyze: async (agent) => ({
    agentId: agent.descriptor.id,
    hypotheses: [],
    suspects: [],
    confidence: 0.5,
    evidenceRefs: ["summary"],
  }),
};

const crashCtx: AgentContext = {
  taskId: "t1",
  ticket: { key: "MX-1", title: "启动崩溃" },
  evidence: {
    summary: "启动后立即退出",
    exceptionType: ["NullPointerException"],
    errorCodes: ["E_CRASH"],
    stackFrames: ["LaunchTask.kt:87"],
    source: ["logcat"],
    keywords: ["FATAL"],
  },
};

function registry(): AgentRegistry {
  const reg = new AgentRegistry();
  for (const agent of createBuiltinAgents(fakeAnalyzer)) reg.register(agent);
  return reg;
}

function withScores(scores: MatchScore[]): AgentRegistry {
  const reg = registry();
  vi.spyOn(reg, "match").mockReturnValue(scores);
  return reg;
}

function fakeLlm(responses: Array<string | Error | (() => string)>): {
  chat: ReturnType<typeof vi.fn>;
} {
  let index = 0;
  return {
    chat: vi.fn(async () => {
      const response = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (response instanceof Error) throw response;
      return {
        content: typeof response === "function" ? response() : response,
        providerId: "test",
        model: null,
        usage: { promptTokens: 0, completionTokens: 0 },
        latencyMs: 1,
        fallbackUsed: [],
      };
    }),
  };
}

const opaqueCtx: AgentContext = {
  taskId: "opaque",
  ticket: { key: "MX-2", title: "无法归类" },
  evidence: {},
};

describe("Router L1 与回退", () => {
  it("唯一强命中直接路由并完整记录证据引用", async () => {
    const decision = await new Router().route(registry(), crashCtx);

    expect(decision).toMatchObject({ primary: ["crash"], source: "l1", confidence: 0.9 });
    expect(decision.evidenceRefs).toEqual([
      "summary",
      "exceptionType:NullPointerException",
      "errorCodes:E_CRASH",
      "source:logcat",
      "frame:LaunchTask.kt:87",
    ]);
  });

  it("偏好只给关键字模式和目标 Agent 同时匹配的候选加权", async () => {
    const scores = [
      { agentId: "crash", score: 1, hits: ["keyword:FATAL"] },
      { agentId: "business", score: 2, hits: ["keyword:FATAL"] },
    ];
    const decision = await new Router({
      preferences: new Map([
        ["FAT", "crash"],
        ["missing", "crash"],
        ["FATAL", "network"],
      ]),
    }).route(withScores(scores), crashCtx);

    expect(decision.primary).toEqual(["crash"]);
    expect(scores[0].score).toBe(3);
    expect(scores[1].score).toBe(2);
  });

  it("无 L2 时从并列弱命中回退最高分并降低置信度", async () => {
    const decision = await new Router({ l1Gap: 1 }).route(
      withScores([
        { agentId: "network", score: 1, hits: [] },
        { agentId: "business", score: 1, hits: [] },
      ]),
      opaqueCtx,
    );

    expect(decision).toMatchObject({ primary: ["network"], confidence: 0.5, source: "l1" });
  });

  it("无候选且 general 已启用时回退 general", async () => {
    const decision = await new Router().route(withScores([]), opaqueCtx);

    expect(decision).toMatchObject({ primary: ["general"], confidence: 0.2, source: "l1" });
    expect(decision.evidenceRefs).toEqual([]);
  });

  it("无候选且 general 未启用时明确失败", async () => {
    const reg = withScores([]);
    reg.unregister("general");

    await expect(new Router().route(reg, opaqueCtx)).rejects.toThrow("没有可路由的已启用 Agent");
  });
});

describe("Router L2 分类", () => {
  it("接受 fenced JSON、并行候选、provider 与 AbortSignal", async () => {
    const llm = fakeLlm([
      '```json\n{"primary":["network"],"parallel":["business"],"confidence":0.85,"reason":"疑似超时"}\n```',
    ]);
    const signal = new AbortController().signal;
    const decision = await new Router({ llm: llm as never, providerId: "configured" }).route(
      withScores([]),
      opaqueCtx,
      { signal },
    );

    expect(decision).toMatchObject({
      primary: ["network"],
      parallel: ["business"],
      confidence: 0.85,
      reason: "疑似超时",
      source: "l2",
    });
    expect(llm.chat).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ providerId: "configured", temperature: 0, signal }),
    );
    const messages = llm.chat.mock.calls[0][0] as Array<{ content: string }>;
    expect(messages[1].content).not.toContain('"id":"general"');
  });

  it("从带前后文本的 JSON 中提取对象并为缺失 reason 使用空字符串", async () => {
    const llm = fakeLlm(['result: {"primary":["network"],"confidence":0.7} done']);
    const decision = await new Router({ llm: llm as never }).route(withScores([]), opaqueCtx);

    expect(decision).toMatchObject({ primary: ["network"], confidence: 0.7, reason: "" });
  });

  it.each([
    ["null", "null"],
    ["missing primary", '{"confidence":0.5}'],
    ["parallel is not an array", '{"primary":["network"],"parallel":"business","confidence":0.5}'],
    ["confidence is not a number", '{"primary":["network"],"confidence":"certain"}'],
    ["confidence is infinite", '{"primary":["network"],"confidence":1e400}'],
    ["confidence is negative", '{"primary":["network"],"confidence":-0.1}'],
    ["confidence exceeds one", '{"primary":["network"],"confidence":1.1}'],
    ["reason is not a string", '{"primary":["network"],"confidence":0.5,"reason":42}'],
    ["primary is empty", '{"primary":[],"confidence":0.5}'],
    ["agent id is unknown", '{"primary":["unknown"],"confidence":0.5}'],
  ])("拒绝非法 L2 输出：%s", async (_caseName, content) => {
    const llm = fakeLlm([content]);
    const decision = await new Router({ llm: llm as never }).route(withScores([]), opaqueCtx);

    expect(llm.chat).toHaveBeenCalledTimes(2);
    expect(decision).toMatchObject({ primary: ["general"], confidence: 0.3, source: "l2" });
  });

  it("解析结果的 primary 在校验后消失时按空数组处理并回退", async () => {
    const originalParse = JSON.parse;
    const parseSpy = vi.spyOn(JSON, "parse").mockImplementation((text: string) => {
      if (text !== "stateful-primary") return originalParse(text);
      let reads = 0;
      return Object.defineProperty({ confidence: 0.5 }, "primary", {
        enumerable: true,
        get: () => {
          reads += 1;
          return reads < 3 ? ["network"] : undefined;
        },
      });
    });

    try {
      const llm = fakeLlm(["stateful-primary"]);
      const decision = await new Router({ llm: llm as never }).route(withScores([]), opaqueCtx);

      expect(decision.primary).toEqual(["general"]);
      expect(llm.chat).toHaveBeenCalledTimes(2);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("解析结果的 confidence 在校验后消失时使用默认置信度", async () => {
    const originalParse = JSON.parse;
    const parseSpy = vi.spyOn(JSON, "parse").mockImplementation((text: string) => {
      if (text !== "stateful-confidence") return originalParse(text);
      let reads = 0;
      return Object.defineProperty({ primary: ["network"] }, "confidence", {
        enumerable: true,
        get: () => {
          reads += 1;
          return reads < 5 ? 0.6 : undefined;
        },
      });
    });

    try {
      const decision = await new Router({ llm: fakeLlm(["stateful-confidence"]) as never }).route(
        withScores([]),
        opaqueCtx,
      );

      expect(decision).toMatchObject({ primary: ["network"], confidence: 0.7 });
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("第一次失败后重试成功", async () => {
    const llm = fakeLlm([
      new Error("temporary failure"),
      '{"primary":["network"],"confidence":0.6,"reason":"retry"}',
    ]);
    const decision = await new Router({ llm: llm as never }).route(withScores([]), opaqueCtx);

    expect(llm.chat).toHaveBeenCalledTimes(2);
    expect(decision.primary).toEqual(["network"]);
  });

  it("两次失败且 general 未启用时明确失败", async () => {
    const reg = withScores([]);
    reg.unregister("general");
    const llm = fakeLlm(["not json"]);

    await expect(new Router({ llm: llm as never }).route(reg, opaqueCtx)).rejects.toThrow(
      "L2 失败且 general 未启用",
    );
  });

  it("调用前已取消时保留 Error 原因且不调用 LLM", async () => {
    const llm = fakeLlm(['{"primary":["network"],"confidence":0.5}']);
    const controller = new AbortController();
    const reason = new Error("cancelled before routing");
    controller.abort(reason);

    await expect(
      new Router({ llm: llm as never }).route(withScores([]), opaqueCtx, {
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(llm.chat).not.toHaveBeenCalled();
  });

  it("非 Error 取消原因转换为 AbortError", async () => {
    const controller = new AbortController();
    controller.abort("stop");

    await expect(
      new Router({ llm: fakeLlm(["unused"]) as never }).route(withScores([]), opaqueCtx, {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("LLM 返回后发生取消时不接受分类结果", async () => {
    const controller = new AbortController();
    const llm = {
      chat: vi.fn(async () => {
        controller.abort(new Error("cancelled after response"));
        return {
          content: '{"primary":["network"],"confidence":0.5}',
          providerId: "test",
          model: null,
          usage: { promptTokens: 0, completionTokens: 0 },
          latencyMs: 1,
          fallbackUsed: [],
        };
      }),
    };

    await expect(
      new Router({ llm: llm as never }).route(withScores([]), opaqueCtx, {
        signal: controller.signal,
      }),
    ).rejects.toThrow("cancelled after response");
    expect(llm.chat).toHaveBeenCalledTimes(1);
  });

  it("LLM 失败同时触发取消时终止重试", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled during failure");
    const llm = {
      chat: vi.fn(async () => {
        controller.abort(reason);
        throw new Error("transport failure");
      }),
    };

    await expect(
      new Router({ llm: llm as never }).route(withScores([]), opaqueCtx, {
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(llm.chat).toHaveBeenCalledTimes(1);
  });
});

describe("Router 人工改派", () => {
  it("人工改派是纯计算，不修改路由偏好", () => {
    const preferences = new Map<string, string>([["existing", "general"]]);
    const decision = new Router({ preferences }).override(crashCtx, ["business"], "改派业务");

    expect(decision).toMatchObject({
      primary: ["business"],
      reason: "改派业务",
      source: "override",
    });
    expect(preferences).toEqual(new Map([["existing", "general"]]));
  });

  it("空人工改派不会抛错或写入空目标偏好", () => {
    const preferences = new Map<string, string>();
    const decision = new Router({ preferences }).override(crashCtx, []);

    expect(preferences).toEqual(new Map());
    expect(decision.reason).toBe("人工改派");
  });

  it("没有偏好表或关键字时仍返回 override 决策", () => {
    const ctx = { ...opaqueCtx, evidence: { summary: "manual" } };

    expect(new Router().override(ctx, ["general"]).evidenceRefs).toEqual(["summary"]);
    expect(new Router({ preferences: new Map() }).override(ctx, ["general"]).primary).toEqual([
      "general",
    ]);
  });
});
