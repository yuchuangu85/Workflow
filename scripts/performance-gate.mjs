#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareMeasurements } from "../benchmarks/performance/compare.mjs";

const scriptRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptRoot, "..");
const defaultBaseline = path.join(repositoryRoot, "benchmarks/performance/baseline.json");
const defaultOutput = path.join(os.tmpdir(), "workflow-performance.json");

function resolveFromRepository(value) {
  return path.resolve(repositoryRoot, value);
}

export function parseArguments(argv) {
  const options = { baseline: defaultBaseline, output: defaultOutput };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (argument === "--baseline" || argument === "--output") {
      const value = argv[index + 1];
      if (!value) throw new Error(`${argument} requires a path`);
      options[argument.slice(2)] = resolveFromRepository(value);
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
}

function recoverOutputPath(argv) {
  const outputIndex = argv.indexOf("--output");
  const candidate = outputIndex >= 0 ? argv[outputIndex + 1] : null;
  return candidate && !candidate.startsWith("--")
    ? resolveFromRepository(candidate)
    : defaultOutput;
}

function gitCommit() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repositoryRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function runtimeMetadata() {
  const cpus = os.cpus();
  return {
    node: process.version,
    v8: process.versions.v8,
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    cpuModel: cpus[0]?.model ?? "unknown",
    logicalCpuCount: cpus.length,
    totalMemoryBytes: os.totalmem(),
    ci: process.env.CI === "true",
    githubRunner: process.env.RUNNER_ENVIRONMENT ?? null,
    githubRunnerImage: process.env.ImageOS ?? null,
    githubRunnerImageVersion: process.env.ImageVersion ?? null,
  };
}

function errorDetails(error) {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack ?? null };
  }
  return { name: "Error", message: String(error), stack: null };
}

