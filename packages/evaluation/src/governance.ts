import type {
  DatasetLayer,
  EvaluationDataset,
  EvaluationProvenance,
  EvaluationSample,
  EvaluationSuite,
} from "./types";

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const GIT_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const BUILTIN_PREFIX = "workflow-evaluation/";
const BUILTIN_COUNTS: Record<DatasetLayer, { minimum: number; maximum: number }> = {
  l1: { minimum: 200, maximum: 200 },
  l2: { minimum: 50, maximum: Number.POSITIVE_INFINITY },
  l3: { minimum: 10, maximum: 10 },
};
const EXPECTED_SOURCES: Record<DatasetLayer, string> = {
  l1: "synthetic",
  l2: "deidentified-history",
  l3: "golden-repository",
};

export function validateDatasetGovernance(
  dataset: EvaluationDataset,
  suite: EvaluationSuite,
  minimumVersion?: string,
): void {
  if (!VERSION_PATTERN.test(dataset.datasetVersion)) {
    throw new Error("datasetVersion must use numeric major.minor.patch format");
  }
  if (minimumVersion !== undefined) {
    assertVersion(minimumVersion, "--min-dataset-version");
    if (compareVersions(dataset.datasetVersion, minimumVersion) < 0) {
      throw new Error(
        `datasetVersion ${dataset.datasetVersion} is older than required ${minimumVersion}`,
      );
    }
  }
  if (dataset.samples.length === 0) throw new Error("governed datasets must contain samples");
  const ids = new Set<string>();
  for (const sample of dataset.samples) {
    if (ids.has(sample.id)) throw new Error(`duplicate sample id: ${sample.id}`);
    ids.add(sample.id);
  }
  if (suite === "e2e" && dataset.layer !== "l3") {
    throw new Error("e2e suite requires an l3 dataset");
  }
  if (suite !== "e2e" && dataset.layer === "l3") {
    throw new Error(`${suite} suite does not accept an l3 dataset`);
  }
  if (dataset.suites && !dataset.suites.includes(suite)) {
    throw new Error(`dataset does not declare support for the ${suite} suite`);
  }
  validateSuiteAnnotations(dataset.samples, suite);
  if (dataset.provenance?.fixtureId.startsWith(BUILTIN_PREFIX)) {
    validateBuiltinDataset(dataset);
  }
}

export function validateGateProvenance(provenance: EvaluationProvenance): void {
  if (!provenance.modelVersion?.trim()) throw new Error("--gate requires --model-version");
  if (!provenance.gitCommit?.trim()) throw new Error("--gate requires --git-commit");
  if (!GIT_OBJECT_ID_PATTERN.test(provenance.gitCommit)) {
    throw new Error("--gate requires --git-commit to be a full 40 or 64 character object ID");
  }
  if (!Number.isSafeInteger(provenance.randomSeed) || (provenance.randomSeed ?? -1) < 0) {
    throw new Error("--gate requires a non-negative integer --seed");
  }
}

