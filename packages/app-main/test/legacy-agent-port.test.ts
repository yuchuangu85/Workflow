import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRuntimeRegistry, type AgentDescriptor, type AgentResult, type AgentRuntimeInput } from "@jira/agent-runtime";
import type { AgentProfileBinding } from "@jira/shared-ipc";
import { AgentService, type AgentExecutionInput, type AgentExecutionService } from "../src/agent-service";
import { checkpointMatches, mergeRuntimeCheckpoint, runtimeInvocationIdentity,
  type RuntimeCheckpoint } from "../src/agent-runtime-checkpoint";
import { AgentRunService, type AgentActor } from "../src/agent-run-service";
import { createLegacyAgentPort } from "../src/legacy-agent-port";
import { openDatabase, TaskDao } from "@jira/core-storage";
import { TaskEffects } from "../src/task-effects";
import { projectTaskEffectReceipts } from "../src/legacy-effect-receipts";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
const actor: AgentActor = { id: "workflow-local-user", capabilities: ["read", "control"], human: false };
const profile: AgentProfileBinding = { id: "fixture", revision: 1, configHash: "fixture-config" };
function descriptor(id: string): AgentDescriptor {
  return { id, name: id, version: "1.0.0", category: ["anr"], description: id, prompt: "review",
    match: {}, parallelizable: false, handoff: { accepts: [], emits: [] }, manifestVersion: 1 };
}
function result(agentId: string): AgentResult {
  return { agentId, hypotheses: [], suspects: [], confidence: 0.8, evidenceRefs: ["summary"] };
}
function input(): AgentExecutionInput {
  return { taskId: "task-fixture", ticket: { key: "MX-1", title: "ANR" }, evidence: { summary: "blocked" },
    runtimeExecutionId: "execution-1" };
}
function fixture(execute?: AgentExecutionService["analyze"]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-agent-port-"));
  cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
  let descriptors = [descriptor("expert-a"), descriptor("expert-b")];
  const analyze = vi.fn(execute ?? (async (_input, ids) => ids.map(result)));
  const execution: AgentExecutionService = {
    analyze, route: vi.fn(async () => ({ primary: ["expert-a"], confidence: 0.9,
      reason: "fixture", source: "l1", evidenceRefs: ["summary"] })),
    cancelTask: vi.fn(), evidenceRefs: vi.fn(() => ["summary"]),
  };
  const create = () => createLegacyAgentPort({ execution, descriptors: () => descriptors, profile: () => profile });
  const port = create();
  const file = path.join(home, "runs.sqlite");
  const open = (current = port) => {
    const runs = new AgentRunService({ file, adapters: current.adapters,
      authorize: () => ({ profile, capabilities: ["read"] }), cancelGraceMs: 20 });
    cleanup.push(() => runs.close());
    return runs;
  };
  const runs = open();
  return { file, port, runs, wrapped: port.wrap(runs), analyze, execution, open, create,
    definitions: (value: AgentDescriptor[]) => { descriptors = value; } };
}

