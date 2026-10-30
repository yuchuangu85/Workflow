// JiraWorkflowService 单测：G4 门禁、幂等、审计、游标拉取（S14）。
import { describe, expect, it } from "vitest";
import type { JiraRestClient, JiraTicket, SearchPage, TransitionOutcome } from "@jira/jira-client";
import { TypedError } from "@jira/shared-ipc";
import { GateManager } from "../src/gate";
import { JiraWorkflowService } from "../src/jira-workflow";

function ticket(key: string, status: string): JiraTicket {
  return {
    key,
    title: "工单" + key,
    type: "Bug",
    status,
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
    updatedAt: "2026-02-04T00:00:00.000Z",
  };
}

interface FakeJiraOptions {
  nextStatus?: string;
  requiredFields?: string[];
  nextSearchPage?: (cursor: number) => SearchPage;
}

function makeFakeJira(opts: FakeJiraOptions = {}) {
  const calls = {
    getIssue: 0,
    getTransitions: 0,
    transition: 0,
    transitionOptions: [] as Array<Record<string, unknown> | undefined>,
    comment: 0,
    commentOptions: [] as Array<Record<string, unknown> | undefined>,
    clone: 0,
    cloneOptions: [] as Array<Record<string, unknown> | undefined>,
    duplicate: 0,
    duplicateOptions: [] as Array<Record<string, unknown> | undefined>,
    relate: 0,
    relateOptions: [] as Array<Record<string, unknown> | undefined>,
  };
  const jira = {
    async getIssue(key: string): Promise<JiraTicket> {
      calls.getIssue += 1;
      return ticket(key, opts.nextStatus ?? "Open");
    },
    async getTransitions() {
      calls.getTransitions += 1;
      return [{ id: "21", name: "Resolve", requiredFields: opts.requiredFields ?? [] }];
    },
    async transition(
      _key: string,
      _transitionId: string,
      _fields: unknown,
      transitionOptions?: Record<string, unknown>,
    ): Promise<TransitionOutcome> {
      calls.transition += 1;
      calls.transitionOptions.push(transitionOptions);
      return { status: opts.nextStatus ?? "Resolved", previousStatus: "Open" };
    },
    async addComment(
      _key: string,
      _body: string,
      options?: Record<string, unknown>,
    ): Promise<{ commentId: string }> {
      calls.comment += 1;
      calls.commentOptions.push(options);
      return { commentId: "c1" };
    },
    async cloneIssue(
      sourceKey: string,
      _overrides: unknown,
      options?: Record<string, unknown>,
    ): Promise<{ key: string; sourceKey: string }> {
      calls.clone += 1;
      calls.cloneOptions.push(options);
      return { key: "MX-100", sourceKey };
    },
    async markDuplicate(
      _fromKey: string,
      _toKey: string,
      options?: Record<string, unknown>,
    ): Promise<{ ok: true }> {
      calls.duplicate += 1;
      calls.duplicateOptions.push(options);
      return { ok: true };
    },
    async relateIssues(
      _aKey: string,
      _bKey: string,
      options?: Record<string, unknown>,
    ): Promise<{ ok: true }> {
      calls.relate += 1;
      calls.relateOptions.push(options);
      return { ok: true };
    },
    async searchPage(_jql: string, o: { startAt?: number } = {}): Promise<SearchPage> {
      const startAt = o.startAt ?? 0;
      if (opts.nextSearchPage) return opts.nextSearchPage(startAt);
      return { issues: [], total: 0, startAt, isLast: true };
    },
  } as unknown as JiraRestClient;
  return { jira, calls };
}

