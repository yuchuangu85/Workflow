import type { DatasetLayer, EvaluationSuite, GateResult, GateViolation } from "./types";

const DEFAULT_THRESHOLDS: Record<
  "l1" | "l2",
  Partial<Record<EvaluationSuite, Record<string, number>>>
> = {
  l1: {
    route: { routeAcc1: 0.8, routeAcc3: 0.95 },
    hallucination: { hallucinationRate: 0.02, schemaCompliance: 1 },
    arbitration: { arbitrationAgreement: 0.85, selfConsistency: 1 },
  },
  l2: {
    route: { routeAcc1: 0.75, routeAcc3: 0.9 },
    hallucination: { hallucinationRate: 0.01, schemaCompliance: 1 },
    arbitration: { arbitrationAgreement: 0.8, selfConsistency: 1 },
  },
};

const LOWER_IS_BETTER = new Set(["hallucinationRate"]);

export function defaultThresholds(
  layer: DatasetLayer,
  suite: EvaluationSuite,
): Record<string, number> {
  if (layer === "l3") return {};
  return { ...(DEFAULT_THRESHOLDS[layer][suite] ?? {}) };
}

export function evaluateGate(
  metrics: Record<string, number>,
  thresholds: Record<string, number>,
): GateResult {
  const violations: GateViolation[] = [];
  for (const [metric, threshold] of Object.entries(thresholds)) {
    const actual = metrics[metric];
    if (actual === undefined) throw new Error(`threshold references unknown metric: ${metric}`);
    const operator = LOWER_IS_BETTER.has(metric) ? "<=" : ">=";
    const passed = operator === "<=" ? actual <= threshold : actual >= threshold;
    if (!passed) violations.push({ metric, actual, operator, threshold });
  }
  return { passed: violations.length === 0, thresholds, violations };
}

export function parseThresholdOverrides(values: string[]): Record<string, number> {
  const thresholds: Record<string, number> = {};
  for (const value of values) {
    const separator = value.indexOf("=");
    if (separator <= 0) throw new Error(`invalid --threshold ${value}; expected metric=value`);
    const metric = value.slice(0, separator);
    const threshold = Number(value.slice(separator + 1));
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new Error(`invalid threshold for ${metric}; expected a number from 0 to 1`);
    }
    thresholds[metric] = threshold;
  }
  return thresholds;
}
