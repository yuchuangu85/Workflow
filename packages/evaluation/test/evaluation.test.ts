import { describe, expect, it } from "vitest";
import { evaluate, parseDataset } from "../src";

const dataset = parseDataset({
  schemaVersion: "eval-dataset/v1",
  datasetVersion: "2026.09.15",
  layer: "l1",
  name: "fixture",
  samples: [
    {
      id: "route-ok",
      input: {},
      labels: { agents: ["crash"] },
      prediction: { primary: ["crash", "general"] },
    },
    {
      id: "route-bad",
      input: {},
      labels: { agents: ["network"] },
      prediction: { primary: ["general"] },
    },
  ],
});

describe("evaluation dataset and deterministic suites", () => {
  it("preserves the version model and reports route metrics plus confusion matrix", () => {
    const report = evaluate(dataset, "route", new Date("2026-09-15T00:00:00.000Z"));
    expect(report.dataset).toMatchObject({
      datasetVersion: "2026.09.15",
      layer: "l1",
      sampleCount: 2,
    });
    expect(report.metrics).toEqual({ routeAcc1: 0.5, routeAcc3: 0.5 });
    expect(report.confusionMatrix).toEqual({ crash: { crash: 1 }, network: { general: 1 } });
    expect(report.failures).toHaveLength(1);
  });

  it("accepts any agent in a multi-label route annotation", () => {
    const report = evaluate(
      parseDataset({
        schemaVersion: "eval-dataset/v1",
        datasetVersion: "v1",
        layer: "l1",
        samples: [
          {
            id: "multi",
            input: {},
            labels: { agents: ["crash", "anr"] },
            prediction: { primary: ["anr"] },
          },
        ],
      }),
      "route",
    );
    expect(report.metrics).toEqual({ routeAcc1: 1, routeAcc3: 1 });
  });

  it("treats an empty evidence-ref prediction as zero hallucination", () => {
    const report = evaluate(
      parseDataset({
        schemaVersion: "eval-dataset/v1",
        datasetVersion: "v1",
        layer: "l1",
        samples: [
          { id: "empty", input: {}, labels: { refs: [] }, prediction: { schemaValid: true } },
        ],
      }),
      "hallucination",
    );
    expect(report.metrics).toEqual({ hallucinationRate: 0, schemaCompliance: 1 });
  });

  it("lists schema-invalid predictions as failures", () => {
    const report = evaluate(
      parseDataset({
        schemaVersion: "eval-dataset/v1",
        datasetVersion: "v1",
        layer: "l1",
        samples: [
          { id: "schema", input: {}, labels: { refs: [] }, prediction: { schemaValid: false } },
        ],
      }),
      "hallucination",
    );
    expect(report.failures).toEqual([
      {
        sampleId: "schema",
        reason: "prediction does not comply with the output schema",
        details: { schemaValid: false },
      },
    ]);
  });

  it("measures hallucinated refs without requiring an LLM", () => {
    const report = evaluate(
      parseDataset({
        schemaVersion: "eval-dataset/v1",
        datasetVersion: "v1",
        layer: "l2",
        samples: [
          {
            id: "h",
            input: {},
            labels: { refs: ["log#1", "log#2"] },
            prediction: {
              evidenceRefs: ["log#1"],
              hypotheses: [{ evidenceRefs: ["made-up"] }],
              schemaValid: true,
            },
          },
        ],
      }),
      "hallucination",
    );
    expect(report.metrics).toEqual({ hallucinationRate: 0.5, schemaCompliance: 1 });
    expect(report.failures[0]?.details).toEqual({ invalidRefs: ["made-up"] });
  });

  it("checks arbitration agreement and repeated self-consistency", () => {
    const report = evaluate(
      parseDataset({
        schemaVersion: "eval-dataset/v1",
        datasetVersion: "v1",
        layer: "l2",
        samples: [
          {
            id: "a",
            input: {},
            labels: { selectedReportId: "r1" },
            prediction: { selectedReportId: "r1", repeatSelectedReportId: "r1" },
          },
        ],
      }),
      "arbitration",
    );
    expect(report.metrics).toEqual({ arbitrationAgreement: 1, selfConsistency: 1 });
  });

  it("accepts e2e suspect files from structured suspect objects", () => {
    const report = evaluate(
      parseDataset({
        schemaVersion: "eval-dataset/v1",
        datasetVersion: "v1",
        layer: "l3",
        samples: [
          {
            id: "e",
            input: {},
            labels: { suspectFiles: ["src/a.ts"], rootCause: "null" },
            prediction: { suspects: [{ file: "src/a.ts" }], rootCause: "null" },
          },
        ],
      }),
      "e2e",
    );
    expect(report.metrics).toEqual({ suspectHitRate: 1, rootCauseMatchRate: 1 });
  });

  it("rejects unknown dataset versions", () => {
    expect(() =>
      parseDataset({
        schemaVersion: "eval-dataset/v2",
        datasetVersion: "v2",
        layer: "l1",
        samples: [],
      }),
    ).toThrow(/schemaVersion/);
  });
});