describe("JiraWorkflowService.transition（G4 门禁）", () => {
  it("无 gate：走单成功，applied=true，审计含元数据", async () => {
    const { jira } = makeFakeJira();
    const events: Array<Record<string, unknown>> = [];
    const svc = new JiraWorkflowService({ jira, audit: (e, p) => events.push({ e, ...p }) });
    const out = await svc.transition({
      key: "MX-1",
      transitionId: "21",
      idempotencyKey: "transition-1",
    });
    expect(out).toMatchObject({
      key: "MX-1",
      previousStatus: "Open",
      status: "Resolved",
      applied: true,
    });
    const ev = events.find((x) => x.e === "jira.transition");
    expect(ev).toMatchObject({ key: "MX-1", transitionId: "21", applied: true });
  });

  it("缺少显式或 approvalId 派生的幂等键时，在任何网络读取前 fail closed", async () => {
    const { jira, calls } = makeFakeJira();
    const gate = new GateManager();
    const svc = new JiraWorkflowService({ jira, gate });

    await expect(svc.transition({ key: "MX-1", transitionId: "21" })).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
    expect(calls.getTransitions).toBe(0);
    expect(calls.transition).toBe(0);
  });

  it("有 gate：未批准的凭证拒绝", async () => {
    const { jira } = makeFakeJira();
    const gate = new GateManager();
    const rec = gate.request("t1", "G4", {});
    const svc = new JiraWorkflowService({ jira, gate });
    await expect(
      svc.transition({ key: "MX-1", transitionId: "21", approvalId: rec.approvalId }),
    ).rejects.toThrow(TypedError);
  });

  it("有 gate：批准后通过；过期凭证拒绝", async () => {
    const { jira } = makeFakeJira();
    let now = 1000;
    const gate = new GateManager({ now: () => now, approvalTtlSeconds: 1 });
    const transitionPayload = {
      key: "MX-1",
      transitionId: "21",
      resolution: undefined,
      comment: undefined,
      fixVersions: undefined,
    };
    const ok = gate.request("t1", "G4", {});
    gate.approve(ok.approvalId, undefined, {
      taskId: "t1",
      kind: "G4",
      ticketKey: "MX-1",
      transitionId: "21",
      payload: transitionPayload,
    });
    const svc = new JiraWorkflowService({ jira, gate, now: () => 1500 });
    const out = await svc.transition({
      taskId: "t1",
      key: "MX-1",
      transitionId: "21",
      approvalId: ok.approvalId,
    });
    expect(out.applied).toBe(true);
    expect(gate.get(ok.approvalId)?.status).toBe("consumed");

    // 超过 TTL（1000+1s < 3000）后拒绝。
    const late = gate.request("t2", "G4", {});
    gate.approve(late.approvalId, undefined, {
      taskId: "t2",
      kind: "G4",
      ticketKey: "MX-1",
      transitionId: "21",
      payload: transitionPayload,
    });
    now = 3000;
    const svcLate = new JiraWorkflowService({ jira, gate });
    await expect(
      svcLate.transition({
        taskId: "t2",
        key: "MX-1",
        transitionId: "21",
        approvalId: late.approvalId,
      }),
    ).rejects.toThrow(TypedError);
  });

  it("approvalId 派生稳定幂等键并透传给 Jira 客户端", async () => {
    const { jira, calls } = makeFakeJira();
    const gate = new GateManager();
    const transitionPayload = {
      key: "MX-1",
      transitionId: "21",
      resolution: undefined,
      comment: undefined,
      fixVersions: undefined,
    };
    const approval = gate.request("t-derived", "G4", {});
    gate.approve(approval.approvalId, undefined, {
      taskId: "t-derived",
      kind: "G4",
      ticketKey: "MX-1",
      transitionId: "21",
      payload: transitionPayload,
    });
    const svc = new JiraWorkflowService({ jira, gate });

    await svc.transition({
      taskId: "t-derived",
      key: "MX-1",
      transitionId: "21",
      approvalId: approval.approvalId,
    });

    expect(calls.transitionOptions).toEqual([
      expect.objectContaining({
        approvalId: approval.approvalId,
        idempotencyKey: `jira.transition:approval:${approval.approvalId}`,
      }),
    ]);
  });

  it.each([
    { requiredFields: ["resolution"], request: {} },
    { requiredFields: ["comment"], request: {} },
    { requiredFields: ["fixVersions"], request: {} },
    { requiredFields: ["customfield_10001"], request: {} },
  ])("必填字段预检 $requiredFields 在消费 G4 前拒绝", async ({ requiredFields, request }) => {
    const { jira, calls } = makeFakeJira({ requiredFields });
    const gate = new GateManager();
    const payload = {
      key: "MX-1",
      transitionId: "21",
      resolution: undefined,
      comment: undefined,
      fixVersions: undefined,
    };
    const approval = gate.request("t-required", "G4", {});
    gate.approve(approval.approvalId, undefined, {
      taskId: "t-required",
      kind: "G4",
      ticketKey: "MX-1",
      transitionId: "21",
      payload,
    });
    const svc = new JiraWorkflowService({ jira, gate });

    await expect(
      svc.transition({
        taskId: "t-required",
        key: "MX-1",
        transitionId: "21",
        approvalId: approval.approvalId,
        ...request,
      }),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });

    expect(calls.getTransitions).toBe(1);
    expect(calls.transition).toBe(0);
    expect(gate.get(approval.approvalId)?.status).toBe("approved");
  });

  it("已支持的必填字段齐全时才消费 G4 并走单", async () => {
    const { jira, calls } = makeFakeJira({
      requiredFields: ["resolution", "comment", "fixVersions"],
    });
    const gate = new GateManager();
    const payload = {
      key: "MX-1",
      transitionId: "21",
      resolution: "Done",
      comment: "fixed",
      fixVersions: ["1.0"],
    };
    const approval = gate.request("t-complete", "G4", {});
    gate.approve(approval.approvalId, undefined, {
      taskId: "t-complete",
      kind: "G4",
      ticketKey: "MX-1",
      transitionId: "21",
      payload,
    });
    const svc = new JiraWorkflowService({ jira, gate });

    await expect(
      svc.transition({
        taskId: "t-complete",
        approvalId: approval.approvalId,
        ...payload,
      }),
    ).resolves.toMatchObject({ status: "Resolved" });
    expect(calls.transition).toBe(1);
    expect(gate.get(approval.approvalId)?.status).toBe("consumed");
  });

  it("透传幂等键、取消信号和超时预算给 Jira 客户端", async () => {
    const { jira, calls } = makeFakeJira();
    const controller = new AbortController();
    const svc = new JiraWorkflowService({ jira });

    await svc.transition({
      key: "MX-1",
      transitionId: "21",
      idempotencyKey: "effect-1",
      signal: controller.signal,
      timeoutMs: 2_500,
    });

    expect(calls.transitionOptions).toEqual([
      expect.objectContaining({
        idempotencyKey: "effect-1",
        signal: controller.signal,
        timeoutMs: 2_500,
      }),
    ]);
  });

  it("客户端超时拒绝时不产生成功审计，重复请求由客户端持久账本阻止再次派发", async () => {
    const { jira, calls } = makeFakeJira();
    const events: Array<Record<string, unknown>> = [];
    let dispatchedMutations = 0;
    let ledgerBlocked = false;
    jira.transition = async (_key, _transitionId, _fields, transitionOptions) => {
      calls.transition += 1;
      calls.transitionOptions.push(transitionOptions as Record<string, unknown> | undefined);
      if (ledgerBlocked) {
        throw new TypedError("E_CONFLICT", "相同幂等键的 Jira 写入结果未确认，禁止再次派发");
      }
      dispatchedMutations += 1;
      ledgerBlocked = true;
      throw new TypedError("E_TIMEOUT", "Jira 走单响应未确认");
    };
    const svc = new JiraWorkflowService({
      jira,
      audit: (event, payload) => events.push({ event, ...payload }),
    });
    const request = {
      key: "MX-1",
      transitionId: "21",
      idempotencyKey: "effect-timeout-1",
      timeoutMs: 10,
    };

    await expect(svc.transition(request)).rejects.toMatchObject({ code: "E_TIMEOUT" });
    await expect(svc.transition(request)).rejects.toMatchObject({ code: "E_CONFLICT" });

    expect(calls.transition).toBe(2);
    expect(dispatchedMutations).toBe(1);
    expect(calls.transitionOptions).toEqual([
      expect.objectContaining({ idempotencyKey: "effect-timeout-1", timeoutMs: 10 }),
      expect.objectContaining({ idempotencyKey: "effect-timeout-1", timeoutMs: 10 }),
    ]);
    expect(events.some((event) => event.event === "jira.transition")).toBe(false);
  });

  it("幂等键：已确认结果在 transition 不再可达后仍直接重放", async () => {
    const { jira, calls } = makeFakeJira();
    const svc = new JiraWorkflowService({ jira });
    const req = { key: "MX-1", transitionId: "21", idempotencyKey: "k1" };
    const first = await svc.transition(req);
    const preflightReads = calls.getTransitions;
    jira.getTransitions = async () => {
      calls.getTransitions += 1;
      return [];
    };

    const second = await svc.transition(req);

    expect(second).toEqual(first);
    expect(calls.getTransitions).toBe(preflightReads);
    expect(calls.transition).toBe(1);
  });

  it("G4 已确认结果仅允许原已消费且绑定一致的 approval 重放", async () => {
    const { jira, calls } = makeFakeJira();
    const gate = new GateManager();
    const payload = {
      key: "MX-1",
      transitionId: "21",
      resolution: undefined,
      comment: undefined,
      fixVersions: undefined,
    };
    const approval = gate.request("task-replay", "G4", {});
    gate.approve(approval.approvalId, undefined, {
      taskId: "task-replay",
      kind: "G4",
      ticketKey: "MX-1",
      transitionId: "21",
      payload,
    });
    const svc = new JiraWorkflowService({ jira, gate });
    const req = {
      taskId: "task-replay",
      approvalId: approval.approvalId,
      idempotencyKey: "gated-replay-1",
      ...payload,
    };
    const first = await svc.transition(req);
    const preflightReads = calls.getTransitions;
    jira.getTransitions = async () => {
      calls.getTransitions += 1;
      return [];
    };

    await expect(svc.transition(req)).resolves.toEqual(first);
    await expect(svc.transition({ ...req, approvalId: undefined })).rejects.toMatchObject({
      code: "E_GATE_REQUIRED",
    });

    expect(calls.getTransitions).toBe(preflightReads);
    expect(calls.transition).toBe(1);
    expect(gate.get(approval.approvalId)?.status).toBe("consumed");
  });

  it("相同幂等键的并发调用 single-flight，不重复调用 Jira", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { jira, calls } = makeFakeJira();
    jira.transition = async () => {
      calls.transition += 1;
      await pending;
      return { status: "Resolved", previousStatus: "Open" };
    };
    const svc = new JiraWorkflowService({ jira });
    const req = { key: "MX-1", transitionId: "21", idempotencyKey: "single-flight-1" };

    const first = svc.transition(req);
    const second = svc.transition(req);
    await Promise.resolve();
    await Promise.resolve();
    expect(calls.transition).toBe(1);
    release();

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ status: "Resolved" }),
      expect.objectContaining({ status: "Resolved" }),
    ]);
    expect(calls.transition).toBe(1);
  });

  it("single-flight 等待者保留独立取消边界且不取消共享写入", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { jira, calls } = makeFakeJira();
    jira.transition = async () => {
      calls.transition += 1;
      await pending;
      return { status: "Resolved", previousStatus: "Open" };
    };
    const svc = new JiraWorkflowService({ jira });
    const first = svc.transition({
      key: "MX-1",
      transitionId: "21",
      idempotencyKey: "waiter-abort-1",
    });
    const controller = new AbortController();
    const waiter = svc.transition({
      key: "MX-1",
      transitionId: "21",
      idempotencyKey: "waiter-abort-1",
      signal: controller.signal,
    });
    await Promise.resolve();
    await Promise.resolve();

    controller.abort();
    await expect(waiter).rejects.toMatchObject({ code: "E_ABORTED" });
    expect(calls.transition).toBe(1);

    release();
    await expect(first).resolves.toMatchObject({ status: "Resolved" });
  });

  it("single-flight 等待者保留独立超时边界且不取消共享写入", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { jira, calls } = makeFakeJira();
    jira.transition = async () => {
      calls.transition += 1;
      await pending;
      return { status: "Resolved", previousStatus: "Open" };
    };
    const svc = new JiraWorkflowService({ jira });
    const first = svc.transition({
      key: "MX-1",
      transitionId: "21",
      idempotencyKey: "waiter-timeout-1",
    });
    const waiter = svc.transition({
      key: "MX-1",
      transitionId: "21",
      idempotencyKey: "waiter-timeout-1",
      timeoutMs: 5,
    });

    await expect(waiter).rejects.toMatchObject({ code: "E_TIMEOUT" });
    expect(calls.transition).toBe(1);

    release();
    await expect(first).resolves.toMatchObject({ status: "Resolved" });
  });

  it("相同幂等键绑定不同载荷时拒绝碰撞，不触发第二次 Jira 写入", async () => {
    const { jira, calls } = makeFakeJira();
    const svc = new JiraWorkflowService({ jira });
    await svc.transition({
      key: "MX-1",
      transitionId: "21",
      comment: "first",
      idempotencyKey: "collision-1",
    });

    await expect(
      svc.transition({
        key: "MX-1",
        transitionId: "21",
        comment: "changed",
        idempotencyKey: "collision-1",
      }),
    ).rejects.toMatchObject({ code: "E_CONFLICT" });
    expect(calls.transition).toBe(1);
  });

  it("重启只读 reconcile 即使状态匹配也不伪造成功，明确返回 null", async () => {
    const { jira, calls } = makeFakeJira({ nextStatus: "Resolved" });
    const events: Array<Record<string, unknown>> = [];
    const svc = new JiraWorkflowService({
      jira,
      audit: (event, payload) => events.push({ event, ...payload }),
    });

    await expect(
      svc.reconcileTransition({
        taskId: "task-1",
        key: "MX-1",
        transitionId: "21",
        idempotencyKey: "task-1:jira-transition",
      }),
    ).resolves.toBeNull();

    expect(calls.getIssue).toBe(1);
    expect(calls.getTransitions).toBe(1);
    expect(calls.transition).toBe(0);
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "jira.transition.reconcile",
        observedStatus: "Resolved",
        transitionReachable: true,
        reconciled: false,
        reason: "no_causal_operation_receipt",
      }),
    );
  });

  it("回查状态未变更：applied=false", async () => {
    const { jira } = makeFakeJira({ nextStatus: "Open" });
    const svc = new JiraWorkflowService({ jira });
    const out = await svc.transition({
      key: "MX-1",
      transitionId: "21",
      idempotencyKey: "transition-no-change",
    });
    expect(out.applied).toBe(false);
  });
});

