import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { openDatabase, TicketDao } from "../../packages/core-storage/src/index";
import { analyzeLogs } from "../../packages/task-core/src/index";
import { SymbolIndex } from "../../packages/source-index/src/index";
import { validateConfig } from "../../packages/core-config/src/index";
import { renderMarkdown } from "../../packages/report-engine/src/index";
import type { FilterCondition } from "@jira/shared-ipc";

interface Measurement {
  id: string;
  description: string;
  unit: "ms";
  medianMs: number;
  samplesMs: number[];
  operationsPerSample: number;
  workload: Record<string, number | string>;
  checksum: number;
}

function round(value: number): number {
  return Number(value.toFixed(3));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

export async function measure(
  id: string,
  description: string,
  operationsPerSample: number,
  workload: Record<string, number | string>,
  execute: () => number | Promise<number>,
): Promise<Measurement> {
  for (let i = 0; i < 2; i += 1) await execute();
  const samplesMs: number[] = [];
  let checksum = 0;
  for (let sample = 0; sample < 7; sample += 1) {
    const started = performance.now();
    checksum ^= await execute();
    samplesMs.push(round(performance.now() - started));
  }
  return {
    id,
    description,
    unit: "ms",
    medianMs: round(median(samplesMs)),
    samplesMs,
    operationsPerSample,
    workload,
    checksum,
  };
}

async function storageFiltering(root: string): Promise<Measurement> {
  const databaseFile = path.join(root, "storage.sqlite");
  const db = openDatabase(databaseFile);
  const dao = new TicketDao(db);
  const now = "2026-09-16T00:00:00.000Z";
  db.exec("BEGIN");
  try {
    for (let i = 0; i < 5_000; i += 1) {
      dao.upsert({
        key: `MX-${10_000 + i}`,
        title: `Deterministic ticket ${i}`,
        type: i % 7 === 0 ? "Task" : "Bug",
        status: i % 3 === 0 ? "Open" : "Resolved",
        priority: i % 5 === 0 ? "P0" : "P1",
        assignee: i % 2 === 0 ? "zhangsan" : "lisi",
        reporter: null,
        project: i % 5 === 0 ? "WEB" : "MX",
        components: JSON.stringify(i % 4 === 0 ? ["startup", "storage"] : ["storage"]),
        labels: JSON.stringify(i % 11 === 0 ? ["regression"] : []),
        fix_versions: "[]",
        affects_versions: "[]",
        description_md: "Deterministic storage filtering benchmark fixture",
        environment: null,
        url: null,
        created_at: now,
        updated_at: now,
      });
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    db.close();
    throw error;
  }

  const conditions: FilterCondition[] = [
    { id: "status", field: "status", op: "eq", value: ["Open"] },
    { id: "project", field: "project", op: "eq", value: ["MX"] },
    { id: "assignee", field: "assignee", op: "eq", value: ["zhangsan"] },
  ];
  const operations = 100;
  try {
    return await measure(
      "storage-filter-5000x100",
      "TicketDao three-condition AND filtering over 5,000 persisted tickets",
      operations,
      { tickets: 5_000, conditions: 3, queries: operations },
      () => {
        let checksum = 0;
        for (let i = 0; i < operations; i += 1) {
          const result = dao.filter(conditions, "AND", { limit: 100, offset: i % 3 });
          checksum += result.total + result.rows.length;
        }
        if (checksum <= 0) throw new Error("storage benchmark returned no rows");
        return checksum;
      },
    );
  } finally {
    db.close();
  }
}

async function logParsing(root: string): Promise<Measurement> {
  const logRoot = path.join(root, "logs");
  fs.mkdirSync(logRoot);
  const line =
    "2026-09-16 08:12:33 FATAL NullPointerException at LaunchTask.kt:87 HTTP 500 timeout\n";
  const targetBytes = 5 * 1024 * 1024;
  const repeats = Math.ceil(targetBytes / Buffer.byteLength(line));
  const content = line.repeat(repeats).slice(0, targetBytes);
  fs.writeFileSync(path.join(logRoot, "task.log"), content);

  return measure(
    "task-log-parse-5mb",
    "Task-core log analyzer parses a deterministic 5 MiB task log",
    1,
    { bytes: targetBytes, files: 1 },
    async () => {
      const result = await analyzeLogs(logRoot);
      const exceptions = result.evidence.exceptionType.length;
      const frames = result.evidence.stackFrames.length;
      if (exceptions === 0 || frames === 0)
        throw new Error("log benchmark did not extract evidence");
      return exceptions * 100 + frames;
    },
  );
}

async function configValidation(): Promise<Measurement> {
  const candidate = {
    version: 1 as const,
    logging: { retentionDays: 7, maxDirMb: 500 },
    dataLifecycle: { autoCleanup: false, rules: { logs: { mode: "automatic" as const, retentionDays: 7 } } },
  };
  const operations = 1_000;
  return measure(
    "config-validation-1000x",
    "Core config schema validation over 1,000 deterministic candidates",
    operations,
    { candidates: operations, sections: 3 },
    () => {
      let checksum = 0;
      for (let i = 0; i < operations; i += 1) checksum += validateConfig(candidate).length === 0 ? 1 : 0;
      if (checksum !== operations) throw new Error("config validation benchmark rejected valid fixture");
      return checksum;
    },
  );
}

async function reportRendering(): Promise<Measurement> {
  const timeline = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    type: "task.progress",
    at: "2026-09-16T00:00:00.000Z",
    text: `progress ${index}`,
  }));
  const data = {
    ticketKey: "MX-1000",
    generatedAt: "2026-09-16T00:00:00.000Z",
    task: { id: "task-performance", phase: "DONE", status: "DONE", updatedAt: "2026-09-16T00:00:00.000Z" },
    ticket: { key: "MX-1000", title: "Performance fixture" },
    timeline,
    auditSummary: { total: 100, actions: ["task.progress", "task.node"] },
  };
  return measure(
    "report-render-100-events",
    "Markdown report rendering for a deterministic 100-event timeline",
    1,
    { events: 100 },
    () => {
      const output = renderMarkdown(data);
      if (output.length < 100) throw new Error("report benchmark produced empty output");
      return output.length;
    },
  );
}

