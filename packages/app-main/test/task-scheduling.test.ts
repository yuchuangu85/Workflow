import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import type { TaskSessionRow } from "@jira/core-storage";
import { GateManager } from "@jira/task-core";
import { TaskRegistry } from "../src/task-runner";
import type { TaskRuntimeDeps } from "../src/task-runner";
import { RepositoryWriteLocks } from "../src/repository-write-lock";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
const until = async (condition: () => boolean) => vi.waitFor(() => expect(condition()).toBe(true), { timeout: 5000, interval: 5 });
function harness(maxConcurrentTasks = 2, failRead = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-scheduling-"));
  const db = openDatabase(path.join(root, "db.sqlite"));
  const tasks = new TaskDao(db);
  const tickets = new TicketDao(db);
  const started: string[] = [];
  const releases = new Map<string, () => void>();
  const deps: TaskRuntimeDeps = {
    tasks, tickets, audit: new AuditWriter(db), gate: new GateManager(),
    downloadRoot: path.join(root, "downloads"), repositoryLockRoot: path.join(root, "locks"),
    onEvent: () => {}, upsertTicket: () => {},
    ticketSource: { getIssue: vi.fn(async (key: string) => {
      started.push(key);
      await new Promise<void>((resolve) => releases.set(key, resolve));
      if (failRead) throw new Error("test read completed");
      return { key, title: key, type: "Bug", status: "Open", priority: "Medium", assignee: null, reporter: null, project: "TEST", components: [], labels: [], fixVersions: [], affectsVersions: [], descriptionMd: "", environment: null, url: "", createdAt: "2026-09-14T00:00:00.000Z", updatedAt: "2026-09-14T00:00:00.000Z" };
    }) },
  };
  const registry = new TaskRegistry(deps, { maxConcurrentTasks });
  cleanup.push(() => { registry.pauseQueue(); for (const runner of registry.list()) if (runner.state.status === "RUNNING" && runner.state.phase !== "FAILED" && runner.state.phase !== "DONE") runner.abort("cleanup"); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  function seed(id: string, patch: Partial<TaskSessionRow> = {}, output: Record<string, unknown> = {}) {
    tickets.upsert({ key: id, title: id, type: "Bug", status: "Open", priority: null, assignee: null, reporter: null, project: "TEST", components: "[]", labels: "[]", fix_versions: "[]", affects_versions: "[]", description_md: "", environment: null, url: "", created_at: "2026-09-14T00:00:00Z", updated_at: "2026-09-14T00:00:00Z" });
    tasks.upsert({ id, ticket_key: id, phase: "QUERYING", queue_state: "QUEUED", workspace: null, source_repos: "[]", branch: null, node_index: 0, output_json: JSON.stringify({ effectProtocolVersion: 1, effectAttempt: 0, ...output }), pending_json: null, last_error: null, created_at: "2026-09-14T00:00:00Z", updated_at: "2026-09-14T00:00:00Z", ...patch });
  }
  return { root, tasks, deps, registry, seed, started, releases };
}

describe("durable task scheduler", () => {
  it("persists front/remove/pause and restores more than 200 queued tasks in exact order", async () => {
    const h = harness();
    h.registry.pauseQueue();
    for (let i = 0; i < 205; i++) {
      const key = `T-${i.toString().padStart(3, "0")}`;
      h.seed(key); h.tasks.setQueueMetadata(key, { order: i + 1, queuedAt: new Date().toISOString(), waitingResource: null });
    }
    h.registry.restorePersisted();
    expect(h.registry.queueSnapshot().queued).toHaveLength(205);
    h.registry.moveToFront("T-204");
    h.registry.pauseInQueue("T-001");
    h.registry.removeQueued("T-002");
    expect(h.tasks.get("T-002")?.queue_state).toBe("ABORTED");
    const next = new TaskRegistry(h.deps); next.restorePersisted();
    expect(next.queueSnapshot().paused).toBe(true);
    expect(next.queueSnapshot().queued).toEqual(h.registry.queueSnapshot().queued);
    expect(next.queueSnapshot().queued.slice(0, 3)).toEqual(["T-204", "T-000", "T-003"]);
    expect(h.started).toEqual([]);
    expect(() => next.moveToFront("T-002")).toThrow();
  });

  it("requests resource-pressure pause for active tasks and persists pause only at node boundaries", async () => {
    const h = harness(2, false);
    h.seed("MEM-1"); h.seed("MEM-2");
    h.registry.restorePersisted();
    await until(() => h.started.length === 2);
    expect(h.registry.pauseForResourcePressure("main_process_memory_hard").sort()).toEqual(["MEM-1", "MEM-2"]);
    expect(h.registry.get("MEM-1")?.state.status).toBe("RUNNING");
    expect(h.tasks.get("MEM-1")?.output_json).toContain('"controlRequest":"pause"');
    h.releases.get("MEM-1")!(); h.releases.get("MEM-2")!();
    await until(() => ["MEM-1", "MEM-2"].every((id) => h.registry.get(id)?.state.status === "PAUSED" && !h.registry.get(id)?.isRunning));
    expect(h.tasks.get("MEM-1")?.queue_state).toBe("PAUSED_BY_USER");
    expect(h.tasks.get("MEM-2")?.queue_state).toBe("PAUSED_BY_USER");
  });

  it("stress: never exceeds slots and runs FIFO while failures automatically refill", async () => {
    const h = harness(3);
    for (let i = 0; i < 40; i++) h.seed(`T-${i.toString().padStart(2, "0")}`);
    h.registry.restorePersisted();
    let peak = 0;
    while (h.started.length < 40 || h.registry.list().some((r) => r.isRunning)) {
      await until(() => h.releases.size > 0);
      peak = Math.max(peak, h.registry.queueCounts().running);
      expect(h.registry.queueCounts().running).toBeLessThanOrEqual(3);
      const [key, release] = h.releases.entries().next().value!;
      h.releases.delete(key); release();
      await until(() => h.registry.get(key)?.state.phase === "FAILED" && !h.registry.get(key)?.isRunning);
    }
    expect(peak).toBe(3);
    expect(h.started).toEqual(Array.from({ length: 40 }, (_, i) => `T-${i.toString().padStart(2, "0")}`));
    expect(h.registry.queueSnapshot().queued).toEqual([]);
  });

  it("resumes protocol checkpoints, respects persisted pause/abort, and fails closed for legacy", async () => {
    const h = harness();
    h.seed("RUN", { queue_state: "RUNNING" });
    h.seed("PAUSE", { queue_state: "RUNNING" }, { controlRequest: "pause" });
    h.seed("ABORT", { queue_state: "RUNNING" }, { controlRequest: "abort" });
    h.seed("LEGACY", { queue_state: "RUNNING" }, { effectProtocolVersion: undefined });
    h.registry.restorePersisted();
    await until(() => h.started.length === 1);
    expect(h.started).toEqual(["RUN"]);
    expect(h.registry.get("PAUSE")?.state.status).toBe("PAUSED");
    expect(h.registry.get("ABORT")?.state.status).toBe("ABORTED");
    expect(h.registry.get("LEGACY")?.state.status).toBe("PAUSED");
    h.releases.get("RUN")!();
    await until(() => !h.registry.get("RUN")?.isRunning);
  });

  it("restores pending write gates by lock-only admission and rejects approval until ownership returns", async () => {
    const h = harness();
    const repository = path.join(h.root, "repository"); fs.mkdirSync(repository);
    const locks = new RepositoryWriteLocks(h.deps.repositoryLockRoot!);
    const lease = locks.tryAcquire(repository, "other-process")!;
    const pending = { approvalId: "original-g2", gate: "G2", payload: { diff: "approved snapshot" } };
    h.seed("GATE", { phase: "COMMITTED", node_index: 9, queue_state: "RUNNING", pending_json: JSON.stringify(pending) }, {
      sourceRepository: { id: "repo", path: repository },
    });
    h.registry.restorePersisted();
    const runner = h.registry.get("GATE")!;
    expect(runner.queueState).toBe("WAITING_LOCK");
    await expect(runner.decide(pending.approvalId, "approve")).rejects.toThrow(/锁/);
    expect(runner.pending).toEqual(pending);
    lease.release();
    await until(() => runner.queueState === "RUNNING");
    expect(runner.pending).toEqual(pending);
    expect(runner.state.nodeIndex).toBe(9);
    expect(runner.isRunning).toBe(false);
    expect(locks.tryAcquire(repository, "cannot-steal")).toBeNull();
    runner.pause();
    const free = locks.tryAcquire(repository, "after-pause")!;
    expect(free).not.toBeNull(); free.release();
    await runner.resume();
    expect(runner.pending).toEqual(pending);
    expect(locks.tryAcquire(repository, "still-cannot-steal")).toBeNull();
    runner.abort("cleanup");
  });

  it("retains and retries an unconfirmed release rather than abandoning the live owner", async () => {
    const h = harness();
    const repository = path.join(h.root, "repository"); fs.mkdirSync(repository);
    let allowRelease = false;
    const acquire = RepositoryWriteLocks.prototype.tryAcquire;
    const spy = vi.spyOn(RepositoryWriteLocks.prototype, "tryAcquire").mockImplementation(function (this: RepositoryWriteLocks, repository, taskId) {
      const lease = acquire.call(this, repository, taskId);
      return lease && { key: lease.key, release: () => allowRelease && lease.release() };
    });
    try {
      h.seed("GATE", { phase: "COMMITTED", node_index: 9, queue_state: "RUNNING", pending_json: JSON.stringify({ approvalId: "g2", gate: "G2", payload: {} }) }, { sourceRepository: { id: "repo", path: repository } });
      h.registry.restorePersisted();
      h.registry.get("GATE")!.pause();
      expect(acquire.call(new RepositoryWriteLocks(h.deps.repositoryLockRoot!), repository, "blocked")).toBeNull();
      allowRelease = true;
      h.registry.resumeQueue();
      const free = acquire.call(new RepositoryWriteLocks(h.deps.repositoryLockRoot!), repository, "free");
      expect(free).not.toBeNull(); free!.release();
    } finally { allowRelease = true; h.registry.resumeQueue(); spy.mockRestore(); }
  });

  it("keeps release retries alive after a terminal runner is replaced while SQLite is busy", async () => {
    const h = harness();
    const repository = path.join(h.root, "repository"); fs.mkdirSync(repository);
    let allowRelease = false;
    const acquire = RepositoryWriteLocks.prototype.tryAcquire;
    const spy = vi.spyOn(RepositoryWriteLocks.prototype, "tryAcquire").mockImplementation(function (this: RepositoryWriteLocks, repository, taskId) {
      const lease = acquire.call(this, repository, taskId);
      return lease && { key: lease.key, release: () => allowRelease && lease.release() };
    });
    try {
      h.seed("REPLACED", { phase: "COMMITTED", node_index: 9, queue_state: "RUNNING", pending_json: JSON.stringify({ approvalId: "replace-g2", gate: "G2", payload: {} }) }, { sourceRepository: { id: "repo", path: repository } });
      h.registry.restorePersisted();
      h.registry.pauseQueue();
      h.registry.get("REPLACED")!.abort("replace task");
      const replacement = await h.registry.create("REPLACED");
      expect(h.registry.get("REPLACED")).toBeUndefined();
      expect(replacement.queueState).toBe("QUEUED");
      const locks = new RepositoryWriteLocks(h.deps.repositoryLockRoot!);
      expect(acquire.call(locks, repository, "blocked")).toBeNull();
      allowRelease = true;
      let free: ReturnType<typeof acquire> = null;
      await until(() => { free = acquire.call(locks, repository, "confirmed-free"); return free !== null; });
      expect(free).not.toBeNull(); free!.release();
    } finally { allowRelease = true; spy.mockRestore(); }
  });

  it("write lock waits release slots, preserve FIFO and permit unrelated repositories; pause releases and resume reacquires", async () => {
    const h = harness(2);
    const repoA = path.join(h.root, "a"); const repoB = path.join(h.root, "b");
    fs.mkdirSync(repoA); fs.mkdirSync(repoB);
    const lease = new RepositoryWriteLocks(h.deps.repositoryLockRoot!).tryAcquire(repoA, "external")!;
    const diffOrder: string[] = [];
    h.deps.repairWorkspace = {
      async diff({ workspace }) {
        diffOrder.push(workspace.branch);
        return { patch: "diff", stat: "1", files: ["a.ts"], nameStatus: "M\ta.ts", sha256: "a".repeat(64) };
      },
    } as TaskRuntimeDeps["repairWorkspace"];
    // Deps are captured by each Registry: create after installing the real-node fixture.
    const registry = new TaskRegistry(h.deps, { maxConcurrentTasks: 2 });
    for (const [id, repo] of [["A1", repoA], ["A2", repoA], ["B1", repoB]]) {
      h.seed(id!, { phase: "FIXING", node_index: 8, queue_state: "RUNNING" }, {
        sourceRepository: { id: repo, path: repo }, plan: { files: ["a.ts"] },
        repairWorkspace: { repositoryId: repo, sourcePath: repo, workspace: repo, branch: id, baseHead: "b".repeat(40), remote: "origin" },
      });
    }
    registry.restorePersisted();
    await until(() => registry.get("B1")?.pending?.gate === "G2" && !registry.get("B1")?.isRunning);
    expect(diffOrder).toEqual(["B1"]);
    expect(registry.queueSnapshot().waitingLock).toEqual(["A1", "A2"]);
    expect(h.tasks.get("A1")?.queue_state).toBe("WAITING_LOCK");
    expect(h.tasks.queueMetadata("A1")?.waitingResource).toBeTruthy();
    expect(registry.queueCounts().running).toBe(0);
    lease.release();
    await until(() => registry.get("A1")?.pending?.gate === "G2" && !registry.get("A1")?.isRunning);
    expect(diffOrder).toEqual(["B1", "A1"]);
    registry.get("A1")!.pause();
    await until(() => registry.get("A2")?.pending?.gate === "G2" && !registry.get("A2")?.isRunning);
    expect(diffOrder).toEqual(["B1", "A1", "A2"]);
    await registry.get("A1")!.resume();
    expect(new RepositoryWriteLocks(h.deps.repositoryLockRoot!).tryAcquire(repoA, "cannot-barge")).toBeNull();
    for (const runner of registry.list()) runner.abort("cleanup");
    expect(registry.queueCounts().running).toBe(0);
    const free = new RepositoryWriteLocks(h.deps.repositoryLockRoot!).tryAcquire(repoA, "free");
    expect(free).not.toBeNull(); free!.release();
  });
});
