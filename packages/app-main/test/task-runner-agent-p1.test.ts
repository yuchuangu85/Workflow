import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Agent, AgentResult, Analyzer } from "@jira/agent-runtime";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import type { JiraRestClient, JiraTicket } from "@jira/jira-client";
import type { LlmClient } from "@jira/llm-client";
import { GateManager } from "@jira/task-core";
import { AgentService } from "../src/agent-service";
import { TaskRegistry, type TaskRunner } from "../src/task-runner";

type RevisionMode = "valid" | "invalid-repository" | "malformed-plan";

const HIGH_CONFIDENCE_AGENT = "confidence-max";
const HANDOFF_AGENT = "evidence-triage";
const RICH_EVIDENCE_AGENT = "evidence-specialist";
const REPOSITORY_ID = "fixture-repo";

function manifest(
  id: string,
  handoff: { accepts: string[]; emits: string[] },
  match = {
    allOf: [{ field: "exceptionType" as const, in: ["NullPointerException"] }],
    anyOf: [{ field: "keyword" as const, in: ["FATAL"] }],
  },
) {
  return {
    agentManifest: 1 as const,
    id,
    name: id,
    version: "1.0.0",
    category: ["test"],
    description: `${id} fixture`,
    match,
    parallelizable: true,
    handoff,
    prompt: `Trusted fixture prompt for ${id}`,
  };
}

function ticket(key: string): JiraTicket {
  return {
    key,
    title: "FATAL checkout crash",
    type: "Bug",
    status: "Open",
    priority: "P1",
    assignee: null,
    reporter: null,
    project: "MX",
    components: [],
    labels: [],
    fixVersions: [],
    affectsVersions: [],
    descriptionMd: "Checkout crashes with NullPointerException.",
    environment: null,
    url: "",
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-11T00:00:00.000Z",
  };
}

function patch(file: string, marker: string): string {
  return [
    `diff --git a/${file} b/${file}`,
    "index 1111111..2222222 100644",
    `--- a/${file}`,
    `+++ b/${file}`,
    "@@ -1 +1 @@",
    "-class Before",
    `+class ${marker}`,
    "",
  ].join("\n");
}

function highConfidenceResult(revised: boolean): AgentResult {
  const files = ["src/HighConfidence.kt", "src/ScopeA.kt", "src/ScopeB.kt", "src/ScopeC.kt"];
  return {
    agentId: HIGH_CONFIDENCE_AGENT,
    hypotheses: [
      {
        id: revised ? "H-high-revised" : "H-high",
        statement: "A broad change might suppress the crash.",
        confidence: 0.99,
        evidenceRefs: ["summary"],
        excluded: false,
      },
    ],
    suspects: [
      {
        repoId: REPOSITORY_ID,
        file: files[0],
        line: 1,
        hitBy: "semantic",
        score: 0.99,
        evidence: "Broad fallback candidate",
      },
    ],
    planDraft: {
      strategy: "Change the broad checkout surface",
      summary: revised ? "High-confidence revised broad plan" : "High-confidence broad plan",
      rootCause: "Possible checkout state race",
      files,
      risk: "Broad scope",
      testPlan: "Run checkout tests",
      patch: patch(files[0], revised ? "HighRevised" : "HighInitial"),
    },
    confidence: 0.99,
    evidenceRefs: ["summary"],
  };
}

function handoffResult(): AgentResult {
  return {
    agentId: HANDOFF_AGENT,
    hypotheses: [
      {
        id: "H-handoff",
        statement: "The stack evidence needs specialist analysis.",
        confidence: 0.7,
        evidenceRefs: ["exceptionType:NullPointerException"],
        excluded: false,
      },
    ],
    suspects: [],
    confidence: 0.7,
    evidenceRefs: ["exceptionType:NullPointerException"],
    handoffRequest: {
      toAgentId: RICH_EVIDENCE_AGENT,
      reason: "Specialist owns the concrete stack and minimal repair.",
      payload: { evidenceRef: "frame:app.Checkout.kt:1" },
    },
  };
}