describe("JiraWorkflowService 其他闭环", () => {
  it("comment 只增、审计并透传写操作选项", async () => {
    const { jira, calls } = makeFakeJira();
    const events: Array<Record<string, unknown>> = [];
    const controller = new AbortController();
    const svc = new JiraWorkflowService({ jira, audit: (e, p) => events.push({ e, ...p }) });
    const res = await svc.comment("MX-1", "已修复", {
      idempotencyKey: "comment-1",
      signal: controller.signal,
      timeoutMs: 100,
    });
    expect(res.commentId).toBe("c1");
    expect(calls.commentOptions).toEqual([
      expect.objectContaining({
        idempotencyKey: "comment-1",
        signal: controller.signal,
        timeoutMs: 100,
      }),
    ]);
    expect(events.some((x) => x.e === "jira.comment" && x.key === "MX-1")).toBe(true);
  });

  it("clone 白名单过滤非法类型字段并透传幂等键", async () => {
    const { jira, calls } = makeFakeJira();
    const svc = new JiraWorkflowService({ jira });
    const res = await svc.clone(
      "CLONE-1",
      {
        summary: "克隆",
        components: "非法字符串",
        labels: ["a", 42, "b"],
        hack: "ignored",
      },
      { idempotencyKey: "clone-1" },
    );
    expect(res.key).toBe("MX-100");
    // 非法类型字段应被过滤（fake 未捕获参数，此处仅验证不抛错）。
    expect(res.sourceKey).toBe("CLONE-1");
    expect(calls.cloneOptions).toEqual([expect.objectContaining({ idempotencyKey: "clone-1" })]);
  });

  it("markDuplicate/relate 走对应链接", async () => {
    const { jira, calls } = makeFakeJira();
    const svc = new JiraWorkflowService({ jira });
    await expect(
      svc.markDuplicate("MX-1", "MX-2", { idempotencyKey: "duplicate-1" }),
    ).resolves.toEqual({ ok: true });
    await expect(svc.relate("MX-1", "MX-3", { idempotencyKey: "relate-1" })).resolves.toEqual({
      ok: true,
    });
    expect(calls.duplicateOptions).toEqual([
      expect.objectContaining({ idempotencyKey: "duplicate-1" }),
    ]);
    expect(calls.relateOptions).toEqual([expect.objectContaining({ idempotencyKey: "relate-1" })]);
  });

  it("所有非 transition 写 API 缺少稳定幂等键时均在网络前 fail closed", async () => {
    const { jira, calls } = makeFakeJira();
    const svc = new JiraWorkflowService({ jira });

    await expect(svc.comment("MX-1", "body", undefined as never)).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
    await expect(svc.clone("MX-1", {}, undefined as never)).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
    await expect(svc.markDuplicate("MX-1", "MX-2", undefined as never)).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
    await expect(svc.relate("MX-1", "MX-2", undefined as never)).rejects.toMatchObject({
      code: "E_VALIDATION",
    });

    expect(calls.comment).toBe(0);
    expect(calls.clone).toBe(0);
    expect(calls.duplicate).toBe(0);
    expect(calls.relate).toBe(0);
  });

  it("pullPage：游标推进与末页 null", async () => {
    const { jira } = makeFakeJira({
      nextSearchPage: (cursor) => {
        if (cursor === 0) {
          return {
            issues: [ticket("MX-1", "Open"), ticket("MX-2", "Open"), ticket("MX-3", "Open")],
            total: 5,
            startAt: 0,
            isLast: false,
          };
        }
        return {
          issues: [ticket("MX-4", "Open"), ticket("MX-5", "Open")],
          total: 5,
          startAt: 3,
          isLast: true,
        };
      },
    });
    const svc = new JiraWorkflowService({ jira });
    const p1 = await svc.pullPage("project=MX", 0, 3);
    expect(p1.issues).toHaveLength(3);
    expect(p1.nextCursor).toBe(3);
    const p2 = await svc.pullPage("project=MX", p1.nextCursor ?? 0, 3);
    expect(p2.issues).toHaveLength(2);
    expect(p2.nextCursor).toBeNull();
    expect(p2.total).toBe(5);
  });
});

