import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { loadDeclarativeDir, loadDeclarativeFile } from "../src/loaders";
import { AgentRegistry } from "../src/registry";
import { validateResult } from "../src/validate";
import type { Agent, AgentContext, AgentResult, Analyzer } from "../src/types";

const fakeAnalyzer: Analyzer = {
  analyze: async (agent: Agent): Promise<AgentResult> => ({
    agentId: agent.descriptor.id,
    hypotheses: [
      {
        id: "H1",
        statement: "疑似耗电",
        confidence: 0.8,
        evidenceRefs: ["summary"],
        excluded: false,
      },
    ],
    suspects: [],
    confidence: 0.8,
    evidenceRefs: ["summary"],
  }),
};

describe("声明式 loader（S9 验收：新增 Agent 不改内核）", () => {
  it("manifest 加载 + 注册 + 冒烟（analyze 产出校验）", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-agents-"));
    const batteryDir = path.join(dir, "battery");
    fs.mkdirSync(batteryDir);
    fs.writeFileSync(
      path.join(batteryDir, "manifest.json"),
      JSON.stringify({
        agentManifest: 1,
        id: "battery",
        name: "耗电分析 Agent",
        version: "1.0.0",
        category: ["perf", "power"],
        description: "功耗异常分析",
        match: { anyOf: [{ field: "keyword", in: ["wakelock", "batterystats"] }] },
        parallelizable: true,
        handoff: { accepts: [], emits: [] },
        prompt: "battery-system.md",
        runtime: { provider: "codex-local", mode: "read-only" },
      }),
    );
    // 目录加载 + 失败隔离（放一个坏 manifest 不影响）。
    const badDir = path.join(dir, "bad");
    fs.mkdirSync(badDir);
    fs.writeFileSync(path.join(badDir, "manifest.json"), JSON.stringify({ agentManifest: 2 }));
    const agents = loadDeclarativeDir(dir, fakeAnalyzer);
    expect(agents.map((a) => a.descriptor.id)).toEqual(["battery"]);

    const reg = new AgentRegistry();
    agents.forEach((a) => reg.register(a));
    const ctx: AgentContext = {
      taskId: "t1",
      ticket: { key: "MX-1", title: "耗电" },
      evidence: { keywords: ["wakelock"] },
    };
    const scores = reg.match(ctx.evidence);
    expect(scores[0].agentId).toBe("battery");
    const result = await agents[0].analyze(ctx);
    expect(validateResult(result, ctx)).toEqual([]);
  });

  it("evidenceRefs 虚构被校验拒绝", async () => {
    const badAnalyzer: Analyzer = {
      analyze: async (agent: Agent): Promise<AgentResult> => ({
        agentId: agent.descriptor.id,
        hypotheses: [],
        suspects: [],
        confidence: 0.9,
        evidenceRefs: ["log#999"],
      }),
    };
    const file = (() => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-ag-"));
      const f = path.join(dir, "manifest.json");
      fs.writeFileSync(
        f,
        JSON.stringify({
          agentManifest: 1,
          id: "x",
          name: "x",
          version: "1.0.0",
          category: ["general"],
          description: "x",
          prompt: "p",
        }),
      );
      return f;
    })();
    const agent = loadDeclarativeFile(file, badAnalyzer);
    const ctx: AgentContext = { taskId: "t1", ticket: { key: "MX-1", title: "x" }, evidence: {} };
    const result = await agent.analyze(ctx);
    expect(validateResult(result, ctx).some((i) => i.message.includes("log#999"))).toBe(true);
  });
});