function richEvidenceResult(revised: boolean, mode: RevisionMode): AgentResult {
  const file = "src/RichEvidence.kt";
  const base: AgentResult = {
    agentId: RICH_EVIDENCE_AGENT,
    hypotheses: [
      {
        id: revised ? "H-rich-revised" : "H-rich",
        statement: "The checkout callback dereferences a cleared state holder.",
        confidence: 0.62,
        evidenceRefs: ["frame:app.Checkout.kt:1", "keywords:FATAL"],
        excluded: false,
      },
    ],
    suspects: [
      {
        repoId: REPOSITORY_ID,
        file,
        line: 1,
        symbol: "RichEvidence",
        hitBy: "symbol",
        score: 0.86,
        evidence: "FATAL stack and NullPointerException converge on this boundary",
      },
    ],
    planDraft: {
      strategy: "Guard the cleared state at the narrow callback boundary",
      summary: revised ? "Evidence-rich revised minimal plan" : "Evidence-rich minimal plan",
      rootCause: "A cleared state holder is dereferenced by a delayed callback",
      files: [file],
      risk: "Low and localized",
      testPlan: "Cover cleared and live state callbacks",
      patch: patch(file, revised ? "RichRevised" : "RichInitial"),
    },
    confidence: 0.62,
    evidenceRefs: ["summary", "log:device-log.log", "exceptionType:NullPointerException"],
  };
  if (!revised || mode === "valid") return base;
  if (mode === "invalid-repository") {
    return {
      ...base,
      suspects: [{ ...base.suspects[0]!, repoId: "foreign-repo", file: "../outside.kt" }],
      planDraft: { ...base.planDraft!, files: ["../outside.kt"] },
    };
  }
  return {
    ...base,
    planDraft: { ...base.planDraft!, patch: undefined },
  };
}

function analyzer(mode: RevisionMode, calls: string[]): Analyzer {
  return {
    async analyze(agent: Agent, context): Promise<AgentResult> {
      const revised = Boolean(context.history?.some((entry) => entry.actor === "human"));
      calls.push(`${revised ? "revision" : "initial"}:${agent.descriptor.id}`);
      expect(context.tools).toMatchObject({
        sourceRepository: { id: REPOSITORY_ID, path: expect.any(String) },
      });
      if (agent.descriptor.id === HIGH_CONFIDENCE_AGENT) return highConfidenceResult(revised);
      if (agent.descriptor.id === HANDOFF_AGENT) return handoffResult();
      if (agent.descriptor.id === RICH_EVIDENCE_AGENT) return richEvidenceResult(revised, mode);
      throw new Error(`Unexpected Agent ${agent.descriptor.id}`);
    },
  };
}

