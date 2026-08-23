import { describe, expect, it } from "vitest";
import { Blackboard } from "../src/blackboard";
import { buildContext } from "../src/context";

describe("Blackboard 与 ContextManager（S11）", () => {
  it("五分区只增 + 写入者隔离", () => {
    const bb = new Blackboard();
    bb.claimWriter("evidence", "log-analyzer");
    bb.append("evidence", "log-analyzer", { ref: "log#1" });
    expect(bb.get("evidence").length).toBe(1);
    expect(() => bb.append("evidence", "other", {})).toThrow();
    expect(Object.keys(bb.snapshot()).length).toBe(5);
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
    expect(ctx.evidence.stackFrames?.length).toBe(3);
    expect(ctx.evidence.errorCodes?.length).toBe(3);
    expect(warnings.length).toBeGreaterThan(0);
    expect(ctx.evidence.summary).toBe("摘要");
  });
});
