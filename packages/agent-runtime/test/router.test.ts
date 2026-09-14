import { describe, expect, it, vi } from "vitest";
import { AgentRegistry } from "../src/registry";
import { Router } from "../src/router";
import { createBuiltinAgents } from "../src/builtin/agents";
import type { Analyzer } from "../src/types";
import type { AgentContext } from "../src/types";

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
  evidence: { exceptionType: ["NullPointerException"], keywords: ["FATAL"] },
};

function registry(): AgentRegistry {
  const reg = new AgentRegistry();
  for (const a of createBuiltinAgents(fakeAnalyzer)) reg.register(a);
  return reg;
}

function fakeLlm(respond: () => string): unknown {
  return {
    chat: vi.fn(async () => ({
      content: respond(),
      providerId: "t",
      model: null,
      usage: { promptTokens: 0, completionTokens: 0 },
      latencyMs: 1,
      fallbackUsed: [],
    })),
  };
}

describe("Router（S11）", () => {
  it("L1 唯一强命中直路由（样例崩溃日志 → crash）", async () => {
    const router = new Router();
    const d = await router.route(registry(), crashCtx);
    expect(d.primary).toEqual(["crash"]);
    expect(d.source).toBe("l1");
  });

  it("弱命中走 L2 分类器", async () => {
    const llm = fakeLlm(() =>
      JSON.stringify({ primary: ["network"], confidence: 0.85, reason: "疑似超时" }),
    );
    const router = new Router({ llm: llm as never });
    const d = await router.route(registry(), {
      taskId: "t2",
      ticket: { key: "MX-2", title: "请求失败" },
      evidence: { keywords: ["超时", "逻辑错误"] },
    });
    expect(d.source).toBe("l2");
    expect(d.primary).toEqual(["network"]);
  });

  it("L2 非法输出回退 general", async () => {
    const llm = fakeLlm(() => "not json");
    const router = new Router({ llm: llm as never });
    const d = await router.route(registry(), {
      taskId: "t3",
      ticket: { key: "MX-3", title: "x" },
      evidence: { keywords: ["奇怪现象"] },
    });
    expect(d.primary).toEqual(["general"]);
  });

  it("人工改派记录偏好", async () => {
    const prefs = new Map<string, string>();
    const router = new Router({ preferences: prefs });
    const d = router.override(crashCtx, ["business"], "改派业务");
    expect(d.source).toBe("override");
    expect(prefs.get("FATAL")).toBe("business");
  });
});

it("malformed L2 confidence is rejected rather than trusted", async () => {
  const router = new Router({ llm: fakeLlm(() => JSON.stringify({ primary: ["network"], confidence: "certain" })) as never });
  const decision = await router.route(registry(), { taskId: "bad", ticket: { key: "X", title: "opaque" }, evidence: {} });
  expect(decision.primary).toEqual(["general"]);
  expect(decision.confidence).toBe(0.3);
  expect(decision.evidenceRefs).not.toContain("summary");
});

it("does not route a disabled general fallback", async () => {
  const reg = registry(); reg.unregister("general");
  await expect(new Router().route(reg, { taskId: "disabled", ticket: { key: "X", title: "opaque" }, evidence: {} })).rejects.toThrow(/已启用/);
});