interface Fixture {
  root: string;
  runner: TaskRunner;
  tasks: TaskDao;
  routeChat: ReturnType<typeof vi.fn>;
  analyzerCalls: string[];
  close(): void;
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error("Timed out waiting for TaskRunner state");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function advanceToG1(runner: TaskRunner): Promise<void> {
  await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
  await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
  await waitFor(() => runner.pending?.gate === "LOG_ANALYSIS");
  await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
  await waitFor(() => runner.pending?.gate === "ROUTE_CONFIRM");
  await runner.decide(runner.pending!.approvalId, "approve");
  await waitFor(() => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
  await runner.decide(runner.pending!.approvalId, "approve");
  await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
  await waitFor(() => !runner.isRunning);
}

async function setup(mode: RevisionMode = "valid"): Promise<Fixture> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-task-runner-agent-p1-"));
  const sourceRoot = path.join(root, "repo");
  for (const file of [
    "src/HighConfidence.kt",
    "src/RichEvidence.kt",
    "src/ScopeA.kt",
    "src/ScopeB.kt",
    "src/ScopeC.kt",
  ]) {
    const absolute = path.join(sourceRoot, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, "class Before\n");
  }

  const db = openDatabase(path.join(root, "task.db"));
  const tickets = new TicketDao(db);
  const tasks = new TaskDao(db);
  const audit = new AuditWriter(db);
  const analyzerCalls: string[] = [];
  const routeChat = vi.fn(async () => ({
    content: JSON.stringify({
      primary: [HIGH_CONFIDENCE_AGENT],
      parallel: [HANDOFF_AGENT],
      confidence: 0.84,
      reason: "Both declarative match candidates require analysis",
    }),
  }));
  const agents = new AgentService(path.join(root, "agents"), path.join(root, "agents-state.json"), {
    llm: { chat: routeChat } as unknown as LlmClient,
    analyzer: analyzer(mode, analyzerCalls),
    logAcquisitionProvider: { nextTurn: async ({ turn }) => {
      if (turn === 1) return { assistantText: "List task logs", toolCalls: [{ callId: "log-list", name: "jira.listLogAttachments", input: {} }], finishReason: "tool_calls" };
      if (turn === 2) return { assistantText: "Download device evidence", toolCalls: [{ callId: "log-download", name: "jira.downloadLogs", input: { attachmentIds: ["device-log"] } }], finishReason: "tool_calls" };
      return { assistantText: "Log tool receipt received", toolCalls: [], finishReason: "stop" };
    } },
  });
  agents.save(manifest(HIGH_CONFIDENCE_AGENT, { accepts: [], emits: [] }));
  agents.save(manifest(HANDOFF_AGENT, { accepts: [], emits: [RICH_EVIDENCE_AGENT] }));
  agents.save(
    manifest(
      RICH_EVIDENCE_AGENT,
      { accepts: [HANDOFF_AGENT], emits: [] },
      { anyOf: [{ field: "source" as const, in: ["specialist-handoff-only"] }] },
    ),
  );

  const issue = ticket("MX-9101");
  const analyzedLog = path.join(root, "downloads", issue.key, "device.log");
  fs.mkdirSync(path.dirname(analyzedLog), { recursive: true });
  fs.writeFileSync(
    analyzedLog,
    [
      "FATAL EXCEPTION: main",
      "java.lang.NullPointerException: state was cleared",
      "at app.Checkout.kt:1",
      "EFAIL",
    ].join("\n"),
  );
  const jira = {
    getIssue: async () => issue,
    listAttachments: async () => [
      {
        id: "device-log",
        filename: "device.log",
        size: 256,
        mimeType: "text/plain",
        created: "2026-09-11T00:00:00.000Z",
      },
    ],
    downloadAttachment: async () =>
      Buffer.from(
        [
          "FATAL EXCEPTION: main",
          "java.lang.NullPointerException: state was cleared",
          "at app.Checkout.kt:1",
          "EFAIL",
        ].join("\n"),
      ),
  } as unknown as JiraRestClient;

  const registry = new TaskRegistry({
    tickets,
    tasks,
    audit,
    gate: new GateManager(),
    jira,
    downloadRoot: path.join(root, "downloads"),
    sourceRepositories: () => [{ id: REPOSITORY_ID, name: "Fixture repo", path: sourceRoot }],
    agentExecution: agents,
    onEvent: () => undefined,
    upsertTicket: (value) =>
      tickets.upsert({
        ...value,
        components: JSON.stringify(value.components),
        labels: JSON.stringify(value.labels),
        fix_versions: JSON.stringify(value.fixVersions),
        affects_versions: JSON.stringify(value.affectsVersions),
        description_md: value.descriptionMd,
        created_at: value.createdAt,
        updated_at: value.updatedAt,
      }),
  });
  const runner = await registry.create(issue.key);
  await advanceToG1(runner);
  return {
    root,
    runner,
    tasks,
    routeChat,
    analyzerCalls,
    close() {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function persistedOutput(fixture: Fixture): Record<string, unknown> {
  return JSON.parse(fixture.tasks.get(fixture.runner.state.id)?.output_json ?? "{}") as Record<
    string,
    unknown
  >;
}

describe("TaskRunner + AgentService P1 integration", () => {
  it("runs real N4/N5/N6, follows a declared handoff, and persists evidence-weighted arbitration", async () => {
    const fixture = await setup();
    try {
      expect(fixture.routeChat).toHaveBeenCalledTimes(1);
      expect(fixture.runner.output.route).toMatchObject({
        agents: [HIGH_CONFIDENCE_AGENT],
        parallel: [HANDOFF_AGENT],
        source: "l2",
      });
      expect(fixture.analyzerCalls).toEqual([
        `initial:${HIGH_CONFIDENCE_AGENT}`,
        `initial:${HANDOFF_AGENT}`,
        `initial:${RICH_EVIDENCE_AGENT}`,
      ]);

      const arbitration = fixture.runner.output.arbitration as {
        scores: Array<{ agentId: string; total: number }>;
        reason: string;
      };
      expect(arbitration.scores.map((score) => score.agentId)).toEqual([
        RICH_EVIDENCE_AGENT,
        HIGH_CONFIDENCE_AGENT,
      ]);
      expect(arbitration.scores[0]!.total).toBeGreaterThan(arbitration.scores[1]!.total);
      expect(fixture.runner.output.agentResult).toMatchObject({
        agentId: RICH_EVIDENCE_AGENT,
        confidence: 0.62,
        planDraft: { files: ["src/RichEvidence.kt"] },
      });
      expect(fixture.runner.output.plan).toMatchObject({
        agentId: RICH_EVIDENCE_AGENT,
        summary: "Evidence-rich minimal plan",
        revision: 1,
      });

      expect(persistedOutput(fixture)).toMatchObject({
        arbitration,
        agentResult: { agentId: RICH_EVIDENCE_AGENT, confidence: 0.62 },
        plan: { agentId: RICH_EVIDENCE_AGENT, summary: "Evidence-rich minimal plan" },
      });
    } finally {
      fixture.close();
    }
  });

  it.each([
    ["foreign repository/path", "invalid-repository" as const, /suspect|仓库|路径/],
    ["malformed plan", "malformed-plan" as const, /patch/],
  ])(
    "rejects a %s revision without replacing the accepted G1 plan",
    async (_label, mode, error) => {
      const fixture = await setup(mode);
      try {
        const acceptedPlan = structuredClone(fixture.runner.output.plan);
        const acceptedResult = structuredClone(fixture.runner.output.agentResult);
        const acceptedArbitration = structuredClone(fixture.runner.output.arbitration);
        const approvalId = fixture.runner.pending!.approvalId;

        await expect(
          fixture.runner.decide(approvalId, "approve", {
            action: "revise",
            feedback: "Keep the repair narrow and re-check the concrete evidence.",
          }),
        ).rejects.toThrow(error);

        expect(fixture.runner.pending).toMatchObject({ gate: "G1", approvalId });
        expect(fixture.runner.output.plan).toEqual(acceptedPlan);
        expect(fixture.runner.output.agentResult).toEqual(acceptedResult);
        expect(fixture.runner.output.arbitration).toEqual(acceptedArbitration);
        expect(persistedOutput(fixture)).toMatchObject({
          plan: acceptedPlan,
          agentResult: acceptedResult,
          arbitration: acceptedArbitration,
        });
      } finally {
        fixture.close();
      }
    },
  );

  it("uses the same strict arbitration for a valid G1 revision instead of max confidence", async () => {
    const fixture = await setup("valid");
    try {
      const previousApprovalId = fixture.runner.pending!.approvalId;
      await fixture.runner.decide(previousApprovalId, "approve", {
        action: "revise",
        feedback: "Revise the plan but preserve the smallest evidence-backed file scope.",
      });

      expect(fixture.runner.pending).toMatchObject({ gate: "G1" });
      expect(fixture.runner.pending!.approvalId).not.toBe(previousApprovalId);
      expect(fixture.runner.output.agentResult).toMatchObject({
        agentId: RICH_EVIDENCE_AGENT,
        confidence: 0.62,
        planDraft: { summary: "Evidence-rich revised minimal plan" },
      });
      expect(fixture.runner.output.plan).toMatchObject({
        agentId: RICH_EVIDENCE_AGENT,
        summary: "Evidence-rich revised minimal plan",
        revision: 2,
      });
      expect(fixture.runner.output.arbitration).toMatchObject({
        scores: [{ agentId: RICH_EVIDENCE_AGENT }, { agentId: HIGH_CONFIDENCE_AGENT }],
      });
      expect(persistedOutput(fixture)).toMatchObject({
        agentResult: { agentId: RICH_EVIDENCE_AGENT, confidence: 0.62 },
        plan: { agentId: RICH_EVIDENCE_AGENT, revision: 2 },
        arbitration: {
          scores: [{ agentId: RICH_EVIDENCE_AGENT }, { agentId: HIGH_CONFIDENCE_AGENT }],
        },
      });
    } finally {
      fixture.close();
    }
  });
});
