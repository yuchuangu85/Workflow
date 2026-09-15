import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao, type TaskSessionRow } from "@jira/core-storage";
import { GateManager } from "@jira/task-core";
import { RepositoryWriteLocks } from "../src/repository-write-lock";
import { TaskRegistry, type TaskRuntimeDeps } from "../src/task-runner";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const repositoryRoot = path.resolve(packageRoot, "../..");
const taskRunnerModule = path.join(packageRoot, "src", "task-runner.ts");
const coreStorageModule = path.join(repositoryRoot, "packages", "core-storage", "src", "index.ts");
const taskCoreModule = path.join(repositoryRoot, "packages", "task-core", "src", "index.ts");
const children = new Set<ChildProcess>();
const cleanup: Array<() => void | Promise<void>> = [];
const sqliteExperimentalWarning = /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n?$/;

const childSource = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { AuditWriter, openDatabase, TaskDao, TicketDao } = require(process.env.CORE_STORAGE_MODULE);
const { GateManager } = require(process.env.TASK_CORE_MODULE);
const { TaskRegistry } = require(process.env.TASK_RUNNER_MODULE);

const db = openDatabase(process.env.DB_FILE);
const tasks = new TaskDao(db);
const registry = new TaskRegistry({
  tasks,
  tickets: new TicketDao(db),
  audit: new AuditWriter(db),
  gate: new GateManager(),
  downloadRoot: path.join(process.env.ROOT, "downloads"),
  repositoryLockRoot: process.env.LOCK_ROOT,
  onEvent: () => {},
  upsertTicket: () => {},
  repairWorkspace: {
    async diff({ workspace }) {
      const marker = JSON.stringify({
        pid: process.pid,
        taskId: process.env.CRASH_TASK,
        branch: workspace.branch,
      });
      const markerTmp = process.env.MARKER_FILE + ".tmp-" + process.pid;
      fs.writeFileSync(markerTmp, marker);
      fs.renameSync(markerTmp, process.env.MARKER_FILE);
      await new Promise(() => {});
    },
  },
}, { maxConcurrentTasks: 3 });
registry.restorePersisted();
process.stdin.resume();
`;

function until(condition: () => boolean, timeout = 10_000): Promise<void> {
  return vi.waitFor(() => expect(condition()).toBe(true), { timeout, interval: 10 });
}

function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

function lockOwner(lockRoot: string, key: string): Record<string, unknown> | undefined {
  const lockDb = new DatabaseSync(path.join(lockRoot, "repository-locks.sqlite"), { readOnly: true });
  try {
    const row = lockDb.prepare("SELECT owner FROM repository_locks WHERE key = ?").get(key) as
      | { owner: string }
      | undefined;
    return row ? JSON.parse(row.owner) as Record<string, unknown> : undefined;
  } finally {
    lockDb.close();
  }
}

function ticket(key: string) {
  return {
    key,
    title: key,
    type: "Bug",
    status: "Open",
    priority: null,
    assignee: null,
    reporter: null,
    project: "TEST",
    components: "[]",
    labels: "[]",
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: "",
    environment: null,
    url: "",
    created_at: "2026-09-14T00:00:00Z",
    updated_at: "2026-09-14T00:00:00Z",
  };
}

function checkpoint(repository: string, id: string): Record<string, unknown> {
  return {
    effectProtocolVersion: 1,
    effectAttempt: 0,
    sourceRepository: { id: repository, path: repository },
    plan: { files: ["a.ts"] },
    repairWorkspace: {
      repositoryId: repository,
      sourcePath: repository,
      workspace: repository,
      branch: id,
      baseHead: "b".repeat(40),
      remote: "origin",
    },
  };
}

function seedTask(
  tickets: TicketDao,
  tasks: TaskDao,
  repository: string,
  id: string,
  queueState: "RUNNING" | "QUEUED",
  queueOrder: number,
): void {
  tickets.upsert(ticket(id));
  const row: TaskSessionRow = {
    id,
    ticket_key: id,
    phase: "FIXING",
    queue_state: queueState,
    workspace: repository,
    source_repos: JSON.stringify([{ id: repository, path: repository }]),
    branch: id,
    node_index: 8,
    output_json: JSON.stringify(checkpoint(repository, id)),
    pending_json: null,
    last_error: null,
    created_at: `2026-09-14T00:00:0${queueOrder}Z`,
    updated_at: `2026-09-14T00:00:0${queueOrder}Z`,
  };
  tasks.upsert(row);
  tasks.setQueueMetadata(id, {
    order: queueOrder,
    queuedAt: row.created_at,
    waitingResource: null,
  });
}

afterEach(async () => {
  const pendingChildren = [...children];
  for (const child of pendingChildren) child.kill("SIGKILL");
  await Promise.all(pendingChildren.map(exited));
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

describe("durable task scheduler crash recovery", () => {
  it("reclaims a SIGKILL-stale repository lock and resumes N9 without replaying earlier nodes", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-scheduling-crash-"));
    const dbFile = path.join(root, "db.sqlite");
    const lockRoot = path.join(root, "locks");
    const repository = path.join(root, "repository");
    const siblingRepository = path.join(root, "sibling-repository");
    const markerFile = path.join(root, "child-entered-diff.json");
    const tsconfigFile = path.join(root, "tsx-source-paths.json");
    fs.mkdirSync(repository);
    fs.mkdirSync(siblingRepository);
    fs.writeFileSync(path.join(repository, "a.ts"), "export const value = 1;\n");
    fs.writeFileSync(path.join(siblingRepository, "a.ts"), "export const value = 2;\n");
    fs.writeFileSync(tsconfigFile, JSON.stringify({
      extends: path.join(repositoryRoot, "tsconfig.base.json"),
      compilerOptions: {
        baseUrl: repositoryRoot,
        paths: { "@jira/*": ["packages/*/src/index.ts"] },
      },
    }));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const seededDb = openDatabase(dbFile);
    const seededTasks = new TaskDao(seededDb);
    const seededTickets = new TicketDao(seededDb);
    seedTask(seededTickets, seededTasks, repository, "CRASH", "RUNNING", 1);
    seededDb.close();

    let childStderr = "";
    const child = spawn(process.execPath, ["--import", "tsx", "-e", childSource], {
      cwd: packageRoot,
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: tsconfigFile,
        ROOT: root,
        DB_FILE: dbFile,
        LOCK_ROOT: lockRoot,
        MARKER_FILE: markerFile,
        CRASH_TASK: "CRASH",
        TASK_RUNNER_MODULE: taskRunnerModule,
        CORE_STORAGE_MODULE: coreStorageModule,
        TASK_CORE_MODULE: taskCoreModule,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.add(child);
    child.once("exit", () => children.delete(child));
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => { childStderr += chunk; });

    await vi.waitFor(() => {
      expect({
        markerExists: fs.existsSync(markerFile),
        exitCode: child.exitCode,
        signalCode: child.signalCode,
        stderr: childStderr,
      }).toMatchObject({ markerExists: true });
    }, { timeout: 10_000, interval: 10 });
    const childMarker = JSON.parse(fs.readFileSync(markerFile, "utf8")) as {
      pid: number;
      taskId: string;
      branch: string;
    };
    expect(childMarker).toMatchObject({ pid: child.pid, taskId: "CRASH", branch: "CRASH" });
    expect(child.exitCode).toBeNull();

    const lockKey = new RepositoryWriteLocks(lockRoot).keyFor(repository);
    expect(lockOwner(lockRoot, lockKey)).toMatchObject({ pid: child.pid, taskId: "CRASH" });

    child.kill("SIGKILL");
    await exited(child);
    expect(child.signalCode).toBe("SIGKILL");

    const recoveredDb = openDatabase(dbFile);
    cleanup.push(() => recoveredDb.close());
    const tasks = new TaskDao(recoveredDb);
    const recoveredTickets = new TicketDao(recoveredDb);
    seedTask(recoveredTickets, tasks, siblingRepository, "SIBLING-1", "QUEUED", 2);
    seedTask(recoveredTickets, tasks, siblingRepository, "SIBLING-2", "QUEUED", 3);
    const events: Array<{ topic: string; payload: unknown }> = [];
    const diffOrder: string[] = [];
    const validDiff = {
      patch: "diff --git a/a.ts b/a.ts\n",
      stat: "1 file changed",
      files: ["a.ts"],
      nameStatus: "M\ta.ts",
      sha256: "a".repeat(64),
    };
    const deps: TaskRuntimeDeps = {
      tasks,
      tickets: recoveredTickets,
      audit: new AuditWriter(recoveredDb),
      gate: new GateManager(),
      downloadRoot: path.join(root, "downloads"),
      repositoryLockRoot: lockRoot,
      onEvent: (topic, payload) => events.push({ topic, payload }),
      upsertTicket: () => {},
      repairWorkspace: {
        async diff({ workspace }) {
          diffOrder.push(workspace.branch);
          return validDiff;
        },
      } as TaskRuntimeDeps["repairWorkspace"],
    };
    const registry = new TaskRegistry(deps, { maxConcurrentTasks: 3 });
    cleanup.push(() => {
      registry.pauseQueue();
      for (const runner of registry.list()) {
        if (runner.state.phase !== "DONE" && runner.state.phase !== "FAILED" && runner.state.status !== "ABORTED") {
          runner.abort("test cleanup");
        }
      }
    });

    registry.restorePersisted();
    await until(() => registry.get("CRASH")?.pending?.gate === "G2" && !registry.get("CRASH")?.isRunning);
    await until(() => registry.get("SIBLING-1")?.pending?.gate === "G2" && !registry.get("SIBLING-1")?.isRunning);

    expect(diffOrder.filter((branch) => branch === "CRASH")).toEqual(["CRASH"]);
    expect(diffOrder.filter((branch) => branch.startsWith("SIBLING-"))).toEqual(["SIBLING-1"]);
    expect(registry.get("CRASH")?.state).toMatchObject({ phase: "COMMITTED", nodeIndex: 9 });
    expect(registry.queueSnapshot().waitingLock).toEqual(["SIBLING-2"]);
    expect(lockOwner(lockRoot, lockKey)).toMatchObject({ pid: process.pid, taskId: "CRASH" });

    const crashG2Events = events.filter((event) => {
      if (event.topic !== "task.waiting_human" || !event.payload || typeof event.payload !== "object") return false;
      const payload = event.payload as { taskId?: unknown; gate?: unknown };
      return payload.taskId === "CRASH" && payload.gate === "G2";
    });
    expect(crashG2Events).toHaveLength(1);

    const audit = new AuditWriter(recoveredDb);
    const startedNodes = audit.query({ taskId: "CRASH", action: "node.started" })
      .map((row) => (JSON.parse(row.payload) as { node?: string }).node);
    expect(startedNodes.filter((node) => node === "N9 修复完成")).toHaveLength(2);
    expect(startedNodes.filter((node) => node === "N10 确认提交(G2)")).toHaveLength(1);
    expect(startedNodes.filter((node) => /^N[1-8] /.test(node ?? ""))).toEqual([]);
    expect(audit.query({ taskId: "CRASH", action: "waiting.human" })).toHaveLength(1);

    registry.get("SIBLING-1")!.pause();
    await until(() => registry.get("SIBLING-2")?.pending?.gate === "G2" && !registry.get("SIBLING-2")?.isRunning);
    expect(diffOrder.filter((branch) => branch.startsWith("SIBLING-"))).toEqual(["SIBLING-1", "SIBLING-2"]);
    if (childStderr !== "") expect(childStderr).toMatch(sqliteExperimentalWarning);
  }, 20_000);
});
