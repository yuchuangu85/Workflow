import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao, type TaskSessionRow } from "@jira/core-storage";
import { GateManager } from "@jira/task-core";
import { RuntimeTaskRecoveryValidator } from "../src/task-recovery";
import { TaskRegistry, type TaskRuntimeDeps } from "../src/task-runner";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const repositoryRoot = path.resolve(packageRoot, "../..");
const taskRunnerModule = path.join(packageRoot, "src", "task-runner.ts");
const taskEffectsModule = path.join(packageRoot, "src", "task-effects.ts");
const coreStorageModule = path.join(repositoryRoot, "packages", "core-storage", "src", "index.ts");
const taskCoreModule = path.join(repositoryRoot, "packages", "task-core", "src", "index.ts");
const children = new Set<ChildProcess>();
const cleanup: Array<() => void | Promise<void>> = [];
const sqliteWarning = /ExperimentalWarning: SQLite is an experimental feature/;

const runnerChildSource = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { AuditWriter, openDatabase, TaskDao, TicketDao } = require(process.env.CORE_STORAGE_MODULE);
const { GateManager } = require(process.env.TASK_CORE_MODULE);
const { TaskRegistry } = require(process.env.TASK_RUNNER_MODULE);
const db = openDatabase(process.env.DB_FILE);
const registry = new TaskRegistry({
  tasks: new TaskDao(db), tickets: new TicketDao(db), audit: new AuditWriter(db), gate: new GateManager(),
  downloadRoot: path.join(process.env.ROOT, "downloads"), repositoryLockRoot: process.env.LOCK_ROOT,
  onEvent: () => {}, upsertTicket: () => {},
  repairWorkspace: { async diff() { fs.writeFileSync(process.env.MARKER_FILE, "entered"); await new Promise(() => {}); } },
});
registry.restorePersisted();
process.stdin.resume();
`;

const effectChildSource = String.raw`
const fs = require("node:fs");
const { openDatabase, TaskDao } = require(process.env.CORE_STORAGE_MODULE);
const { TaskEffects } = require(process.env.TASK_EFFECTS_MODULE);
const db = openDatabase(process.env.DB_FILE);
process.stdin.resume();
new TaskEffects(new TaskDao(db), process.env.TASK_ID).run({
  kind: process.env.EFFECT_KIND,
  request: JSON.parse(process.env.EFFECT_REQUEST),
  checkpoint: JSON.parse(process.env.EFFECT_CHECKPOINT),
  execute: async operationKey => {
    fs.appendFileSync(process.env.RECEIPT_FILE, operationKey + "\n");
    fs.writeFileSync(process.env.MARKER_FILE, "sent");
    await new Promise(() => {});
  },
}).catch(error => { console.error(error); process.exit(92); });
`;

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

function workspace(repository: string, taskId: string) {
  return {
    repositoryId: repository,
    sourcePath: repository,
    workspace: repository,
    branch: `workflow/${taskId}`,
    baseHead: "b".repeat(40),
    remote: "origin",
    remoteUrl: "file:///tmp/workflow-crash-matrix-remote.git",
  };
}

const diff = {
  patch: "diff --git a/a.ts b/a.ts\n",
  stat: "1 file changed",
  files: ["a.ts"],
  nameStatus: "M\ta.ts",
  sha256: "d".repeat(64),
};

function seedTask(input: {
  dbFile: string;
  taskId: string;
  phase: TaskSessionRow["phase"];
  nodeIndex: number;
  output: Record<string, unknown>;
}): void {
  const db = openDatabase(input.dbFile);
  const tickets = new TicketDao(db);
  const tasks = new TaskDao(db);
  tickets.upsert(ticket(input.taskId));
  tasks.upsert({
    id: input.taskId,
    ticket_key: input.taskId,
    phase: input.phase,
    queue_state: "RUNNING",
    workspace: typeof (input.output.repairWorkspace as { workspace?: unknown } | undefined)?.workspace === "string"
      ? (input.output.repairWorkspace as { workspace: string }).workspace
      : null,
    source_repos: "[]",
    branch: typeof (input.output.repairWorkspace as { branch?: unknown } | undefined)?.branch === "string"
      ? (input.output.repairWorkspace as { branch: string }).branch
      : null,
    node_index: input.nodeIndex,
    output_json: JSON.stringify(input.output),
    pending_json: null,
    last_error: null,
    created_at: "2026-09-14T00:00:00Z",
    updated_at: "2026-09-14T00:00:00Z",
  });
  db.close();
}

function createFixture(prefix: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repository = path.join(root, "repository");
  fs.mkdirSync(path.join(repository, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repository, "a.ts"), "export const value = 1;\n");
  const fixture = {
    root,
    repository,
    dbFile: path.join(root, "db.sqlite"),
    lockRoot: path.join(root, "locks"),
    markerFile: path.join(root, "child-ready"),
    receiptFile: path.join(root, "external-receipt.txt"),
    tsconfigFile: path.join(root, "tsx-source-paths.json"),
  };
  fs.writeFileSync(fixture.tsconfigFile, JSON.stringify({
    extends: path.join(repositoryRoot, "tsconfig.base.json"),
    compilerOptions: { baseUrl: repositoryRoot, paths: { "@jira/*": ["packages/*/src/index.ts"] } },
  }));
  cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
  return fixture;
}

function spawnTsx(source: string, env: Record<string, string>): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", "-e", source], {
    cwd: packageRoot,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(child);
  child.once("exit", () => children.delete(child));
  return child;
}

async function killAfterMarker(child: ChildProcess, markerFile: string): Promise<string> {
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
  await vi.waitFor(() => expect(fs.existsSync(markerFile)).toBe(true), { timeout: 10_000, interval: 10 });
  expect(child.exitCode).toBeNull();
  child.kill("SIGKILL");
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  expect(child.signalCode).toBe("SIGKILL");
  return stderr;
}

function receiptLines(file: string): string[] {
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean);
}

function baseOutput(repository: string, taskId: string): Record<string, unknown> {
  return {
    effectProtocolVersion: 1,
    effectAttempt: 0,
    sourceRepository: { id: repository, path: repository },
    plan: { summary: "matrix", files: ["a.ts"], patch: diff.patch },
    repairWorkspace: workspace(repository, taskId),
    patch: diff,
  };
}

function runtimeDeps(dbFile: string, root: string, additions: Partial<TaskRuntimeDeps>): { db: ReturnType<typeof openDatabase>; deps: TaskRuntimeDeps } {
  const db = openDatabase(dbFile);
  const deps: TaskRuntimeDeps = {
    tasks: new TaskDao(db),
    tickets: new TicketDao(db),
    audit: new AuditWriter(db),
    gate: new GateManager(),
    downloadRoot: path.join(root, "downloads"),
    repositoryLockRoot: path.join(root, "locks"),
    onEvent: () => {},
    upsertTicket: () => {},
    ...additions,
  };
  return { db, deps };
}

async function crashPendingEffect(input: {
  fixture: ReturnType<typeof createFixture>;
  taskId: string;
  kind: string;
  request: unknown;
  phase: string;
  nodeIndex: number;
}): Promise<void> {
  const child = spawnTsx(effectChildSource, {
    TSX_TSCONFIG_PATH: input.fixture.tsconfigFile,
    DB_FILE: input.fixture.dbFile,
    MARKER_FILE: input.fixture.markerFile,
    RECEIPT_FILE: input.fixture.receiptFile,
    TASK_ID: input.taskId,
    EFFECT_KIND: input.kind,
    EFFECT_REQUEST: JSON.stringify(input.request),
    EFFECT_CHECKPOINT: JSON.stringify({ phase: input.phase, nodeIndex: input.nodeIndex }),
    TASK_EFFECTS_MODULE: taskEffectsModule,
    CORE_STORAGE_MODULE: coreStorageModule,
  });
  const stderr = await killAfterMarker(child, input.fixture.markerFile);
  if (stderr !== "") expect(stderr).toMatch(sqliteWarning);
  expect(receiptLines(input.fixture.receiptFile)).toEqual([`${input.taskId}:0:${input.kind}`]);
}

function stopRegistry(registry: TaskRegistry): void {
  registry.pauseQueue();
  for (const runner of registry.list()) {
    if (runner.state.phase !== "DONE" && runner.state.phase !== "FAILED" && runner.state.status !== "ABORTED") {
      runner.abort("test cleanup");
    }
  }
}

afterEach(async () => {
  const pending = [...children];
  for (const child of pending) child.kill("SIGKILL");
  await Promise.all(pending.map((child) => new Promise<void>((resolve) => child.once("exit", () => resolve()))));
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

describe("TODO-P1-07 SIGKILL/restart recovery matrix", () => {
  it("continues the ordinary N9 checkpoint and does not replay completed N1-N8", async () => {
    const f = createFixture("task-recovery-node-");
    const taskId = "NODE-9";
    seedTask({ dbFile: f.dbFile, taskId, phase: "FIXING", nodeIndex: 8, output: baseOutput(f.repository, taskId) });

    const child = spawnTsx(runnerChildSource, {
      TSX_TSCONFIG_PATH: f.tsconfigFile,
      ROOT: f.root,
      DB_FILE: f.dbFile,
      LOCK_ROOT: f.lockRoot,
      MARKER_FILE: f.markerFile,
      TASK_RUNNER_MODULE: taskRunnerModule,
      CORE_STORAGE_MODULE: coreStorageModule,
      TASK_CORE_MODULE: taskCoreModule,
    });
    const stderr = await killAfterMarker(child, f.markerFile);
    if (stderr !== "") expect(stderr).toMatch(sqliteWarning);

    const resumedDiff = vi.fn(async () => diff);
    const { db, deps } = runtimeDeps(f.dbFile, f.root, {
      repairWorkspace: { diff: resumedDiff } as TaskRuntimeDeps["repairWorkspace"],
    });
    cleanup.push(() => db.close());
    const registry = new TaskRegistry(deps);
    cleanup.push(() => stopRegistry(registry));
    registry.restorePersisted();

    await vi.waitFor(() => expect(registry.get(taskId)?.pending?.gate).toBe("G2"), { timeout: 10_000 });
    expect(resumedDiff).toHaveBeenCalledTimes(1);
    expect(registry.get(taskId)?.state).toMatchObject({ phase: "COMMITTED", nodeIndex: 9 });
    const started = deps.audit.query({ taskId, action: "node.started" })
      .map((row) => (JSON.parse(row.payload) as { node?: string }).node);
    expect(started.filter((node) => node === "N9 修复完成")).toHaveLength(2);
    expect(started.filter((node) => node === "N10 确认提交(G2)")).toHaveLength(1);
    expect(started.filter((node) => /^N[1-8] /.test(node ?? ""))).toEqual([]);
  }, 20_000);

  it("N8 pending repair-patch fails closed to manual review after SIGKILL", async () => {
    const f = createFixture("task-recovery-n8-");
    const taskId = "N8-PATCH";
    const output = baseOutput(f.repository, taskId);
    delete output.repairWorkspace;
    delete output.patch;
    seedTask({ dbFile: f.dbFile, taskId, phase: "REVIEWING", nodeIndex: 7, output });
    await crashPendingEffect({
      fixture: f,
      taskId,
      kind: "repair-patch",
      request: { repository: output.sourceRepository, files: ["a.ts"], patch: diff.patch },
      phase: "REVIEWING",
      nodeIndex: 7,
    });

    const applyPatch = vi.fn();
    const { db, deps } = runtimeDeps(f.dbFile, f.root, {
      repairWorkspace: { applyPatch } as TaskRuntimeDeps["repairWorkspace"],
    });
    cleanup.push(() => db.close());
    deps.recoveryValidator = new RuntimeTaskRecoveryValidator({ tasks: deps.tasks });
    const registry = new TaskRegistry(deps);
    cleanup.push(() => stopRegistry(registry));
    registry.restorePersisted();

    await vi.waitFor(() => expect(registry.get(taskId)?.state.phase).toBe("FAILED"));
    const runner = registry.get(taskId)!;
    expect(runner.state.lastError).toMatch(/恢复需要人工处理.*补丁应用/);
    expect(runner.output.recovery).toMatchObject({ state: "manual_required" });
    expect(applyPatch).not.toHaveBeenCalled();
    expect(deps.tasks.effect(taskId, "repair-patch")?.status).toBe("pending");
    expect(receiptLines(f.receiptFile)).toHaveLength(1);
  }, 20_000);

  it.each([
    { node: "N11", kind: "commit", phase: "COMMITTED", nodeIndex: 10 },
    { node: "N13", kind: "push", phase: "RESOLVED_LOCAL", nodeIndex: 12 },
    { node: "N16", kind: "jira-transition", phase: "TRANSITIONING", nodeIndex: 15 },
  ] as const)("$node pending $kind uses readback after SIGKILL and never invokes a second sender", async ({ kind, phase, nodeIndex }) => {
    const f = createFixture(`task-recovery-${kind}-`);
    const taskId = kind === "commit" ? "N11-COMMIT" : kind === "push" ? "N13-PUSH" : "N16-JIRA";
    const output = baseOutput(f.repository, taskId);
    const prepared = output.repairWorkspace as ReturnType<typeof workspace>;
    const commit = { hash: "c".repeat(40), shortHash: "c".repeat(8), subject: "fix", message: "fix", branch: prepared.branch };
    const pushed = { remote: prepared.remote, branch: prepared.branch, commitHash: commit.hash, pushedAt: "2026-09-14T00:00:00Z" };
    if (kind !== "commit") output.commit = commit;
    if (kind === "jira-transition") {
      output.push = pushed;
      output.validation = { passed: true, commands: [] };
      output.walkOrderRequest = { taskId, key: taskId, transitionId: "21", resolution: "Fixed", comment: "done", fixVersions: ["1.0"] };
    }
    const request = kind === "commit"
      ? { workspace: prepared, message: `fix(${taskId}): matrix`, files: ["a.ts"], patchSha256: diff.sha256 }
      : kind === "push"
        ? { workspace: prepared, remote: prepared.remote, branch: prepared.branch, commitHash: commit.hash }
        : { key: taskId, transitionId: "21", resolution: "Fixed", comment: "done", fixVersions: ["1.0"] };
    seedTask({ dbFile: f.dbFile, taskId, phase, nodeIndex, output });
    await crashPendingEffect({ fixture: f, taskId, kind, request, phase, nodeIndex });

    const commitSender = vi.fn();
    const pushSender = vi.fn();
    const jiraSender = vi.fn();
    const reconcileCommit = vi.fn(async () => commit);
    const reconcilePush = vi.fn(async () => pushed);
    const reconcileTransition = vi.fn(async () => ({ key: taskId, status: "Done" }));
    const validateRecovery = vi.fn(async () => undefined);
    const getIssue = vi.fn(async () => ticket(taskId));
    const { db, deps } = runtimeDeps(f.dbFile, f.root, {
      repairWorkspace: {
        validateRecovery,
        reconcileCommit,
        reconcilePush,
        commit: commitSender,
        push: pushSender,
      } as TaskRuntimeDeps["repairWorkspace"],
      ticketSource: { getIssue },
      workflow: { transition: jiraSender, reconcileTransition } as TaskRuntimeDeps["workflow"],
      validationCommands: () => [],
      validationRunner: { run: async () => ({ passed: true, commands: [] }) },
    });
    cleanup.push(() => db.close());
    deps.recoveryValidator = new RuntimeTaskRecoveryValidator({
      tasks: deps.tasks,
      repairWorkspace: deps.repairWorkspace,
      ticketSource: deps.ticketSource,
      workflow: deps.workflow,
    });
    const registry = new TaskRegistry(deps);
    cleanup.push(() => stopRegistry(registry));
    registry.restorePersisted();

    if (kind === "commit") {
      await vi.waitFor(() => expect(registry.get(taskId)?.pending?.gate).toBe("G3"), { timeout: 10_000 });
      expect(registry.get(taskId)?.output.commit).toEqual(commit);
    } else if (kind === "push") {
      await vi.waitFor(() => expect(registry.get(taskId)?.pending?.gate).toBe("VERIFY"), { timeout: 10_000 });
      expect(registry.get(taskId)?.output.push).toEqual(pushed);
    } else {
      await vi.waitFor(() => expect(registry.get(taskId)?.state.phase).toBe("DONE"), { timeout: 10_000 });
      expect(registry.get(taskId)?.output.walkOrder).toEqual({ key: taskId, status: "Done" });
    }

    expect(commitSender).not.toHaveBeenCalled();
    expect(pushSender).not.toHaveBeenCalled();
    expect(jiraSender).not.toHaveBeenCalled();
    expect(deps.tasks.effect(taskId, kind)?.status).toBe("completed");
    expect(receiptLines(f.receiptFile)).toHaveLength(1);
    if (kind === "commit") expect(reconcileCommit).toHaveBeenCalledTimes(2);
    if (kind === "push") expect(reconcilePush).toHaveBeenCalledTimes(2);
    if (kind === "jira-transition") expect(reconcileTransition).toHaveBeenCalledTimes(2);
  }, 20_000);
});
