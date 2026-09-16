#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { compareMeasurements } from "../benchmarks/performance/compare.mjs";

const scriptRoot = path.dirname(fileURLToPath(import.meta.url));
const repositoryRoot = path.resolve(scriptRoot, "..");

function parseArguments(argv) {
  const options = {
    baseline: path.join(repositoryRoot, "benchmarks/performance/baseline.json"),
    output: path.join(os.tmpdir(), "workflow-performance.json"),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--baseline" || argument === "--output") {
      const value = argv[index + 1];
      if (!value) throw new Error(`${argument} requires a path`);
      options[argument.slice(2)] = path.resolve(repositoryRoot, value);
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument: ${argument}`);
  }
  return options;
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
  };
}

function writeArtifact(output, artifact) {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(artifact, null, 2)}\n`);
}

const options = parseArguments(process.argv.slice(2));
const baseline = JSON.parse(fs.readFileSync(options.baseline, "utf8"));
const runner = path.join(repositoryRoot, "node_modules/.bin/tsx");
const workloadFile = path.join(repositoryRoot, "benchmarks/performance/run-workloads.ts");
const startedAt = new Date().toISOString();
const result = spawnSync(runner, [workloadFile], {
  cwd: repositoryRoot,
  encoding: "utf8",
  env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
  maxBuffer: 10 * 1024 * 1024,
});

let artifact;
let exitCode = 1;
if (result.status === 0) {
  const workload = JSON.parse(result.stdout.trim());
  const comparison = compareMeasurements(workload.measurements, baseline);
  artifact = {
    schemaVersion: 1,
    scope: baseline.scope,
    startedAt,
    finishedAt: new Date().toISOString(),
    gitCommit: gitCommit(),
    runtime: runtimeMetadata(),
    baseline: {
      file: path.relative(repositoryRoot, options.baseline),
      recordedOn: baseline.recordedOn,
    },
    measurements: workload.measurements,
    comparison,
  };
  exitCode = comparison.passed ? 0 : 1;
} else {
  artifact = {
    schemaVersion: 1,
    scope: baseline.scope,
    startedAt,
    finishedAt: new Date().toISOString(),
    gitCommit: gitCommit(),
    runtime: runtimeMetadata(),
    baseline: {
      file: path.relative(repositoryRoot, options.baseline),
      recordedOn: baseline.recordedOn,
    },
    measurements: [],
    comparison: { passed: false, comparisons: [] },
    runnerFailure: {
      status: result.status,
      signal: result.signal,
      error: result.error?.message ?? null,
      stdout: result.stdout,
      stderr: result.stderr,
    },
  };
}

writeArtifact(options.output, artifact);
for (const comparison of artifact.comparison.comparisons) {
  const suffix = comparison.reasons.length > 0 ? `: ${comparison.reasons.join("; ")}` : "";
  process.stdout.write(`${comparison.status.padEnd(15)} ${comparison.id}${suffix}\n`);
}
process.stdout.write(`performance artifact: ${options.output}\n`);
if (result.stderr?.trim()) process.stderr.write(result.stderr);
process.exitCode = exitCode;
