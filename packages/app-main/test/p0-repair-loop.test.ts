import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import type { JiraRestClient, JiraTicket } from "@jira/jira-client";
import { GateManager, JiraWorkflowService } from "@jira/task-core";
import { TaskRegistry } from "../src/task-runner";
import type { TaskRuntimeDeps } from "../src/task-runner";
import type { AgentExecutionService } from "../src/agent-service";
import type { PreparedRepairWorkspace, RepairCommit, RepairDiff, RepairWorkspace, ValidationRunner } from "../src/repair-runtime";

function ticket(key: string): JiraTicket {
  return {
    key, title: "启动崩溃", type: "Bug", status: "Open", priority: "P1", assignee: null, reporter: null,
    project: "MX", components: [], labels: [], fixVersions: [], affectsVersions: [], descriptionMd: "复现崩溃", environment: "Android",
    url: "", createdAt: "2026-09-10T00:00:00.000Z", updatedAt: "2026-09-10T00:00:00.000Z",
  };
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(test: () => boolean, timeout = 5000): Promise<void> {
  const started = Date.now();
  while (!test()) {
    if (Date.now() - started > timeout) throw new Error("等待超时");
    await wait(10);
  }
}

function validResult(repoId: string) {
  return {
    agentId: "crash-agent", hypotheses: [{ id: "H1", statement: "启动异常路径未处理", confidence: 0.9, evidenceRefs: ["summary"], excluded: false }],
    suspects: [{ repoId, file: "src/Main.kt", line: 1, symbol: "Main.start", hitBy: "symbol" as const, score: 0.9, evidence: "Main.start" }],
    planDraft: {
      strategy: "补充异常处理", summary: "在启动入口处理异常", rootCause: "启动异常路径未处理", files: ["src/Main.kt"], risk: "影响启动错误展示", testPlan: "执行启动回归测试",
      patch: "diff --git a/src/Main.kt b/src/Main.kt\nindex 1111111..2222222 100644\n--- a/src/Main.kt\n+++ b/src/Main.kt\n@@ -42,1 +42,1 @@\n-old()\n+new()\n",
    }, confidence: 0.9, evidenceRefs: ["summary"],
  };
}

function setup(options: { validationPassed?: boolean; patchFails?: boolean; lostResponse?: "commit" | "push" | "transition"; holdCommit?: Promise<void>; failReanalysis?: boolean; revisedPatch?: boolean } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-p0-"));
  const db = openDatabase(path.join(root, "db.sqlite"));
  const tickets = new TicketDao(db); const tasks = new TaskDao(db); const audit = new AuditWriter(db); const gate = new GateManager();
  const sourcePath = path.join(root, "repo"); fs.mkdirSync(path.join(sourcePath, "src"), { recursive: true }); fs.writeFileSync(path.join(sourcePath, "src", "Main.kt"), "fun main() {}\n");
  const events: Array<{ topic: string; payload: unknown }> = [];
  const calls = { route: 0, analyze: 0, prepare: 0, apply: 0, diff: 0, commit: 0, push: 0, validate: 0, transition: 0 };
  const workspace: PreparedRepairWorkspace = { repositoryId: "repo", sourcePath, workspace: path.join(root, "isolated"), branch: "fix/MX-P0", baseHead: "a".repeat(40), remote: "origin", remoteUrl: "file:///test-origin.git" };
  let diff: RepairDiff = { patch: "real diff", stat: " src/Main.kt | 1 +", files: ["src/Main.kt"], nameStatus: "M\tsrc/Main.kt", sha256: "b".repeat(64) };
  let committed: RepairCommit | null = null;
  let pushed: Awaited<ReturnType<RepairWorkspace["push"]>> | null = null;
  const repair: RepairWorkspace = {
    async prepare() { calls.prepare++; return workspace; },
    async applyPatch(input) { calls.apply++; if (options.patchFails) throw new Error("patch rejected"); if (options.revisedPatch && calls.apply > 1) diff = { ...diff, patch: input.patch, sha256: "d".repeat(64) }; return diff; },
    async diff() { calls.diff++; return diff; },
    async commit(input) { calls.commit++; await options.holdCommit; committed = { hash: "c".repeat(40), shortHash: "c".repeat(8), subject: input.message.split("\n")[0]!, message: input.message, branch: workspace.branch }; if (options.lostResponse === "commit") throw new Error("commit response lost"); return committed; },
    async reconcileCommit() { return committed; },
    async push(input) { calls.push++; pushed = { remote: input.remote, branch: input.branch, commitHash: input.commitHash, pushedAt: new Date().toISOString() }; if (options.lostResponse === "push") throw new Error("push response lost"); return pushed; },
    async reconcilePush() { return pushed; },
  };
  const validation: ValidationRunner = {
    async run(input) { calls.validate++; return { passed: options.validationPassed !== false, commands: [{ command: "test", args: ["--offline"], cwd: input.cwd, exitCode: options.validationPassed === false ? 1 : 0, durationMs: 1, stdout: "", stderr: options.validationPassed === false ? "failed" : "", logFile: path.join(root, "validation.log"), passed: options.validationPassed !== false }] }; },
  };
  const agent: AgentExecutionService = {
    async route(input) { calls.route++; expect(input.ticket.key).toBe("MX-P0"); return { primary: ["crash-agent"], confidence: 0.9, reason: "日志命中", source: "l1", evidenceRefs: ["summary"] }; },
    async analyze(input) {
      calls.analyze++; expect(input.ticket.key).toBe("MX-P0"); expect(input.sourceRepository?.id).toBe("repo");
      if (options.failReanalysis && calls.analyze > 1) throw new Error("reanalysis unavailable");
      const result = validResult("repo");
      if (options.revisedPatch && calls.analyze > 1) result.planDraft.patch = result.planDraft.patch.replace("+new()", "+revised()");
      return [result];
    },
  };
  const jira = {
    getIssue: async () => ticket("MX-P0"),
    listAttachments: async () => [],
    getTransitions: async () => [{ id: "21", name: "Resolve", requiredFields: [] }],
    transition: async () => {
      calls.transition++;
      if (options.lostResponse === "transition") throw new Error("transition response lost");
      return { status: "Resolved", previousStatus: "Open" };
    },
  } as unknown as JiraRestClient;
  const workflow = new JiraWorkflowService({ jira, gate });
  const deps: TaskRuntimeDeps = { tickets, tasks, audit, gate, jira, workflow, downloadRoot: path.join(root, "downloads"), sourceRepositories: () => [{ id: "repo", path: sourcePath }], agentExecution: agent, repairWorkspace: repair, validationRunner: validation, validationCommands: () => [{ command: "test", args: ["--offline"] }], validationLogRoot: path.join(root, "validation"), onEvent: (topic, payload) => events.push({ topic, payload }), upsertTicket: (value) => tickets.upsert({ ...value, components: "[]", labels: "[]", fix_versions: "[]", affects_versions: "[]", description_md: value.descriptionMd, created_at: value.createdAt, updated_at: value.updatedAt }) };
  const registry = new TaskRegistry(deps);
  return { root, db, registry, calls, events, gate, deps, tasks };
}

async function approve(runner: Awaited<ReturnType<ReturnType<typeof setup>["registry"]["create"]>>, gate: string, payload?: unknown) {
  if (gate === "SOURCE_LOCATE_CONFIRM") {
    await until(() => runner.pending?.gate === "ROUTE_CONFIRM" || runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    if (runner.pending?.gate === "ROUTE_CONFIRM") await runner.decide(runner.pending.approvalId, "approve");
  }
  await until(() => runner.pending?.gate === gate);
  await runner.decide(runner.pending!.approvalId, "approve", payload);
}

async function runToG4(fixture: ReturnType<typeof setup>) {
  const runner = await fixture.registry.create("MX-P0");
  await approve(runner, "LOG_DOWNLOAD_DECISION", { mode: "skip" });
  await approve(runner, "SOURCE_LOCATE_CONFIRM");
  await approve(runner, "G1");
  expect(fixture.calls.commit).toBe(0);
  await approve(runner, "G2");
  await until(() => runner.pending?.gate === "G3");
  expect(fixture.calls.commit).toBe(1);
  expect(fixture.calls.push).toBe(0);
  await runner.decide(runner.pending!.approvalId, "approve");
  await until(() => runner.pending?.gate === "VERIFY");
  expect(fixture.calls.push).toBe(1);
  expect(fixture.calls.validate).toBe(1);
  await runner.decide(runner.pending!.approvalId, "approve");
  await until(() => runner.pending?.gate === "G4");
  return runner;
}

describe("P0 真实自动修复主链", () => {
  it("从工单/日志经 Agent、隔离 patch、真实 commit/push、验证到 G4", async () => {
    const fixture = setup();
    const runner = await runToG4(fixture);
    expect(runner.output.patch).toMatchObject({ patch: "real diff", files: ["src/Main.kt"] });
    expect(runner.output.commit).toMatchObject({ hash: "c".repeat(40) });
    expect(runner.output.push).toMatchObject({ commitHash: "c".repeat(40) });
    expect((runner.pending!.payload as { gate?: unknown }).gate).toBe("G4");
    const approvalId = runner.pending!.approvalId;
    await runner.decide(approvalId, "approve", { transitionId: "21", comment: "fixed" });
    await until(() => runner.state.phase === "DONE");
    expect(fixture.calls.transition).toBe(1);
    const approvedGates = runner.output.approvedGates as Record<string, { approvalId: string }>;
    for (const kind of ["G1", "G2", "G3", "G4"] as const) {
      expect(fixture.gate.get(approvedGates[kind]!.approvalId)?.status).toBe("consumed");
    }
    // G4 凭证已在 Jira 写操作前消费；旧审批不能再次驱动 transition。
    await expect(runner.decide(approvalId, "approve", { transitionId: "21", comment: "fixed" })).rejects.toThrow();
    expect(fixture.calls.transition).toBe(1);
    fixture.db.close();
  });

  it("patch 失败时停在 FAILED，不请求 G2/commit", async () => {
    const fixture = setup({ patchFails: true });
    const runner = await fixture.registry.create("MX-P0");
    await approve(runner, "LOG_DOWNLOAD_DECISION", { mode: "skip" });
    await approve(runner, "SOURCE_LOCATE_CONFIRM");
    await approve(runner, "G1");
    await until(() => runner.state.phase === "FAILED");
    expect(runner.pending).toBeNull();
    expect(fixture.calls.commit).toBe(0);
    expect(fixture.events.some((event) => event.payload?.gate === "G2")).toBe(false);
    fixture.db.close();
  });

  it("自动验证失败时停在 FAILED，不请求 G4", async () => {
    const fixture = setup({ validationPassed: false });
    const runner = await fixture.registry.create("MX-P0");
    await approve(runner, "LOG_DOWNLOAD_DECISION", { mode: "skip" });
    await approve(runner, "SOURCE_LOCATE_CONFIRM");
    await approve(runner, "G1");
    await approve(runner, "G2");
    await approve(runner, "G3");
    await until(() => runner.state.phase === "FAILED");
    expect(runner.pending).toBeNull();
    expect(fixture.calls.transition).toBe(0);
    fixture.db.close();
  });
});


describe("P0-05 side-effect concurrency and recovery", () => {
  async function throughG2(env: ReturnType<typeof setup>) {
    const runner = await env.registry.create("MX-P0");
    await approve(runner, "LOG_DOWNLOAD_DECISION", { mode: "skip" });
    await approve(runner, "SOURCE_LOCATE_CONFIRM");
    await approve(runner, "G1");
    await approve(runner, "G2");
    return runner;
  }

  it("pause/resume while commit is unresolved never enters a second commit or releases the slot", async () => {
    let release!: () => void;
    const env = setup({ holdCommit: new Promise<void>(resolve => { release = resolve; }) });
    try {
      const runner = await throughG2(env); await until(() => env.calls.commit === 1);
      runner.pause(); expect(runner.isRunning).toBe(true); expect(runner.state.status).toBe("RUNNING");
      await Promise.all([runner.resume(), runner.resume()]);
      expect(() => runner.retry()).toThrow(); expect(env.calls.commit).toBe(1);
      release(); await until(() => runner.pending?.gate === "G3" && !runner.isRunning);
      expect(env.calls.commit).toBe(1);
    } finally { release(); await wait(20); env.db.close(); fs.rmSync(env.root, { recursive: true, force: true }); }
  });

  it.each(["commit", "push"] as const)("%s response lost: restored runner recovers result without resending", async (lostResponse) => {
    const env = setup({ lostResponse });
    try {
      const original = await throughG2(env);
      if (lostResponse === "push") await approve(original, "G3");
      await until(() => original.state.phase === "FAILED" && !original.isRunning);
      const restored = new TaskRegistry(env.deps); restored.restorePersisted();
      const runner = restored.get(original.state.id)!; expect(runner).toBeDefined(); runner.retry();
      await until(() => runner.pending?.gate === (lostResponse === "commit" ? "G3" : "VERIFY") && !runner.isRunning);
      expect(env.calls.commit).toBe(1); expect(env.calls.push).toBe(lostResponse === "push" ? 1 : 0);
      expect(env.tasks.effect(runner.state.id, lostResponse)?.status).toBe("completed");
    } finally { env.db.close(); fs.rmSync(env.root, { recursive: true, force: true }); }
  });

  it("VERIFY rejection persists a new attempt; reanalysis failure retry never jumps to an older push", async () => {
    const env = setup({ failReanalysis: true });
    try {
      const original = await throughG2(env); await approve(original, "G3");
      await until(() => original.pending?.gate === "VERIFY");
      await original.decide(original.pending!.approvalId, "reject", undefined, "new analysis required");
      await approve(original, "ROUTE_CONFIRM");
      await until(() => original.state.phase === "FAILED" && !original.isRunning);
      expect(original.output.effectAttempt).toBe(1);
      const restored = new TaskRegistry(env.deps); restored.restorePersisted(); const runner = restored.get(original.state.id)!;
      runner.retry(); await approve(runner, "ROUTE_CONFIRM"); await until(() => runner.state.phase === "FAILED" && !runner.isRunning);
      expect(runner.state.lastError).toBe("reanalysis unavailable"); expect(runner.output.effectAttempt).toBe(1);
      expect(env.calls.push).toBe(1); expect(env.calls.commit).toBe(1);
      expect(env.tasks.effects(runner.state.id, 1)).toHaveLength(0);
      expect(env.tasks.effects(runner.state.id, 0)).toHaveLength(3);
    } finally { env.db.close(); fs.rmSync(env.root, { recursive: true, force: true }); }
  });

  it("explicit VERIFY rejection permits a distinct approved patch/commit, once per persisted attempt", async () => {
    const env = setup({ revisedPatch: true });
    try {
      const runner = await throughG2(env); await approve(runner, "G3");
      await until(() => runner.pending?.gate === "VERIFY");
      await runner.decide(runner.pending!.approvalId, "reject", undefined, "revise patch");
      await approve(runner, "SOURCE_LOCATE_CONFIRM"); await approve(runner, "G1"); await approve(runner, "G2");
      await until(() => runner.pending?.gate === "G3" && !runner.isRunning);
      expect(runner.output.effectAttempt).toBe(1); expect(env.calls.commit).toBe(2); expect(env.calls.apply).toBe(2);
      const first = env.tasks.effect(runner.state.id, "commit", 0)!;
      const second = env.tasks.effect(runner.state.id, "commit", 1)!;
      expect(first.operation_key).not.toBe(second.operation_key);
      expect(first.status).toBe("completed"); expect(second.status).toBe("completed");
      expect(first.request_json).not.toBe(second.request_json);
    } finally { env.db.close(); fs.rmSync(env.root, { recursive: true, force: true }); }
  });

  it("failed patch preparation/application has no blind or restart replay", async () => {
    const env = setup({ patchFails: true });
    try {
      const original = await env.registry.create("MX-P0");
      await approve(original, "LOG_DOWNLOAD_DECISION", { mode: "skip" });
      await approve(original, "SOURCE_LOCATE_CONFIRM"); await approve(original, "G1");
      await until(() => original.state.phase === "FAILED" && !original.isRunning);
      const restored = new TaskRegistry(env.deps); restored.restorePersisted(); const runner = restored.get(original.state.id)!;
      runner.retry(); await until(() => runner.state.phase === "FAILED" && !runner.isRunning);
      expect(runner.state.lastError).toMatch(/结果未知/); expect(env.calls.prepare).toBe(1); expect(env.calls.apply).toBe(1);
    } finally { env.db.close(); fs.rmSync(env.root, { recursive: true, force: true }); }
  });

  it("legacy checkpoint without effect protocol marker cannot authorize another write", async () => {
    const env = setup({ lostResponse: "commit" });
    try {
      const original = await throughG2(env);
      await until(() => original.state.phase === "FAILED" && !original.isRunning);
      const row = env.tasks.get(original.state.id)!;
      const output = JSON.parse(row.output_json!); delete output.effectProtocolVersion;
      env.tasks.upsert({ ...row, output_json: JSON.stringify(output) });
      const restored = new TaskRegistry(env.deps); restored.restorePersisted(); const runner = restored.get(original.state.id)!;
      runner.retry(); await until(() => runner.state.phase === "FAILED" && !runner.isRunning);
      expect(runner.state.lastError).toMatch(/旧任务/); expect(env.calls.commit).toBe(1);
    } finally { env.db.close(); fs.rmSync(env.root, { recursive: true, force: true }); }
  });

  it("Jira response lost: restored retry fails closed instead of issuing a second transition", async () => {
    const env = setup({ lostResponse: "transition" });
    try {
      const original = await throughG2(env); await approve(original, "G3"); await approve(original, "VERIFY");
      await approve(original, "G4", { transitionId: "21", resolution: "Fixed" });
      await until(() => original.state.phase === "FAILED" && !original.isRunning);
      const restored = new TaskRegistry(env.deps); restored.restorePersisted(); const runner = restored.get(original.state.id)!;
      runner.retry(); await until(() => runner.state.phase === "FAILED" && !runner.isRunning);
      expect(runner.state.lastError).toMatch(/结果未知/); expect(env.calls.transition).toBe(1);
      expect(env.calls.commit).toBe(1); expect(env.calls.push).toBe(1);
      expect(() => runner.pause()).toThrow(); await expect(runner.resume()).rejects.toThrow();
    } finally { env.db.close(); fs.rmSync(env.root, { recursive: true, force: true }); }
  });
});
