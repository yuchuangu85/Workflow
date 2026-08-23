// S17 TaskRunner 全流程测试：开始 → G1 → G2 → G3 → 验证 → G4 走单 → DONE。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@mx/core-storage";
import type { JiraRestClient } from "@mx/jira-client";
import { GateManager } from "@mx/task-core";
import type { JiraWorkflowService } from "@mx/task-core";
import type { JiraTicket } from "@mx/jira-client";
import { TaskRegistry } from "../src/task-runner";

function fakeTicket(key: string): JiraTicket {
  return {
    key,
    title: "工单" + key,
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
    createdAt: "2026-02-03T00:00:00.000Z",
    updatedAt: "2026-02-04T00:00:00.000Z",
  };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-runner-"));
const db = openDatabase(path.join(dir, "t.db"));
const tickets = new TicketDao(db);
const tasks = new TaskDao(db);
const audit = new AuditWriter(db);
const gate = new GateManager();
const events: Array<{ topic: string; payload: Record<string, unknown> }> = [];

const transitionCalls: Array<Record<string, unknown>> = [];
const fakeJira = {
  getIssue: async (key: string) => fakeTicket(key),
  listAttachments: async () => [],
  getTransitions: async () => [{ id: "21", name: "Resolve" }],
} as unknown as JiraRestClient;
const workflow = {
  async transition(req: Record<string, unknown>) {
    transitionCalls.push(req);
    return { status: "Resolved", previousStatus: "Open" };
  },
} as unknown as JiraWorkflowService;

const registry = new TaskRegistry({
  tickets,
  tasks,
  audit,
  gate,
  jira: fakeJira,
  workflow,
  downloadRoot: path.join(dir, "downloads"),
  onEvent: (topic, payload) => events.push({ topic, payload: payload as Record<string, unknown> }),
  upsertTicket: (t) =>
    tickets.upsert({
      ...t,
      components: JSON.stringify(t.components),
      labels: JSON.stringify(t.labels),
      fix_versions: JSON.stringify(t.fixVersions),
      affects_versions: JSON.stringify(t.affectsVersions),
      description_md: t.descriptionMd,
      created_at: t.createdAt,
      updated_at: t.updatedAt,
    }),
});

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待超时");
    await delay(20);
  }
}

beforeAll(() => {});
afterAll(() => db.close());

describe("TaskRunner（S17 全流程）", () => {
  it("开始→自动节点→G1 等待方案审批", async () => {
    const runner = await registry.create("MX-1");
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    expect(runner.pending?.approvalId).toBeTruthy();
    expect(runner.output.ticket).toMatchObject({ key: "MX-1" });
    expect(runner.output.evidence).toBeDefined();
    expect(events.some((e) => e.topic === "task.node" && e.payload.nodeId === "N1 拉取工单")).toBe(
      true,
    );
    expect(events.some((e) => e.topic === "task.waiting_human")).toBe(true);
  });

  it("G1 批准 → G2 → G3 → 验证 → G4 逐级推进", async () => {
    const runner = registry.byTicket("MX-1");
    expect(runner).toBeDefined();
    // G1 批准
    await runner!.decide(runner!.pending!.approvalId, "approve", undefined, "方案 OK");
    await waitFor(() => runner!.state.phase === "COMMITTED" && runner!.pending?.gate === "G2");
    // G2 批准
    await runner!.decide(runner!.pending!.approvalId, "approve", undefined, "确认提交");
    await waitFor(() => runner!.state.phase === "RESOLVED_LOCAL" && runner!.pending?.gate === "G3");
    // G3 批准
    await runner!.decide(runner!.pending!.approvalId, "approve", undefined, "确认推送");
    await waitFor(() => runner!.state.phase === "VERIFIED" && runner!.pending?.gate === "VERIFY");
    // 人工验证通过
    await runner!.decide(runner!.pending!.approvalId, "approve");
    await waitFor(() => runner!.state.phase === "TRANSITIONING" && runner!.pending?.gate === "G4");
    // G4 走单（带表单参数）
    await runner!.decide(runner!.pending!.approvalId, "approve", {
      transitionId: "21",
      resolution: "Fixed",
      comment: "修复完成",
    });
    await waitFor(() => runner!.state.phase === "DONE");
    expect(transitionCalls).toHaveLength(1);
    expect(transitionCalls[0]).toMatchObject({ key: "MX-1", transitionId: "21" });
    expect(runner!.output.walkOrder).toMatchObject({ status: "Resolved" });
    // 任务入库
    expect(tasks.get(runner!.state.id)?.phase).toBe("DONE");
  });

  it("验证驳回回 ANALYZING 重分析", async () => {
    const runner = await registry.create("MX-2");
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "COMMITTED" && runner.pending?.gate === "G2");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "RESOLVED_LOCAL" && runner.pending?.gate === "G3");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "VERIFIED" && runner.pending?.gate === "VERIFY");
    // 验证不通过 → 回 ANALYZING（FSM 回退路径）
    await runner.decide(runner.pending!.approvalId, "reject", undefined, "测试未通过");
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    expect(runner.state.phase).toBe("PLAN_READY");
  });

  it("G1 驳回任务置失败；重试回 QUERYING", async () => {
    const runner = await registry.create("MX-3");
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    await runner.decide(runner.pending!.approvalId, "reject", undefined, "方案不可行");
    expect(runner.state.phase).toBe("FAILED");
    runner.retry();
    await waitFor(() => runner.state.phase === "PLAN_READY");
    expect(runner.state.status).toBe("RUNNING");
  });

  it("事件与审计可回溯", () => {
    const rows = audit.query({ taskId: registry.list()[0]?.state.id ?? "" });
    expect(rows.length).toBeGreaterThan(0);
    const topics = new Set(events.map((e) => e.topic));
    expect(topics.has("task.state_changed")).toBe(true);
    expect(topics.has("task.node")).toBe(true);
  });
});

