import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  appendHistory,
  compareVersions,
  compareWithHistory,
  defaultThresholds,
  evaluate,
  evaluateGate,
  parseDataset,
  parseThresholdOverrides,
  renderHtmlReport,
  validateDatasetGovernance,
  validateGateProvenance,
} from "../src";
import { runCli } from "../src/cli";

const passingDataset = parseDataset({
  schemaVersion: "eval-dataset/v1",
  datasetVersion: "1.2.3",
  layer: "l1",
  name: "reporting-fixture",
  samples: [
    {
      id: "route-ok",
      input: {},
      labels: { agents: ["crash"] },
      prediction: { primary: ["crash"] },
    },
  ],
});

describe("dataset version governance", () => {
  it("checks version format, minimum version, uniqueness, layer, and provenance", () => {
    expect(compareVersions("1.10.0", "1.2.9")).toBe(1);
    expect(() => validateDatasetGovernance(passingDataset, "route", "1.2.0")).not.toThrow();
    expect(() => validateDatasetGovernance(passingDataset, "route", "2.0.0")).toThrow(
      /older than required/,
    );
    expect(() =>
      validateDatasetGovernance(
        parseDataset({
          schemaVersion: "eval-dataset/v1",
          datasetVersion: "1.0.0",
          layer: "l1",
          samples: [
            { id: "same", input: {}, labels: {} },
            { id: "same", input: {}, labels: {} },
          ],
        }),
        "route",
      ),
    ).toThrow(/duplicate sample id/);
    expect(() =>
      validateGateProvenance({
        modelVersion: "m",
        gitCommit: "0123456789abcdef0123456789abcdef01234567",
        randomSeed: 0,
      }),
    ).not.toThrow();
    expect(() =>
      validateGateProvenance({
        modelVersion: "m",
        gitCommit: "0123456789abcdef0123456789abcdef01234567",
      }),
    ).toThrow(/--seed/);
  });
});

describe("threshold gates", () => {
  it("applies defaults, overrides, and lower-is-better metrics", () => {
    expect(defaultThresholds("l1", "route")).toEqual({ routeAcc1: 0.8, routeAcc3: 0.95 });
    expect(parseThresholdOverrides(["routeAcc1=0.9", "routeAcc3=1"])).toEqual({
      routeAcc1: 0.9,
      routeAcc3: 1,
    });
    expect(evaluateGate({ hallucinationRate: 0.03 }, { hallucinationRate: 0.02 })).toMatchObject({
      passed: false,
      violations: [{ metric: "hallucinationRate", operator: "<=", actual: 0.03 }],
    });
  });
});

describe("HTML and trend reports", () => {
  it("escapes failure details and includes matrix, trend, and gate sections", () => {
    const report = evaluate(passingDataset, "route", new Date("2026-09-15T00:00:00.000Z"));
    report.failures = [{ sampleId: "<sample>", reason: "bad & unsafe" }];
    report.trend = {
      baselineGeneratedAt: "2026-09-14T00:00:00.000Z",
      baselineDatasetVersion: "1.2.2",
      metricDeltas: { routeAcc1: 0.1 },
    };
    report.gate = evaluateGate(report.metrics, { routeAcc1: 0.8 });
    report.provenance = {
      modelVersion: "fixture/v1",
      gitCommit: "0123456789abcdef0123456789abcdef01234567",
      randomSeed: 0,
    };
    const html = renderHtmlReport(report);
    expect(html).toContain("Confusion matrix");
    expect(html).toContain("Trend vs 1.2.2");
    expect(html).toContain("Gate: PASS");
    expect(html).toContain("Provenance");
    expect(html).toContain("fixture/v1");
    expect(html).toContain("&lt;sample&gt;");
    expect(html).toContain("bad &amp; unsafe");
  });

  it("appends JSONL history and compares with the latest compatible report", async () => {
    const directory = await mkdtemp(join(tmpdir(), "jira-eval-history-"));
    const historyPath = join(directory, "history.jsonl");
    const baseline = evaluate(passingDataset, "route", new Date("2026-09-14T00:00:00.000Z"));
    baseline.metrics.routeAcc1 = 0.5;
    await appendHistory(historyPath, baseline);
    const current = evaluate(passingDataset, "route", new Date("2026-09-15T00:00:00.000Z"));
    await expect(compareWithHistory(historyPath, current)).resolves.toEqual({
      baselineGeneratedAt: "2026-09-14T00:00:00.000Z",
      baselineDatasetVersion: "1.2.3",
      metricDeltas: { routeAcc1: 0.5, routeAcc3: 0 },
    });
  });
});

describe("evaluation CLI", () => {
  it("writes JSON and HTML, appends history, and returns zero for a passing gate", async () => {
    const directory = await mkdtemp(join(tmpdir(), "jira-eval-cli-"));
    const datasetPath = join(directory, "dataset.json");
    const jsonPath = join(directory, "nested", "report.json");
    const htmlPath = join(directory, "nested", "report.html");
    const historyPath = join(directory, "nested", "history.jsonl");
    await writeFile(datasetPath, JSON.stringify(passingDataset), "utf8");
    const exitCode = await runCli([
      "run",
      "--suite",
      "route",
      "--dataset",
      datasetPath,
      "--output",
      jsonPath,
      "--html",
      htmlPath,
      "--history",
      historyPath,
      "--gate",
      "--model-version",
      "fixture/v1",
      "--git-commit",
      "0123456789abcdef0123456789abcdef01234567",
      "--seed",
      "0",
    ]);
    expect(exitCode).toBe(0);
    expect(JSON.parse(await readFile(jsonPath, "utf8"))).toMatchObject({
      gate: { passed: true },
      provenance: {
        modelVersion: "fixture/v1",
        gitCommit: "0123456789abcdef0123456789abcdef01234567",
        randomSeed: 0,
      },
    });
    expect(await readFile(htmlPath, "utf8")).toContain("Gate: PASS");
    expect((await readFile(historyPath, "utf8")).trim().split("\n")).toHaveLength(1);
  });

  it("returns exit code 2 after writing a failed gate report", async () => {
    const directory = await mkdtemp(join(tmpdir(), "jira-eval-cli-fail-"));
    const datasetPath = join(directory, "dataset.json");
    const outputPath = join(directory, "report.json");
    await writeFile(
      datasetPath,
      JSON.stringify({
        ...passingDataset,
        samples: [
          {
            id: "route-bad",
            input: {},
            labels: { agents: ["crash"] },
            prediction: { primary: ["network"] },
          },
        ],
      }),
      "utf8",
    );
    const exitCode = await runCli([
      "run",
      "--suite",
      "route",
      "--dataset",
      datasetPath,
      "--output",
      outputPath,
      "--gate",
      "--model-version",
      "fixture/v1",
      "--git-commit",
      "0123456789abcdef0123456789abcdef01234567",
      "--seed",
      "0",
    ]);
    expect(exitCode).toBe(2);
    expect(JSON.parse(await readFile(outputPath, "utf8"))).toMatchObject({
      gate: { passed: false },
    });
  });
});
