import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import {
  GateManager,
  type ApprovalRecord,
  type ApprovalStore,
  type TaskState,
} from "@jira/task-core";
import {
  TaskRegistry,
  TaskRunner,
  type PendingApproval,
  type TaskRuntimeDeps,
} from "../src/task-runner";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});

function approvalStore(
  records: Map<string, ApprovalRecord>,
  shouldFail?: (record: ApprovalRecord) => boolean,
): ApprovalStore {
  return {
    upsert(record) {
      if (shouldFail?.(record)) throw new Error("approval store unavailable");
      records.set(record.approvalId, structuredClone(record));
    },
    get(approvalId) {
      const record = records.get(approvalId);
      return record ? structuredClone(record) : undefined;
    },
    consume() {
      return false;
    },
  };
}

function setupCheckpointFailure(options: { now?: () => number; ttlSeconds?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "route-confirm-recovery-"));
  const db = openDatabase(path.join(root, "db.sqlite"));
  cleanup.push(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const tasks = new TaskDao(db);
  const tickets = new TicketDao(db);
  const audit = new AuditWriter(db);
  const approvals = new Map<string, ApprovalRecord>();
  const store = approvalStore(approvals);
  const taskId = "ROUTE-RECOVERY";
  const routePayload = {
    title: "确认 Agent 路由",
    reason: "自动路由已完成。可确认当前 Agent，或在此检查点人工改派后继续源码定位。",
    route: {
      agents: ["test-agent"],
      parallel: [],
      basis: "fixture route",
      confidence: 0.9,
      source: "l1",
      evidenceRefs: ["summary"],
      generation: 0,
    },
  };
  const gateAudit = ({ action, record }: { action: string; record?: ApprovalRecord }) =>
    audit.append({
      actor: action === "approval.approved" ? "human" : "system",
      action,
      taskId: record?.taskId,
      payload: { approvalId: record?.approvalId, kind: record?.kind, status: record?.status },
    });
  const gateOptions = {
    store,
    audit: gateAudit,
    ...(options.now ? { now: options.now } : {}),
    ...(options.ttlSeconds ? { approvalTtlSeconds: options.ttlSeconds } : {}),
  };
  const firstGate = new GateManager(gateOptions);
  const approval = firstGate.request(taskId, "ROUTE_CONFIRM", routePayload);
  const pending: PendingApproval = {
    approvalId: approval.approvalId,
    gate: "ROUTE_CONFIRM",
    payload: routePayload,
    createdAt: approval.createdAt,
    expiresAt: approval.expiresAt,
    binding: {
      taskId: approval.taskId,
      kind: approval.kind,
      payloadHash: approval.payloadHash,
    },
  };
  const output = {
    effectProtocolVersion: 1,
    effectAttempt: 0,
    runGeneration: 0,
    route: routePayload.route,
    evidence: { summary: "fixture", refs: ["ticket:description"] },
  };
  const updatedAt = "2026-09-17T00:00:00.000Z";
  tickets.upsert({
    key: taskId,
    title: taskId,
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
    created_at: updatedAt,
    updated_at: updatedAt,
  });
  tasks.upsert({
    id: taskId,
    ticket_key: taskId,
    phase: "ROUTING",
    queue_state: "RUNNING",
    workspace: null,
    source_repos: "[]",
    branch: null,
    node_index: 3,
    output_json: JSON.stringify(output),
    pending_json: JSON.stringify(pending),
    last_error: null,
    created_at: updatedAt,
    updated_at: updatedAt,
  });
  audit.append({ actor: "system", action: "route.decision", taskId, payload: routePayload.route });

  const route = vi.fn();
  const deps: TaskRuntimeDeps = {
    tasks,
    tickets,
    audit,
    gate: firstGate,
    downloadRoot: path.join(root, "downloads"),
    sourceRepositories: () => [],
    agentExecution: { route } as never,
    onEvent: () => {},
    upsertTicket: () => {},
  };
  const state: TaskState = {
    id: taskId,
    ticketKey: taskId,
    phase: "ROUTING",
    status: "RUNNING",
    nodeIndex: 3,
    updatedAt,
  };
  const runner = new TaskRunner(deps, state, {
    restored: true,
    output,
    pending,
    queueState: "RUNNING",
  });
  const originalUpsert = tasks.upsert.bind(tasks);
  let failCheckpoint = true;
  const upsert = vi.spyOn(tasks, "upsert").mockImplementation((row) => {
    if (failCheckpoint && row.id === taskId && row.node_index === 4 && row.pending_json === null) {
      failCheckpoint = false;
      throw new Error("task checkpoint unavailable");
    }
    originalUpsert(row);
  });

  return {
    approval,
    approvals,
    audit,
    deps,
    gateAudit,
    gateOptions,
    pending,
    route,
    runner,
    store,
    taskId,
    tasks,
    upsert,
  };
}

