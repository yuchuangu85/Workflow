import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SkillRootStore } from "@jira/core-config";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import type { JiraRestClient, JiraTicket } from "@jira/jira-client";
import { GateManager, JiraWorkflowService } from "@jira/task-core";
import { CHANNELS, type AgentRequest, type AgentRun, type AgentInteraction } from "@jira/shared-ipc";
import { AgentRunService, type AgentActor, type AgentAdapter } from "../src/agent-run-service";
import { registerAgentRunHandlers } from "../src/agent-run-ipc";
import { currentExternalOperationAuthority, ExternalOperationRegistry } from "../src/external-operations";
import { ApplicationSkillRuntimeService } from "../src/application-skill-runtime";
import { ApplicationSkillToolRunner } from "../src/application-skill-tool-runner";
import { TaskRegistry, type TaskRunner } from "../src/task-runner";
import type { AgentExecutionService } from "../src/agent-service";
import type { RepairWorkspace, ValidationRunner } from "../src/repair-runtime";
import { projectTaskEffectReceipts } from "../src/legacy-effect-receipts";

// Evidence class: real local Node process + production Skill/IPC/Gate/TaskRunner;
// Agent decisions, Jira service, Git workspace and validation commands remain explicit fixtures.
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
const profile = { id: "collaboration-fixture", revision: 1, configHash: "fixture-profile-v1" };
const actor: AgentActor = { id: "collaboration-owner", capabilities: ["read", "control", "approve"], human: false };
function request(commandId: string, goal = "Analyze ANR"): AgentRequest {
  return { schemaVersion: 1, commandId, goal, profile, definition: { id: "anr-fixture", version: "1" },
    inputSchemaVersion: 1, outputSchemaVersion: 1, input: { ticketKey: "MX-ANR-1", evidence: "ANR: main thread blocked" },
    correlation: { businessRunId: "business-anr-1", stepId: "analyze" },
    budget: { maxCalls: 4, maxDepth: 2, maxParallel: 2, timeoutMs: 8000 } };
}
async function until(predicate: () => boolean) {
  await vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 5000, interval: 10 });
}
function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "collaboration-e2e-"));
  cleanup.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, "skills");
  const skill = path.join(root, "anr-parser");
  fs.mkdirSync(path.join(skill, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: anr-parser\ndescription: Parse bounded ANR evidence.\n---\nUse the declared Node tool.\n");
  fs.writeFileSync(path.join(skill, "skill.json"), JSON.stringify({ schemaVersion: 1, tools: [{
    name: "parse", description: "Parse ANR fixture", runtime: "node", entry: "scripts/parse.cjs", inputMode: "json", outputMode: "json",
    inputSchema: { type: "object", required: ["evidence"], properties: { evidence: { type: "string" } }, additionalProperties: false },
    outputSchema: { type: "object", required: ["kind", "blocked", "pid"], properties: {
      kind: { const: "ANR" }, blocked: { type: "boolean" }, pid: { type: "integer" },
    }, additionalProperties: false },
  }] }));
  fs.writeFileSync(path.join(skill, "scripts", "parse.cjs"), [
    'const fs=require("node:fs"); const input=JSON.parse(fs.readFileSync(0,"utf8"));',
    'console.log(JSON.stringify({kind:"ANR",blocked:input.evidence.includes("blocked"),pid:process.pid}));',
  ].join("\n"));
  const roots = new SkillRootStore(path.join(directory, "config.json"));
  roots.save({ id: "fixture", path: root, scope: "user", enabled: true, priority: 0, trustLevel: "trusted-local",
    runtime: { backend: "trusted-local", node: fs.realpathSync(process.execPath) } });
  const runtime = new ApplicationSkillRuntimeService(roots, path.join(directory, "snapshots"),
    path.join(directory, "grants.json"), path.join(directory, "environments"));
  runtime.grant({ skillId: "fixture/anr-parser", capabilities: ["externalProcess"] });
  runtime.prepareEnvironment({ skillId: "fixture/anr-parser", toolName: "parse" });
  const tools = new ApplicationSkillToolRunner(runtime, path.join(directory, "artifacts"));
  const processCalls = vi.fn();
  const adapterCalls = vi.fn();
  const adapter: AgentAdapter = { id: "anr-fixture", version: "1", inputSchema: { type: "object" }, outputSchema: { type: "object" },
    capabilities: { cancel: true, input: true, permission: true, resume: false, steer: false },
    execute: async (input, context) => {
      adapterCalls(input.commandId);
      if (input.goal === "Wait for cancellation") {
        await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true }));
        return { cancelled: true };
      }
      const evidence = await context.requestInput({ kind: "input", prompt: "Confirm the bounded evidence",
        schema: { type: "string", enum: ["ANR: main thread blocked"] } });
      const receipt = await context.executeCapability({ schemaVersion: 1, commandId: "parse-1", toolInvocationId: "parse-call-1",
        capability: "skill.anr.parse", scope: { skillId: "fixture/anr-parser", toolName: "parse", ticketKey: "MX-ANR-1" }, input: { evidence } });
      if (receipt.status !== "completed") throw new Error("Skill capability did not complete");
      return { agentId: "anr", conclusion: "Main thread is blocked", confidence: 0.95,
        evidenceRefs: ["summary"], skillResult: receipt.result, receiptId: receipt.id };
    } };
  const file = path.join(directory, "agent.sqlite");
  const open = () => {
    const service = new AgentRunService({ file, adapters: [adapter],
      authorize: () => ({ profile, capabilities: ["read", "skill.anr.parse"] }),
      authorizeCapability: (intent) => ({ allowed: intent.capability === "skill.anr.parse" &&
        intent.scope.skillId === "fixture/anr-parser" && intent.scope.toolName === "parse" && intent.scope.ticketKey === "MX-ANR-1" }),
      capabilityHandlers: [{ capability: "skill.anr.parse", effect: "read", requiresPermission: true,
        inputSchema: { type: "object", required: ["evidence"], properties: { evidence: { type: "string" } }, additionalProperties: false },
        execute: async (intent, input, { signal }) => {
          processCalls();
          const execution = tools.start({ taskId: intent.agentRunId, skillId: "fixture/anr-parser", toolName: "parse", input }, undefined,
            { agentAllowList: ["externalProcess"], taskGate: ["externalProcess"] });
          const abort = () => execution.cancel();
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
          try { return (await execution.result).result; }
          finally { signal.removeEventListener("abort", abort); }
        } }],
    });
    cleanup.push(() => service.close());
    const registry = new ExternalOperationRegistry();
    const gui = new Map<string, (event: unknown, input: unknown) => unknown>();
    const currentActor = (): AgentActor => ({ ...actor, capabilities: currentExternalOperationAuthority()?.grants ?? actor.capabilities, human: false });
    const options = { actor: currentActor, confirmPermission: async () => true };
    registerAgentRunHandlers(registry, service, options);
    registerAgentRunHandlers({ handle: (name, handler) => gui.set(name, handler) }, service, options);
    return { service, registry, gui };
  };
  return { directory, open, processCalls, adapterCalls, ...open() };
}

