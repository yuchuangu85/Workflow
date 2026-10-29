import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import type { AutomaticTaskExecution, TaskAutomationView } from "@jira/shared-ipc";
import type { JiraRestClient, JiraTicket } from "@jira/jira-client";
import { GateManager, JiraWorkflowService } from "@jira/task-core";
import { createTaskHandlers } from "../src/handlers";
import { ExecValidationRunner, GitRepairWorkspace, type ValidationRunner } from "../src/repair-runtime";
import { TaskRegistry, type TaskRuntimeDeps } from "../src/task-runner";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); });

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function until(test: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!test()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for automation checkpoint");
    await new Promise((done) => setTimeout(done, 10));
  }
}

function fixture(options: { confidence?: number; validationRunner?: ValidationRunner } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "automation-flow-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src/main.ts"), "export const value = 1;\n");
  git(repo, ["init", "--initial-branch=main", "--template="]);
  git(repo, ["config", "user.email", "test@example.com"]);
  git(repo, ["config", "user.name", "Test"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  git(repo, ["config", "core.hooksPath", path.join(root, "no-hooks")]);
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "base"]);
  const remote = path.join(root, "remote.git");
  git(root, ["init", "--bare", "--template=", remote]);
  git(repo, ["remote", "add", "origin", remote]);
  const db = openDatabase(path.join(root, "storage.db"));
  cleanup.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const tasks = new TaskDao(db);
  const tickets = new TicketDao(db);
  const audit = new AuditWriter(db);
  const gate = new GateManager();
  const ticket: JiraTicket = {
    key: "AUTO-1", title: "Fix value", status: "Open", type: "Bug", priority: null,
    assignee: null, reporter: null, project: "AUTO", components: [], labels: [],
    fixVersions: [], affectsVersions: [], descriptionMd: "Value should be two", environment: null,
    url: "", createdAt: "2026-10-28T00:00:00Z", updatedAt: "2026-10-28T00:00:00Z",
  };
  const transition = vi.fn(async () => ({ previousStatus: "Open", status: "Resolved", applied: true }));
  const jira = {
    getIssue: vi.fn(async () => ticket),
    listAttachments: vi.fn(async () => []),
    getTransitions: vi.fn(async () => [{ id: "21", name: "Resolve", requiredFields: [] }]),
    transition,
  } as unknown as JiraRestClient;
  const repair = new GitRepairWorkspace(path.join(root, "workspaces"));
  const commits = vi.spyOn(repair, "commit");
  const pushes = vi.spyOn(repair, "push");
  const commands = [{ command: process.execPath, args: ["-e", "process.exit(0)"] }];
  const deps: TaskRuntimeDeps = {
    tasks, tickets, audit, gate, jira,
    workflow: new JiraWorkflowService({ jira, gate }),
    downloadRoot: path.join(root, "logs"),
    repositoryLockRoot: path.join(root, "locks"),
    sourceRepositories: () => [{ id: "repo", path: repo }],
    repairWorkspace: repair,
    validationCommands: () => commands,
    validationRunner: options.validationRunner ?? new ExecValidationRunner(),
    onEvent: () => {},
    upsertTicket: (item) => tickets.upsert({
      ...item, components: "[]", labels: "[]", fix_versions: "[]", affects_versions: "[]",
      description_md: item.descriptionMd, created_at: item.createdAt, updated_at: item.updatedAt,
    }),
    agentExecution: {
      route: async () => ({ primary: ["test-agent"], confidence: options.confidence ?? 0.95, reason: "fixture", source: "l1", evidenceRefs: ["ticket:description"] }),
      analyze: async () => [{
        agentId: "test-agent", confidence: 0.95, evidenceRefs: ["ticket:description"],
        hypotheses: [{ id: "H1", statement: "Wrong value", confidence: 0.95, evidenceRefs: ["ticket:description"], excluded: false }],
        suspects: [{ repoId: "repo", file: "src/main.ts", line: 1, hitBy: "symbol", score: 0.95, evidence: "value" }],
        planDraft: {
          strategy: "Replace value", summary: "Use value two", rootCause: "Wrong constant", files: ["src/main.ts"], risk: "low", testPlan: "Run configured command",
          patch: "diff --git a/src/main.ts b/src/main.ts\n--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1 +1 @@\n-export const value = 1;\n+export const value = 2;\n",
        },
      }],
    },
  };
  const registry = new TaskRegistry(deps);
  const handlers = createTaskHandlers({ registry, tasks, audit, tickets });
  const policy: AutomaticTaskExecution = {
    mode: "automatic", repositoryId: "repo", branch: "fix/AUTO-1", allowedPaths: ["src/"],
    logMode: "skip", minConfidence: 0.8, maxDurationMinutes: 60,
    allowCommit: true, allowPush: true, remoteUrl: remote, jira: { transitionId: "21" },
  };
  return { root, repo, remote, repair, jira, tasks, audit, gate, deps, registry, handlers, policy, commands, commits, pushes, transition };
}

