#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseDataset } from "./dataset";
import { evaluate } from "./evaluators";
import { compareVersions, validateDatasetGovernance, validateGateProvenance } from "./governance";
import { appendHistory, compareWithHistory } from "./history";
import { renderHtmlReport } from "./html";
import { defaultThresholds, evaluateGate, parseThresholdOverrides } from "./thresholds";
import type { EvaluationProvenance, EvaluationSuite } from "./types";

const SUITES: EvaluationSuite[] = ["route", "hallucination", "arbitration", "e2e"];

export async function runCli(args: string[]): Promise<number> {
  if (args[0] !== "run") throw new Error(usage());
  const suiteValue = requiredOption(args, "--suite");
  if (!SUITES.includes(suiteValue as EvaluationSuite)) throw new Error("invalid --suite");
  const suite = suiteValue as EvaluationSuite;
  const datasetValue = requiredOption(args, "--dataset");
  const outputPath = optionalOption(args, "--output");
  const htmlPath = optionalOption(args, "--html");
  const historyPath = optionalOption(args, "--history");
  const minimumVersion = optionalOption(args, "--min-dataset-version");
  const gateEnabled = args.includes("--gate");
  const provenance = parseProvenance(args);
  const dataset = await loadDataset(datasetValue);

  validateDatasetGovernance(dataset, suite, minimumVersion);
  if (gateEnabled) validateGateProvenance(provenance);

  const report = evaluate(dataset, suite);
  if (Object.keys(provenance).length > 0) report.provenance = provenance;
  if (historyPath) {
    report.trend = await compareWithHistory(historyPath, report);
    if (
      report.trend &&
      compareVersions(dataset.datasetVersion, report.trend.baselineDatasetVersion) < 0
    ) {
      throw new Error(
        `datasetVersion ${dataset.datasetVersion} cannot be appended after newer ${report.trend.baselineDatasetVersion}`,
      );
    }
  }
  if (gateEnabled) {
    const thresholds = {
      ...defaultThresholds(dataset.layer, suite),
      ...parseThresholdOverrides(optionValues(args, "--threshold")),
    };
    if (Object.keys(thresholds).length === 0) {
      throw new Error(`no default thresholds for ${dataset.layer}/${suite}; add --threshold`);
    }
    report.gate = evaluateGate(report.metrics, thresholds);
  }

  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (outputPath) await writeOutput(outputPath, json);
  else process.stdout.write(json);
  if (htmlPath) await writeOutput(htmlPath, renderHtmlReport(report));
  if (historyPath) {
    await ensureParent(historyPath);
    await appendHistory(historyPath, report);
  }
  return report.gate?.passed === false ? 2 : 0;
}

async function loadDataset(value: string): Promise<ReturnType<typeof parseDataset>> {
  if (value !== "l1" && value !== "l2" && value !== "l3") {
    return parseDataset(JSON.parse(await readFile(value, "utf8")) as unknown);
  }
  const fixtureRoot = join(__dirname, "..", "fixtures", "builtin");
  const manifestValue = JSON.parse(
    await readFile(join(fixtureRoot, "manifest.json"), "utf8"),
  ) as unknown;
  if (!isRecord(manifestValue) || manifestValue.schemaVersion !== "eval-fixture-manifest/v1") {
    throw new Error("invalid builtin evaluation fixture manifest");
  }
  const currentVersion = manifestValue.currentVersion;
  const files = manifestValue.files;
  if (typeof currentVersion !== "string" || !isRecord(files)) {
    throw new Error("builtin evaluation fixture manifest is incomplete");
  }
  const relativePath = `${currentVersion}/${value}.json`;
  const fileRecord = files[relativePath];
  if (!isRecord(fileRecord) || typeof fileRecord.sha256 !== "string") {
    throw new Error(`builtin evaluation fixture manifest does not contain ${relativePath}`);
  }
  const contents = await readFile(join(fixtureRoot, relativePath), "utf8");
  const actualDigest = createHash("sha256").update(contents).digest("hex");
  if (actualDigest !== fileRecord.sha256) {
    throw new Error(`builtin evaluation fixture digest mismatch for ${relativePath}`);
  }
  const dataset = parseDataset(JSON.parse(contents) as unknown);
  if (dataset.datasetVersion !== currentVersion || dataset.layer !== value) {
    throw new Error(`builtin evaluation fixture identity mismatch for ${relativePath}`);
  }
  return dataset;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseProvenance(args: string[]): EvaluationProvenance {
  const modelVersion = optionalOption(args, "--model-version");
  const gitCommit = optionalOption(args, "--git-commit");
  const seedValue = optionalOption(args, "--seed");
  const randomSeed = seedValue === undefined ? undefined : Number(seedValue);
  if (randomSeed !== undefined && (!Number.isSafeInteger(randomSeed) || randomSeed < 0)) {
    throw new Error("--seed must be a non-negative integer");
  }
  return {
    ...(modelVersion ? { modelVersion } : {}),
    ...(gitCommit ? { gitCommit } : {}),
    ...(randomSeed !== undefined ? { randomSeed } : {}),
  };
}

function requiredOption(args: string[], name: string): string {
  const value = optionalOption(args, name);
  if (!value) throw new Error(`missing ${name}\n${usage()}`);
  return value;
}

function optionalOption(args: string[], name: string): string | undefined {
  const values = optionValues(args, name);
  return values.at(-1);
}

function optionValues(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== name) continue;
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`missing value for ${name}`);
    values.push(value);
  }
  return values;
}

async function writeOutput(path: string, contents: string): Promise<void> {
  await ensureParent(path);
  await writeFile(path, contents, "utf8");
}

async function ensureParent(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
}

function usage(): string {
  return "usage: jira-eval run --suite <route|hallucination|arbitration|e2e> --dataset <l1|l2|l3|file> [--output <json>] [--html <html>] [--history <jsonl>] [--min-dataset-version <x.y.z>] [--gate --model-version <id> --git-commit <sha> --seed <n>] [--threshold <metric=value>]";
}

if (require.main === module) {
  runCli(process.argv.slice(2))
    .then((exitCode) => {
      process.exitCode = exitCode;
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
