export type DatasetLayer = "l1" | "l2" | "l3";
export type EvaluationSuite = "route" | "hallucination" | "arbitration" | "e2e";

export interface AnnotationMetadata {
  status: "approved";
  annotators: string[];
  adjudicator: string;
}

export interface EvaluationSampleMetadata {
  annotation: AnnotationMetadata;
  sourceCaseId?: string;
  /** Sanitized security tags used to ensure threat cases stay in governed fixtures. */
  tags?: string[];
}

export interface DatasetProvenance {
  fixtureId: string;
  generator: string;
  generatorVersion: string;
  seed: number;
  source: "synthetic" | "deidentified-history" | "golden-repository";
  containsProductionData: false;
}

export interface EvaluationSample {
  id: string;
  input: Record<string, unknown>;
  labels: Record<string, unknown>;
  prediction?: Record<string, unknown>;
  metadata?: EvaluationSampleMetadata;
}

export interface EvaluationDataset {
  schemaVersion: "eval-dataset/v1";
  datasetVersion: string;
  layer: DatasetLayer;
  name?: string;
  suites?: EvaluationSuite[];
  provenance?: DatasetProvenance;
  samples: EvaluationSample[];
}

export interface EvaluationProvenance {
  modelVersion?: string;
  gitCommit?: string;
  randomSeed?: number;
}

export interface Failure {
  sampleId: string;
  reason: string;
  details?: Record<string, unknown>;
}

export interface TrendComparison {
  baselineGeneratedAt: string;
  baselineDatasetVersion: string;
  metricDeltas: Record<string, number>;
}

export interface GateViolation {
  metric: string;
  actual: number;
  operator: ">=" | "<=";
  threshold: number;
}

export interface GateResult {
  passed: boolean;
  thresholds: Record<string, number>;
  violations: GateViolation[];
}

export interface EvaluationReport {
  schemaVersion: "eval-report/v1";
  suite: EvaluationSuite;
  dataset: {
    name?: string;
    datasetVersion: string;
    layer: DatasetLayer;
    sampleCount: number;
    provenance?: DatasetProvenance;
  };
  generatedAt: string;
  metrics: Record<string, number>;
  confusionMatrix?: Record<string, Record<string, number>>;
  failures: Failure[];
  provenance?: EvaluationProvenance;
  trend?: TrendComparison;
  gate?: GateResult;
}