function automation(runner: { output: Record<string, unknown> }): TaskAutomationView | undefined {
  return runner.output.automation as TaskAutomationView | undefined;
}

describe("automatic task execution", () => {
  it("drives task.create to DONE with real worktree, validation, commit and local bare remote", async () => {
    const f = fixture();
    const { taskId } = await f.handlers.create({ key: "AUTO-1", execution: f.policy });
    const runner = f.registry.get(taskId)!;
    await until(() => !runner.isRunning && (runner.state.phase === "DONE" || runner.state.phase === "FAILED" || automation(runner)?.mode === "manual"));
    expect(runner.state.lastError).toBeUndefined();
    expect(runner.state.phase).toBe("DONE");
    expect(f.commits).toHaveBeenCalledTimes(1);
    expect(f.pushes).toHaveBeenCalledTimes(1);
    expect(f.transition).toHaveBeenCalledTimes(1);
    expect(git(f.remote, ["show", "refs/heads/fix/AUTO-1:src/main.ts"])).toBe("export const value = 2;");
    expect(fs.readFileSync(path.join(f.repo, "src/main.ts"), "utf8")).toContain("value = 1");
    expect(f.handlers.get({ taskId }).output).not.toHaveProperty("_automationAuthorization");
    expect(runner.output.automation).toMatchObject({ mode: "automatic", state: "completed" });
    const events = f.audit.query({ taskId });
    const validation = events.find((event) => event.action === "repair.validation.pre_commit_completed");
    const commit = events.find((event) => event.action === "repair.commit.created");
    expect(validation).toBeDefined();
    expect(commit!.id).toBeGreaterThan(validation!.id);
    expect(events.some((event) => event.action === "automation.authorized" && event.actor === "human")).toBe(true);
    expect(events.filter((event) => ["route.confirmed", "source_location.confirmed", "gate.approved", "log_download.decided"].includes(event.action)).every((event) => event.actor === "system")).toBe(true);
  });

  it("hands low-confidence routing to a human without patching or committing", async () => {
    const f = fixture({ confidence: 0.2 });
    const runner = await f.registry.create("AUTO-1", f.policy);
    await until(() => !runner.isRunning && automation(runner)?.mode === "manual");
    expect(runner.pending?.gate).toBe("ROUTE_CONFIRM");
    expect(runner.output.automation).toMatchObject({ state: "waiting-human", reason: expect.stringContaining("置信度") });
    expect(f.commits).not.toHaveBeenCalled();
    expect(f.pushes).not.toHaveBeenCalled();
  });

  it("retains G2 for human approval when automatic commit is not granted", async () => {
    const f = fixture();
    const runner = await f.registry.create("AUTO-1", { ...f.policy, allowCommit: false, allowPush: false, remoteUrl: undefined, jira: undefined });
    await until(() => !runner.isRunning && automation(runner)?.mode === "manual");
    expect(runner.pending?.gate).toBe("G2");
    expect(f.commits).not.toHaveBeenCalled();
  });

  it("does not commit or push when validation fails", async () => {
    const f = fixture();
    f.commands[0].args = ["-e", "process.exit(1)"];
    const runner = await f.registry.create("AUTO-1", f.policy);
    await until(() => !runner.isRunning && runner.state.phase === "FAILED");
    expect(f.commits).not.toHaveBeenCalled();
    expect(f.pushes).not.toHaveBeenCalled();
    expect(f.transition).not.toHaveBeenCalled();
  });

  it("takeover during validation prevents a later automatic commit", async () => {
    const hold = deferred();
    const actual = new ExecValidationRunner();
    const validationRunner = { run: vi.fn(async (input) => { await hold.promise; return actual.run(input); }) } satisfies ValidationRunner;
    const f = fixture({ validationRunner });
    const runner = await f.registry.create("AUTO-1", f.policy);
    await until(() => validationRunner.run.mock.calls.length === 1);
    f.handlers.takeOver({ taskId: runner.state.id });
    hold.resolve();
    await until(() => !runner.isRunning);
    expect(f.commits).not.toHaveBeenCalled();
    expect(f.pushes).not.toHaveBeenCalled();
    expect(runner.output.automation).toMatchObject({ mode: "manual", state: "taken-over" });
    expect(runner.pending?.gate).toBe("G2");
    expect(runner.state.status).toBe("PAUSED");
    await runner.resume();
    await until(() => runner.queueState === "RUNNING");
    await runner.decide(runner.pending!.approvalId, "approve");
    await until(() => !runner.isRunning && runner.pending?.gate === "G3");
    expect(f.commits).toHaveBeenCalledTimes(1);
    expect(f.pushes).not.toHaveBeenCalled();
  });

  it("rejects plan files outside the per-task scope before creating a worktree", async () => {
    const f = fixture();
    const prepare = vi.spyOn(f.repair, "prepare");
    const runner = await f.registry.create("AUTO-1", { ...f.policy, allowedPaths: ["tests/"] });
    await until(() => !runner.isRunning && automation(runner)?.mode === "manual");
    expect(runner.pending?.gate).toBe("G1");
    expect(prepare).not.toHaveBeenCalled();
  });

  it("expires during validation without approving commit", async () => {
    const hold = deferred();
    const actual = new ExecValidationRunner();
    const validationRunner: ValidationRunner = { run: vi.fn(async (input) => { await hold.promise; return actual.run(input); }) };
    const f = fixture({ validationRunner });
    const runner = await f.registry.create("AUTO-1", f.policy);
    await until(() => vi.mocked(validationRunner.run).mock.calls.length === 1);
    const realNow = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 61 * 60_000);
    try {
      hold.resolve();
      await until(() => !runner.isRunning && automation(runner)?.state === "expired");
      expect(runner.pending?.gate).toBe("G2");
      expect(f.commits).not.toHaveBeenCalled();
      expect(f.pushes).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); }
  });

  it.each(["applyPatch", "commit", "push"] as const)("revokes authority while %s is awaiting its write preflight", async (method) => {
    const hold = deferred();
    const entered = deferred();
    const f = fixture();
    const original = f.repair[method].bind(f.repair);
    const spy = vi.spyOn(f.repair, method);
    spy.mockImplementation(async (input) => {
      entered.resolve();
      await hold.promise;
      return original(input as never);
    });
    const runner = await f.registry.create("AUTO-1", f.policy);
    await entered.promise;
    runner.takeOver();
    hold.resolve();
    await until(() => !runner.isRunning);
    expect(automation(runner)).toMatchObject({ mode: "manual", state: "taken-over" });
    expect(runner.state.phase).toBe("FAILED");
    expect(runner.output.recovery).toMatchObject({ state: "manual_required" });
    expect(() => runner.retry()).toThrow("人工核对后新建任务");
    await expect(runner.resume()).rejects.toThrow("人工核对后新建任务");
    const effects = f.tasks.effects(runner.state.id);
    const restarted = new TaskRegistry(f.deps);
    restarted.restorePersisted();
    const restored = restarted.get(runner.state.id)!;
    expect(restored.output.recovery).toMatchObject({ state: "manual_required" });
    expect(restored.output.repairWorkspace).toEqual(runner.output.repairWorkspace);
    expect(f.tasks.effects(runner.state.id)).toEqual(effects);
    expect(() => restored.retry()).toThrow("人工核对后新建任务");
    await expect(restored.resume()).rejects.toThrow("人工核对后新建任务");
    if (method === "applyPatch") {
      const worktrees = git(f.repo, ["worktree", "list", "--porcelain"]);
      const workspace = worktrees.split("\n").filter((line) => line.startsWith("worktree ")).at(-1)!.slice(9);
      expect(fs.readFileSync(path.join(workspace, "src/main.ts"), "utf8")).toContain("value = 1");
    }
    expect(git(f.repo, ["rev-parse", "refs/heads/fix/AUTO-1"])).toBe(method === "push"
      ? (runner.output.commit as { hash: string }).hash : git(f.repo, ["rev-parse", "main"]));
    expect(git(f.remote, ["for-each-ref", "--format=%(refname)"])).toBe("");
    expect(f.transition).not.toHaveBeenCalled();
  });

  it("rechecks authority after Jira transition preflight", async () => {
    const f = fixture();
    const hold = deferred();
    const entered = deferred();
    const transitions = vi.mocked(f.jira.getTransitions);
    const original = transitions.getMockImplementation()!;
    transitions.mockImplementation(async (...args) => {
      if (transitions.mock.calls.length >= 2) { entered.resolve(); await hold.promise; }
      return original(...args);
    });
    const runner = await f.registry.create("AUTO-1", f.policy);
    await entered.promise;
    runner.takeOver();
    hold.resolve();
    await until(() => !runner.isRunning);
    expect(f.transition).not.toHaveBeenCalled();
    expect(automation(runner)?.state).toBe("taken-over");
    expect(runner.output.recovery).toMatchObject({ state: "manual_required" });
    const restarted = new TaskRegistry(f.deps);
    restarted.restorePersisted();
    expect(restarted.get(runner.state.id)!.isRecoveryBlocked).toBe(true);
    expect(() => restarted.get(runner.state.id)!.retry()).toThrow("人工核对后新建任务");
  });

  it("abort and retry never reuse automatic authority", async () => {
    const hold = deferred();
    const actual = new ExecValidationRunner();
    const validationRunner: ValidationRunner = { run: vi.fn(async (input) => { await hold.promise; return actual.run(input); }) };
    const f = fixture({ validationRunner });
    const runner = await f.registry.create("AUTO-1", f.policy);
    await until(() => vi.mocked(validationRunner.run).mock.calls.length === 1);
    runner.abort("stop");
    hold.resolve();
    await until(() => !runner.isRunning);
    expect(runner.state.status).toBe("ABORTED");
    expect(runner.output).not.toHaveProperty("_automationAuthorization");
    runner.retry();
    await until(() => !runner.isRunning && runner.pending !== null);
    expect(automation(runner)?.mode).toBe("manual");
    expect(f.commits).not.toHaveBeenCalled();
    expect(f.pushes).not.toHaveBeenCalled();
  });

  it("pauses restart recovery without restoring automatic write authority", async () => {
    const f = fixture();
    f.registry.pauseQueue();
    const runner = await f.registry.create("AUTO-1", f.policy);
    const restored = new TaskRegistry(f.deps);
    restored.restorePersisted();
    restored.resumeQueue();
    const recovered = restored.get(runner.state.id)!;
    expect(recovered.state.status).toBe("PAUSED");
    expect(automation(recovered)).toMatchObject({ mode: "manual", state: "taken-over" });
    expect(recovered.output).not.toHaveProperty("_automationAuthorization");
    expect(f.commits).not.toHaveBeenCalled();
    recovered.abort("fixture finished");
    runner.abort("fixture finished");
  });

  it("serializes duplicate task creation while Git authorization capture is in flight", async () => {
    const f = fixture();
    f.registry.pauseQueue();
    const results = await Promise.allSettled([
      f.registry.create("AUTO-1", f.policy),
      f.registry.create("AUTO-1", f.policy),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(f.registry.list()).toHaveLength(1);
    f.registry.list()[0].abort("fixture finished");
  });

  it("does not replace captured verification commands with a later configuration", async () => {
    const f = fixture();
    f.registry.pauseQueue();
    const runner = await f.registry.create("AUTO-1", f.policy);
    f.commands[0].args = ["-e", "process.exit(1)"];
    f.registry.resumeQueue();
    await until(() => !runner.isRunning && runner.state.phase === "DONE");
    expect(f.commits).toHaveBeenCalledTimes(1);
  });

  it("keeps Jira under human approval when its write grant is absent", async () => {
    const f = fixture();
    const runner = await f.registry.create("AUTO-1", { ...f.policy, jira: undefined });
    await until(() => !runner.isRunning && automation(runner)?.mode === "manual");
    expect(runner.pending?.gate).toBe("G4");
    expect(f.transition).not.toHaveBeenCalled();
    expect(f.pushes).toHaveBeenCalledTimes(1);
  });

  it("does not guess unsupported required Jira fields", async () => {
    const f = fixture();
    vi.mocked(f.jira.getTransitions).mockResolvedValue([{ id: "21", name: "Resolve", requiredFields: ["customfield_1"] }]);
    const runner = await f.registry.create("AUTO-1", f.policy);
    await until(() => !runner.isRunning && automation(runner)?.mode === "manual");
    expect(runner.pending?.gate).toBe("G4");
    expect(f.transition).not.toHaveBeenCalled();
  });

  it("rejects verification commands that silently change the approved diff", async () => {
    const f = fixture();
    f.commands[0].args = ["-e", "require('node:fs').writeFileSync('src/main.ts', 'unreviewed change\\n')"];
    const runner = await f.registry.create("AUTO-1", f.policy);
    await until(() => !runner.isRunning && runner.state.phase === "FAILED");
    expect(runner.state.lastError).toContain("改变了修复 diff");
    expect(f.commits).not.toHaveBeenCalled();
  });

  it("rejects takeover for malformed, missing or non-automatic tasks", async () => {
    const f = fixture();
    expect(() => f.handlers.takeOver({})).toThrow("缺少任务 id");
    expect(() => f.handlers.takeOver({ taskId: "missing" })).toThrow("任务不存在");
    const runner = await f.registry.create("AUTO-1");
    await until(() => !runner.isRunning && runner.pending !== null);
    expect(() => f.handlers.takeOver({ taskId: runner.state.id })).toThrow("不在自动执行模式");
    runner.abort("fixture finished");
  });

  it("pauses at an automatic gate and resumes through the scheduler without losing the continuation", async () => {
    const f = fixture();
    let paused = false;
    f.deps.onEvent = (topic, value) => {
      const event = value as { taskId?: string; gate?: string };
      if (!paused && topic === "task.waiting_human" && event.gate === "ROUTE_CONFIRM") {
        paused = true;
        f.registry.get(event.taskId!)!.pause();
      }
    };
    const runner = await f.registry.create("AUTO-1", f.policy);
    await until(() => !runner.isRunning && runner.state.status === "PAUSED");
    expect(runner.pending?.gate).toBe("ROUTE_CONFIRM");
    expect(automation(runner)?.mode).toBe("automatic");
    await runner.resume();
    await until(() => !runner.isRunning && runner.state.phase === "DONE");
    expect(f.commits).toHaveBeenCalledTimes(1);
  });

  it("never seeds an automatic repair from a source HEAD changed after authorization", async () => {
    const f = fixture();
    f.registry.pauseQueue();
    const runner = await f.registry.create("AUTO-1", f.policy);
    git(f.repo, ["commit", "--allow-empty", "-m", "unapproved base change"]);
    f.registry.resumeQueue();
    await until(() => !runner.isRunning && runner.state.phase === "FAILED");
    expect(runner.state.lastError).toContain("自动授权基线不一致");
    expect(f.commits).not.toHaveBeenCalled();
    expect(f.pushes).not.toHaveBeenCalled();
    expect(git(f.repo, ["for-each-ref", "--format=%(refname)", "refs/heads/fix/AUTO-1"])).toBe("");
  });
});
