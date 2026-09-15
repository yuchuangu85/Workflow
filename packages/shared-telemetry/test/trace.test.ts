import { describe, expect, it } from "vitest";
import {
  childTrace,
  currentTrace,
  runWithTrace,
  setSpanEmitter,
  withSpan,
  type SpanRecord,
} from "../src/trace";

describe("TraceContext（S3）", () => {
  it("在上下文外安全读取并合并 child trace", async () => {
    expect(currentTrace()).toBeUndefined();
    expect(childTrace({ taskId: "outside" })).toEqual({ taskId: "outside" });

    await runWithTrace({ traceId: "t-child", taskId: "parent" }, async () => {
      expect(currentTrace()).toMatchObject({ traceId: "t-child", taskId: "parent" });
      expect(childTrace({ phase: "N7" })).toEqual({
        traceId: "t-child",
        taskId: "parent",
        phase: "N7",
      });
    });
  });

  it("withSpan 产出带计时的 span 树", async () => {
    const spans: SpanRecord[] = [];
    setSpanEmitter({ emit: (s) => spans.push(s) });
    try {
      await runWithTrace({ traceId: "t1", taskId: "MX-1", phase: "N7" }, async () => {
        await withSpan("locate", async (span) => {
          span.setAttribute("hits", 2);
          await withSpan("read", async () => undefined);
        });
      });
      expect(spans.length).toBe(2);
      const root = spans.find((s) => s.name === "locate")!;
      const child = spans.find((s) => s.name === "read")!;
      expect(root.traceId).toBe("t1");
      expect(child.parentSpanId).toBe(root.spanId);
      expect(root.durationMs).toBeGreaterThanOrEqual(0);
      expect(root.status).toBe("ok");
      expect(root.attributes).toMatchObject({ hits: 2 });
    } finally {
      setSpanEmitter(undefined);
    }
  });

  it("失败 span 标记 failed 且异常透传", async () => {
    const spans: SpanRecord[] = [];
    setSpanEmitter({ emit: (s) => spans.push(s) });
    try {
      await expect(
        runWithTrace({ traceId: "t2" }, () =>
          withSpan("boom", async () => {
            throw new Error("x");
          }),
        ),
      ).rejects.toThrow("x");
      expect(spans[0].status).toBe("failed");
    } finally {
      setSpanEmitter(undefined);
    }
  });
});