function businessFixture(directory: string, analysis: AgentRun) {
  const db = openDatabase(path.join(directory, "business.sqlite"));
  cleanup.push(() => db.close());
  fs.writeFileSync(path.join(directory, "Main.kt"), "fun main() {}\n");
  const tickets = new TicketDao(db);
  const transition = vi.fn(async () => ({ status: "Resolved", previousStatus: "Open" }));
  const ticket: JiraTicket = { key: "MX-ANR-1", title: "ANR main blocked", type: "Bug", status: "Open", priority: "P1",
    assignee: null, reporter: null, project: "MX", components: [], labels: [], fixVersions: [], affectsVersions: [],
    descriptionMd: "ANR main thread blocked", environment: null, url: "", createdAt: "2026-10-29T00:00:00Z", updatedAt: "2026-10-29T00:00:00Z" };
  const execution: AgentExecutionService = {
    route: async () => ({ primary: ["anr"], confidence: 1, source: "l1", reason: "ANR fixture", evidenceRefs: ["summary"] }),
    analyze: async (input) => {
      expect(analysis.status).toBe("completed");
      expect(analysis.result).toMatchObject({ agentId: "anr", conclusion: "Main thread is blocked" });
      return [{ agentId: "anr", hypotheses: [{ id: "h1", statement: "main blocked", confidence: 1, evidenceRefs: ["summary"], excluded: false }],
        suspects: [{ repoId: "source", file: "Main.kt", line: 1, hitBy: "symbol", score: 1, evidence: "main" }],
        confidence: 1, evidenceRefs: ["summary"], planDraft: { strategy: "fixture repair", summary: "Move blocking work", rootCause: "main blocked",
          files: ["Main.kt"], risk: "low", testPlan: "unit fixture", patch: `fixture patch ${input.taskId}` } }];
    },
  };
  const diff = { patch: "fixture patch", stat: "Main.kt | 1 +", files: ["Main.kt"], nameStatus: "M\tMain.kt", sha256: "b".repeat(64) };
  const repair: RepairWorkspace = {
    prepare: async ({ repository }) => ({ repositoryId: repository.id, sourcePath: repository.path, workspace: repository.path,
      branch: "fix/anr", baseHead: "a".repeat(40), remote: "origin", remoteUrl: "file:///fixture-origin" }),
    applyPatch: async () => diff, diff: async () => diff,
    commit: async ({ message }) => ({ hash: "c".repeat(40), shortHash: "c".repeat(8), subject: "fixture", message, branch: "fix/anr" }),
    push: async (input) => ({ ...input, pushedAt: new Date().toISOString() }),
  };
  const validate = vi.fn<ValidationRunner["run"]>(async ({ cwd, logRoot }) => ({ passed: true, commands: [{ command: "test", args: [], cwd,
    exitCode: 0, durationMs: 1, stdout: "fixture verified", stderr: "", logFile: path.join(logRoot, "test.log"), passed: true }] }));
  const tasks = new TaskDao(db);
  const gate = new GateManager();
  const jira = { getIssue: async () => ticket, listAttachments: async () => [],
    getTransitions: async () => [{ id: "21", name: "Resolve", requiredFields: [] }], transition } as unknown as JiraRestClient;
  const registry = new TaskRegistry({ tickets, tasks, audit: new AuditWriter(db), gate,
    jira, workflow: new JiraWorkflowService({ jira, gate }), downloadRoot: path.join(directory, "downloads"),
    sourceRepositories: () => [{ id: "source", name: "fixture", path: directory }], agentExecution: execution,
    repairWorkspace: repair, validationCommands: () => [{ command: "test" }], validationRunner: { run: validate }, onEvent: () => undefined,
    upsertTicket: (value) => tickets.upsert({ ...value, components: "[]", labels: "[]", fix_versions: "[]", affects_versions: "[]",
      description_md: value.descriptionMd, created_at: value.createdAt, updated_at: value.updatedAt }),
  });
  cleanup.push(() => registry.close());
  return { registry, transition, validate, tickets, tasks, gate };
}
async function decide(runner: TaskRunner, gate: string, payload?: unknown) {
  await until(() => runner.pending?.gate === gate || runner.state.phase === "FAILED");
  expect(runner.pending?.gate).toBe(gate);
  await runner.decide(runner.pending!.approvalId, "approve", payload);
}

