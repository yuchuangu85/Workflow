import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import type { TaskEffectRow, TaskSessionRow } from "@jira/core-storage";
import { GateManager } from "@jira/task-core";
import { TaskRegistry } from "../src/task-runner";
import type { TaskRuntimeDeps } from "../src/task-runner";
import { RuntimeTaskRecoveryValidator } from "../src/task-recovery";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-recovery-"));
  roots.push(root);
  const db = openDatabase(path.join(root, "state.sqlite"));
  const tasks = new TaskDao(db);
  const tickets = new TicketDao(db);
  const workspace = {
    repositoryId: "repo",
    sourcePath: path.join(root, "source"),
    workspace: path.join(root, "worktree"),
    branch: "fix/RECOVERY",
    baseHead: "a".repeat(40),
    remote: "origin",
    remoteUrl: "file:///remote.git",
  };
  return { root, db, tasks, tickets, workspace };
}

function output(workspace: Record<string, unknown>, more: Record<string, unknown> = {}) {
  return { effectProtocolVersion: 1, effectAttempt: 0, repairWorkspace: workspace, ...more };
}

function effect(tasks: TaskDao, taskId: string, kind: string, request: unknown, status: "pending" | "completed" = "completed"): TaskEffectRow {
  const operationKey = `${taskId}:0:${kind}`;
  expect(tasks.claimEffect({ task_id: taskId, attempt: 0, kind, operation_key: operationKey, request_json: JSON.stringify(request), checkpoint_json: JSON.stringify({ phase: "COMMITTED", nodeIndex: 10 }) })).toBe(true);
  if (status === "completed") tasks.completeEffect(taskId, kind, JSON.stringify({ ok: true }), 0);
  return tasks.effect(taskId, kind, 0)!;
}

function seed(tickets: TicketDao, tasks: TaskDao, id: string, row: Partial<TaskSessionRow> = {}) {
  tickets.upsert({ key: id, title: id, type: "Bug", status: "Open", priority: null, assignee: null, reporter: null, project: "TEST", components: "[]", labels: "[]", fix_versions: "[]", affects_versions: "[]", description_md: "", environment: null, url: "", created_at: "2026-09-14T00:00:00.000Z", updated_at: "2026-09-14T00:00:00.000Z" });
  tasks.upsert({ id, ticket_key: id, phase: "QUERYING", queue_state: "RUNNING", workspace: null, source_repos: "[]", branch: null, node_index: 0, output_json: JSON.stringify({ effectProtocolVersion: 1, effectAttempt: 0 }), pending_json: null, last_error: null, created_at: "2026-09-14T00:00:00.000Z", updated_at: "2026-09-14T00:00:00.000Z", ...row });
}

