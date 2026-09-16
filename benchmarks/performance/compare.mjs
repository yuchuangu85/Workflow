export function compareMeasurements(measurements, baseline) {
  if (!baseline || baseline.schemaVersion !== 1 || !baseline.benchmarks) {
    throw new Error("Unsupported or missing performance baseline (expected schemaVersion 1)");
  }

  const measuredById = new Map(measurements.map((measurement) => [measurement.id, measurement]));
  const comparisons = [];

  for (const [id, budget] of Object.entries(baseline.benchmarks)) {
    if (
      !Number.isFinite(budget.baselineMs) ||
      budget.baselineMs <= 0 ||
      !Number.isFinite(budget.absoluteBudgetMs) ||
      budget.absoluteBudgetMs <= 0 ||
      !Number.isFinite(budget.maxRegressionRatio) ||
      budget.maxRegressionRatio <= 0
    ) {
      throw new Error(`Invalid performance budget for ${id}`);
    }
    const measurement = measuredById.get(id);
    if (!measurement) {
      comparisons.push({
        id,
        status: "hard-regression",
        reasons: ["measurement missing"],
        baselineMs: budget.baselineMs,
        absoluteBudgetMs: budget.absoluteBudgetMs,
        maxRegressionRatio: budget.maxRegressionRatio,
      });
      continue;
    }

    const currentMs = measurement.medianMs;
    if (!Number.isFinite(currentMs) || currentMs < 0) {
      comparisons.push({
        id,
        status: "hard-regression",
        reasons: ["measurement is not a finite non-negative duration"],
        currentMs,
        baselineMs: budget.baselineMs,
        absoluteBudgetMs: budget.absoluteBudgetMs,
        maxRegressionRatio: budget.maxRegressionRatio,
      });
      continue;
    }

    const regressionRatio = currentMs / budget.baselineMs;
    const reasons = [];
    if (currentMs > budget.absoluteBudgetMs) {
      reasons.push(
        `median ${currentMs.toFixed(3)}ms exceeds absolute budget ${budget.absoluteBudgetMs.toFixed(3)}ms`,
      );
    }
    if (regressionRatio > budget.maxRegressionRatio) {
      reasons.push(
        `ratio ${regressionRatio.toFixed(3)}x exceeds baseline limit ${budget.maxRegressionRatio.toFixed(3)}x`,
      );
    }

    comparisons.push({
      id,
      status: reasons.length === 0 ? "pass" : "hard-regression",
      reasons,
      currentMs,
      baselineMs: budget.baselineMs,
      regressionRatio: Number(regressionRatio.toFixed(3)),
      absoluteBudgetMs: budget.absoluteBudgetMs,
      maxRegressionRatio: budget.maxRegressionRatio,
    });
  }

  for (const measurement of measurements) {
    if (!(measurement.id in baseline.benchmarks)) {
      comparisons.push({
        id: measurement.id,
        status: "unbudgeted",
        reasons: ["measurement has no committed baseline or absolute budget"],
        currentMs: measurement.medianMs,
      });
    }
  }

  return {
    passed: comparisons.every((comparison) => comparison.status === "pass"),
    comparisons,
  };
}
