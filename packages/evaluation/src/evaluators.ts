import type {
  EvaluationDataset,
  EvaluationReport,
  EvaluationSample,
  EvaluationSuite,
  Failure,
} from "./types";

export function evaluate(
  dataset: EvaluationDataset,
  suite: EvaluationSuite,
  now = new Date(),
): EvaluationReport {
  const results = dataset.samples.map((sample) => evaluateSample(sample, suite));
  const failures = results.flatMap((result) => (result.failure ? [result.failure] : []));
  const metrics = aggregate(suite, results);
  const report: EvaluationReport = {
    schemaVersion: "eval-report/v1",
    suite,
    dataset: {
      ...(dataset.name ? { name: dataset.name } : {}),
      datasetVersion: dataset.datasetVersion,
      layer: dataset.layer,
      sampleCount: dataset.samples.length,
      ...(dataset.provenance ? { provenance: dataset.provenance } : {}),
    },
    generatedAt: now.toISOString(),
    metrics,
    failures,
  };
  if (suite === "route") report.confusionMatrix = confusionMatrix(results);
  return report;
}

type SampleResult = {
  passed: boolean;
  values: Record<string, number>;
  actual?: string;
  expected?: string;
  failure?: Failure;
};

function evaluateSample(sample: EvaluationSample, suite: EvaluationSuite): SampleResult {
  const prediction = sample.prediction ?? {};
  if (suite === "route") {
    const expectedAgents = strings(sample.labels.agents);
    const primary = strings(prediction.primary);
    const actual = primary[0] ?? "<none>";
    const top3 = primary.slice(0, 3);
    const passed1 = expectedAgents.includes(actual);
    const passed3 = top3.some((agentId) => expectedAgents.includes(agentId));
    const expected = expectedAgents.includes(actual) ? actual : expectedAgents[0];
    return result({
      passed1,
      passed3,
      actual,
      expected,
      failure: !passed1
        ? {
            sampleId: sample.id,
            reason: passed3
              ? "expected agent was not ranked first"
              : "expected agent not found in primary top 3",
            details: { expectedAgents, primary },
          }
        : undefined,
    });
  }
  if (suite === "hallucination") {
    const known = new Set(strings(sample.labels.refs));
    const refs = [...strings(prediction.evidenceRefs), ...hypothesisRefs(prediction.hypotheses)];
    const invalid = refs.filter((ref) => !known.has(ref));
    const refsValid = invalid.length === 0;
    const schemaValid = prediction.schemaValid !== false;
    return {
      passed: refsValid && schemaValid,
      values: {
        invalidRefs: invalid.length,
        totalRefs: refs.length,
        schemaValid: schemaValid ? 1 : 0,
      },
      failure:
        refsValid && schemaValid
          ? undefined
          : {
              sampleId: sample.id,
              reason: refsValid
                ? "prediction does not comply with the output schema"
                : "prediction contains unknown evidence references",
              details: refsValid ? { schemaValid: false } : { invalidRefs: invalid },
            },
    };
  }
  if (suite === "arbitration") {
    const expected = stringValue(sample.labels.selectedReportId);
    const selected = stringValue(prediction.selectedReportId);
    const repeated = stringValue(prediction.repeatSelectedReportId);
    const agreement = selected !== undefined && selected === expected;
    const selfConsistent = selected !== undefined && selected === repeated;
    return result({
      passed1: agreement,
      passed3: selfConsistent,
      actual: selected,
      expected,
      failure:
        agreement && selfConsistent
          ? undefined
          : {
              sampleId: sample.id,
              reason: "arbitration disagrees with label or is not self-consistent",
              details: { expected, selected, repeated },
            },
    });
  }
  const expectedFiles = strings(sample.labels.suspectFiles);
  const actualFiles = strings(prediction.suspectFiles ?? suspectsFiles(prediction.suspects));
  const filesMatch = expectedFiles.every((file) => actualFiles.includes(file));
  const expectedRootCause = stringValue(sample.labels.rootCause);
  const actualRootCause = stringValue(prediction.rootCause);
  const rootCauseMatch = expectedRootCause === undefined || actualRootCause === expectedRootCause;
  const passed = filesMatch && rootCauseMatch;
  return {
    passed,
    values: { suspectHit: filesMatch ? 1 : 0, rootCauseMatch: rootCauseMatch ? 1 : 0 },
    failure: passed
      ? undefined
      : {
          sampleId: sample.id,
          reason: "e2e output misses expected suspect or root cause",
          details: { expectedFiles, actualFiles, expectedRootCause, actualRootCause },
        },
  };
}

function aggregate(suite: EvaluationSuite, results: SampleResult[]): Record<string, number> {
  const count = results.length;
  if (suite === "route")
    return {
      routeAcc1: ratio(results.filter((r) => r.values.acc1 === 1).length, count),
      routeAcc3: ratio(results.filter((r) => r.values.acc3 === 1).length, count),
    };
  if (suite === "hallucination") {
    const invalid = sum(results, "invalidRefs");
    const total = sum(results, "totalRefs");
    return {
      hallucinationRate: total === 0 ? 0 : ratio(invalid, total),
      schemaCompliance: ratio(sum(results, "schemaValid"), count),
    };
  }
  if (suite === "arbitration")
    return {
      arbitrationAgreement: ratio(results.filter((r) => r.values.agreement === 1).length, count),
      selfConsistency: ratio(results.filter((r) => r.values.selfConsistent === 1).length, count),
    };
  return {
    suspectHitRate: ratio(sum(results, "suspectHit"), count),
    rootCauseMatchRate: ratio(sum(results, "rootCauseMatch"), count),
  };
}

function result(input: {
  passed1: boolean;
  passed3: boolean;
  actual?: string;
  expected?: string;
  failure?: Failure;
}): SampleResult {
  return {
    passed: input.passed1 && input.passed3,
    values: {
      acc1: input.passed1 ? 1 : 0,
      acc3: input.passed3 ? 1 : 0,
      agreement: input.passed1 ? 1 : 0,
      selfConsistent: input.passed3 ? 1 : 0,
    },
    actual: input.actual,
    expected: input.expected,
    failure: input.failure,
  };
}
function confusionMatrix(results: SampleResult[]): Record<string, Record<string, number>> {
  const matrix: Record<string, Record<string, number>> = {};
  for (const r of results) {
    if (!r.actual || !r.expected) continue;
    matrix[r.expected] ??= {};
    matrix[r.expected][r.actual] = (matrix[r.expected][r.actual] ?? 0) + 1;
  }
  return matrix;
}
function suspectsFiles(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((item) =>
        typeof item === "object" && item !== null && "file" in item && typeof item.file === "string"
          ? [item.file]
          : [],
      )
    : [];
}
function hypothesisRefs(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((item) =>
        typeof item === "object" && item !== null && "evidenceRefs" in item
          ? strings(item.evidenceRefs)
          : [],
      )
    : [];
}
function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}
function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function sum(results: SampleResult[], key: string): number {
  return results.reduce((total, result) => total + (result.values[key] ?? 0), 0);
}
function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 1 : Number((numerator / denominator).toFixed(6));
}