async function sourceIndexing(root: string): Promise<Measurement> {
  const sourceRoot = path.join(root, "source");
  fs.mkdirSync(sourceRoot);
  const fileCount = 400;
  const functionsPerFile = 40;
  for (let fileIndex = 0; fileIndex < fileCount; fileIndex += 1) {
    const lines = [`export class Fixture${fileIndex} {}`];
    for (let fn = 0; fn < functionsPerFile; fn += 1) {
      lines.push(
        `export function fixture_${fileIndex}_${fn}(value: number) { return value + ${fn}; }`,
      );
    }
    fs.writeFileSync(
      path.join(sourceRoot, `fixture-${String(fileIndex).padStart(3, "0")}.ts`),
      lines.join("\n"),
    );
  }

  return measure(
    "source-index-400-files",
    "Source SymbolIndex scans 400 deterministic TypeScript files",
    1,
    { files: fileCount, functionsPerFile },
    () => {
      const index = new SymbolIndex();
      const entries = index.build("benchmark", sourceRoot, null);
      const expected = fileCount * (functionsPerFile + 1);
      if (entries !== expected)
        throw new Error(`source benchmark indexed ${entries}; expected ${expected}`);
      return entries;
    },
  );
}

async function main(): Promise<void> {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-performance-"));
  try {
    const measurements = [
      await storageFiltering(temporaryRoot),
      await logParsing(temporaryRoot),
      await sourceIndexing(temporaryRoot),
      await configValidation(),
      await reportRendering(),
    ];
    process.stdout.write(`${JSON.stringify({ schemaVersion: 1, measurements })}\n`);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