describe("RuntimeTaskRecoveryValidator", () => {
  it("rejects an ambiguous N8 patch permit before any repeat apply", async () => {
    const f = fixture();
    seed(f.tickets, f.tasks, "PATCH");
    effect(f.tasks, "PATCH", "repair-patch", { patch: "x" }, "pending");
    const validateRecovery = vi.fn();
    const validator = new RuntimeTaskRecoveryValidator({ tasks: f.tasks, repairWorkspace: { validateRecovery } });
    await expect(validator.verify({ taskId: "PATCH", ticketKey: "PATCH", phase: "REVIEWING", nodeIndex: 7, output: { effectProtocolVersion: 1, effectAttempt: 0 } })).rejects.toThrow(/补丁应用/);
    expect(validateRecovery).not.toHaveBeenCalled();
  });

  it("validates the N8 worktree before a patch permit exists", async () => {
    const f = fixture();
    const taskId = "PATCH-READY";
    seed(f.tickets, f.tasks, taskId);
    const validateRecovery = vi.fn(async () => undefined);
    const validator = new RuntimeTaskRecoveryValidator({
      tasks: f.tasks,
      repairWorkspace: { validateRecovery },
    });

    await expect(validator.verify({
      taskId,
      ticketKey: taskId,
      phase: "FIXING",
      nodeIndex: 7,
      output: output(f.workspace),
    })).resolves.toBeUndefined();
    expect(validateRecovery).toHaveBeenCalledExactlyOnceWith({ workspace: f.workspace });
  });

  it("checks workspace identity, commit/push receipts and Jira current state without dispatching writes", async () => {
    const f = fixture();
    const taskId = "PUSH";
    seed(f.tickets, f.tasks, taskId);
    const commit = { hash: "b".repeat(40), shortHash: "b".repeat(8), subject: "fix", message: "fix", branch: f.workspace.branch };
    const push = { remote: "origin", branch: f.workspace.branch, commitHash: commit.hash, pushedAt: "2026-09-14T00:00:00.000Z" };
    effect(f.tasks, taskId, "commit", { workspace: f.workspace }, "completed");
    effect(f.tasks, taskId, "push", { remote: push.remote, branch: push.branch, commitHash: push.commitHash }, "completed");
    const validateRecovery = vi.fn(async () => undefined);
    const reconcileCommit = vi.fn(async () => commit);
    const reconcilePush = vi.fn(async () => push);
    const getIssue = vi.fn(async () => ({ key: taskId }));
    const transition = vi.fn();
    const validator = new RuntimeTaskRecoveryValidator({
      tasks: f.tasks,
      ticketSource: { getIssue },
      repairWorkspace: { validateRecovery, reconcileCommit, reconcilePush },
      workflow: { transition } as never,
    });
    await expect(validator.verify({ taskId, ticketKey: taskId, phase: "VERIFIED", nodeIndex: 14, output: output(f.workspace, { commit, push }) })).resolves.toBeUndefined();
    expect(validateRecovery).toHaveBeenNthCalledWith(1, { workspace: f.workspace });
    expect(validateRecovery).toHaveBeenNthCalledWith(2, { workspace: f.workspace, expectedCommitHash: commit.hash, expectedRemoteUrl: f.workspace.remoteUrl });
    expect(reconcileCommit).toHaveBeenCalledWith({ workspace: f.workspace, operationKey: `${taskId}:0:commit` });
    expect(reconcilePush).toHaveBeenCalledWith({ workspace: f.workspace, remote: "origin", branch: f.workspace.branch, commitHash: commit.hash });
    expect(getIssue).toHaveBeenCalledWith(taskId);
    expect(transition).not.toHaveBeenCalled();
  });

  it("recovers a pending commit by operation trailer before validating a checkpoint with no commit output", async () => {
    const f = fixture();
    const taskId = "COMMIT";
    seed(f.tickets, f.tasks, taskId);
    const commit = { hash: "c".repeat(40), shortHash: "c".repeat(8), subject: "fix", message: "fix", branch: f.workspace.branch };
    effect(f.tasks, taskId, "commit", { workspace: f.workspace, message: "fix", files: ["src/a.ts"], patchSha256: "d".repeat(64) }, "pending");
    const validateRecovery = vi.fn(async () => undefined);
    const reconcileCommit = vi.fn(async () => commit);
    const commitWrite = vi.fn();
    const pushWrite = vi.fn();
    const validator = new RuntimeTaskRecoveryValidator({
      tasks: f.tasks,
      repairWorkspace: { validateRecovery, reconcileCommit, commit: commitWrite, push: pushWrite } as never,
    });

    await expect(validator.verify({
      taskId,
      ticketKey: taskId,
      phase: "COMMITTED",
      nodeIndex: 10,
      output: output(f.workspace, { patch: { sha256: "d".repeat(64) } }),
    })).resolves.toBeUndefined();

    expect(validateRecovery).toHaveBeenNthCalledWith(1, { workspace: f.workspace });
    expect(reconcileCommit).toHaveBeenCalledWith({ workspace: f.workspace, operationKey: `${taskId}:0:commit` });
    expect(validateRecovery).toHaveBeenNthCalledWith(2, { workspace: f.workspace, expectedCommitHash: commit.hash });
    expect(validateRecovery.mock.invocationCallOrder[0]).toBeLessThan(reconcileCommit.mock.invocationCallOrder[0]!);
    expect(reconcileCommit.mock.invocationCallOrder[0]).toBeLessThan(validateRecovery.mock.invocationCallOrder[1]!);
    expect(commitWrite).not.toHaveBeenCalled();
    expect(pushWrite).not.toHaveBeenCalled();
  });

  it("rejects a pending Jira transition when causal readback cannot prove the sender", async () => {
    const f = fixture();
    const taskId = "JIRA";
    seed(f.tickets, f.tasks, taskId);
    effect(f.tasks, taskId, "jira-transition", { key: taskId, transitionId: "21", resolution: "Fixed" }, "pending");
    const getIssue = vi.fn(async () => ({ key: taskId }));
    const reconcileTransition = vi.fn(async () => null);
    const transition = vi.fn();
    const validator = new RuntimeTaskRecoveryValidator({
      tasks: f.tasks,
      ticketSource: { getIssue },
      workflow: { reconcileTransition, transition } as never,
    });
    await expect(validator.verify({ taskId, ticketKey: taskId, phase: "TRANSITIONING", nodeIndex: 15, output: { effectProtocolVersion: 1, effectAttempt: 0 } })).rejects.toThrow(/Jira 流转/);
    expect(reconcileTransition).toHaveBeenCalledTimes(1);
    expect(transition).not.toHaveBeenCalled();
  });
});

