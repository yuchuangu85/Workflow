import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import type { JiraTicket } from "@jira/jira-client";
import { GateManager } from "@jira/task-core";
import type { JiraWorkflowService, TaskState, WalkOrderResult } from "@jira/task-core";
import { TaskRunner, type TaskRuntimeDeps } from "../src/task-runner";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function ticket(key: string): JiraTicket {
  return {
    key,
    title: key,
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
    descriptionMd: "",
    environment: null,
    url: "",
    createdAt: "2026-09-11T00:00:00.000Z",
    updatedAt: "2026-09-11T00:00:00.000Z",
  };
}

function createFixture(workflow?: JiraWorkflowService) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jira-cancellation-p1-"));
  const db = openDatabase(path.join(dir, "task.db"));
  const tickets = new TicketDao(db);
  const tasks = new TaskDao(db);
  const audit = new AuditWriter(db);
  const gate = new GateManager();
  const key = "MX-CANCEL-P1";
  const jiraTicket = ticket(key);
  tickets.upsert({
    ...jiraTicket,
    components: "[]",
    labels: "[]",
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: "",
    created_at: jiraTicket.createdAt!,
    updated_at: jiraTicket.updatedAt,
  });
  const deps: TaskRuntimeDeps = {
    tickets,
    tasks,
    audit,
    gate,
    workflow,
    downloadRoot: dir,
    sourceRepositories: () => [],
    onEvent: () => undefined,
    upsertTicket: () => undefined,
  };
  return { dir, db, tasks, gate, key, deps };
}

function transitioningState(key: string): TaskState {
  return {
    id: `task-${key}`,
    ticketKey: key,
    phase: "TRANSITIONING",
    status: "RUNNING",
    nodeIndex: 15,
    updatedAt: "2026-09-11T00:00:00.000Z",
  };
}

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

describe("TaskRunner Jira cancellation P1", () => {
  it("aborts the active N16 request, keeps the effect pending, and never advances to DONE or replays it", async () => {
    const pending = deferred<WalkOrderResult>();
    let receivedSignal: AbortSignal | undefined;
    const transition = vi.fn(async (request: { signal?: AbortSignal }) => {
      receivedSignal = request.signal;
      return pending.promise;
    });
    const reconcileTransition = vi.fn(async () => null);
    const workflow = { transition, reconcileTransition } as unknown as JiraWorkflowService;
    const fixture = createFixture(workflow);
    cleanup.push(() => {
      fixture.db.close();
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    });
    const order = {
      taskId: `task-${fixture.key}`,
      key: fixture.key,
      transitionId: "21",
      resolution: "Fixed",
      approvalId: "ap-g4",
    };
    const runner = new TaskRunner(fixture.deps, transitioningState(fixture.key), {
      queueState: "RUNNING",
      output: {
        effectProtocolVersion: 1,
        effectAttempt: 0,
        validation: { passed: true },
        commit: { hash: "c".repeat(40) },
        push: { commitHash: "c".repeat(40) },
        walkOrderRequest: order,
      },
    });

    const flight = runner.start();
    await vi.waitFor(() => expect(transition).toHaveBeenCalledTimes(1));
    expect(receivedSignal).toBeInstanceOf(AbortSignal);

    runner.abort("用户中止走单");
    expect(receivedSignal?.aborted).toBe(true);
    pending.resolve({
      key: fixture.key,
      transitionId: "21",
      previousStatus: "Open",
      status: "Resolved",
      applied: true,
    });
    await flight;

    expect(runner.state).toMatchObject({ phase: "TRANSITIONING", status: "ABORTED" });
    expect(fixture.tasks.effect(runner.state.id, "jira-transition")).toMatchObject({
      status: "pending",
      result_json: null,
    });

    runner.retry();
    runner.queueState = "RUNNING";
    await runner.start();
    expect(transition).toHaveBeenCalledTimes(1);
    expect(reconcileTransition).toHaveBeenCalledTimes(1);
    expect(runner.state.phase).toBe("FAILED");
  });

  it("does not cancel N16 when pause only waits for the active node to settle", async () => {
    const pending = deferred<WalkOrderResult>();
    let receivedSignal: AbortSignal | undefined;
    const workflow = {
      transition: vi.fn(async (request: { signal?: AbortSignal }) => {
        receivedSignal = request.signal;
        return pending.promise;
      }),
      reconcileTransition: vi.fn(async () => null),
    } as unknown as JiraWorkflowService;
    const fixture = createFixture(workflow);
    cleanup.push(() => {
      fixture.db.close();
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    });
    const runner = new TaskRunner(fixture.deps, transitioningState(fixture.key), {
      queueState: "RUNNING",
      output: {
        effectProtocolVersion: 1,
        effectAttempt: 0,
        validation: { passed: true },
        commit: { hash: "d".repeat(40) },
        push: { commitHash: "d".repeat(40) },
        walkOrderRequest: {
          key: fixture.key,
          transitionId: "21",
          approvalId: "ap-g4-pause",
        },
      },
    });

    const flight = runner.start();
    await vi.waitFor(() => expect(receivedSignal).toBeInstanceOf(AbortSignal));
    runner.pause();
    expect(receivedSignal?.aborted).toBe(false);
    pending.resolve({
      key: fixture.key,
      transitionId: "21",
      previousStatus: "Open",
      status: "Resolved",
      applied: true,
    });
    await flight;

    expect(runner.state).toMatchObject({ phase: "DONE", status: "RUNNING" });
    expect(fixture.tasks.effect(runner.state.id, "jira-transition")?.status).toBe("completed");
  });

  it("rejects a G4 transition with unsupported required fields before approving the gate", async () => {
    const fixture = createFixture();
    cleanup.push(() => {
      fixture.db.close();
      fs.rmSync(fixture.dir, { recursive: true, force: true });
    });
    const state = transitioningState(fixture.key);
    state.nodeIndex = 14;
    const approvalId = "ap-g4-unsupported";
    const runner = new TaskRunner(fixture.deps, state, {
      queueState: "RUNNING",
      pending: {
        approvalId,
        gate: "G4",
        payload: {
          transitions: [
            { id: "21", name: "Resolve", requiredFields: ["resolution", "customfield_12345"] },
          ],
        },
      },
      output: { effectProtocolVersion: 1, effectAttempt: 0 },
    });

    await expect(
      runner.decide(approvalId, "approve", { transitionId: "21", resolution: "Fixed" }),
    ).rejects.toThrow("customfield_12345");

    expect(fixture.gate.get(approvalId)?.status).toBe("pending");
    expect(runner.pending?.approvalId).toBe(approvalId);
  });
});
