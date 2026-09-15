import { describe, expect, it } from "vitest";
import { evaluateMatch } from "../src/match";
import type { EvidenceBundle, RuleClause } from "../src/types";

const evidence: EvidenceBundle = {
  exceptionType: ["NullPointerException"],
  keywords: ["FATAL"],
  errorCodes: ["E_CONN"],
  stackFrames: ["LaunchTask.kt:87"],
  source: ["logcat"],
};

describe("L1 规则引擎（S9）", () => {
  it("anyOf 只累计实际命中的子句并保留可解释标签", () => {
    const score = evaluateMatch(
      "crash",
      {
        anyOf: [
          { field: "exceptionType", in: ["NullPointerException"] },
          { field: "keyword", in: ["ANR"] },
          { field: "errorCode", in: ["E_CONN", "E_OTHER"] },
          { field: "stackPattern", in: ["LaunchTask.kt:87"] },
        ],
      },
      evidence,
    );

    expect(score).toEqual({
      agentId: "crash",
      score: 3,
      hits: [
        "exceptionType:NullPointerException",
        "errorCode:E_CONN",
        "stackPattern:LaunchTask.kt:87",
      ],
    });
  });

  it("allOf 任一子句未命中时立即失败但保留此前命中证据", () => {
    const score = evaluateMatch(
      "x",
      {
        allOf: [
          { field: "keyword", in: ["FATAL"] },
          { field: "source", in: ["tombstone"] },
        ],
      },
      evidence,
    );

    expect(score).toEqual({ agentId: "x", score: 0, hits: ["keyword:FATAL"] });
  });

  it("allOf 与 anyOf 同时命中时按强弱权重累计", () => {
    const score = evaluateMatch(
      "x",
      {
        allOf: [
          { field: "keyword", in: ["FATAL"] },
          { field: "source", in: ["logcat"] },
        ],
        anyOf: [{ field: "exceptionType", in: ["NullPointerException"] }],
      },
      evidence,
    );

    expect(score.score).toBe(5);
  });

  it("缺失证据数组与缺失 in 列表都按空集合处理", () => {
    const malformedClause = { field: "keyword" } as RuleClause;
    const score = evaluateMatch("empty", { anyOf: [malformedClause] }, {});

    expect(score).toEqual({ agentId: "empty", score: 0, hits: [] });
  });

  it("缺省 allOf/anyOf 是无命中的空规则", () => {
    expect(evaluateMatch("empty", {}, evidence)).toEqual({ agentId: "empty", score: 0, hits: [] });
  });
});