describe("TaskRegistry recovery admission", () => {
  it("holds the checkpoint while validation is pending, then resumes exactly once after verification", async () => {
    const f = fixture();
    seed(f.tickets, f.tasks, "SAFE");
    let allow!: () => void;
    const verifying = new Promise<void>((resolve) => { allow = resolve; });
    const verify = vi.fn(async () => verifying);
    const getIssue = vi.fn(async () => { throw new Error("expected N1 once after recovery preflight"); });
    const deps: TaskRuntimeDeps = {
      tasks: f.tasks, tickets: f.tickets, audit: new AuditWriter(f.db), gate: new GateManager(), downloadRoot: path.join(f.root, "downloads"),
      ticketSource: { getIssue }, recoveryValidator: { verify }, onEvent: () => {}, upsertTicket: () => {},
    };
    const registry = new TaskRegistry(deps);
    registry.restorePersisted();
    const runner = registry.get("SAFE")!;
    expect(runner.state.status).toBe("PAUSED");
    expect(runner.queueState).toBe("PAUSED_BY_USER");
    expect(getIssue).not.toHaveBeenCalled();
    allow();
    await vi.waitFor(() => expect(getIssue).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(runner.state.phase).toBe("FAILED"));
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("makes a failed preflight a visible manual-review terminal instead of running the node", async () => {
    const f = fixture();
    seed(f.tickets, f.tasks, "UNSAFE");
    const getIssue = vi.fn();
    const deps: TaskRuntimeDeps = {
      tasks: f.tasks, tickets: f.tickets, audit: new AuditWriter(f.db), gate: new GateManager(), downloadRoot: path.join(f.root, "downloads"),
      ticketSource: { getIssue }, recoveryValidator: { verify: async () => { throw new Error("workspace replaced"); } }, onEvent: () => {}, upsertTicket: () => {},
    };
    const registry = new TaskRegistry(deps);
    registry.restorePersisted();
    await vi.waitFor(() => expect(registry.get("UNSAFE")?.state.phase).toBe("FAILED"));
    const runner = registry.get("UNSAFE")!;
    expect(runner.state.lastError).toMatch(/恢复需要人工处理.*workspace replaced/);
    expect(runner.output.recovery).toMatchObject({ state: "manual_required", reason: "workspace replaced" });
    expect(getIssue).not.toHaveBeenCalled();
  });
});
