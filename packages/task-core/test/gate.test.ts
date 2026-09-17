import { describe, expect, it } from "vitest";
import {
  approvalPayloadHash,
  GateManager,
  type ApprovalRecord,
  type ApprovalStore,
} from "../src/gate";
import { TypedError } from "@jira/shared-ipc";

describe("Gate（S12）", () => {
  it("请求/审批/驳回 + 重复处理拒绝", () => {
    const gate = new GateManager();
    const rec = gate.request("t1", "G1", { diff: "x" });
    expect(rec.status).toBe("pending");
    expect(gate.approve(rec.approvalId, "ok").status).toBe("approved");
    expect(() => gate.reject(rec.approvalId)).toThrow(TypedError);
  });

  it("TTL 过期拒绝（E_GATE_REQUIRED）", () => {
    let now = 1000;
    const gate = new GateManager({ approvalTtlSeconds: 10, now: () => now });
    const rec = gate.request("t1", "G4", {});
    now = 1000 + 11 * 1000;
    expect(() => gate.approve(rec.approvalId)).toThrow(TypedError);
  });

  it("审批持久化失败时保留 pending，可安全重试且不重复批准审计", () => {
    const stored = new Map<string, ApprovalRecord>();
    let failApprovalPersist = true;
    const actions: string[] = [];
    const store: ApprovalStore = {
      upsert(record) {
        if (record.status === "approved" && failApprovalPersist) {
          failApprovalPersist = false;
          throw new Error("approval store unavailable");
        }
        stored.set(record.approvalId, structuredClone(record));
      },
      get: (approvalId) => stored.get(approvalId),
      consume: () => false,
    };
    const gate = new GateManager({ store, audit: ({ action }) => actions.push(action) });
    const rec = gate.request("task-1", "ROUTE_CONFIRM", { route: ["agent-a"] });

    expect(() => gate.approve(rec.approvalId, "confirm")).toThrow("approval store unavailable");
    expect(gate.get(rec.approvalId)?.status).toBe("pending");
    expect(stored.get(rec.approvalId)?.status).toBe("pending");
    expect(actions.filter((action) => action === "approval.approved")).toHaveLength(0);

    expect(gate.approve(rec.approvalId, "confirm").status).toBe("approved");
    expect(stored.get(rec.approvalId)?.status).toBe("approved");
    expect(actions.filter((action) => action === "approval.approved")).toHaveLength(1);
  });

  it("恢复持久化失败不留下本地幽灵记录，且拒绝错绑 pending", () => {
    const stored = new Map<string, ApprovalRecord>();
    let failPersist = true;
    const store: ApprovalStore = {
      upsert(record) {
        if (failPersist) {
          failPersist = false;
          throw new Error("restore store unavailable");
        }
        stored.set(record.approvalId, structuredClone(record));
      },
      get: (approvalId) => stored.get(approvalId),
      consume: () => false,
    };
    const gate = new GateManager({ store });
    const input = {
      approvalId: "route-restore",
      taskId: "task-1",
      kind: "ROUTE_CONFIRM" as const,
      payload: { route: ["agent-a"] },
    };

    expect(() => gate.restorePending(input)).toThrow("restore store unavailable");
    expect(gate.get(input.approvalId)).toBeUndefined();
    expect(gate.restorePending(input).status).toBe("pending");
    expect(() => gate.restorePending({ ...input, taskId: "task-2" })).toThrow(
      "恢复的审批绑定与持久化记录不匹配",
    );
  });

  it("严格恢复缺失的路由确认记录时保留原始时限和绑定", () => {
    let now = 1_000;
    const gate = new GateManager({ approvalTtlSeconds: 60, now: () => now });
    const payload = { route: ["agent-a"] };
    const payloadHash = approvalPayloadHash(payload);

    now = 5_000;
    const restored = gate.restorePending({
      approvalId: "route-checkpoint",
      taskId: "task-1",
      kind: "ROUTE_CONFIRM",
      payload,
      createdAt: 1_000,
      expiresAt: 11_000,
      payloadHash,
      requireAuthoritativeMetadata: true,
    });

    expect(restored).toMatchObject({ createdAt: 1_000, expiresAt: 11_000, payloadHash });
  });

  it("严格恢复缺失的旧路由确认记录时拒绝生成新授权", () => {
    const gate = new GateManager({ now: () => 5_000 });
    expect(() =>
      gate.restorePending({
        approvalId: "legacy-route-checkpoint",
        taskId: "task-1",
        kind: "ROUTE_CONFIRM",
        payload: { route: ["agent-a"] },
        requireAuthoritativeMetadata: true,
      }),
    ).toThrow("缺少原始审批时限或绑定，不能恢复路由确认授权");
    expect(gate.get("legacy-route-checkpoint")).toBeUndefined();
  });

  it.each([
    ["pending", false],
    ["approved", true],
  ] as const)("恢复时会持久化已过期的 %s 审批", (_status, approve) => {
    let now = 1_000;
    const stored = new Map<string, ApprovalRecord>();
    const store: ApprovalStore = {
      upsert(record) {
        stored.set(record.approvalId, structuredClone(record));
      },
      get(approvalId) {
        const record = stored.get(approvalId);
        return record ? structuredClone(record) : undefined;
      },
      consume: () => false,
    };
    const first = new GateManager({ approvalTtlSeconds: 1, now: () => now, store });
    const record = first.request("task-1", "ROUTE_CONFIRM", { route: ["agent-a"] });
    if (approve) first.approve(record.approvalId, "confirmed");

    now = 2_100;
    const restarted = new GateManager({ approvalTtlSeconds: 1, now: () => now, store });
    const restored = restarted.restorePending({
      approvalId: record.approvalId,
      taskId: "task-1",
      kind: "ROUTE_CONFIRM",
      payload: record.payload,
    });

    expect(restored.status).toBe("expired");
    expect(stored.get(record.approvalId)).toMatchObject({
      status: "expired",
      decidedAt: now,
    });
  });

  it("恢复过期状态持久化失败时不留下本地幽灵状态，重启可安全重试", () => {
    let now = 1_000;
    let failExpirationPersist = false;
    const stored = new Map<string, ApprovalRecord>();
    const store: ApprovalStore = {
      upsert(record) {
        if (record.status === "expired" && failExpirationPersist) {
          failExpirationPersist = false;
          throw new Error("expiration store unavailable");
        }
        stored.set(record.approvalId, structuredClone(record));
      },
      get(approvalId) {
        const record = stored.get(approvalId);
        return record ? structuredClone(record) : undefined;
      },
      consume: () => false,
    };
    const first = new GateManager({ approvalTtlSeconds: 1, now: () => now, store });
    const record = first.request("task-1", "ROUTE_CONFIRM", { route: ["agent-a"] });
    first.approve(record.approvalId, "confirmed");
    now = 2_100;
    failExpirationPersist = true;

    const failedRestart = new GateManager({ approvalTtlSeconds: 1, now: () => now, store });
    expect(() =>
      failedRestart.restorePending({
        approvalId: record.approvalId,
        taskId: "task-1",
        kind: "ROUTE_CONFIRM",
        payload: record.payload,
      }),
    ).toThrow("expiration store unavailable");
    expect(stored.get(record.approvalId)?.status).toBe("approved");

    const successfulRestart = new GateManager({ approvalTtlSeconds: 1, now: () => now, store });
    expect(
      successfulRestart.restorePending({
        approvalId: record.approvalId,
        taskId: "task-1",
        kind: "ROUTE_CONFIRM",
        payload: record.payload,
      }).status,
    ).toBe("expired");
    expect(stored.get(record.approvalId)?.status).toBe("expired");
  });

  it("日志下载与分析确认和四道审批门禁均独立记录", () => {
    const gate = new GateManager();
    for (const k of [
      "LOG_DOWNLOAD_DECISION",
      "LOG_DOWNLOAD",
      "LOG_ANALYSIS",
      "ROUTE_CONFIRM",
      "SOURCE_CONFIG",
      "SOURCE_SELECT",
      "SOURCE_LOCATE_CONFIRM",
      "G1",
      "G2",
      "G3",
      "G4",
    ] as const) {
      expect(gate.request("t1", k, {}).kind).toBe(k);
    }
  });
});