export function compareVersions(left: string, right: string): number {
  assertVersion(left, "datasetVersion");
  assertVersion(right, "datasetVersion");
  const leftParts = left.split(".").map(Number);
  const rightParts = right.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

function validateBuiltinDataset(dataset: EvaluationDataset): void {
  const provenance = dataset.provenance;
  if (!provenance) throw new Error("builtin dataset requires provenance");
  const expectedId = `${BUILTIN_PREFIX}${dataset.layer}/${dataset.datasetVersion}`;
  if (provenance.fixtureId !== expectedId) {
    throw new Error(`builtin fixtureId must be ${expectedId}`);
  }
  if (provenance.generator !== "packages/evaluation/fixtures/generate.mjs") {
    throw new Error("builtin dataset must name the repository fixture generator");
  }
  assertVersion(provenance.generatorVersion, "provenance.generatorVersion");
  if (compareVersions(provenance.generatorVersion, dataset.datasetVersion) !== 0) {
    throw new Error("builtin generatorVersion must match datasetVersion");
  }
  if (!Number.isSafeInteger(provenance.seed) || provenance.seed < 0) {
    throw new Error("builtin provenance seed must be a non-negative integer");
  }
  if (provenance.source !== EXPECTED_SOURCES[dataset.layer]) {
    throw new Error(`builtin ${dataset.layer} dataset has an invalid provenance source`);
  }
  if (provenance.containsProductionData !== false) {
    throw new Error("builtin datasets must not contain production data");
  }
  const count = BUILTIN_COUNTS[dataset.layer];
  if (dataset.samples.length < count.minimum || dataset.samples.length > count.maximum) {
    const expected =
      count.minimum === count.maximum ? `${count.minimum}` : `at least ${count.minimum}`;
    throw new Error(`builtin ${dataset.layer} dataset must contain ${expected} samples`);
  }
  for (const sample of dataset.samples) {
    const annotation = sample.metadata?.annotation;
    if (
      annotation?.status !== "approved" ||
      annotation.annotators.length < 2 ||
      !annotation.adjudicator.trim()
    ) {
      throw new Error(
        `builtin sample ${sample.id} lacks approved dual annotation and adjudication`,
      );
    }
  }
}

function validateSuiteAnnotations(samples: EvaluationSample[], suite: EvaluationSuite): void {
  for (const sample of samples) {
    const prediction = sample.prediction;
    if (!prediction) throw new Error(`sample ${sample.id} lacks a deterministic prediction`);
    if (suite === "route") {
      requireStrings(sample.labels.agents, sample.id, "labels.agents", true);
      requireStrings(prediction.primary, sample.id, "prediction.primary", true);
    } else if (suite === "hallucination") {
      requireStrings(sample.labels.refs, sample.id, "labels.refs", false);
      requireStrings(prediction.evidenceRefs, sample.id, "prediction.evidenceRefs", false);
      if (typeof prediction.schemaValid !== "boolean") {
        throw new Error(`sample ${sample.id} prediction.schemaValid must be boolean`);
      }
    } else if (suite === "arbitration") {
      requireString(sample.labels.selectedReportId, sample.id, "labels.selectedReportId");
      requireString(prediction.selectedReportId, sample.id, "prediction.selectedReportId");
      requireString(
        prediction.repeatSelectedReportId,
        sample.id,
        "prediction.repeatSelectedReportId",
      );
    } else {
      requireStrings(sample.labels.suspectFiles, sample.id, "labels.suspectFiles", true);
      requireString(sample.labels.rootCause, sample.id, "labels.rootCause");
      requireString(prediction.rootCause, sample.id, "prediction.rootCause");
      const suspectFiles = Array.isArray(prediction.suspects)
        ? prediction.suspects.flatMap((suspect) =>
            typeof suspect === "object" &&
            suspect !== null &&
            "file" in suspect &&
            typeof suspect.file === "string"
              ? [suspect.file]
              : [],
          )
        : [];
      if (suspectFiles.length === 0) {
        throw new Error(`sample ${sample.id} prediction.suspects must contain a file`);
      }
    }
  }
}

function requireStrings(value: unknown, sampleId: string, field: string, nonEmpty: boolean): void {
  if (
    !Array.isArray(value) ||
    (nonEmpty && value.length === 0) ||
    !value.every((item) => typeof item === "string" && item.trim() !== "")
  ) {
    throw new Error(
      `sample ${sampleId} ${field} must be ${nonEmpty ? "a non-empty" : "an"} string array`,
    );
  }
}

function requireString(value: unknown, sampleId: string, field: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`sample ${sampleId} ${field} must be a non-empty string`);
  }
}

function assertVersion(value: string, field: string): void {
  if (!VERSION_PATTERN.test(value)) {
    throw new Error(`${field} must use numeric major.minor.patch format`);
  }
}