// —— S18 验收：切换 commit skill 后提交格式变化 ——
import { SkillStore } from "@mx/skill-engine";
import type { SkillManifest } from "@mx/skill-engine";

describe("TaskRunner commit skill 渲染（S18 验收）", () => {
  const skillDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-skill-runner-"));
  const skillStore = new SkillStore({
    userDir: path.join(skillDir, "user"),
    stateFile: path.join(skillDir, "state.json"),
  });
  const registry2 = new TaskRegistry({
    tickets,
    tasks,
    audit,
    gate,
    jira: fakeJira,
    workflow,
    downloadRoot: path.join(dir, "downloads"),
    onEvent: (topic, payload) =>
      events.push({ topic, payload: payload as Record<string, unknown> }),
    upsertTicket: (t) =>
      tickets.upsert({
        ...t,
        components: JSON.stringify(t.components),
        labels: JSON.stringify(t.labels),
        fix_versions: JSON.stringify(t.fixVersions),
        affects_versions: JSON.stringify(t.affectsVersions),
        description_md: t.descriptionMd,
        created_at: t.createdAt,
        updated_at: t.updatedAt,
      }),
    skillStore,
  });

  async function runToCommit(key: string): Promise<Record<string, unknown>> {
    const runner = await registry2.create(key);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "COMMITTED" && runner.pending?.gate === "G2");
    // G2 批准后 N11 提交节点执行 commit skill 渲染。
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "RESOLVED_LOCAL" && runner.pending?.gate === "G3");
    return runner.output.commit as Record<string, unknown>;
  }

  it("内置 commit.conventional 默认渲染 fix(JIRA-KEY): 前缀", async () => {
    const commit = await runToCommit("MX-10");
    expect(String(commit.message)).toContain("fix(MX-10)");
    const cs = registry2.byTicket("MX-10")!.output.commitSkill as { id: string; ok: boolean };
    expect(cs).toMatchObject({ id: "commit.conventional", ok: true });
  });

  it("切换默认 commit skill 后提交格式变化（验收）", async () => {
    const custom: SkillManifest = {
      skillManifest: 1,
      id: "commit.team",
      name: "团队提交规范",
      version: "1.0.0",
      bindTo: "n12.commit",
      prompt: "chore: $plan.summary",
      variables: { summary: "$plan.summary" },
      rules: [],
      requiresApproval: true,
    };
    skillStore.save(custom, "user");
    skillStore.setEnabled("commit.team", true);
    skillStore.setDefault("n12.commit", "commit.team");
    const commit = await runToCommit("MX-11");
    expect(String(commit.message)).toContain("chore:");
    expect(String(commit.message)).not.toContain("fix(MX-11)");
    // 回退内置默认，不影响后续任务。
    skillStore.setDefault("n12.commit", "commit.conventional");
  });
});
