import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, CaseDao, TaskLogDao, openDatabase } from "@jira/core-storage";
import { ToolboxRegistry, type ToolboxPorts } from "@jira/toolbox";
import { TypedError } from "@jira/shared-ipc";
import {
  createCaseToolboxStore,
  createTaskLogToolboxStore,
  createToolboxRuntime,
} from "../src/toolbox-runtime";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function temp(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "toolbox-runtime-"));
  directories.push(directory);
  return directory;
}
function call(name: string, input: unknown) {
  return { callId: `call-${name}`, name, input };
}
function sourceAndGit(sourceLocate: ToolboxPorts["source"]["locate"]): Pick<ToolboxPorts, "source" | "git"> {
  const read = async () => ({ data: {} });
  return {
    source: { locate: sourceLocate, readFile: read, symbols: read },
    git: { blame: read, log: read, show: read, diff: read },
  } as Pick<ToolboxPorts, "source" | "git">;
}

function setup() {
  const directory = temp();
  const db = openDatabase(path.join(directory, "state.db"));
  db.prepare(
    "INSERT INTO ticket (key, title, components, labels, fix_versions, affects_versions, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("MX-1", "Toolbox ticket", "[]", "[]", "[]", "[]", "2026-09-14T09:00:00.000Z");
  db.prepare(
    "INSERT INTO task_session (id, ticket_key, phase, queue_state, source_repos, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run("task-1", "MX-1", "ANALYZING", "RUNNING", "[]", "2026-09-14T09:00:00.000Z", "2026-09-14T09:00:00.000Z");
  const audit = new AuditWriter(db);
  const logs = new TaskLogDao(db);
  const cases = new CaseDao(db);
  logs.replaceTaskFiles("task-1", [
    { sourceFile: "logs/app.log", content: "fatal E_AUTH\nworker retry", updatedAt: "2026-09-14T10:00:00.000Z" },
  ]);
  logs.replaceTaskEvidence("task-1", [
    {
      type: "error",
      ref: "error:E_AUTH:0",
      line: 1,
      sourceFile: "logs/app.log",
      ts: "2026-09-14T10:00:00.000Z",
      excerpt: "fatal E_AUTH",
      errorCode: "E_AUTH",
    },
  ]);
  cases.upsert({
    id: "case-1",
    summary: "Authorization retry loop",
    rootCause: "Missing refresh token",
    solution: "Refresh before retry",
    outcome: "resolved",
    tags: ["network", "auth"],
    createdAt: "2026-09-14T09:00:00.000Z",
  });
  return { directory, db, audit, logs, cases };
}

describe("Toolbox production runtime", () => {
  it("serves durable logs/cases, writes structural audit rows, and keeps large results opaque", async () => {
    const { directory, db, audit, logs, cases } = setup();
    const runtime = createToolboxRuntime({
      sourceAndGit: sourceAndGit(async () => ({ data: { secret: "must-not-audit", body: "x".repeat(9_000) } })),
      logs: createTaskLogToolboxStore(logs),
      cases: createCaseToolboxStore(cases),
      audit,
      resultRoot: directory,
    });
    const registry = new ToolboxRegistry(runtime.ports, {
      agentId: "network",
      agentCategories: ["network"],
      taskId: "task-1",
      traceId: "run-1",
      audit: runtime.audit,
      resultStore: runtime.resultStore,
    });

    const queried = await registry.execute(
      call("logs.query", { taskId: "task-1", evidenceQuery: { keyword: ["fatal"], errorCode: ["E_AUTH"] } }),
      { runId: "run-1", taskId: "task-1" },
    );
    expect(queried).toMatchObject({
      ok: true,
      output: { data: { evidence: [{ ref: "error:E_AUTH:0", file: "logs/app.log" }] } },
    });
    const raw = await registry.execute(
      call("logs.raw", { taskId: "task-1", sourceFile: "logs/app.log", offset: 0, limit: 1 }),
      { runId: "run-1", taskId: "task-1" },
    );
    expect(raw).toMatchObject({ ok: true, output: { data: { lines: [{ no: 1, text: "fatal E_AUTH" }] } } });
    const historical = await registry.execute(call("memory.caseSearch", { query: "refresh", topK: 5 }), { runId: "run-1" });
    expect(historical).toMatchObject({
      ok: true,
      output: { data: { cases: [{ id: "case-1", planSummary: "Refresh before retry" }] } },
    });
    const large = await registry.execute(call("source.locate", { query: "needle", kind: "symbol" }), { runId: "run-1" });
    expect(large).toMatchObject({
      ok: true,
      output: { truncated: true, data: { resultRef: expect.stringMatching(/^toolbox-result:\/\//) } },
    });
    expect(fs.readdirSync(path.join(directory, "toolbox-results"))).toHaveLength(1);

    const rows = audit.query({ taskId: "task-1" });
    expect(rows).toHaveLength(4);
    const auditPayload = rows.map((row) => row.payload).join("\n");
    expect(auditPayload).toContain('"inputFields"');
    expect(auditPayload).not.toContain("must-not-audit");
    expect(auditPayload).not.toContain("fatal E_AUTH");
    db.close();
  });

  it("uses MCP first for Jira reads and records REST fallback without exposing transport state", async () => {
    const { directory, db, audit, logs, cases } = setup();
    const getIssue = vi.fn(async () => ({ key: "MX-1", title: "fallback", descriptionMd: "" }));
    const runtime = createToolboxRuntime({
      jiraMcp: { getIssue: async () => { throw new TypedError("E_SERVER", "MCP unavailable"); }, search: async () => [] },
      jira: {
        getIssue,
        search: async () => [],
        listComments: async () => [],
        listAttachments: async () => [],
        getTransitions: async () => [],
      } as never,
      sourceAndGit: sourceAndGit(async () => ({ data: { suspects: [] } })),
      logs: createTaskLogToolboxStore(logs),
      cases: createCaseToolboxStore(cases),
      audit,
      resultRoot: directory,
    });
    const registry = new ToolboxRegistry(runtime.ports, {
      agentCategories: ["general"],
      taskId: "task-1",
      traceId: "run-2",
      audit: runtime.audit,
    });
    const result = await registry.execute(call("jira.getIssue", { key: "MX-1" }), { runId: "run-2" });
    expect(result).toMatchObject({
      ok: true,
      output: { fallbackUsed: ["jira-mcp>rest"], data: { key: "MX-1" } },
    });
    expect(getIssue).toHaveBeenCalledWith("MX-1", expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(JSON.stringify(audit.query({ taskId: "task-1" }))).not.toContain("MCP unavailable");
    db.close();
  });
});
