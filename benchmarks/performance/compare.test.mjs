import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { runPerformanceGate } from "../../scripts/performance-gate.mjs";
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

test("workload measurement awaits asynchronous executions", () => {
  const runner = path.resolve("node_modules/.bin/tsx");
  const source = `
    import { measure } from "./benchmarks/performance/run-workloads.ts";
    void (async () => {
      let completed = 0;
      const measurement = await measure("async", "async fixture", 1, {}, async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        completed += 1;
        return 7;
      });
      process.stdout.write(JSON.stringify({ completed, measurement }));
    })().catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
  `;
  const result = spawnSync(runner, ["--eval", source], {
    cwd: path.resolve("."),
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.completed, 9);
  assert.equal(parsed.measurement.samplesMs.length, 7);
  assert.equal(parsed.measurement.checksum, 7);
});

const provenance = {
  sourceCommit: "36fd04af940e08f55ba48b798a35d8f981f9d774",
  operatingSystem: "unrecorded",
  nodeVersion: "unrecorded",
  cpuModel: "unrecorded",
  evidence: "not-retained",
};

function gateBaseline(overrides = {}) {
  return {
    schemaVersion: 1,
    recordedOn: "2026-09-16",
    scope: "Node core workload regression fixture",
    provenance,
    benchmarks: {
      core: { baselineMs: 100, absoluteBudgetMs: 250, maxRegressionRatio: 2 },
    },
    ...overrides,
  };
}

function withTemporaryDirectory(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-performance-test-"));
  try {
    return run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function readArtifact(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

test("accepts the pnpm argument separator", () =>
  withTemporaryDirectory((root) => {
    const baselineFile = path.join(root, "baseline.json");
    const output = path.join(root, "separator.json");
    fs.writeFileSync(baselineFile, JSON.stringify(gateBaseline()));

    const result = runPerformanceGate(["--", "--baseline", baselineFile, "--output", output], {
      spawnWorkload: () => ({
        status: 0,
        signal: null,
        stdout: JSON.stringify({
          schemaVersion: 1,
          measurements: [{ id: "core", medianMs: 125 }],
        }),
        stderr: "",
      }),
    });
    assert.equal(result.exitCode, 0);
    assert.equal(readArtifact(output).comparison.passed, true);
  }));

test("writes a JSON artifact when argument parsing fails", () =>
  withTemporaryDirectory((root) => {
    const output = path.join(root, "argument-failure.json");
    const result = runPerformanceGate(["--output", output, "--unknown"]);

    assert.equal(result.exitCode, 1);
    assert.equal(readArtifact(output).failure.phase, "arguments");
  }));

test("writes JSON artifacts for baseline read and parse failures", () =>
  withTemporaryDirectory((root) => {
    const missingOutput = path.join(root, "missing.json");
    runPerformanceGate([
      "--baseline",
      path.join(root, "does-not-exist.json"),
      "--output",
      missingOutput,
    ]);
    assert.equal(readArtifact(missingOutput).failure.phase, "baseline-read");

    const malformedBaseline = path.join(root, "malformed-baseline.json");
    const malformedOutput = path.join(root, "malformed.json");
    fs.writeFileSync(malformedBaseline, "{not json}\n");
    runPerformanceGate(["--baseline", malformedBaseline, "--output", malformedOutput]);
    assert.equal(readArtifact(malformedOutput).failure.phase, "baseline-parse");
  }));

test("rejects unsafe provenance without echoing unvalidated metadata", () =>
  withTemporaryDirectory((root) => {
    const baselineFile = path.join(root, "baseline.json");
    const output = path.join(root, "invalid-provenance.json");
    fs.writeFileSync(
      baselineFile,
      JSON.stringify(
        gateBaseline({ provenance: { ...provenance, evidence: "line one\nline two" } }),
      ),
    );

    runPerformanceGate(["--baseline", baselineFile, "--output", output]);
    const artifact = readArtifact(output);
    assert.equal(artifact.failure.phase, "baseline-validation");
    assert.equal(artifact.baseline.provenance, null);
  }));

test("writes a failure artifact and carries validated provenance when the runner throws", () =>
  withTemporaryDirectory((root) => {
    const baselineFile = path.join(root, "baseline.json");
    const output = path.join(root, "runner-exception.json");
    fs.writeFileSync(baselineFile, JSON.stringify(gateBaseline()));

    const result = runPerformanceGate(["--baseline", baselineFile, "--output", output], {
      spawnWorkload() {
        throw new Error("synthetic runner exception");
      },
    });
    const artifact = readArtifact(output);
    assert.equal(result.exitCode, 1);
    assert.equal(artifact.failure.phase, "runner");
    assert.equal(artifact.failure.message, "synthetic runner exception");
    assert.deepEqual(artifact.baseline.provenance, provenance);
  }));

test("writes a failure artifact when runner JSON cannot be parsed", () =>
  withTemporaryDirectory((root) => {
    const baselineFile = path.join(root, "baseline.json");
    const output = path.join(root, "runner-parse.json");
    fs.writeFileSync(baselineFile, JSON.stringify(gateBaseline()));

    runPerformanceGate(["--baseline", baselineFile, "--output", output], {
      spawnWorkload: () => ({
        status: 0,
        signal: null,
        stdout: "not json",
        stderr: "synthetic parser context",
      }),
    });
    const artifact = readArtifact(output);
    assert.equal(artifact.failure.phase, "runner-output-parse");
    assert.equal(artifact.runnerEvidence.stdout, "not json");
    assert.equal(artifact.runnerEvidence.stderr, "synthetic parser context");
  }));

test("successful gate evidence includes validated baseline provenance", () =>
  withTemporaryDirectory((root) => {
    const baselineFile = path.join(root, "baseline.json");
    const output = path.join(root, "success.json");
    fs.writeFileSync(baselineFile, JSON.stringify(gateBaseline()));

    const result = runPerformanceGate(["--baseline", baselineFile, "--output", output], {
      spawnWorkload: () => ({
        status: 0,
        signal: null,
        stdout: JSON.stringify({
          schemaVersion: 1,
          measurements: [{ id: "core", medianMs: 125 }],
        }),
        stderr: "",
      }),
    });
    const artifact = readArtifact(output);
    assert.equal(result.exitCode, 0);
    assert.equal(artifact.comparison.passed, true);
    assert.deepEqual(artifact.baseline.provenance, provenance);
  }));

test("retains parsed measurements when comparison throws", () =>
  withTemporaryDirectory((root) => {
    const baselineFile = path.join(root, "baseline.json");
    const output = path.join(root, "comparison-failure.json");
    fs.writeFileSync(
      baselineFile,
      JSON.stringify(
        gateBaseline({
          benchmarks: {
            core: { baselineMs: 0, absoluteBudgetMs: 250, maxRegressionRatio: 2 },
          },
        }),
      ),
    );

    runPerformanceGate(["--baseline", baselineFile, "--output", output], {
      spawnWorkload: () => ({
        status: 0,
        signal: null,
        stdout: JSON.stringify({
          schemaVersion: 1,
          measurements: [{ id: "core", medianMs: 125 }],
        }),
        stderr: "",
      }),
    });
    const artifact = readArtifact(output);
    assert.equal(artifact.failure.phase, "comparison");
    assert.deepEqual(artifact.measurements, [{ id: "core", medianMs: 125 }]);
  }));
