import { describe, expect, it } from "vitest";
import { DEFAULT_BUDGET_RULES, evaluateBudget, validateBudgetRule } from "../src";
import type { BudgetRule } from "../src";

const maximum: BudgetRule = {
  key: "example",
  unit: "count",
  softLimit: 10,
  hardLimit: 20,
  softAction: "degrade",
  hardAction: "reject",
};

describe("budget evaluation", () => {
  it("uses strict threshold crossings for ok, soft, and direct hard decisions", () => {
    expect(evaluateBudget(maximum, 10).level).toBe("ok");
    expect(evaluateBudget(maximum, 11)).toMatchObject({
      level: "soft",
      action: "degrade",
      consecutiveSoftBreaches: 1,
    });
    expect(evaluateBudget(maximum, 21, 2)).toMatchObject({
      level: "hard",
      action: "reject",
      directHardLimit: true,
      escalatedFromSoft: false,
      consecutiveSoftBreaches: 0,
    });
  });

  it("escalates the third consecutive soft breach once and resets the streak", () => {
    expect(evaluateBudget(maximum, 11, 1)).toMatchObject({
      level: "soft",
      consecutiveSoftBreaches: 2,
    });
    expect(evaluateBudget(maximum, 11, 2)).toMatchObject({
      level: "hard",
      directHardLimit: false,
      escalatedFromSoft: true,
      consecutiveSoftBreaches: 0,
    });
  });

  it("supports policies with only a soft or only a hard limit", () => {
    expect(evaluateBudget(DEFAULT_BUDGET_RULES.logBytes, 201 * 1024 ** 2)).toMatchObject({
      level: "soft",
      action: "stream-and-segment",
    });
    expect(evaluateBudget(DEFAULT_BUDGET_RULES.extractedFiles, 10_001)).toMatchObject({
      level: "hard",
      action: "reject-and-clean-staging",
    });
  });

  it("supports minimum watermarks", () => {
    const freeDisk = DEFAULT_BUDGET_RULES.freeDiskBytes;
    expect(evaluateBudget(freeDisk, 3 * 1024 ** 3).level).toBe("ok");
    expect(evaluateBudget(freeDisk, 1536 * 1024 ** 2).level).toBe("soft");
    expect(evaluateBudget(freeDisk, 512 * 1024 ** 2)).toMatchObject({
      level: "hard",
      action: "reject-new-task",
    });
  });

  it("rejects invalid soft/hard ordering for either direction", () => {
    expect(() => validateBudgetRule({ ...maximum, softLimit: 20 })).toThrow("out of order");
    expect(() =>
      validateBudgetRule({ ...maximum, direction: "minimum", softLimit: 5, hardLimit: 10 }),
    ).toThrow("out of order");
  });
});
