import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { CaseDao, TaskDao, TaskLogDao, TicketDao } from "../src/daos";
import { openDatabase, schemaVersion } from "../src/db";
import { MIGRATIONS } from "../src/migrations";
import type { Db } from "../src/db";

const firstTs = "2026-09-14T01:00:00.000Z";

function createDb(): { db: Db; file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-toolbox-storage-"));
  const file = path.join(dir, "toolbox.db");
  const db = openDatabase(file);
  const tickets = new TicketDao(db);
  tickets.upsert({
    key: "MX-TOOLBOX",
    title: "Toolbox storage",
    type: "Task",
    status: "Open",
    priority: null,
    assignee: null,
    reporter: null,
    project: "MX",
    components: "[]",
    labels: "[]",
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: null,
    environment: null,
    url: null,
    created_at: firstTs,
    updated_at: firstTs,
  });
  const tasks = new TaskDao(db);
  for (const id of ["task-toolbox", "task-other"]) {
    tasks.upsert({
      id,
      ticket_key: "MX-TOOLBOX",
      phase: "QUERYING",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      created_at: firstTs,
      updated_at: firstTs,
    });
  }
  return { db, file };
}

describe("Toolbox durable storage", () => {
  it("adds durable log and redacted case tables in an add-only migration", () => {
    const { db, file } = createDb();
    expect(schemaVersion(db)).toBe(MIGRATIONS.length);
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('task_log_file', 'task_log_line', 'task_log_evidence', 'case_summary') ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    expect(tables.map((row) => row.name)).toEqual([
      "case_summary",
      "task_log_evidence",
      "task_log_file",
      "task_log_line",
    ]);
    db.close();

    const reopened = openDatabase(file);
    expect(schemaVersion(reopened)).toBe(MIGRATIONS.length);
    expect(reopened.prepare("SELECT COUNT(*) AS count FROM task_log_file").get()).toEqual({
      count: 0,
    });
    reopened.close();
  });

  it("stores task-scoped files and returns only bounded relative-path line windows", () => {
    const { db, file } = createDb();
    const logs = new TaskLogDao(db);
    logs.replaceTaskFiles("task-toolbox", [
      {
        sourceFile: "logs/app.log",
        content: "first\r\nsecond\nthird\nfourth\n",
        updatedAt: "2026-09-14T02:00:00.000Z",
      },
    ]);
    logs.upsertTaskFiles("task-other", [
      { sourceFile: "logs/app.log", content: "other task", updatedAt: firstTs },
    ]);

    expect(logs.listTaskFiles("task-toolbox")).toEqual([
      { sourceFile: "logs/app.log", lineCount: 4, updatedAt: "2026-09-14T02:00:00.000Z" },
    ]);
    expect(logs.rawLines("task-toolbox", "logs/app.log", { offset: 1, limit: 2 })).toEqual({
      sourceFile: "logs/app.log",
      offset: 1,
      limit: 2,
      totalLines: 4,
      lines: [
        { line: 2, text: "second" },
        { line: 3, text: "third" },
      ],
    });
    expect(logs.rawLines("task-other", "logs/app.log")?.lines).toEqual([
      { line: 1, text: "other task" },
    ]);
    expect(() =>
      logs.upsertTaskFiles("task-toolbox", [
        { sourceFile: "/Users/private/runtime.log", content: "secret", updatedAt: firstTs },
      ]),
    ).toThrow(/safe relative path/);
    expect(() => logs.rawLines("task-toolbox", "../runtime.log")).toThrow(/safe relative path/);
    expect(() => logs.rawLines("task-toolbox", "logs/app.log", { limit: 501 })).toThrow(
      /between 1 and 500/,
    );
    expect(
      db.prepare("SELECT source_file FROM task_log_file ORDER BY task_id").all(),
    ).not.toContainEqual({ source_file: "/Users/private/runtime.log" });
    db.close();

    const reopened = openDatabase(file);
    expect(
      new TaskLogDao(reopened).rawLines("task-toolbox", "logs/app.log", { limit: 1 })?.lines,
    ).toEqual([{ line: 1, text: "first" }]);
    reopened.close();
  });

  it("upserts, replaces, filters, escapes LIKE keywords, paginates, and timelines evidence", () => {
    const { db } = createDb();
    const logs = new TaskLogDao(db);
    logs.upsertTaskEvidence("task-toolbox", [
      {
        type: "exception",
        ref: "ev-1",
        line: 10,
        sourceFile: "logs/app.log",
        ts: "2026-09-14T03:00:00.000Z",
        excerpt: "literal 100% failure",
        errorCode: "E_AUTH",
        exceptionType: "AuthException",
      },
      {
        type: "exception",
        ref: "ev-2",
        line: 20,
        sourceFile: "logs/app.log",
        ts: "2026-09-14T04:00:00.000Z",
        excerpt: "literal 1000 failure",
        errorCode: "E_IO",
        exceptionType: "IOException",
      },
      {
        type: "warning",
        ref: "ev-3",
        line: 30,
        sourceFile: "logs/worker.log",
        ts: "2026-09-14T05:00:00.000Z",
        excerpt: "auth retry exhausted",
        errorCode: "E_AUTH",
        exceptionType: "AuthException",
      },
    ]);

    expect(
      logs.queryEvidence("task-toolbox", { keyword: "100%" }).rows.map((row) => row.ref),
    ).toEqual(["ev-1"]);
    expect(
      logs
        .queryEvidence("task-toolbox", {
          keyword: ["literal", "failure"],
          errorCode: ["E_AUTH", "E_MISSING"],
          exceptionType: ["AuthException", "OtherException"],
        })
        .rows.map((row) => row.ref),
    ).toEqual(["ev-1"]);
    expect(
      logs
        .queryEvidence("task-toolbox", {
          errorCode: "E_AUTH",
          exceptionType: "AuthException",
          timeRange: {
            from: "2026-09-14T02:30:00.000Z",
            to: "2026-09-14T04:30:00.000Z",
          },
        })
        .rows.map((row) => row.ref),
    ).toEqual(["ev-1"]);
    expect(logs.queryEvidence("task-toolbox", { limit: 1, offset: 1 })).toMatchObject({
      total: 3,
      limit: 1,
      offset: 1,
      rows: [{ ref: "ev-2", sourceFile: "logs/app.log" }],
    });

    const initialTimeline = logs.timeline("task-toolbox", { limit: 2 });
    expect(initialTimeline.map((row) => row.ref)).toEqual(["ev-1", "ev-2"]);
    logs.upsertTaskEvidence("task-toolbox", [
      {
        type: "exception",
        ref: "ev-2",
        line: 21,
        sourceFile: "logs/app.log",
        ts: "2026-09-14T04:30:00.000Z",
        excerpt: "updated",
        errorCode: "E_IO",
        exceptionType: "IOException",
      },
    ]);
    expect(logs.timeline("task-toolbox", { afterId: initialTimeline[0].id })).toMatchObject([
      { ref: "ev-2", line: 21 },
      { ref: "ev-3" },
    ]);

    logs.replaceTaskEvidence("task-toolbox", [
      {
        type: "fatal",
        ref: "replacement",
        line: 1,
        sourceFile: "logs/final.log",
        ts: "2026-09-14T06:00:00.000Z",
        excerpt: "replacement row",
      },
    ]);
    expect(logs.queryEvidence("task-toolbox").rows.map((row) => row.ref)).toEqual(["replacement"]);
    expect(() => logs.queryEvidence("task-toolbox", { limit: 101 })).toThrow(/between 1 and 100/);
    expect(() =>
      logs.upsertTaskEvidence("task-toolbox", [
        {
          type: "fatal",
          ref: "host-path",
          line: 1,
          sourceFile: "C:\\private\\app.log",
          ts: firstTs,
          excerpt: "not stored",
        },
      ]),
    ).toThrow(/safe relative path/);
    db.close();
  });

  it("searches only redacted case summaries with escaped LIKE and topK bounds", () => {
    const { db, file } = createDb();
    const cases = new CaseDao(db);
    cases.upsert({
      id: "case-percent",
      summary: "CPU reached 100%",
      rootCause: "Runaway retry loop",
      solution: "Bound retries",
      outcome: "Recovered",
      tags: ["performance", "retry"],
      createdAt: "2026-09-14T07:00:00.000Z",
    });
    cases.upsert({
      id: "case-plain",
      summary: "CPU reached 1000 samples",
      rootCause: "Sampling configuration",
      solution: "Reduce sample count",
      outcome: "Stable",
      tags: ["performance"],
      createdAt: "2026-09-14T08:00:00.000Z",
    });
    cases.upsert({
      id: "case-network",
      summary: "Request failed",
      rootCause: "Network timeout",
      solution: "Use bounded backoff",
      outcome: "Recovered",
      tags: ["network"],
      createdAt: "2026-09-14T09:00:00.000Z",
    });

    expect(cases.search("100%").map((row) => row.id)).toEqual(["case-percent"]);
    expect(cases.search("network").map((row) => row.id)).toEqual(["case-network"]);
    expect(cases.search("", 2).map((row) => row.id)).toEqual(["case-network", "case-plain"]);
    expect(cases.search("retry")[0]).toMatchObject({
      id: "case-percent",
      source: "auto",
      status: "active",
      quality: 0,
      weight: 1,
      hitCount: 0,
      embedding: null,
    });
    expect(() => cases.search("anything", 11)).toThrow(/between 1 and 10/);

    cases.distill({
      id: "case-vector",
      evidenceSignature: "NPE+Launcher.kt",
      category: "crash",
      summary: "Launcher null pointer",
      rootCause: "state initialized too late",
      solution: "guard initialization",
      outcome: "verified",
      tags: ["crash", "launcher"],
      routeDecision: { primary: ["crash"] },
      embedding: [1, 0],
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    cases.upsert({
      id: "case-vector-weak",
      summary: "Launcher timing",
      rootCause: "race",
      solution: "serialize",
      outcome: "verified",
      tags: ["launcher"],
      embedding: [0.5, 0.5],
      weight: 1,
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    cases.upsert({
      id: "case-vector-active",
      summary: "Launcher timing",
      rootCause: "race",
      solution: "serialize",
      outcome: "verified",
      tags: ["launcher"],
      embedding: [0.5, 0.5],
      weight: 1,
      createdAt: "2026-09-15T01:30:00.000Z",
    });
    expect(
      cases.searchRanked("launcher evidence", { topK: 1, threshold: 0.6, embedding: [1, 0] })[0]
        ?.id,
    ).toBe("case-vector");
    cases.recordHit("case-vector", "2026-09-15T00:00:00.000Z");
    expect(cases.get("case-vector")).toMatchObject({
      hitCount: 1,
      lastHitAt: "2026-09-15T00:00:00.000Z",
    });
    expect(cases.adjustQuality("case-vector", -1, "2026-09-15T01:00:00.000Z")).toMatchObject({
      quality: -1,
      status: "excluded",
    });
    const governed = cases.govern("2026-09-15T02:00:00.000Z", 180);
    expect(governed.downgraded).toContain("case-vector-weak");
    expect(cases.get("case-vector-weak")).toMatchObject({
      status: "needs_review",
      weight: 0.5,
    });
    const governedSearch = cases.searchRanked("launcher", { topK: 10 });
    expect(governedSearch).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "case-vector-weak", status: "needs_review" }),
      ]),
    );
    const governedSearchIds = governedSearch.map((row) => row.id);
    expect(governedSearchIds).toContain("case-vector-active");
    expect(governedSearchIds.indexOf("case-vector-active")).toBeLessThan(
      governedSearchIds.indexOf("case-vector-weak"),
    );
    expect(governedSearchIds).not.toContain("case-vector");
    const backup = cases.exportJson();
    expect(backup).not.toContain("raw logs");
    expect(cases.importJson(backup, "2026-09-15T03:00:00.000Z")).toBeGreaterThan(0);
    db.close();

    const reopened = openDatabase(file);
    expect(new CaseDao(reopened).search("Runaway")).toMatchObject([
      { id: "case-percent", tags: ["performance", "retry"] },
    ]);
    reopened.close();
  });
  it("deduplicates distilled cases and governs stale, polluted, changed and contradictory cases", () => {
    const { db } = createDb();
    const cases = new CaseDao(db);
    const base = {
      evidenceSignature: "shared-signature",
      category: "crash",
      summary: "First summary",
      rootCause: "Initialization race",
      solution: "Serialize initialization",
      outcome: "verified" as const,
      tags: ["crash"],
      routeDecision: { primary: ["crash"] },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    expect(cases.distill({ id: "case-first", ...base })).toBe("case-first");
    expect(
      cases.distill({
        id: "case-duplicate",
        ...base,
        summary: "Updated summary",
        createdAt: "2026-02-01T00:00:00.000Z",
      }),
    ).toBe("case-first");
    expect(cases.get("case-duplicate")).toBeUndefined();
    expect(cases.get("case-first")?.summary).toBe("Updated summary");

    cases.distill({
      id: "case-contradiction",
      ...base,
      rootCause: "Dependency returned corrupt state",
      createdAt: "2026-09-15T00:00:00.000Z",
    });
    cases.upsert({
      id: "case-polluted",
      summary: "Polluted",
      rootCause: "Untrusted claim",
      solution: "Exclude",
      outcome: "rejected",
      tags: ["pollution"],
      createdAt: "2026-09-15T00:00:00.000Z",
    });
    expect(cases.markPolluted("case-polluted", "2026-09-15T01:00:00.000Z")).toBe(true);
    expect(cases.get("case-polluted")).toMatchObject({
      quality: -1,
      status: "excluded",
      weight: 0,
      reviewRequired: true,
    });

    cases.upsert({
      id: "case-source-changed",
      summary: "Source changed",
      rootCause: "File moved",
      solution: "Review",
      outcome: "verified",
      tags: ["source"],
      createdAt: "2026-09-15T00:00:00.000Z",
    });
    expect(cases.markSourceChanged("case-source-changed", "2026-09-15T01:00:00.000Z")).toBe(
      true,
    );
    expect(cases.get("case-source-changed")).toMatchObject({
      status: "needs_review",
      weight: 0.5,
      reviewRequired: true,
    });

    const governed = cases.govern("2026-09-15T02:00:00.000Z", 180);
    expect(governed.contradictions.sort()).toEqual(["case-contradiction", "case-first"]);
    expect(governed.downgraded).toEqual(expect.arrayContaining(["case-first", "case-contradiction"]));
    expect(cases.searchRanked("Initialization", { topK: 10 })).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "case-first", status: "needs_review" })]),
    );
    expect(cases.searchRanked("Polluted", { topK: 10 })).toEqual([]);
    db.close();
  });

});
