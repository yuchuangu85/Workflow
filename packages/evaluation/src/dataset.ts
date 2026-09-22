import type {
  AnnotationMetadata,
  DatasetLayer,
  DatasetProvenance,
  EvaluationDataset,
  EvaluationSample,
  EvaluationSampleMetadata,
  EvaluationSuite,
} from "./types";

const SUITES = new Set<EvaluationSuite>(["route", "hallucination", "arbitration", "e2e"]);

export function parseDataset(value: unknown): EvaluationDataset {
  if (!isRecord(value)) throw new Error("dataset must be an object");
  if (value.schemaVersion !== "eval-dataset/v1")
    throw new Error("unsupported dataset schemaVersion");
  if (typeof value.datasetVersion !== "string" || value.datasetVersion.trim() === "") {
    throw new Error("datasetVersion must be a non-empty string");
  }
  if (!isLayer(value.layer)) throw new Error("layer must be l1, l2, or l3");
  if (!Array.isArray(value.samples)) throw new Error("samples must be an array");
  const samples = value.samples.map((sample, index) => parseSample(sample, index));
  return {
    schemaVersion: "eval-dataset/v1",
    datasetVersion: value.datasetVersion,
    layer: value.layer,
    ...(typeof value.name === "string" ? { name: value.name } : {}),
    ...(value.suites !== undefined ? { suites: parseSuites(value.suites) } : {}),
    ...(value.provenance !== undefined ? { provenance: parseProvenance(value.provenance) } : {}),
    samples,
  };
}

function parseSample(value: unknown, index: number): EvaluationSample {
  if (!isRecord(value) || typeof value.id !== "string" || value.id.trim() === "") {
    throw new Error(`samples[${index}].id must be a non-empty string`);
  }
  if (!isRecord(value.input) || !isRecord(value.labels)) {
    throw new Error(`samples[${index}] must contain input and labels objects`);
  }
  if (value.prediction !== undefined && !isRecord(value.prediction)) {
    throw new Error(`samples[${index}].prediction must be an object`);
  }
  return {
    id: value.id,
    input: value.input,
    labels: value.labels,
    ...(value.prediction ? { prediction: value.prediction } : {}),
    ...(value.metadata !== undefined
      ? { metadata: parseSampleMetadata(value.metadata, index) }
      : {}),
  };
}

function parseSuites(value: unknown): EvaluationSuite[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every(isSuite)) {
    throw new Error("suites must be a non-empty array of supported evaluation suites");
  }
  return [...new Set(value)];
}

function parseProvenance(value: unknown): DatasetProvenance {
  if (!isRecord(value)) throw new Error("provenance must be an object");
  if (
    typeof value.fixtureId !== "string" ||
    typeof value.generator !== "string" ||
    typeof value.generatorVersion !== "string" ||
    !Number.isSafeInteger(value.seed) ||
    !isDatasetSource(value.source) ||
    value.containsProductionData !== false
  ) {
    throw new Error("dataset provenance is invalid or permits production data");
  }
  return {
    fixtureId: value.fixtureId,
    generator: value.generator,
    generatorVersion: value.generatorVersion,
    seed: value.seed as number,
    source: value.source,
    containsProductionData: false,
  };
}

function parseSampleMetadata(value: unknown, index: number): EvaluationSampleMetadata {
  if (!isRecord(value)) throw new Error(`samples[${index}].metadata must be an object`);
  const tags = value.tags;
  if (
    tags !== undefined &&
    (!Array.isArray(tags) ||
      !tags.every((tag) => typeof tag === "string" && tag.trim() !== "") ||
      new Set(tags).size !== tags.length)
  ) {
    throw new Error(`samples[${index}].metadata.tags must be unique non-empty strings`);
  }
  return {
    annotation: parseAnnotation(value.annotation, index),
    ...(typeof value.sourceCaseId === "string" ? { sourceCaseId: value.sourceCaseId } : {}),
    ...(Array.isArray(tags) ? { tags: [...tags] } : {}),
  };
}

function parseAnnotation(value: unknown, index: number): AnnotationMetadata {
  if (
    !isRecord(value) ||
    value.status !== "approved" ||
    !Array.isArray(value.annotators) ||
    value.annotators.length < 2 ||
    !value.annotators.every((item) => typeof item === "string" && item.trim() !== "") ||
    typeof value.adjudicator !== "string" ||
    value.adjudicator.trim() === ""
  ) {
    throw new Error(
      `samples[${index}].metadata.annotation must be approved by two annotators and an adjudicator`,
    );
  }
  return {
    status: "approved",
    annotators: value.annotators,
    adjudicator: value.adjudicator,
  };
}

function isLayer(value: unknown): value is DatasetLayer {
  return value === "l1" || value === "l2" || value === "l3";
}

function isSuite(value: unknown): value is EvaluationSuite {
  return typeof value === "string" && SUITES.has(value as EvaluationSuite);
}

function isDatasetSource(value: unknown): value is DatasetProvenance["source"] {
  return value === "synthetic" || value === "deidentified-history" || value === "golden-repository";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
