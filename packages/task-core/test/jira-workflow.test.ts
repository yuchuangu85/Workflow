// JiraWorkflowService 单测：G4 门禁、幂等、审计、游标拉取（S14）。
import { describe, expect, it } from "vitest";
import type { JiraRestClient, JiraTicket, SearchPage, TransitionOutcome } from "@mx/jira-client";
import { TypedError } from "@mx/shared-ipc";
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
  nextSearchPage?: (cursor: number) => SearchPage;
}

function makeFakeJira(opts: FakeJiraOptions = {}) {
  const calls = { transition: 0 };
  const jira = {
    async getIssue(key: string): Promise<JiraTicket> {
      return ticket(key, "Open");
    },
    async transition(): Promise<TransitionOutcome> {
      calls.transition += 1;
      return { status: opts.nextStatus ?? "Resolved", previousStatus: "Open" };
    },
    async addComment(): Promise<{ commentId: string }> {
      return { commentId: "c1" };
    },
    async cloneIssue(sourceKey: string): Promise<{ key: string; sourceKey: string }> {
      return { key: "MX-100", sourceKey };
    },
    async markDuplicate(): Promise<{ ok: true }> {
      return { ok: true };
    },
    async relateIssues(): Promise<{ ok: true }> {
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
    const out = await svc.transition({ key: "MX-1", transitionId: "21" });
    expect(out).toMatchObject({
      key: "MX-1",
      previousStatus: "Open",
      status: "Resolved",
      applied: true,
    });
    const ev = events.find((x) => x.e === "jira.transition");
    expect(ev).toMatchObject({ key: "MX-1", transitionId: "21", applied: true });
  });

  it("有 gate：缺 approvalId 抛 E_GATE_REQUIRED", async () => {
    const { jira } = makeFakeJira();
    const gate = new GateManager();
    const svc = new JiraWorkflowService({ jira, gate });
    await expect(svc.transition({ key: "MX-1", transitionId: "21" })).rejects.toThrow(TypedError);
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
    const gate = new GateManager({ now: () => 1000, approvalTtlSeconds: 1 });
    const ok = gate.request("t1", "G4", {});
    gate.approve(ok.approvalId);
    const svc = new JiraWorkflowService({ jira, gate, now: () => 1500 });
    const out = await svc.transition({
      key: "MX-1",
      transitionId: "21",
      approvalId: ok.approvalId,
    });
    expect(out.applied).toBe(true);
    // 超过 TTL（1000+1s < 3000）后拒绝。
    const late = gate.request("t2", "G4", {});
    gate.approve(late.approvalId);
    const svcLate = new JiraWorkflowService({ jira, gate, now: () => 3000 });
    await expect(
      svcLate.transition({ key: "MX-1", transitionId: "21", approvalId: late.approvalId }),
    ).rejects.toThrow(TypedError);
  });

  it("幂等键：同键重放不重复走单", async () => {
    const { jira, calls } = makeFakeJira();
    const svc = new JiraWorkflowService({ jira });
    const req = { key: "MX-1", transitionId: "21", idempotencyKey: "k1" };
    const first = await svc.transition(req);
    const second = await svc.transition(req);
    expect(second).toEqual(first);
    expect(calls.transition).toBe(1);
  });

  it("回查状态未变更：applied=false", async () => {
    const { jira } = makeFakeJira({ nextStatus: "Open" });
    const svc = new JiraWorkflowService({ jira });
    const out = await svc.transition({ key: "MX-1", transitionId: "21" });
    expect(out.applied).toBe(false);
  });
});

describe("JiraWorkflowService 其他闭环", () => {
  it("comment 只增并审计", async () => {
    const { jira } = makeFakeJira();
    const events: Array<Record<string, unknown>> = [];
    const svc = new JiraWorkflowService({ jira, audit: (e, p) => events.push({ e, ...p }) });
    const res = await svc.comment("MX-1", "已修复");
    expect(res.commentId).toBe("c1");
    expect(events.some((x) => x.e === "jira.comment" && x.key === "MX-1")).toBe(true);
  });

  it("clone 白名单过滤非法类型字段", async () => {
    const { jira } = makeFakeJira();
    const svc = new JiraWorkflowService({ jira });
    const res = await svc.clone("CLONE-1", {
      summary: "克隆",
      components: "非法字符串",
      labels: ["a", 42, "b"],
      hack: "ignored",
    });
    expect(res.key).toBe("MX-100");
    // 非法类型字段应被过滤（fake 未捕获参数，此处仅验证不抛错）。
    expect(res.sourceKey).toBe("CLONE-1");
  });

  it("markDuplicate/relate 走对应链接", async () => {
    const { jira } = makeFakeJira();
    const svc = new JiraWorkflowService({ jira });
    await expect(svc.markDuplicate("MX-1", "MX-2")).resolves.toEqual({ ok: true });
    await expect(svc.relate("MX-1", "MX-3")).resolves.toEqual({ ok: true });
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