describe("Jira to AgentPort compatibility adapter", () => {
  it("uses one durable run per explicit expert and deduplicates repeated commands without bypassing legacy execution", async () => {
    const f = fixture();
    const output = await f.wrapped.analyze(input(), ["expert-a", "expert-b", "expert-a"]);
    expect(output.map(item => item.agentId)).toEqual(["expert-a", "expert-b"]);
    expect(f.analyze.mock.calls.map(([, ids]) => ids)).toEqual([["expert-a"], ["expert-b"]]);
    expect(f.runs.list(actor)).toHaveLength(2);
    expect(f.runs.list(actor).every(run => run.status === "completed" && run.correlation?.businessRunId === "task-fixture")).toBe(true);
    await f.wrapped.analyze(input(), ["expert-a", "expert-b"]);
    expect(f.analyze).toHaveBeenCalledTimes(2);
    const newGeneration = { ...input(), runtimeExecutionId: "execution-2" };
    await f.wrapped.analyze(newGeneration, ["expert-a"]);
    expect(f.analyze).toHaveBeenCalledTimes(3);
  });

  it("passes recovery/callbacks through the private registry, not the JSON command, and preserves unredacted business results", async () => {
    const onRuntimeEvent = vi.fn();
    const checkpoint = { taskId: "task-fixture", runId: "sdk-run", threadId: "sdk-thread", status: "failed" as const };
    const f = fixture(async (actual, ids) => {
      expect(actual.runtimeRecoveries).toEqual([checkpoint]);
      expect(actual.approvedReadTools).toEqual(["git.diff"]);
      await actual.onRuntimeEvent?.({ type: "started", taskId: actual.taskId, runId: "sdk",
        agentId: ids[0]!, at: new Date().toISOString() });
      return [{ ...result(ids[0]!), planDraft: { strategy: "repair", summary: "plan", rootCause: "root",
        files: ["src/Main.ts"], risk: "low", testPlan: "unit", patch: "/Users/private/path" } }];
    });
    const output = await f.wrapped.analyze({ ...input(), runtimeRecoveries: [checkpoint], onRuntimeEvent,
      approvedReadTools: ["git.diff"] }, ["expert-a"]);
    expect(onRuntimeEvent).toHaveBeenCalledTimes(1);
    expect(output[0]?.planDraft?.patch).toBe("/Users/private/path");
    expect(JSON.stringify(f.runs.list(actor)[0]!.result)).not.toContain("/Users/private/path");
    const db = new DatabaseSync(f.file);
    const stored = JSON.stringify(db.prepare("SELECT request FROM agent_run").all());
    db.close();
    expect(stored).not.toMatch(/onRuntimeEvent|sdk-thread|sdk-run|approvedReadTools/);
  });

  it("preserves route/read/gate-facing methods and rethrows legacy blocked errors for TaskRunner", async () => {
    const blocked = new Error("pinned Skill needs trust");
    const f = fixture(async () => { throw blocked; });
    expect(await f.wrapped.route(input())).toMatchObject({ primary: ["expert-a"] });
    expect(f.wrapped.evidenceRefs?.("task-fixture")).toEqual(["summary"]);
    await expect(f.wrapped.analyze(input(), ["expert-a"])).rejects.toBe(blocked);
    expect(f.runs.list(actor)[0]).toMatchObject({ status: "failed" });
  });

  it("cancels only the matching task, does not start the next expert and blocks overlapping task invocations", async () => {
    let finish!: () => void;
    const f = fixture(async (_input, ids) => {
      await new Promise<void>(resolve => { finish = resolve; });
      return [result(ids[0]!)];
    });
    const flight = f.wrapped.analyze(input(), ["expert-a", "expert-b"]);
    await vi.waitFor(() => expect(f.analyze).toHaveBeenCalledTimes(1));
    await expect(f.wrapped.analyze({ ...input(), runtimeExecutionId: "another" }, ["expert-a"]))
      .rejects.toThrow("already owns");
    f.wrapped.cancelTask?.("different-task");
    expect(f.execution.cancelTask).toHaveBeenCalledWith("different-task");
    f.wrapped.cancelTask?.("task-fixture");
    await vi.waitFor(() => expect(f.execution.cancelTask).toHaveBeenCalledWith("task-fixture"));
    finish();
    await expect(flight).rejects.toThrow(/cancelled|failed/i);
    expect(f.analyze).toHaveBeenCalledTimes(1);
    expect(f.runs.list(actor)[0]?.status).toBe("cancelled");
  });

  it("reconnects to the same live invocation without repeating the executor", async () => {
    let finish!: () => void;
    const f = fixture(async (_input, ids) => {
      await new Promise<void>(resolve => { finish = resolve; });
      return [result(ids[0]!)];
    });
    const first = f.wrapped.analyze(input(), ["expert-a"]);
    const second = f.wrapped.analyze(input(), ["expert-a"]);
    expect(first).toBe(second);
    await vi.waitFor(() => expect(f.analyze).toHaveBeenCalledTimes(1));
    finish();
    await expect(first).resolves.toHaveLength(1);
    expect(f.runs.list(actor)).toHaveLength(1);
  });

  it("does not execute persisted requests after a host restart or turn a redacted receipt into a business result", async () => {
    const f = fixture();
    await f.wrapped.analyze(input(), ["expert-a"]);
    await f.runs.close();
    const afterRestart = f.create();
    const reopened = f.open(afterRestart);
    await expect(afterRestart.wrap(reopened).analyze(input(), ["expert-a"])).rejects.toThrow("Raw business result unavailable");
    expect(f.analyze).toHaveBeenCalledTimes(1);
    expect(reopened.list(actor)[0]?.status).toBe("completed");
  });

  it("keeps a matching SDK checkpoint for manual reconciliation but never replays an interrupted AgentPort invocation", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-sdk-port-restart-"));
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const registry = new AgentRuntimeRegistry();
    const execute = vi.fn(async (actual: AgentRuntimeInput) => {
      await actual.onEvent?.({ type: "started", taskId: actual.taskId, runId: actual.runId,
        agentId: actual.agentId, at: new Date().toISOString() });
      await actual.onEvent?.({ type: "thread", taskId: actual.taskId, runId: actual.runId,
        threadId: "owned-sdk-thread", at: new Date().toISOString() });
      await actual.onEvent?.({ type: "failed", taskId: actual.taskId, runId: actual.runId,
        threadId: "owned-sdk-thread", at: new Date().toISOString() });
      return { runId: actual.runId, threadId: "owned-sdk-thread", status: "failed" as const, finalResponse: "" };
    });
    const resume = vi.fn(async (actual: AgentRuntimeInput) => ({ runId: actual.runId, threadId: actual.threadId,
      status: "completed" as const, finalResponse: JSON.stringify(result(actual.agentId)) }));
    registry.register({ id: "codex-test", execute, resume, cancel: vi.fn() });
    const agents = new AgentService(path.join(home, "agents"), path.join(home, "state.json"), { runtimeRegistry: registry });
    const sdkDefinition = { ...descriptor("expert-a"), runtime: { provider: "codex-test", mode: "read-only" as const } };
    agents.save({ agentManifest: 1, id: sdkDefinition.id, name: sdkDefinition.name,
      version: sdkDefinition.version, category: sdkDefinition.category, description: sdkDefinition.description,
      prompt: sdkDefinition.prompt!, match: sdkDefinition.match, parallelizable: sdkDefinition.parallelizable,
      handoff: sdkDefinition.handoff, runtime: sdkDefinition.runtime });
    let checkpoint: RuntimeCheckpoint | undefined;
    const hostInput: AgentExecutionInput = { ...input(), onRuntimeEvent: event => {
      checkpoint = mergeRuntimeCheckpoint(checkpoint, event);
    } };
    const create = () => createLegacyAgentPort({ execution: agents, descriptors: () => agents.list(), profile: () => profile });
    const port = create();
    const file = path.join(home, "runs.sqlite");
    const open = (adapters: ReturnType<typeof create>["adapters"]) => {
      const service = new AgentRunService({ file, adapters, authorize: () => ({ profile, capabilities: ["read"] }) });
      cleanup.push(() => service.close()); return service;
    };
    const first = open(port.adapters);
    await expect(port.wrap(first).analyze(hostInput, [sdkDefinition.id])).rejects.toThrow("未成功完成");
    const receipt = first.list(actor)[0]!;
    expect(checkpoint).toMatchObject({ runId: execute.mock.calls[0]![0].runId, threadId: "owned-sdk-thread",
      invocation: { taskId: hostInput.taskId, executionId: hostInput.runtimeExecutionId, agentId: sdkDefinition.id } });
    expect(checkpointMatches(checkpoint!, runtimeInvocationIdentity(hostInput, sdkDefinition, "codex-test"))).toBe(true);
    await first.close();
    // Restore the durable pre-terminal run to emulate process death after thread checkpoint persistence.
    const db = new DatabaseSync(file);
    const crash = { ...receipt, status: "running" };
    delete crash.error;
    db.prepare("UPDATE agent_run SET snapshot=? WHERE id=?").run(JSON.stringify(crash), receipt.agentRunId);
    db.close();
    const afterRestart = create();
    const reopened = open(afterRestart.adapters);
    const recoveredInput = { ...hostInput, runtimeRecoveries: [JSON.parse(JSON.stringify(checkpoint!)) as RuntimeCheckpoint] };
    const retained = JSON.stringify(recoveredInput.runtimeRecoveries);
    await expect(afterRestart.wrap(reopened).analyze(recoveredInput, [sdkDefinition.id]))
      .rejects.toThrow(/Host restarted|reconcile/i);
    expect(reopened.list(actor)).toHaveLength(1);
    expect(reopened.get(receipt.agentRunId, actor)).toMatchObject({ status: "interrupted",
      error: { code: "E_AGENT_HOST_RESTARTED" } });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(resume).not.toHaveBeenCalled();
    expect(JSON.stringify(recoveredInput.runtimeRecoveries)).toBe(retained);
    // The F01 identity matcher itself still admits the exact host-owned checkpoint.
    // Direct invocation is a test control, not an automatic production recovery path.
    await agents.analyze(recoveredInput, [sdkDefinition.id]);
    expect(resume).toHaveBeenCalledWith(expect.objectContaining({
      runId: checkpoint!.runId, threadId: "owned-sdk-thread", agentId: sdkDefinition.id,
    }), "owned-sdk-thread");
    expect(reopened.get(receipt.agentRunId, actor).status).toBe("interrupted");
  });

  it("refuses public JSON that guesses a live host binding but changes its business content", async () => {
    const f = fixture();
    await f.wrapped.analyze(input(), ["expert-a"]);
    const db = new DatabaseSync(f.file);
    const row = db.prepare("SELECT request FROM agent_run").get() as { request: string };
    db.close();
    const forged = JSON.parse(row.request);
    forged.commandId = "forged";
    forged.input.business.ticket.title = "unauthorized";
    const accepted = f.runs.start(forged, actor);
    expect((await f.runs.wait(accepted.agentRunId, actor)).status).toBe("failed");
    expect(f.analyze).toHaveBeenCalledTimes(1);
  });

  it("supports newly imported definitions and binds unchanged semantic versions to changed content", async () => {
    const f = fixture();
    await f.wrapped.analyze(input(), ["expert-a"]);
    const first = f.runs.list(actor)[0]!;
    f.definitions([{ ...descriptor("expert-a"), prompt: "changed behavior" }, descriptor("expert-c")]);
    await f.wrapped.analyze(input(), ["expert-a", "expert-c"]);
    expect(f.analyze.mock.calls.map(([, ids]) => ids)).toEqual([["expert-a"], ["expert-a"], ["expert-c"]]);
    const changed = f.runs.list(actor).find(run => run.definition.id === "expert-a" && run.agentRunId !== first.agentRunId)!;
    expect(changed.definition.version).not.toBe(first.definition.version);
    expect(f.runs.catalog()).toHaveLength(4);
  });

  it("rechecks disabled definitions before invoking the executor", async () => {
    const f = fixture();
    const queued = f.wrapped.analyze(input(), ["expert-a"]);
    f.definitions([]);
    await expect(queued).rejects.toThrow(/changed|failed/i);
    expect(f.analyze).not.toHaveBeenCalled();
  });

  it("binds public workflow effect receipts only through the live host adapter and preserves TaskEffects ownership across restart", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-business-receipts-"));
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const businessDb = openDatabase(path.join(home, "business.sqlite")); cleanup.push(() => businessDb.close());
    businessDb.prepare("INSERT INTO ticket(key,title,updated_at) VALUES(?,?,?)").run("MX-1", "ANR", "2026-10-30T00:00:00Z");
    const tasks = new TaskDao(businessDb);
    tasks.upsert({ id: input().taskId, ticket_key: "MX-1", phase: "COMMITTED", queue_state: "RUNNING", workspace: null,
      source_repos: "[]", branch: null, created_at: "now", updated_at: "now" });
    const send = vi.fn(async () => { throw new Error("write response lost after remote success"); });
    const effects = new TaskEffects(tasks, input().taskId, 2);
    const write = { kind: "commit", request: { patchSha256: "b".repeat(64), workspace: "/Users/private/repair" },
      checkpoint: { phase: "COMMITTED", nodeIndex: 10 }, execute: send };
    await expect(effects.run(write)).rejects.toThrow("response lost");
    const analyze = vi.fn(async (_actual: AgentExecutionInput, ids: string[]) => ids.map(result));
    const execution: AgentExecutionService = { analyze, route: async () => ({ primary: ["expert-a"], confidence: 1,
      reason: "fixture", source: "l1", evidenceRefs: ["summary"] }) };
    const create = () => createLegacyAgentPort({ execution, descriptors: () => [descriptor("expert-a")], profile: () => profile,
      businessEffectAttempt: () => 2 });
    const projection = vi.fn(({ agentRunId, businessRunId, attempt }: { agentRunId: string; businessRunId: string; attempt: number }) =>
      projectTaskEffectReceipts({ agentRunId, businessTaskId: businessRunId, effects: tasks.effects(businessRunId, attempt) }));
    const file = path.join(home, "agents.sqlite");
    const open = (port: ReturnType<typeof create>) => {
      const runs = new AgentRunService({ file, adapters: port.adapters, authorize: () => ({ profile, capabilities: ["read"] }), businessReceipts: projection });
      cleanup.push(() => runs.close()); return runs;
    };
    const port = create(); const runs = open(port);
    await port.wrap(runs).analyze(input(), ["expert-a"]);
    const id = runs.list(actor)[0]!.agentRunId;
    const unknown = runs.get(id, actor);
    expect(unknown).toMatchObject({ status: "completed", receipts: [{ owner: "workflow", businessRunId: input().taskId,
      status: "outcome_unknown", intent: { capability: "git.commit", scope: { effectAttempt: 2 } } }] });
    expect(projection).toHaveBeenCalledWith({ agentRunId: id, businessRunId: input().taskId, attempt: 2 });
    expect(JSON.stringify(unknown)).not.toContain("/Users/private");
    expect(unknown.receipts![0]!.intent).not.toHaveProperty("approvalRef");

    const beforeForeignRead = projection.mock.calls.length;
    expect(() => runs.get(id, { ...actor, id: "different-owner" })).toThrow();
    expect(projection.mock.calls).toHaveLength(beforeForeignRead);
    expect(() => runs.bindBusinessRun(id, { businessRunId: input().taskId, attempt: 2 }, { ...actor, id: "different-owner" })).toThrow();
    expect(() => runs.bindBusinessRun(id, { businessRunId: "unrelated-task", attempt: 2 }, actor)).toThrow();
    expect(() => runs.bindBusinessRun(id, { businessRunId: input().taskId, attempt: 3 }, actor)).toThrow();
    runs.bindBusinessRun(id, { businessRunId: input().taskId, attempt: 2 }, actor);

    const sql = new DatabaseSync(file);
    const storedRequest = JSON.parse((sql.prepare("SELECT request FROM agent_run WHERE id=?").get(id) as { request: string }).request);
    sql.close();
    const forged = runs.start({ ...storedRequest, commandId: "forged-correlation-only" }, actor);
    expect((await runs.wait(forged.agentRunId, actor)).status).toBe("failed");
    expect(runs.get(forged.agentRunId, actor).receipts ?? []).toEqual([]);
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);

    await runs.close();
    const afterRestart = create(); const reopened = open(afterRestart);
    expect(reopened.get(id, actor)).toMatchObject({ receipts: [{ status: "outcome_unknown", owner: "workflow" }] });
    await effects.run({ ...write, reconcile: async () => ({ hash: "c".repeat(40) }) });
    const reconciled = reopened.get(id, actor);
    expect(reconciled).toMatchObject({ receipts: [{ status: "completed", result: { hash: "c".repeat(40) } }] });
    expect(reconciled.receipts![0]!.id).toBe(unknown.receipts![0]!.id);
    expect(send).toHaveBeenCalledTimes(1);
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(tasks.effect(input().taskId, "commit", 2)!.status).toBe("completed");
  });
});
