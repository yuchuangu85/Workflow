import { describe, expect, it } from "vitest";
import { evaluateMatch } from "../src/match";
import type { EvidenceBundle } from "../src/types";

const evidence: EvidenceBundle = {
  exceptionType: ["NullPointerException"],
  keywords: ["FATAL"],
  stackFrames: ["LaunchTask.kt:87"],
  source: ["logcat"],
};

describe("L1 规则引擎（S9）", () => {
  it("anyOf 命中打分 + hits 解释", () => {
    const s = evaluateMatch(
      "crash",
      {
        anyOf: [
          { field: "exceptionType", in: ["NullPointerException"] },
          { field: "keyword", in: ["ANR"] },
        ],
      },
      evidence,
    );
    expect(s.score).toBe(1);
    expect(s.hits[0]).toContain("exceptionType:NullPointerException");
  });

  it("allOf 未全中得 0 分", () => {
    const s = evaluateMatch(
      "x",
      {
        allOf: [
          { field: "keyword", in: ["FATAL"] },
          { field: "source", in: ["tombstone"] },
        ],
      },
      evidence,
    );
    expect(s.score).toBe(0);
  });

  it("allOf 全中得分更高", () => {
    const s = evaluateMatch(
      "x",
      {
        allOf: [
          { field: "keyword", in: ["FATAL"] },
          { field: "source", in: ["logcat"] },
        ],
      },
      evidence,
    );
    expect(s.score).toBe(4);
  });
});
