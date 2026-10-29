import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntimeRegistry, type AgentRuntimeInput, type Analyzer, type AgentRuntimeProvider } from "@jira/agent-runtime";
import { AgentService, type AgentExecutionInput, type AgentExecutionService } from "../src/agent-service";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import { GateManager } from "@jira/task-core";
import { TaskRunner } from "../src/task-runner";

const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()));

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "runtime-checkpoint-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const db = openDatabase(join(root, "task.sqlite"));
  cleanup.push(() => db.close());
  const tasks = new TaskDao(db);
  const tickets = new TicketDao(db);
  tickets.upsert({ key: "MX-1", title: "review", type: "Bug", status: "Open", priority: null,
    assignee: null, reporter: null, project: "MX", components: "[]", labels: "[]", fix_versions: "[]",
    affects_versions: "[]", description_md: "", environment: null, url: "",
    created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  const deps = {
    tasks, tickets, audit: new AuditWriter(db), gate: new GateManager(),
    downloadRoot: join(root, "downloads"), onEvent: () => {}, upsertTicket: () => {},
    agentExecution: undefined as AgentExecutionService | undefined,
  };
  const runner = new TaskRunner(deps, {
    id: "task", ticketKey: "MX-1", phase: "SOURCE_LOCATING", status: "RUNNING",
    nodeIndex: 5, updatedAt: new Date().toISOString(),
  });
  const input = () => (runner as unknown as { agentInput(): AgentExecutionInput }).agentInput();
  const runtimeRegistry = new AgentRuntimeRegistry();
  const final = (input: AgentRuntimeInput, handoff = false) => JSON.stringify({
    agentId: input.agentId, hypotheses: [], suspects: [], confidence: 0.8,
    evidenceRefs: ["summary"], ...(handoff ? { handoffRequest: {
      toAgentId: "expert-b", reason: "specialist", payload: { ref: "summary" },
    } } : {}),
  });
  let fail = true;
  let handoff = false;
  const execute = vi.fn(async (input: AgentRuntimeInput) => {
    await input.onEvent?.({ type: "started", taskId: input.taskId, runId: input.runId,
      agentId: input.agentId, at: new Date().toISOString() });
    await input.onEvent?.({ type: "thread", taskId: input.taskId, runId: input.runId,
      threadId: `thread-${input.agentId}`, at: new Date().toISOString() });
    await input.onEvent?.({ type: fail ? "failed" : "completed", taskId: input.taskId,
      runId: input.runId, threadId: `thread-${input.agentId}`, at: new Date().toISOString() });
    return { status: fail ? "failed" as const : "completed" as const,
      runId: input.runId, threadId: `thread-${input.agentId}`, finalResponse: final(input, handoff && input.agentId === "expert-a") };
  });
  const resume = vi.fn(async (input: AgentRuntimeInput) => ({ status: "completed" as const,
    runId: input.runId, threadId: input.threadId, finalResponse: final(input) }));
  const provider: AgentRuntimeProvider = { id: "codex-test", execute, resume, cancel: vi.fn() };
  runtimeRegistry.register(provider);
  const agents = new AgentService(join(root, "agents"), join(root, "agents.json"), { runtimeRegistry });
  deps.agentExecution = agents;
  for (const id of ["expert-a", "expert-b"]) agents.save({
    agentManifest: 1, id, name: id, version: "1.0.0", category: ["anr"], description: id,
    prompt: "review", runtime: { provider: "codex-test", mode: "read-only" },
    handoff: { accepts: id === "expert-b" ? ["expert-a"] : [], emits: id === "expert-a" ? ["expert-b"] : [] },
  });
  const restart = () => new TaskRunner(deps, { ...runner.state }, {
    restored: true, output: JSON.parse(tasks.get("task")!.output_json!),
  });
  return { root, runner, tasks, input, agents, execute, resume, restart, provider, runtimeRegistry,
    succeed() { fail = false; }, handoff() { handoff = true; } };
}

describe("Agent Runtime checkpoint identity", () => {
  it("new run events never inherit another run's thread or terminal status", async () => {
    const f = fixture();
    f.runner.output.agentRuntime = { runId: "old-run", threadId: "old-thread", status: "failed" };
    await f.input().onRuntimeEvent?.({ type: "started", taskId: "task", runId: "new-run",
      agentId: "expert-a", at: new Date().toISOString() });
    expect(f.runner.output.agentRuntime).toMatchObject({ runId: "new-run", status: "running" });
    expect(f.runner.output.agentRuntime).not.toHaveProperty("threadId");
    expect(f.input().runtimeRecovery).toBeUndefined();
  });

  it("resumes only the same expert and invocation; other selected experts start fresh", async () => {
    const f = fixture();
    const first = { ...f.input(), runtimeExecutionId: "execution-1" };
    await expect(f.agents.analyze(first, ["expert-a"])).rejects.toThrow("未成功完成");
    f.succeed();
    await f.agents.analyze({ ...f.input(), runtimeExecutionId: "execution-1" }, ["expert-a", "expert-b"]);
    expect(f.resume).toHaveBeenCalledTimes(1);
    expect(f.resume).toHaveBeenCalledWith(expect.objectContaining({ agentId: "expert-a", threadId: "thread-expert-a" }), "thread-expert-a");
    expect(f.execute.mock.calls.map(([input]) => input.agentId)).toEqual(["expert-a", "expert-b"]);
  });

  it.each(["task", "generation", "input", "definition", "profile", "provider"])("rejects %s drift", async (kind) => {
    const f = fixture();
    await expect(f.agents.analyze({ ...f.input(), runtimeExecutionId: "execution-1" }, ["expert-a"])).rejects.toThrow();
    f.succeed();
    const input = { ...f.input(), runtimeExecutionId: "execution-1" };
    if (kind === "task") input.taskId = "other-task";
    if (kind === "generation") input.runtimeExecutionId = "execution-2";
    if (kind === "input") input.evidence = { summary: "changed" };
    if (kind === "definition") f.agents.save({
      ...f.agents.list().find(a => a.id === "expert-a")!.manifest, version: "2.0.0",
    });
    if (kind === "profile") input.providerProfileSnapshot = { snapshotId: "changed-profile" } as never;
    if (kind === "provider") {
      f.runtimeRegistry.register({ id: "codex-other", execute: f.execute, resume: f.resume, cancel: vi.fn() });
      f.agents.save({ ...f.agents.list().find(a => a.id === "expert-a")!.manifest,
        runtime: { provider: "codex-other", mode: "read-only" } });
    }
    // This test deliberately uses a non-persisting event observer for another task.
    if (kind === "task") input.onRuntimeEvent = () => {};
    await f.agents.analyze(input, ["expert-a"]);
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.execute).toHaveBeenCalledTimes(2);
  });

  it("handoff does not reuse the source expert checkpoint", async () => {
    const f = fixture();
    await expect(f.agents.analyze({ ...f.input(), runtimeExecutionId: "execution-1" }, ["expert-b"])).rejects.toThrow();
    f.succeed(); f.handoff();
    await f.agents.analyze({ ...f.input(), runtimeExecutionId: "execution-1" }, ["expert-a"]);
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.execute.mock.calls.map(([input]) => input.agentId)).toEqual(["expert-b", "expert-a", "expert-b"]);
  });

  it("legacy unbound checkpoint material is not resumable", async () => {
    const f = fixture(); f.succeed();
    await f.agents.analyze({ ...f.input(), runtimeRecovery: { runId: "foreign", threadId: "foreign", resumable: true } }, ["expert-a"]);
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.execute).toHaveBeenCalledWith(expect.not.objectContaining({ threadId: "foreign" }));
  });

  it("restores host-bound checkpoints from SQLite after a crash", async () => {
    const f = fixture();
    await expect(f.agents.analyze({ ...f.input(), runtimeExecutionId: "durable-execution" }, ["expert-a"])).rejects.toThrow();
    const restarted = f.restart();
    const input = (restarted as unknown as { agentInput(): AgentExecutionInput }).agentInput();
    f.succeed();
    await f.agents.analyze({ ...input, runtimeExecutionId: "durable-execution" }, ["expert-a"]);
    expect(f.resume).toHaveBeenCalledWith(expect.objectContaining({ agentId: "expert-a", threadId: "thread-expert-a" }), "thread-expert-a");
  });

  it("retains separate unfinished A/B checkpoints even when B was the last runtime projection", async () => {
    const f = fixture();
    for (const id of ["expert-a", "expert-b"]) await expect(f.agents.analyze({
      ...f.input(), runtimeExecutionId: "execution",
    }, [id])).rejects.toThrow();
    expect(Object.keys(f.runner.output.agentRuntimeCheckpoints as object)).toHaveLength(2);
    f.succeed();
    await f.agents.analyze({ ...f.input(), runtimeExecutionId: "execution" }, ["expert-a", "expert-b"]);
    expect(f.resume.mock.calls.map(([input]) => [input.agentId, input.threadId]))
      .toEqual([["expert-a", "thread-expert-a"], ["expert-b", "thread-expert-b"]]);
  });

  it("rejects cross-task runtime events before persisting them", async () => {
    const f = fixture();
    await expect(f.input().onRuntimeEvent?.({ type: "thread", taskId: "another-task", runId: "foreign",
      threadId: "foreign", at: new Date().toISOString() })).rejects.toThrow("身份不匹配");
    expect(f.runner.output.agentRuntime).toBeUndefined();
  });

  it("creates a new invocation if the backend cannot resume", async () => {
    const f = fixture();
    await expect(f.agents.analyze({ ...f.input(), runtimeExecutionId: "execution" }, ["expert-a"])).rejects.toThrow();
    const prior = f.execute.mock.calls[0]![0].runId;
    delete f.provider.resume;
    f.succeed();
    await f.agents.analyze({ ...f.input(), runtimeExecutionId: "execution" }, ["expert-a"]);
    expect(f.execute.mock.calls[1]![0]).not.toHaveProperty("threadId");
    expect(f.execute.mock.calls[1]![0].runId).not.toBe(prior);
  });

  it.each(["run", "task", "agent", "result"])("rejects backend %s identity drift", async kind => {
    const f = fixture();
    f.execute.mockImplementationOnce(async input => {
      await input.onEvent?.({ type: "started", taskId: kind === "task" ? "foreign" : input.taskId,
        runId: kind === "run" ? "foreign" : input.runId,
        agentId: kind === "agent" ? "foreign" : input.agentId, at: new Date().toISOString() });
      return { status: "completed", runId: "foreign", threadId: "foreign-thread", finalResponse: "{}" };
    });
    await expect(f.agents.analyze({ ...f.input(), runtimeExecutionId: "execution" }, ["expert-a"]))
      .rejects.toThrow("身份不匹配");
    expect(f.runner.output.agentRuntime).not.toHaveProperty("threadId");
    expect((f.runner.output.agentRuntime as { runId: string }).runId).not.toBe("foreign");
  });

  it("TaskRunner persists the invocation generation for recovery and rotates it after a completed analysis", async () => {
    const f = fixture();
    type RuntimeInternals = { agentInput(): AgentExecutionInput;
      analyzeAgents(input: AgentExecutionInput, agentIds: string[]): Promise<unknown> };
    const first = f.runner as unknown as RuntimeInternals;
    await expect(first.analyzeAgents(first.agentInput(), ["expert-a"])).rejects.toThrow();
    const execution = (f.runner.output.agentAnalysis as { executionId: string }).executionId;
    const restarted = f.restart();
    const restored = restarted as unknown as RuntimeInternals;
    f.succeed();
    await restored.analyzeAgents(restored.agentInput(), ["expert-a"]);
    expect(f.resume).toHaveBeenCalledTimes(1);
    expect(restarted.output.agentAnalysis).toMatchObject({ executionId: execution, status: "completed" });
    await restored.analyzeAgents(restored.agentInput(), ["expert-a"]);
    expect((restarted.output.agentAnalysis as { executionId: string }).executionId).not.toBe(execution);
    expect(f.resume).toHaveBeenCalledTimes(1);
  });

  it("a new invocation interrupted before producing a thread cannot adopt an older one", async () => {
    const f = fixture();
    await expect(f.agents.analyze({ ...f.input(), runtimeExecutionId: "old-execution" }, ["expert-a"])).rejects.toThrow();
    f.execute.mockImplementationOnce(async (input) => {
      await input.onEvent?.({ type: "started", taskId: input.taskId, runId: input.runId,
        agentId: input.agentId, at: new Date().toISOString() });
      throw new Error("host exited before thread");
    });
    await expect(f.agents.analyze({ ...f.input(), runtimeExecutionId: "new-execution" }, ["expert-a"])).rejects.toThrow("host exited");
    expect(f.runner.output.agentRuntime).not.toHaveProperty("threadId");
    const restarted = f.restart();
    f.succeed();
    await f.agents.analyze({ ...(restarted as unknown as { agentInput(): AgentExecutionInput }).agentInput(),
      runtimeExecutionId: "new-execution" }, ["expert-a"]);
    expect(f.resume).not.toHaveBeenCalled();
    expect(f.execute).toHaveBeenCalledTimes(3);
  });

  it("keeps the exact cancelled invocation resumable without making completed siblings resumable", async () => {
    const f = fixture();
    await expect(f.agents.analyze({ ...f.input(), runtimeExecutionId: "execution" }, ["expert-a"])).rejects.toThrow();
    const checkpoint = f.runner.output.agentRuntime as { runId: string; invocation: never };
    await f.input().onRuntimeEvent?.({ type: "cancelled", taskId: "task", runId: checkpoint.runId,
      invocation: checkpoint.invocation, threadId: "thread-expert-a", at: new Date().toISOString() });
    f.succeed();
    await f.agents.analyze({ ...f.input(), runtimeExecutionId: "execution" }, ["expert-a"]);
    expect(f.resume).toHaveBeenCalledTimes(1);
  });

  it("executes the same expert separately for distinct handoff payloads", async () => {
    const root = mkdtempSync(join(tmpdir(), "runtime-handoff-cache-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const calls: Array<{ id: string; notes: string[] }> = [];
    const analyze: Analyzer["analyze"] = async (agent, context) => {
      const id = agent.descriptor.id;
      calls.push({ id, notes: context.history?.map(item => item.note) ?? [] });
      return { agentId: id, hypotheses: [], suspects: [], confidence: 0.8, evidenceRefs: ["summary"],
        ...(id !== "specialist" ? { handoffRequest: { toAgentId: "specialist", reason: "delegate",
          payload: { source: id } } } : {}) };
    };
    const agents = new AgentService(join(root, "agents"), join(root, "state.json"), { analyzer: { analyze } });
    for (const id of ["source-a", "source-b", "specialist"]) agents.save({ agentManifest: 1,
      id, name: id, version: "1", category: ["anr"], description: id, prompt: "review",
      handoff: { accepts: id === "specialist" ? ["source-a", "source-b"] : [],
        emits: id === "specialist" ? [] : ["specialist"] } });
    await agents.analyze({ taskId: "task", ticket: { key: "MX-1", title: "review" },
      evidence: { summary: "observed" }, runtimeExecutionId: "execution" }, ["source-a", "source-b"]);
    const delegated = calls.filter(call => call.id === "specialist");
    expect(delegated).toHaveLength(2);
    expect(delegated[0]!.notes.join()).toContain("source-a");
    expect(delegated[1]!.notes.join()).toContain("source-b");
  });
});