describe("ROUTE_CONFIRM checkpoint reconciliation", () => {
  it("restores a missing approval record with the original TTL and binding", () => {
    let now = 1_000;
    const fixture = setupCheckpointFailure({ now: () => now, ttlSeconds: 10 });
    fixture.upsert.mockRestore();
    fixture.approvals.delete(fixture.approval.approvalId);
    now = 5_000;

    const restartedGate = new GateManager(fixture.gateOptions);
    const restarted = new TaskRegistry({ ...fixture.deps, gate: restartedGate });
    cleanup.push(() => restarted.pauseQueue());
    restarted.restorePersisted();

    const restoredApproval = restartedGate.get(fixture.approval.approvalId);
    expect(restoredApproval).toMatchObject({
      status: "pending",
      createdAt: fixture.approval.createdAt,
      expiresAt: fixture.approval.expiresAt,
      payloadHash: fixture.approval.payloadHash,
    });
    expect(restarted.get(fixture.taskId)?.pending).toEqual(fixture.pending);
    expect(restarted.get(fixture.taskId)?.state.nodeIndex).toBe(3);
    expect(fixture.route).not.toHaveBeenCalled();
  });

  it("restores a missing expired approval without extending TTL or progressing to N5", () => {
    let now = 1_000;
    const fixture = setupCheckpointFailure({ now: () => now, ttlSeconds: 1 });
    fixture.upsert.mockRestore();
    fixture.approvals.delete(fixture.approval.approvalId);
    now = 2_100;

    const restartedGate = new GateManager(fixture.gateOptions);
    const restarted = new TaskRegistry({ ...fixture.deps, gate: restartedGate });
    cleanup.push(() => restarted.pauseQueue());
    restarted.restorePersisted();

    expect(restartedGate.get(fixture.approval.approvalId)).toMatchObject({
      status: "expired",
      createdAt: fixture.approval.createdAt,
      expiresAt: fixture.approval.expiresAt,
    });
    const restored = restarted.get(fixture.taskId)!;
    expect(restored.pending?.gate).toBe("ROUTE_CONFIRM");
    expect(restored.state.nodeIndex).toBe(3);
    expect(restored.output.routeConfirmationCheckpoint).toBeUndefined();
    expect(fixture.route).not.toHaveBeenCalled();
  });

  it("fails closed for a legacy missing-record checkpoint and does not reroute or progress to N5", () => {
    const fixture = setupCheckpointFailure();
    fixture.upsert.mockRestore();
    fixture.approvals.delete(fixture.approval.approvalId);
    const row = fixture.tasks.get(fixture.taskId)!;
    const legacyPending = {
      approvalId: fixture.pending.approvalId,
      gate: fixture.pending.gate,
      payload: fixture.pending.payload,
    };
    fixture.tasks.upsert({ ...row, pending_json: JSON.stringify(legacyPending) });

    const restarted = new TaskRegistry({
      ...fixture.deps,
      gate: new GateManager(fixture.gateOptions),
    });
    cleanup.push(() => restarted.pauseQueue());

    expect(() => restarted.restorePersisted()).toThrow(
      "缺少原始审批时限或绑定，不能恢复路由确认授权",
    );
    expect(fixture.tasks.get(fixture.taskId)?.node_index).toBe(3);
    expect(fixture.tasks.get(fixture.taskId)?.pending_json).toBe(JSON.stringify(legacyPending));
    expect(fixture.route).not.toHaveBeenCalled();
  });
  it("recovers a task-row write failure after durable approval and advances to N5 exactly once", async () => {
    const fixture = setupCheckpointFailure();

    await expect(
      fixture.runner.decide(fixture.approval.approvalId, "approve", undefined, "confirmed"),
    ).rejects.toThrow("task checkpoint unavailable");
    fixture.upsert.mockRestore();
    expect(fixture.approvals.get(fixture.approval.approvalId)?.status).toBe("approved");
    expect(fixture.tasks.get(fixture.taskId)?.node_index).toBe(3);
    expect(fixture.tasks.get(fixture.taskId)?.pending_json).toBe(JSON.stringify(fixture.pending));

    const restartedGate = new GateManager(fixture.gateOptions);
    const restarted = new TaskRegistry({ ...fixture.deps, gate: restartedGate });
    cleanup.push(() => restarted.pauseQueue());
    restarted.restorePersisted();
    const restored = restarted.get(fixture.taskId)!;

    await vi.waitFor(() => expect(restored.pending?.gate).toBe("SOURCE_CONFIG"));
    expect(restored.state.nodeIndex).toBe(4);
    expect(fixture.route).not.toHaveBeenCalled();
    expect(fixture.audit.query({ taskId: fixture.taskId, action: "route.decision" })).toHaveLength(
      1,
    );
    expect(
      fixture.audit.query({ taskId: fixture.taskId, action: "approval.approved" }),
    ).toHaveLength(1);
    expect(fixture.audit.query({ taskId: fixture.taskId, action: "route.confirmed" })).toHaveLength(
      1,
    );
    expect(restored.output.approvedGates).toMatchObject({
      ROUTE_CONFIRM: {
        approvalId: fixture.approval.approvalId,
        payloadHash: fixture.approvals.get(fixture.approval.approvalId)?.payloadHash,
      },
    });
    expect(fixture.tasks.get(fixture.taskId)?.node_index).toBe(4);
    expect(JSON.parse(fixture.tasks.get(fixture.taskId)!.pending_json!)).toMatchObject({
      gate: "SOURCE_CONFIG",
    });

    const secondRestart = new TaskRegistry({
      ...fixture.deps,
      gate: new GateManager(fixture.gateOptions),
    });
    cleanup.push(() => secondRestart.pauseQueue());
    secondRestart.restorePersisted();
    expect(secondRestart.get(fixture.taskId)?.pending?.gate).toBe("SOURCE_CONFIG");
    expect(fixture.route).not.toHaveBeenCalled();
    expect(fixture.audit.query({ taskId: fixture.taskId, action: "route.confirmed" })).toHaveLength(
      1,
    );
    const sourceConfigCreations = fixture.audit
      .query({ taskId: fixture.taskId, action: "approval.created" })
      .filter((row) => {
        try {
          return (JSON.parse(row.payload) as { kind?: unknown }).kind === "SOURCE_CONFIG";
        } catch {
          return false;
        }
      });
    expect(sourceConfigCreations).toHaveLength(1);
  });

  it("keeps an approved-but-uncheckpointed route at N4 after TTL, including expiration write failure and restart", async () => {
    let now = 1_000;
    const fixture = setupCheckpointFailure({ now: () => now, ttlSeconds: 1 });

    await expect(
      fixture.runner.decide(fixture.approval.approvalId, "approve", undefined, "confirmed"),
    ).rejects.toThrow("task checkpoint unavailable");
    fixture.upsert.mockRestore();
    expect(fixture.approvals.get(fixture.approval.approvalId)?.status).toBe("approved");
    now = 2_100;

    let failExpirationPersist = true;
    const failingStore = approvalStore(fixture.approvals, (record) => {
      if (record.status !== "expired" || !failExpirationPersist) return false;
      failExpirationPersist = false;
      return true;
    });
    const failedRestart = new TaskRegistry({
      ...fixture.deps,
      gate: new GateManager({
        store: failingStore,
        audit: fixture.gateAudit,
        now: () => now,
        approvalTtlSeconds: 1,
      }),
    });
    cleanup.push(() => failedRestart.pauseQueue());
    expect(() => failedRestart.restorePersisted()).toThrow("approval store unavailable");
    expect(fixture.approvals.get(fixture.approval.approvalId)?.status).toBe("approved");
    expect(fixture.tasks.get(fixture.taskId)?.node_index).toBe(3);
    expect(fixture.tasks.get(fixture.taskId)?.pending_json).toBe(JSON.stringify(fixture.pending));

    const restarted = new TaskRegistry({
      ...fixture.deps,
      gate: new GateManager({
        store: fixture.store,
        audit: fixture.gateAudit,
        now: () => now,
        approvalTtlSeconds: 1,
      }),
    });
    cleanup.push(() => restarted.pauseQueue());
    restarted.restorePersisted();
    const restored = restarted.get(fixture.taskId)!;

    expect(fixture.approvals.get(fixture.approval.approvalId)?.status).toBe("expired");
    expect(restored.state.nodeIndex).toBe(3);
    expect(restored.pending?.gate).toBe("ROUTE_CONFIRM");
    expect(restored.output.routeConfirmationCheckpoint).toBeUndefined();
    expect(restored.output.approvedGates).toBeUndefined();
    expect(fixture.tasks.get(fixture.taskId)?.node_index).toBe(3);
    expect(fixture.tasks.get(fixture.taskId)?.pending_json).toBe(JSON.stringify(fixture.pending));
    expect(fixture.audit.query({ taskId: fixture.taskId, action: "route.confirmed" })).toHaveLength(
      0,
    );
    expect(fixture.route).not.toHaveBeenCalled();
  });
});