describe("Gate G4 绑定与一次性消费（P0-02）", () => {
  function bound(gate: GateManager, taskId = "task-1", transitionId = "21") {
    const payload = { key: "MX-1", transitionId, comment: "fixed" };
    const rec = gate.request(taskId, "G4", { title: "走单" });
    gate.approve(rec.approvalId, "确认", {
      taskId,
      kind: "G4",
      ticketKey: "MX-1",
      transitionId,
      payload,
    });
    return { rec, payload };
  }

  it("G4 绑定 taskId/ticketKey/transitionId/payloadHash，消费后不可重放", () => {
    const gate = new GateManager();
    const { rec, payload } = bound(gate);
    const expected = {
      taskId: "task-1",
      kind: "G4" as const,
      ticketKey: "MX-1",
      transitionId: "21",
      payloadHash: gate.get(rec.approvalId)!.payloadHash,
    };
    expect(gate.consume(rec.approvalId, expected).status).toBe("consumed");
    expect(() => gate.consume(rec.approvalId, expected)).toThrow(TypedError);
    expect(gate.get(rec.approvalId)?.payloadHash).toBeTruthy();
    void payload;
  });

  it.each([
    ["跨任务", { taskId: "task-2" }],
    ["跨工单", { ticketKey: "MX-2" }],
    ["跨 transition", { transitionId: "22" }],
  ])("拒绝%s重放", (_label, override) => {
    const gate = new GateManager();
    const { rec } = bound(gate);
    const actual = gate.get(rec.approvalId)!;
    expect(() =>
      gate.consume(rec.approvalId, {
        taskId: "task-1",
        kind: "G4",
        ticketKey: "MX-1",
        transitionId: "21",
        payloadHash: actual.payloadHash,
        ...override,
      }),
    ).toThrow(TypedError);
    expect(gate.get(rec.approvalId)?.status).toBe("approved");
  });

  it("错误审批类型不能消费 G4 写操作", () => {
    const gate = new GateManager();
    const rec = gate.request("task-1", "G3", {});
    gate.approve(rec.approvalId);
    expect(() =>
      gate.consume(rec.approvalId, {
        taskId: "task-1",
        kind: "G4",
        ticketKey: "MX-1",
        transitionId: "21",
        payloadHash: rec.payloadHash,
      }),
    ).toThrow(TypedError);
  });

  it("并发消费只有一个成功", async () => {
    const gate = new GateManager();
    const { rec } = bound(gate);
    const expected = {
      taskId: "task-1",
      kind: "G4" as const,
      ticketKey: "MX-1",
      transitionId: "21",
      payloadHash: gate.get(rec.approvalId)!.payloadHash,
    };
    const outcomes = await Promise.allSettled([
      Promise.resolve().then(() => gate.consume(rec.approvalId, expected)),
      Promise.resolve().then(() => gate.consume(rec.approvalId, expected)),
    ]);
    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((item) => item.status === "rejected")).toHaveLength(1);
  });

  it("创建、批准、拒绝、消费和失败都有审计事件", () => {
    const events: string[] = [];
    const gate = new GateManager({ audit: ({ action }) => events.push(action) });
    const consumed = gate.request("task-1", "G2", { patch: "hash" });
    gate.approve(consumed.approvalId);
    gate.consume(consumed.approvalId, {
      taskId: "task-1",
      kind: "G2",
      payloadHash: consumed.payloadHash,
    });
    const rejected = gate.request("task-1", "G3", {});
    gate.reject(rejected.approvalId);
    expect(() =>
      gate.consume(rejected.approvalId, {
        taskId: "task-1",
        kind: "G3",
        payloadHash: rejected.payloadHash,
      }),
    ).toThrow(TypedError);
    expect(events).toEqual(
      expect.arrayContaining([
        "approval.created",
        "approval.approved",
        "approval.consumed",
        "approval.rejected",
        "approval.failed",
      ]),
    );
  });

  it("过期会标记并审计 expired/failed", () => {
    let now = 1000;
    const events: string[] = [];
    const gate = new GateManager({
      approvalTtlSeconds: 1,
      now: () => now,
      audit: ({ action }) => events.push(action),
    });
    const rec = gate.request("task-1", "G1", {});
    now = 2100;
    expect(() => gate.approve(rec.approvalId)).toThrow(TypedError);
    expect(gate.get(rec.approvalId)?.status).toBe("expired");
    expect(events).toEqual(
      expect.arrayContaining(["approval.created", "approval.expired", "approval.failed"]),
    );
  });
});
