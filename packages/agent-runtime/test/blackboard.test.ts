import { describe, expect, it } from "vitest";
import { Blackboard } from "../src/blackboard";
import { buildContext } from "../src/context";

describe("Blackboard 与 ContextManager（S11）", () => {
  it("要求先 claim，且只允许同 owner 幂等 claim", () => {
    const bb = new Blackboard();
    expect(() => bb.append("evidence", "log-analyzer", {})).toThrow("未声明");

    bb.claimWriter("evidence", "log-analyzer");
    bb.claimWriter("evidence", "log-analyzer");
    expect(() => bb.claimWriter("evidence", "other")).toThrow("已被声明");

    bb.append("evidence", "log-analyzer", { ref: "log#1" });
    expect(bb.get("evidence")).toHaveLength(1);
    expect(() => bb.append("evidence", "other", {})).toThrow("写入被拒");
  });

  it("snapshot 深度不可变，且不冻结或引用调用方数据", () => {
    const bb = new Blackboard();
    const input = { nested: { refs: ["log#1"] } };
    bb.claimWriter("evidence", "log-analyzer");
    bb.append("evidence", "log-analyzer", input);

    const snapshot = bb.snapshot();
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.evidence)).toBe(true);
    expect(Object.isFrozen(snapshot.evidence[0].data)).toBe(true);
    expect(Object.isFrozen((snapshot.evidence[0].data as typeof input).nested.refs)).toBe(true);
    expect(Object.isFrozen(input)).toBe(false);

    input.nested.refs.push("caller-change");
    expect((snapshot.evidence[0].data as typeof input).nested.refs).toEqual(["log#1"]);
  });

  it("Context 深克隆并冻结 ticket/evidence/history/budget/skills/tools，且不冻结输入", () => {
    const input = {
      taskId: "t1",
      ticket: { key: "MX-1", title: "x" },
      evidence: { refs: ["log:main.log"], summary: "摘要" },
      history: [{ at: "2026-09-11T00:00:00.000Z", actor: "human" as const, note: "review" }],
      budgetTokens: 100,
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
      tools: { allowed: ["read"] },
    };

    const { ctx } = buildContext(input);
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen(ctx.ticket)).toBe(true);
    expect(Object.isFrozen(ctx.evidence.refs)).toBe(true);
    expect(Object.isFrozen(ctx.history)).toBe(true);
    expect(Object.isFrozen(ctx.budget)).toBe(true);
    expect(Object.isFrozen(ctx.skills?.[0])).toBe(true);
    expect(Object.isFrozen((ctx.tools as typeof input.tools).allowed)).toBe(true);
    expect(Object.isFrozen(input)).toBe(false);
    expect(Object.isFrozen(input.ticket)).toBe(false);

    input.ticket.title = "caller-change";
    input.evidence.refs.push("log:other.log");
    input.tools.allowed.push("write");
    expect(ctx.ticket.title).toBe("x");
    expect(ctx.evidence.refs).toEqual(["log:main.log"]);
    expect((ctx.tools as typeof input.tools).allowed).toEqual(["read"]);
  });



  it("Context 对 Date、accessor、function 和自定义 prototype fail closed", () => {
    const withTools = (tools: unknown) =>
      buildContext({
        taskId: "t1",
        ticket: { key: "MX-1", title: "x" },
        evidence: {},
        tools,
      });

    expect(() => withTools({ nested: new Date() })).toThrow("不支持");
    expect(() => withTools({ run: () => undefined })).toThrow("不支持");

    let getterCalled = false;
    const accessor = {} as Record<string, unknown>;
    Object.defineProperty(accessor, "external", {
      enumerable: true,
      get: () => {
        getterCalled = true;
        return { mutable: true };
      },
    });
    expect(() => withTools(accessor)).toThrow("accessor");
    expect(getterCalled).toBe(false);

    class CustomMetadata {
      value = "external";
    }
    expect(() => withTools(new CustomMetadata())).toThrow("prototype");
  });

  it("证据超预算裁剪（堆栈/错误码截断保留摘要）", () => {
    const { ctx, warnings } = buildContext({
      taskId: "t1",
      ticket: { key: "MX-1", title: "x" },
      evidence: {
        stackFrames: ["a", "b", "c", "d", "e"],
        errorCodes: ["1", "2", "3", "4"],
        summary: "摘要",
      },
      budgetTokens: 10,
    });
    expect(ctx.evidence.stackFrames).toHaveLength(3);
    expect(ctx.evidence.errorCodes).toHaveLength(3);
    expect(warnings.length).toBeGreaterThan(0);
    expect(ctx.evidence.summary).toBe("摘要");
  });
});
