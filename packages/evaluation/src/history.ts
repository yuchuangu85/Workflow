import { appendFile, readFile } from "node:fs/promises";
import type { EvaluationReport, TrendComparison } from "./types";

export async function compareWithHistory(
  historyPath: string,
  report: EvaluationReport,
): Promise<TrendComparison | undefined> {
  const reports = await readHistory(historyPath);
  const baseline = reports
    .filter(
      (entry) =>
        entry.suite === report.suite &&
        entry.dataset.layer === report.dataset.layer &&
        entry.dataset.name === report.dataset.name,
    )
    .at(-1);
  if (!baseline) return undefined;
  const metricDeltas: Record<string, number> = {};
  for (const [metric, value] of Object.entries(report.metrics)) {
    const previous = baseline.metrics[metric];
    if (previous !== undefined) metricDeltas[metric] = round(value - previous);
  }
  return {
    baselineGeneratedAt: baseline.generatedAt,
    baselineDatasetVersion: baseline.dataset.datasetVersion,
    metricDeltas,
  };
}

export async function appendHistory(historyPath: string, report: EvaluationReport): Promise<void> {
  await appendFile(historyPath, `${JSON.stringify(report)}\n`, "utf8");
}

async function readHistory(historyPath: string): Promise<EvaluationReport[]> {
  let contents: string;
  try {
    contents = await readFile(historyPath, "utf8");
  } catch (error: unknown) {
    if (isMissingFile(error)) return [];
    throw error;
  }
  return contents
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line, index) => parseHistoryLine(line, index));
}

function parseHistoryLine(line: string, index: number): EvaluationReport {
  try {
    const value = JSON.parse(line) as Partial<EvaluationReport>;
    if (
      value.schemaVersion !== "eval-report/v1" ||
      typeof value.suite !== "string" ||
      typeof value.generatedAt !== "string" ||
      typeof value.dataset !== "object" ||
      value.dataset === null ||
      typeof value.metrics !== "object" ||
      value.metrics === null
    ) {
      throw new Error("unsupported report shape");
    }
    return value as EvaluationReport;
  } catch (error: unknown) {
    throw new Error(
      `invalid evaluation history line ${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function round(value: number): number {
  return Number(value.toFixed(6));
}