function writeArtifact(output, artifact) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(artifact, null, 2)}\n`);
}

function validateBaseline(baseline) {
  if (!baseline || typeof baseline !== "object" || Array.isArray(baseline)) {
    throw new Error("Performance baseline must be a JSON object");
  }
  if (baseline.schemaVersion !== 1) {
    throw new Error("Unsupported performance baseline schemaVersion (expected 1)");
  }
  if (typeof baseline.recordedOn !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(baseline.recordedOn)) {
    throw new Error("Performance baseline recordedOn must use YYYY-MM-DD");
  }
  if (typeof baseline.scope !== "string" || baseline.scope.trim() === "") {
    throw new Error("Performance baseline scope must be a non-empty string");
  }
  const provenance = baseline.provenance;
  if (!provenance || typeof provenance !== "object" || Array.isArray(provenance)) {
    throw new Error("Performance baseline provenance must be an object");
  }
  for (const field of ["sourceCommit", "operatingSystem", "nodeVersion", "cpuModel", "evidence"]) {
    const value = provenance[field];
    if (
      typeof value !== "string" ||
      value.trim() === "" ||
      value.length > 500 ||
      [...value].some((character) => {
        const codePoint = character.codePointAt(0);
        return codePoint <= 31 || codePoint === 127;
      })
    ) {
      throw new Error(
        `Performance baseline provenance.${field} must be a non-empty, bounded single-line string`,
      );
    }
  }
  if (!/^[0-9a-f]{40}$/.test(provenance.sourceCommit)) {
    throw new Error("Performance baseline provenance.sourceCommit must be a full Git commit SHA");
  }
  if (!baseline.benchmarks || typeof baseline.benchmarks !== "object") {
    throw new Error("Performance baseline benchmarks must be an object");
  }
}

function baselineMetadata(file, baseline = null) {
  return {
    file: path.relative(repositoryRoot, file),
    recordedOn: baseline?.recordedOn ?? null,
    provenance: baseline?.provenance ?? null,
  };
}

function baseArtifact({ startedAt, baselineFile, baseline }) {
  return {
    schemaVersion: 1,
    scope: baseline?.scope ?? null,
    startedAt,
    finishedAt: new Date().toISOString(),
    gitCommit: gitCommit(),
    runtime: runtimeMetadata(),
    baseline: baselineMetadata(baselineFile, baseline),
    measurements: [],
    comparison: { passed: false, comparisons: [] },
  };
}

export function runPerformanceGate(
  argv,
  { readFileSync = fs.readFileSync, spawnWorkload = spawnSync, writeEvidence = writeArtifact } = {},
) {
  const startedAt = new Date().toISOString();
  let output = recoverOutputPath(argv);
  let baselineFile = defaultBaseline;
  let baseline = null;
  let baselineValidated = false;
  let measurements = [];
  let phase = "arguments";
  let runnerResult = null;

  try {
    const options = parseArguments(argv);
    output = options.output;
    baselineFile = options.baseline;

    phase = "baseline-read";
    const baselineText = readFileSync(baselineFile, "utf8");
    phase = "baseline-parse";
    baseline = JSON.parse(baselineText);
    phase = "baseline-validation";
    validateBaseline(baseline);
    baselineValidated = true;

    phase = "runner";
    const runner = path.join(repositoryRoot, "node_modules/.bin/tsx");
    const workloadFile = path.join(repositoryRoot, "benchmarks/performance/run-workloads.ts");
    runnerResult = spawnWorkload(runner, [workloadFile], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
      maxBuffer: 10 * 1024 * 1024,
    });
    if (runnerResult.error) throw runnerResult.error;
    if (runnerResult.status !== 0) {
      throw new Error(`Performance workload runner exited with status ${runnerResult.status}`);
    }

    phase = "runner-output-parse";
    const workload = JSON.parse(runnerResult.stdout.trim());
    if (!workload || workload.schemaVersion !== 1 || !Array.isArray(workload.measurements)) {
      throw new Error(
        "Unsupported performance workload output (expected schemaVersion 1 measurements)",
      );
    }

    measurements = workload.measurements;
    phase = "comparison";
    const comparison = compareMeasurements(measurements, baseline);
    const artifact = {
      ...baseArtifact({ startedAt, baselineFile, baseline }),
      measurements,
      comparison,
    };
    writeEvidence(output, artifact);
    return {
      artifact,
      exitCode: comparison.passed ? 0 : 1,
      output,
      runnerStderr: runnerResult.stderr,
    };
  } catch (error) {
    const artifact = {
      ...baseArtifact({
        startedAt,
        baselineFile,
        baseline: baselineValidated ? baseline : null,
      }),
      measurements,
      failure: { phase, ...errorDetails(error) },
    };
    if (runnerResult) {
      artifact.runnerEvidence = {
        status: runnerResult.status ?? null,
        signal: runnerResult.signal ?? null,
        error: runnerResult.error?.message ?? null,
        stdout: runnerResult.stdout ?? "",
        stderr: runnerResult.stderr ?? "",
      };
    }
    writeEvidence(output, artifact);
    return { artifact, exitCode: 1, output, runnerStderr: runnerResult?.stderr ?? "" };
  }
}

function reportResult(result) {
  for (const comparison of result.artifact.comparison.comparisons) {
    const suffix = comparison.reasons.length > 0 ? `: ${comparison.reasons.join("; ")}` : "";
    process.stdout.write(`${comparison.status.padEnd(15)} ${comparison.id}${suffix}\n`);
  }
  const provenance = result.artifact.baseline.provenance;
  if (provenance) {
    process.stdout.write(
      `baseline provenance: commit=${provenance.sourceCommit} os=${provenance.operatingSystem} node=${provenance.nodeVersion} evidence=${provenance.evidence}\n`,
    );
  }
  if (result.artifact.failure) {
    process.stderr.write(
      `performance gate failed during ${result.artifact.failure.phase}: ${result.artifact.failure.message}\n`,
    );
  }
  process.stdout.write(`performance artifact: ${result.output}\n`);
  if (result.runnerStderr?.trim()) process.stderr.write(result.runnerStderr);
}

const invokedAsScript =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsScript) {
  const result = runPerformanceGate(process.argv.slice(2));
  reportResult(result);
  process.exitCode = result.exitCode;
}