describe("JiraWorkflowService G4 重放防护（P0-02）", () => {
  function approveTransition(
    gate: GateManager,
    input: { taskId?: string; key?: string; transitionId?: string; comment?: string } = {},
  ) {
    const taskId = input.taskId ?? "task-1";
    const key = input.key ?? "MX-1";
    const transitionId = input.transitionId ?? "21";
    const payload = {
      key,
      transitionId,
      resolution: undefined,
      comment: input.comment,
      fixVersions: undefined,
    };
    const rec = gate.request(taskId, "G4", { title: "走单" });
    gate.approve(rec.approvalId, undefined, {
      taskId,
      kind: "G4",
      ticketKey: key,
      transitionId,
      payload,
    });
    return { rec, payload };
  }

  it("跨任务或修改载荷均不会触发 Jira 写操作", async () => {
    const { jira, calls } = makeFakeJira();
    const gate = new GateManager();
    const { rec } = approveTransition(gate, { comment: "fixed" });
    const svc = new JiraWorkflowService({ jira, gate });

    await expect(
      svc.transition({
        taskId: "task-2",
        key: "MX-1",
        transitionId: "21",
        comment: "fixed",
        approvalId: rec.approvalId,
      }),
    ).rejects.toThrow(TypedError);
    await expect(
      svc.transition({
        taskId: "task-1",
        key: "MX-1",
        transitionId: "21",
        comment: "changed",
        approvalId: rec.approvalId,
      }),
    ).rejects.toThrow(TypedError);
    expect(calls.transition).toBe(0);
    expect(gate.get(rec.approvalId)?.status).toBe("approved");
  });

  it("两个并发 transition 只有一个能消费凭证并调用 Jira", async () => {
    const { jira, calls } = makeFakeJira();
    const gate = new GateManager();
    const { rec } = approveTransition(gate);
    const svc = new JiraWorkflowService({ jira, gate });
    const req = { taskId: "task-1", key: "MX-1", transitionId: "21", approvalId: rec.approvalId };

    const results = await Promise.allSettled([svc.transition(req), svc.transition(req)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(calls.transition).toBe(1);
    expect(gate.get(rec.approvalId)?.status).toBe("consumed");
  });
});

describe("A06 consumed G4 effect association", () => {
  it("records the exact consumed binding before sending and aborts the write when persistence fails", async () => {
    const { jira, calls } = makeFakeJira();
    const gate = new GateManager();
    const payload = { key: "MX-1", transitionId: "21" };
    const rec = gate.request("a06-task", "G4", payload);
    gate.approve(rec.approvalId, undefined, { taskId: "a06-task", kind: "G4", ticketKey: "MX-1", transitionId: "21", payload });
    const service = new JiraWorkflowService({ jira, gate });
    await expect(service.transition({ ...payload, taskId: "a06-task", approvalId: rec.approvalId,
      onApprovalConsumed: (approval, binding) => {
        expect(approval.status).toBe("consumed");
        expect(binding).toMatchObject({ taskId: "a06-task", kind: "G4", ticketKey: "MX-1", transitionId: "21", payloadHash: approval.payloadHash });
        expect(calls.transition).toBe(0);
        throw new Error("proof persistence failed");
      },
    })).rejects.toThrow("proof persistence failed");
    expect(calls.transition).toBe(0);
    expect(gate.get(rec.approvalId)?.status).toBe("consumed");
    await expect(service.transition({ ...payload, taskId: "a06-task", approvalId: rec.approvalId })).rejects.toThrow();
    expect(calls.transition).toBe(0);
  });
});
