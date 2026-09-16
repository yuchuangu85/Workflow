import assert from "node:assert/strict";
import test from "node:test";
import { compareMeasurements } from "./compare.mjs";

const baseline = {
  schemaVersion: 1,
  benchmarks: {
    core: { baselineMs: 100, absoluteBudgetMs: 250, maxRegressionRatio: 2 },
  },
};

test("passes a measurement within relative and absolute budgets", () => {
  const result = compareMeasurements([{ id: "core", medianMs: 150 }], baseline);
  assert.equal(result.passed, true);
  assert.equal(result.comparisons[0].status, "pass");
  assert.equal(result.comparisons[0].regressionRatio, 1.5);
});

test("fails when the committed-baseline ratio regresses", () => {
  const result = compareMeasurements([{ id: "core", medianMs: 225 }], baseline);
  assert.equal(result.passed, false);
  assert.equal(result.comparisons[0].status, "hard-regression");
  assert.match(result.comparisons[0].reasons[0], /ratio/);
});

test("fails when the absolute budget is exceeded", () => {
  const result = compareMeasurements([{ id: "core", medianMs: 260 }], baseline);
  assert.equal(result.passed, false);
  assert.equal(result.comparisons[0].reasons.length, 2);
  assert.match(result.comparisons[0].reasons[0], /absolute budget/);
});

test("fails closed for missing and invalid measurements", () => {
  const missing = compareMeasurements([], baseline);
  assert.equal(missing.passed, false);
  assert.match(missing.comparisons[0].reasons[0], /missing/);

  const invalid = compareMeasurements([{ id: "core", medianMs: Number.NaN }], baseline);
  assert.equal(invalid.passed, false);
  assert.match(invalid.comparisons[0].reasons[0], /finite/);
});

test("fails closed when a new measurement has no committed budget", () => {
  const result = compareMeasurements(
    [
      { id: "core", medianMs: 50 },
      { id: "new-core", medianMs: 10 },
    ],
    baseline,
  );
  assert.equal(result.passed, false);
  assert.equal(result.comparisons[1].status, "unbudgeted");
});

test("rejects malformed committed budgets", () => {
  assert.throws(
    () =>
      compareMeasurements([{ id: "core", medianMs: 10 }], {
        schemaVersion: 1,
        benchmarks: { core: { baselineMs: 0, absoluteBudgetMs: 250, maxRegressionRatio: 2 } },
      }),
    /Invalid performance budget/,
  );
});