describe("Agent collaboration cross-entry acceptance (fixture + real local Node, not real SDK/Jira/package)", () => {
  it("uses one GUI/CLI/MCP run for evidence -> ANR -> real Skill -> structured result and separate business gates", async () => {
    const f = fixture();
    const input = request("cross-entry-anr");
    const run = await f.registry.call(CHANNELS.agentRun.start, input as unknown as Record<string, unknown>, "cli", ["read", "control"]) as AgentRun;
    expect(await f.gui.get(CHANNELS.agentRun.start)!(undefined, input)).toMatchObject({ agentRunId: run.agentRunId });
    let interaction!: AgentInteraction;
    await vi.waitFor(async () => {
      const pending = await f.registry.call(CHANNELS.agentRun.interactions, {}, "mcp", ["read"]) as AgentInteraction[];
      expect(pending[0]?.kind).toBe("input"); interaction = pending[0]!;
    });
    await f.registry.call(CHANNELS.agentRun.provideInput, { commandId: "evidence-response", agentRunId: run.agentRunId,
      requestId: interaction.id, revision: interaction.revision, value: "ANR: main thread blocked" }, "mcp", ["read", "control"]);
    await vi.waitFor(async () => {
      const pending = await f.registry.call(CHANNELS.agentRun.interactions, {}, "cli", ["read"]) as AgentInteraction[];
      expect(pending[0]?.kind).toBe("permission"); interaction = pending[0]!;
    });
    expect(f.processCalls).not.toHaveBeenCalled();
    const permission = { commandId: "permission-response", agentRunId: run.agentRunId, requestId: interaction.id, revision: interaction.revision, value: true };
    await expect(f.registry.call(CHANNELS.agentRun.provideInput, permission, "mcp", ["read", "control", "approve"])).rejects.toMatchObject({ code: "E_PERMISSION" });
    await f.gui.get(CHANNELS.agentRun.respondPermission)!(undefined, permission);
    const complete = await f.service.wait(run.agentRunId, actor);
    expect(complete).toMatchObject({ status: "completed", result: { agentId: "anr", skillResult: { kind: "ANR", blocked: true, pid: expect.any(Number) } } });
    expect((complete.result as { skillResult: { pid: number } }).skillResult.pid).not.toBe(process.pid);
    expect(await f.registry.call(CHANNELS.agentRun.get, { agentRunId: run.agentRunId }, "mcp", ["read"])).toEqual(complete);
    expect(await f.gui.get(CHANNELS.agentRun.get)!(undefined, { agentRunId: run.agentRunId })).toEqual(complete);
    const events = await f.registry.call(CHANNELS.agentRun.events, { agentRunId: run.agentRunId }, "cli", ["read"]) as { events: Array<{ type: string }>; nextCursor: number };
    expect(events.events.map((event) => event.type)).toEqual(expect.arrayContaining(["needs_input", "needs_permission", "completed"]));
    expect(await f.registry.call(CHANNELS.agentRun.events, { agentRunId: run.agentRunId, cursor: events.nextCursor }, "mcp", ["read"])).toEqual({ events: [], nextCursor: events.nextCursor });
    const receipt = await f.registry.call(CHANNELS.agentRun.readArtifact, { agentRunId: run.agentRunId, artifactId: complete.artifacts[0]!.id }, "mcp", ["read"]);
    expect(receipt).toMatchObject({ content: { status: "completed", intent: { capability: "skill.anr.parse", approvalRef: expect.any(String) } } });
    expect(f.processCalls).toHaveBeenCalledTimes(1);

    const business = businessFixture(f.directory, complete);
    const task = await business.registry.create("MX-ANR-1");
    expect(business.transition).not.toHaveBeenCalled();
    await decide(task, "LOG_DOWNLOAD_DECISION", { mode: "skip" });
    await decide(task, "ROUTE_CONFIRM");
    await decide(task, "SOURCE_LOCATE_CONFIRM");
    await until(() => task.pending?.gate === "G1");
    expect(task.state.phase).toBe("PLAN_READY");
    expect(business.transition).not.toHaveBeenCalled();
    await decide(task, "G1"); await decide(task, "G2"); await decide(task, "G3");
    await until(() => task.pending?.gate === "VERIFY");
    expect(business.validate).toHaveBeenCalledTimes(1);
    expect(business.transition).not.toHaveBeenCalled();
    await decide(task, "VERIFY");
    await until(() => task.pending?.gate === "G4");
    expect(business.transition).not.toHaveBeenCalled();
    await decide(task, "G4", { transitionId: "21", resolution: "Fixed", comment: "Verified fixture ANR repair" });
    await until(() => task.state.phase === "DONE");
    expect(business.transition).toHaveBeenCalledTimes(1);
    const workflowReceipts = projectTaskEffectReceipts({ businessTaskId: task.state.id,
      effects: business.tasks.effectPage(task.state.id).effects });
    expect(workflowReceipts).toHaveLength(4);
    expect(workflowReceipts.every(receipt => receipt.status === "completed" && receipt.provenance?.approvalStatus === "verified")).toBe(true);
    expect(workflowReceipts.map(receipt => receipt.approval?.gate)).toEqual(["G1", "G2", "G3", "G4"]);
    for (const receipt of workflowReceipts) {
      expect(business.gate.get(receipt.intent.approvalRef!)?.status).toBe("consumed");
      expect(receipt.intent.agentRunId).toBeUndefined();
    }

    await f.service.close();
    const restored = f.open();
    expect(await restored.registry.call(CHANNELS.agentRun.start, input as unknown as Record<string, unknown>, "mcp", ["read", "control"]))
      .toMatchObject({ agentRunId: run.agentRunId, status: "completed" });
    expect(f.processCalls).toHaveBeenCalledTimes(1);
    expect(f.adapterCalls).toHaveBeenCalledTimes(1);
  });

  it("cancels from another entry and preserves the same terminal receipt after host restart without replay", async () => {
    const f = fixture();
    const input = request("cross-entry-cancel", "Wait for cancellation");
    const run = await f.gui.get(CHANNELS.agentRun.start)!(undefined, input) as AgentRun;
    await until(() => f.adapterCalls.mock.calls.length === 1);
    expect(await f.registry.call(CHANNELS.agentRun.cancel, { agentRunId: run.agentRunId }, "cli", ["read", "control"]))
      .toMatchObject({ status: "cancelled" });
    expect(await f.registry.call(CHANNELS.agentRun.get, { agentRunId: run.agentRunId }, "mcp", ["read"]))
      .toMatchObject({ agentRunId: run.agentRunId, status: "cancelled" });
    await f.service.close();
    const restored = f.open();
    expect(await restored.registry.call(CHANNELS.agentRun.start, input as unknown as Record<string, unknown>, "mcp", ["read", "control"]))
      .toMatchObject({ agentRunId: run.agentRunId, status: "cancelled" });
    expect(f.adapterCalls).toHaveBeenCalledTimes(1);
    expect(f.processCalls).not.toHaveBeenCalled();
  });
});
