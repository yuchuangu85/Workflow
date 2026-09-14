import { describe, expect, it } from "vitest";
import { AgentRegistry } from "../src/registry";
import type { Agent, EvidenceBundle } from "../src/types";

const mk = (id: string, anyOf: NonNullable<Agent["descriptor"]["match"]["anyOf"]>): Agent => ({
  descriptor: {
    id,
    name: id,
    version: "1.0.0",
    category: ["crash"],
    description: id,
    match: { anyOf },
    parallelizable: true,
    handoff: { accepts: [], emits: [] },
    manifestVersion: 1,
  },
  analyze: async () => ({
    agentId: id,
    hypotheses: [],
    suspects: [],
    confidence: 0.5,
    evidenceRefs: [],
  }),
});

const evidence: EvidenceBundle = { exceptionType: ["NullPointerException"], keywords: ["FATAL"] };

describe("AgentRegistry（S9）", () => {
  it("注册/查重/list/resolve", () => {
    const reg = new AgentRegistry();
    reg.register(mk("a", [{ field: "exceptionType", in: ["NullPointerException"] }]));
    expect(() => reg.register(mk("a", []))).toThrow();
    expect(reg.size).toBe(1);
    expect(reg.list().map((d) => d.id)).toEqual(["a"]);
    expect(reg.resolve(["a"])[0].descriptor.id).toBe("a");
    expect(() => reg.resolve(["missing"])).toThrow();
  });



  it("克隆并深冻结 descriptor，隔离 caller/list/get 修改", () => {
    const reg = new AgentRegistry();
    const agent = mk("immutable", [
      { field: "exceptionType", in: ["NullPointerException"] },
    ]);
    reg.register(agent);

    agent.descriptor.name = "caller-mutated";
    agent.descriptor.category.push("caller-category");
    agent.descriptor.match.anyOf?.[0].in.push("CallerMutation");

    const listed = reg.list()[0];
    expect(listed.name).toBe("immutable");
    expect(listed.category).toEqual(["crash"]);
    expect(listed.match.anyOf?.[0].in).toEqual(["NullPointerException"]);
    expect(Object.isFrozen(listed)).toBe(true);
    expect(Object.isFrozen(listed.category)).toBe(true);
    expect(Object.isFrozen(listed.match.anyOf?.[0].in)).toBe(true);

    expect(() => {
      listed.name = "list-mutated";
    }).toThrow();
    expect(() => {
      reg.get("immutable")!.descriptor.category.push("get-mutated");
    }).toThrow();
    expect(reg.get("immutable")!.descriptor.name).toBe("immutable");
  });

  it("保留 analyze 对原 Agent 实例的 this binding", async () => {
    const reg = new AgentRegistry();
    const agent: Agent = {
      ...mk("bound", []),
      analyze: async function () {
        if (this !== agent) throw new Error("analyze binding changed");
        return {
          agentId: "bound",
          hypotheses: [],
          suspects: [],
          confidence: 0.5,
          evidenceRefs: [],
        };
      },
    };
    reg.register(agent);

    await expect(reg.get("bound")!.analyze({
      taskId: "task",
      ticket: { key: "MX-1", title: "x" },
      evidence: {},
    })).resolves.toMatchObject({ agentId: "bound" });
  });

  it("match 排序与 hits", () => {
    const reg = new AgentRegistry();
    reg.register(mk("weak", [{ field: "keyword", in: ["FATAL"] }]));
    reg.register(
      mk("strong", [
        { field: "exceptionType", in: ["NullPointerException"] },
        { field: "keyword", in: ["FATAL"] },
      ]),
    );
    const scores = reg.match(evidence);
    expect(scores[0].agentId).toBe("strong");
    expect(scores[0].score).toBeGreaterThan(scores[1].score);
  });
});
