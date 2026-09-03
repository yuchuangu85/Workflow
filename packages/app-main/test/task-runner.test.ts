// S17 TaskRunner 全流程测试：开始 → G1 → G2 → G3 → 验证 → G4 走单 → DONE。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@mx/core-storage";
import type { JiraRestClient } from "@mx/jira-client";
import { GateManager } from "@mx/task-core";
import type { JiraWorkflowService } from "@mx/task-core";
import type { JiraTicket } from "@mx/jira-client";
import { findLogDownloadSources, TaskRegistry, type TaskRunner } from "../src/task-runner";
import { AgentSkillBlockedError } from "../src/agent-service";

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
  listAttachments: async () => [{ id: "log-1", filename: "device.log" }],
  downloadAttachment: async () => Buffer.from("FATAL EXCEPTION: test"),
  getTransitions: async () => [{ id: "21", name: "Resolve" }],
} as unknown as JiraRestClient;
const workflow = {
  async transition(req: Record<string, unknown>) {
    transitionCalls.push(req);
    return { status: "Resolved", previousStatus: "Open" };
  },
} as unknown as JiraWorkflowService;

const registry = new TaskRegistry(
  {
    tickets,
    tasks,
    audit,
    gate,
    jira: fakeJira,
    workflow,
    downloadRoot: path.join(dir, "downloads"),
    sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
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
  },
  { maxConcurrentTasks: 5 },
);

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待超时");
    await delay(20);
  }
}

function createBlockingN1Registry(ticketKey: string) {
  let calls = 0;
  let resolveFirst!: (ticket: JiraTicket) => void;
  const first = new Promise<JiraTicket>((resolve) => {
    resolveFirst = resolve;
  });
  const source = {
    getIssue: vi.fn(async (key: string) => {
      calls += 1;
      return calls === 1 ? first : fakeTicket(key);
    }),
  };
  tickets.upsert({
    ...fakeTicket(ticketKey),
    components: "[]",
    labels: "[]",
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: "",
    created_at: "2026-02-03T00:00:00.000Z",
    updated_at: "2026-02-04T00:00:00.000Z",
  });
  const blockingRegistry = new TaskRegistry(
    {
      tickets,
      tasks,
      audit,
      gate: new GateManager(),
      jira: undefined,
      ticketSource: source,
      workflow,
      downloadRoot: path.join(dir, `downloads-${ticketKey}`),
      sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
      onEvent: () => undefined,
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
    },
    { maxConcurrentTasks: 1 },
  );
  return { registry: blockingRegistry, calls: () => calls, resolveFirst };
}

async function skipLogsForSourceLocation(runner: TaskRunner, confirmSource = true): Promise<void> {
  await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
  await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
  if (confirmSource) {
    await waitFor(() => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    await runner.decide(runner.pending!.approvalId, "approve");
  }
}

beforeAll(() => {});
afterAll(() => db.close());

describe("日志下载来源扫描", () => {
  it("识别云盘分享文件、描述 ZIP 链接和 Jira 附件压缩包", () => {
    const sources = findLogDownloadSources(
      [
        "分享文件：SOC17MT6878NA-21680.zip",
        "云盘链接：https://pan.tcl.com/s/HvkmKrEYTq0",
        "直链：https://downloads.example.com/logs/bugtrace.zip?token=abc",
      ].join("\n"),
      [
        {
          id: "attachment-zip",
          filename: "device-logs.zip",
          size: 2 * 1024 * 1024,
          mimeType: "application/zip",
          created: "2026-08-26T00:00:00.000Z",
        },
        {
          id: "attachment-png",
          filename: "screen.png",
          size: 100,
          mimeType: "image/png",
          created: "2026-08-26T00:00:00.000Z",
        },
      ],
    );

    expect(sources).toEqual(
      expect.arrayContaining([
        {
          kind: "cloud-share",
          name: "SOC17MT6878NA-21680.zip",
          url: "https://pan.tcl.com/s/HvkmKrEYTq0",
        },
        {
          kind: "description-archive",
          name: "bugtrace.zip",
          url: "https://downloads.example.com/logs/bugtrace.zip?token=abc",
        },
        {
          kind: "attachment-archive",
          name: "device-logs.zip",
          attachmentId: "attachment-zip",
          size: 2 * 1024 * 1024,
        },
      ]),
    );
  });

  it("N2 把扫描结果持久化到日志下载确认检查点", async () => {
    const ticket = {
      ...fakeTicket("MX-LOG-SOURCES"),
      descriptionMd:
        "分享文件：SOC17MT6878NA-21680.zip\n云盘链接：https://pan.tcl.com/s/HvkmKrEYTq0",
    };
    const sourceRegistry = new TaskRegistry({
      tickets,
      tasks,
      audit,
      gate: new GateManager(),
      jira: {
        getIssue: async () => ticket,
        listAttachments: async () => [
          {
            id: "attachment-zip",
            filename: "device-logs.zip",
            size: 1024,
            mimeType: "application/zip",
            created: "2026-08-26T00:00:00.000Z",
          },
        ],
      } as unknown as JiraRestClient,
      workflow,
      downloadRoot: path.join(dir, "downloads-source-scan"),
      sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
      onEvent: () => undefined,
      upsertTicket: (value) =>
        tickets.upsert({
          ...value,
          components: JSON.stringify(value.components),
          labels: JSON.stringify(value.labels),
          fix_versions: JSON.stringify(value.fixVersions),
          affects_versions: JSON.stringify(value.affectsVersions),
          description_md: value.descriptionMd,
          created_at: value.createdAt,
          updated_at: value.updatedAt,
        }),
    });

    const runner = await sourceRegistry.create(ticket.key);
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    const payload = runner.pending!.payload as { downloadSources?: unknown[] };
    expect(payload.downloadSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "cloud-share", name: "SOC17MT6878NA-21680.zip" }),
        expect.objectContaining({ kind: "attachment-archive", name: "device-logs.zip" }),
      ]),
    );
    expect(JSON.parse(tasks.get(runner.state.id)?.output_json ?? "{}")).toMatchObject({
      logDownloadSources: payload.downloadSources,
    });
  });
});

describe("TaskRunner（S17 全流程）", () => {
  it("开始→自动节点→G1 等待方案审批", async () => {
    const runner = await registry.create("MX-1");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    expect(runner.pending?.approvalId).toBeTruthy();
    // 在停到门禁的同一时刻落完整检查点；重启后流程页据此还原当前等待节点与已走节点。
    const checkpoint = tasks.get(runner.state.id);
    expect(checkpoint).toMatchObject({
      phase: runner.state.phase,
      queue_state: runner.queueState,
      node_index: runner.state.nodeIndex,
      pending_json: JSON.stringify(runner.pending),
    });
    expect(JSON.parse(checkpoint?.output_json ?? "{}")).toMatchObject({ ticket: { key: "MX-1" } });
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
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "COMMITTED" && runner.pending?.gate === "G2");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "RESOLVED_LOCAL" && runner.pending?.gate === "G3");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "VERIFIED" && runner.pending?.gate === "VERIFY");
    // 验证不通过 → 回 ANALYZING（FSM 回退路径）
    await runner.decide(runner.pending!.approvalId, "reject", undefined, "测试未通过");
    await waitFor(
      () => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM" || runner.state.phase === "FAILED",
    );
    expect(runner.state.phase).not.toBe("FAILED");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    expect(runner.state.phase).toBe("PLAN_READY");
  });

  it("G1 驳回任务置失败；重试回 QUERYING", async () => {
    const runner = await registry.create("MX-3");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    await runner.decide(runner.pending!.approvalId, "reject", undefined, "方案不可行");
    expect(runner.state.phase).toBe("FAILED");
    runner.retry();
    await waitFor(
      () => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM" || runner.state.phase === "FAILED",
    );
    expect(runner.state.phase).not.toBe("FAILED");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "PLAN_READY");
    expect(runner.state.status).toBe("RUNNING");
  });

  it("暂停 N1 后继续会立即启动新请求，不等待旧请求结束", async () => {
    const race = createBlockingN1Registry("MX-PAUSE-RESUME");
    const runner = await race.registry.create("MX-PAUSE-RESUME");
    await waitFor(() => race.calls() === 1);

    runner.pause();
    await runner.resume();
    try {
      await waitFor(() => race.calls() === 2);
      await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
      expect(runner.state).toMatchObject({ phase: "FETCHED", nodeIndex: 1, status: "RUNNING" });
      expect(runner.queueState).toBe("RUNNING");
    } finally {
      race.resolveFirst(fakeTicket("MX-PAUSE-RESUME"));
    }
    await delay(20);
    expect(runner.state).toMatchObject({ phase: "FETCHED", nodeIndex: 1, status: "RUNNING" });
  });

  it("中止 N1 后重试会立即启动新请求，不等待旧请求结束", async () => {
    const race = createBlockingN1Registry("MX-ABORT-RETRY");
    const runner = await race.registry.create("MX-ABORT-RETRY");
    await waitFor(() => race.calls() === 1);

    runner.abort("用户中止");
    runner.retry();
    expect(runner.state).toMatchObject({ phase: "QUERYING", nodeIndex: 0, status: "RUNNING" });
    // 调度器同步领取刚入队的新代际，因此这里已进入 RUNNING，而非等待旧请求释放槽位。
    expect(runner.queueState).toBe("RUNNING");

    try {
      await waitFor(() => race.calls() === 2);
      await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
      expect(runner.state).toMatchObject({ phase: "FETCHED", nodeIndex: 1, status: "RUNNING" });
      expect(runner.queueState).toBe("RUNNING");
      expect(tasks.get(runner.state.id)).toMatchObject({
        phase: "FETCHED",
        node_index: 1,
        queue_state: "RUNNING",
      });
    } finally {
      race.resolveFirst(fakeTicket("MX-ABORT-RETRY"));
    }
    await delay(20);
    expect(runner.state).toMatchObject({ phase: "FETCHED", nodeIndex: 1, status: "RUNNING" });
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
    sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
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
    await skipLogsForSourceLocation(runner);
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

describe("TaskRunner N5 源码配置门禁", () => {
  function createSourceRegistry(
    sources: Array<{ id: string; name: string; path: string }>,
  ): TaskRegistry {
    return new TaskRegistry({
      tickets,
      tasks,
      audit,
      gate: new GateManager(),
      jira: fakeJira,
      workflow,
      downloadRoot: path.join(dir, "downloads"),
      sourceRepositories: () => sources,
      onEvent: () => undefined,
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
  }

  it("未配置源码时停在 N5；配置后重新检测才进入 G1", async () => {
    const sources: Array<{ id: string; name: string; path: string }> = [];
    const sourceRegistry = createSourceRegistry(sources);
    const runner = await sourceRegistry.create("MX-SOURCE-1");
    await skipLogsForSourceLocation(runner, false);
    await waitFor(
      () => runner.pending?.gate === "SOURCE_CONFIG" || runner.state.phase === "FAILED",
    );

    expect(runner.state.phase).toBe("ROUTING");
    expect(runner.state.nodeIndex).toBe(4);
    expect(runner.pending?.gate).toBe("SOURCE_CONFIG");
    expect(runner.output.suspects).toBeUndefined();

    const sourcePath = fs.mkdtempSync(path.join(dir, "source-configured-"));
    sources.push({ id: "configured", name: "已配置源码", path: sourcePath });
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "retry" });
    await waitFor(
      () => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM" || runner.state.phase === "FAILED",
    );
    expect(runner.state.phase).not.toBe("FAILED");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "G1" || runner.state.phase === "FAILED");

    expect(runner.state.phase).not.toBe("FAILED");
    expect(runner.output.sourceRepository).toMatchObject({ id: "configured", path: sourcePath });
  });

  it("源码定位完成后必须人工确认，确认后才进入修复方案", async () => {
    const sourceRegistry = createSourceRegistry([
      { id: "configured-confirm", name: "待确认源码", path: dir },
    ]);
    const runner = await sourceRegistry.create("MX-SOURCE-CONFIRM");
    await skipLogsForSourceLocation(runner, false);
    await waitFor(() => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    expect(runner.state.phase).toBe("LOCATING");
    expect(runner.pending?.payload).toMatchObject({
      title: "确认源码定位结果",
      sourceRepository: { id: "configured-confirm" },
    });
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "G1");
    expect(runner.state.phase).toBe("PLAN_READY");
  });

  it("配置多个源码时停在 N5，必须选择有效源码后继续", async () => {
    const sourceA = fs.mkdtempSync(path.join(dir, "source-a-"));
    const sourceB = fs.mkdtempSync(path.join(dir, "source-b-"));
    const sourceRegistry = createSourceRegistry([
      { id: "app", name: "主应用", path: sourceA },
      { id: "library", name: "基础库", path: sourceB },
    ]);
    const runner = await sourceRegistry.create("MX-SOURCE-2");
    await skipLogsForSourceLocation(runner, false);
    await waitFor(
      () => runner.pending?.gate === "SOURCE_SELECT" || runner.state.phase === "FAILED",
    );

    expect(runner.state.phase).toBe("ROUTING");
    expect(runner.state.nodeIndex).toBe(4);
    expect((runner.pending?.payload as { repositories?: unknown[] }).repositories).toHaveLength(2);
    await expect(
      runner.decide(runner.pending!.approvalId, "approve", { repositoryId: "missing" }),
    ).rejects.toThrow("请选择有效的源码路径");
    expect(runner.pending?.gate).toBe("SOURCE_SELECT");

    await runner.decide(runner.pending!.approvalId, "approve", { repositoryId: "library" });
    await waitFor(
      () => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM" || runner.state.phase === "FAILED",
    );
    expect(runner.state.phase).not.toBe("FAILED");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "G1" || runner.state.phase === "FAILED");

    expect(runner.state.phase).not.toBe("FAILED");
    expect(runner.output.sourceRepository).toMatchObject({ id: "library", path: sourceB });
    expect(tasks.get(runner.state.id)?.source_repos).toBe(JSON.stringify(["library"]));
  });
});

describe("TaskRunner G1 修复方案多轮人机确认", () => {
  it("人工反馈会保留会话并生成新的待确认方案，确认后才进入修复", async () => {
    const runner = await registry.create("MX-DIALOG-1");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");

    const firstApprovalId = runner.pending!.approvalId;
    await runner.decide(firstApprovalId, "approve", {
      action: "revise",
      feedback: "请先确认启动初始化的空指针防护，并补充回归测试范围。",
    });

    expect(runner.state.phase).toBe("PLAN_READY");
    // N6 等待人工时 pipeline 不推进索引；新一轮仍停在同一个方案审批节点。
    expect(runner.state.nodeIndex).toBe(5);
    expect(runner.pending?.gate).toBe("G1");
    expect(runner.pending?.approvalId).not.toBe(firstApprovalId);
    expect(runner.output.plan).toMatchObject({
      revision: 2,
      summary: expect.stringContaining("空指针防护"),
    });
    expect(runner.output.planConversation).toEqual([
      expect.objectContaining({ role: "assistant", revision: 1 }),
      expect.objectContaining({
        role: "human",
        content: "请先确认启动初始化的空指针防护，并补充回归测试范围。",
      }),
      expect.objectContaining({ role: "assistant", revision: 2 }),
    ]);
    expect(tasks.get(runner.state.id)?.output_json ?? "").toContain("空指针防护");
    expect(
      events.some(
        (event) =>
          event.topic === "task.waiting_human" &&
          event.payload.approvalId === runner.pending?.approvalId,
      ),
    ).toBe(true);

    await runner.decide(runner.pending!.approvalId, "approve", { action: "confirm" });
    await waitFor(() => runner.state.phase === "COMMITTED" && runner.pending?.gate === "G2");
  });

  it("提交反馈时必须提供具体内容", async () => {
    const runner = await registry.create("MX-DIALOG-2");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.pending?.gate === "G1");

    await expect(
      runner.decide(runner.pending!.approvalId, "approve", { action: "revise", feedback: "  " }),
    ).rejects.toThrow("请填写对修复方案的反馈");
    expect(runner.pending?.gate).toBe("G1");
  });
});

describe("TaskRunner Agent 分析集成", () => {
  it("N4 路由、N5 源码定位调用已启用 Agent，N6 使用其方案草稿进入 G1", async () => {
    const calls: Array<{
      stage: string;
      agentIds?: string[];
      sourceRepository?: { id: string };
      history?: Array<{ actor: "human" | "ai"; note: string }>;
    }> = [];
    const agentRegistry = new TaskRegistry({
      tickets,
      tasks,
      audit,
      gate,
      jira: fakeJira,
      workflow,
      downloadRoot: path.join(dir, "downloads-agent"),
      sourceRepositories: () => [{ id: "source-agent", name: "Agent 源码", path: dir }],
      agentExecution: {
        async route() {
          calls.push({ stage: "route" });
          return {
            primary: ["checkout-agent"],
            confidence: 0.9,
            reason: "命中结算关键字",
            source: "l1",
            evidenceRefs: ["summary"],
          };
        },
        async analyze(input, agentIds) {
          calls.push({
            stage: "analyze",
            agentIds,
            sourceRepository: input.sourceRepository,
            history: input.history?.map(({ actor, note }) => ({ actor, note })),
          });
          await input.onSkillActivation?.({
            taskId: input.taskId,
            agentId: "checkout-agent",
            status: "activated",
            mode: "automatic",
            skillId: "workspace/log-analysis",
            activationId: "activation-1",
            sha256: "a".repeat(64),
          });
          await input.onToolLoopEvent?.({
            type: "tool-result",
            at: "2026-09-03T00:00:00.250Z",
            runId: "tool-loop-checkpoint",
            turn: 1,
            callId: "activation-1",
            toolName: "load_skill",
            ok: true,
            summary: "Application Skill activated",
            attempts: 1,
            snapshot: { runId: "tool-loop-checkpoint", state: "running", turns: 1, toolCalls: 1 },
          }, {
            type: "tool-result",
            runId: "tool-loop-checkpoint",
            turn: 1,
            callId: "activation-1",
            result: {
              callId: "activation-1",
              toolName: "load_skill",
              ok: true,
              summary: "Application Skill activated",
              output: {
                activationId: "activation-1",
                skillId: "workspace/log-analysis",
                bundleHash: "a".repeat(64),
                snapshotStatus: "ready",
                source: "/must-not-persist",
              },
              attempts: 1,
            },
          });
          await input.onToolLoopEvent?.({
            type: "tool-result",
            at: "2026-09-03T00:00:00.500Z",
            runId: "tool-loop-checkpoint",
            turn: 1,
            callId: "script-1",
            toolName: "run_skill_script",
            ok: true,
            summary: "Application Skill script analyze-log completed with 1 artifact",
            attempts: 1,
            scriptRun: {
              runId: "skill-run-1",
              skillId: "workspace/log-analysis",
              toolName: "analyze-log",
              durationMs: 4,
              backend: "trusted-local",
              artifacts: [
                {
                  handle: "application-skill-artifact://skill-run-1/report.json",
                  path: "report.json",
                  bytes: 8,
                },
              ],
            },
            snapshot: { runId: "tool-loop-checkpoint", state: "running", turns: 1, toolCalls: 1 },
          });
          await input.onToolLoopEvent?.({
            type: "started",
            at: "2026-09-03T00:00:00.000Z",
            runId: "tool-loop-checkpoint",
            snapshot: { runId: "tool-loop-checkpoint", state: "running", turns: 0, toolCalls: 0 },
          });
          await input.onToolLoopEvent?.({
            type: "stopped",
            at: "2026-09-03T00:00:01.000Z",
            runId: "tool-loop-checkpoint",
            stopReason: "max_turns",
            stopDetail: { maxTurns: 8 },
            snapshot: {
              runId: "tool-loop-checkpoint",
              state: "partial",
              turns: 8,
              toolCalls: 8,
              stopReason: "max_turns",
              stopDetail: { maxTurns: 8 },
            },
          });
          return [
            {
              agentId: "checkout-agent",
              hypotheses: [
                {
                  id: "H-checkout",
                  statement: "结算状态在边界条件下未正确刷新",
                  confidence: 0.88,
                  evidenceRefs: ["summary"],
                  excluded: false,
                },
              ],
              suspects: [],
              planDraft: {
                strategy: "修正结算状态同步",
                summary: "Agent 修复方案：补齐结算成功后的状态刷新。",
                rootCause: "结算状态未刷新",
                files: ["CheckoutViewModel.kt"],
                risk: "需验证重复回调。",
                testPlan: "覆盖成功与重复回调场景。",
              },
              confidence: 0.88,
              evidenceRefs: ["summary"],
            },
          ];
        },
      },
      onEvent: () => undefined,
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

    const runner = await agentRegistry.create("MX-AGENT");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");

    expect(calls).toContainEqual({ stage: "route" });
    expect(calls).toContainEqual({
      stage: "analyze",
      agentIds: ["checkout-agent"],
      sourceRepository: { id: "source-agent", name: "Agent 源码", path: dir },
    });
    expect(runner.output.route).toMatchObject({ agents: ["checkout-agent"] });
    expect(runner.output.agentResult).toMatchObject({ agentId: "checkout-agent" });
    expect(runner.output.agentToolLoop).toMatchObject({
      state: "partial",
      turns: 8,
      stopReason: "max_turns",
      stopDetail: { maxTurns: 8 },
    });
    expect(JSON.parse(tasks.get(runner.state.id)!.output_json)).toMatchObject({
      agentToolLoop: { state: "partial", stopReason: "max_turns" },
      agentSkillActivation: {
        skillId: "workspace/log-analysis",
        activationId: "activation-1",
        snapshotStatus: "ready",
      },
      agentSkillRun: {
        skillId: "workspace/log-analysis",
        toolName: "analyze-log",
        artifacts: [{ path: "report.json", bytes: 8 }],
      },
    });
    expect(
      audit.query({ taskId: runner.state.id, action: "agent.tool_loop", limit: 10 }),
    ).toHaveLength(4);
    const activations = audit.query({ taskId: runner.state.id, action: "agent.skill_activation", limit: 10 });
    expect(activations).toHaveLength(2);
    expect(JSON.stringify(activations)).not.toContain("/must-not-persist");
    const toolCalls = audit.query({ taskId: runner.state.id, action: "agent.skill_tool_call", limit: 10 });
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls.map((entry) => JSON.parse(entry.payload).toolName).sort()).toEqual([
      "load_skill",
      "run_skill_script",
    ]);
    const scriptToolAudit = toolCalls
      .map((entry) => JSON.parse(entry.payload) as Record<string, unknown>)
      .find((entry) => entry.toolName === "run_skill_script" && entry.phase === "result");
    expect(scriptToolAudit).toMatchObject({
      skillId: "workspace/log-analysis",
      declaredToolName: "analyze-log",
      artifactCount: 1,
      artifacts: [{ handle: "application-skill-artifact://skill-run-1/report.json", bytes: 8 }],
    });
    expect(JSON.stringify(scriptToolAudit)).not.toContain("/must-not-persist");
    expect(runner.output.hypotheses).toEqual(["结算状态在边界条件下未正确刷新"]);
    expect(runner.output.plan).toMatchObject({
      summary: "Agent 修复方案：补齐结算成功后的状态刷新。",
      files: ["CheckoutViewModel.kt"],
      agentId: "checkout-agent",
    });

    const firstApprovalId = runner.pending!.approvalId;
    await runner.decide(firstApprovalId, "approve", {
      action: "revise",
      feedback: "请增加重复回调和异常回滚的验证。",
    });
    await waitFor(() => runner.pending?.gate === "G1");
    const analyzeCalls = calls.filter((call) => call.stage === "analyze");
    expect(analyzeCalls).toHaveLength(2);
    expect(analyzeCalls[1]).toMatchObject({
      stage: "analyze",
      sourceRepository: { id: "source-agent" },
      history: expect.arrayContaining([
        { actor: "human", note: "请增加重复回调和异常回滚的验证。" },
      ]),
    });
    expect(runner.output.plan).toMatchObject({
      revision: 2,
      summary: "Agent 修复方案：补齐结算成功后的状态刷新。",
    });
    expect(runner.output.planConversation).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "human", content: "请增加重复回调和异常回滚的验证。" }),
      ]),
    );
  });
});

it("pauses N5 with actionable repair data when a pinned Application Skill is blocked", async () => {
  const blockedRegistry = new TaskRegistry({
    tickets,
    tasks,
    audit,
    gate: new GateManager(),
    jira: fakeJira,
    workflow,
    downloadRoot: path.join(dir, "downloads-agent-blocked"),
    sourceRepositories: () => [{ id: "source-blocked", name: "源码", path: dir }],
    agentExecution: {
      async route() {
        return {
          primary: ["blocked-agent"],
          confidence: 1,
          reason: "test",
          source: "l1",
          evidenceRefs: [],
        };
      },
      async analyze() {
        throw new AgentSkillBlockedError({
          agentId: "blocked-agent",
          skillId: "workspace/log-analysis",
          reasonCode: "E_SKILL_ENVIRONMENT_REQUIRED",
          repairAction: "prepare_environment",
          selection: {
            mode: "pinned",
            selectionReason: "Pinned by test.",
            catalogSize: 1,
            candidates: [
              { id: "workspace/log-analysis", name: "log-analysis", description: "Analyze logs" },
            ],
            allowedSkillIds: ["workspace/log-analysis"],
            pinnedSkillId: "workspace/log-analysis",
          },
        });
      },
    },
    onEvent: () => undefined,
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

  const runner = await blockedRegistry.create("MX-AGENT-SKILL-BLOCKED");
  await skipLogsForSourceLocation(runner, false);
  await waitFor(() => runner.pending?.gate === "AGENT_SKILL_REPAIR");
  expect(runner.output.agentSkillBlock).toMatchObject({
    skillId: "workspace/log-analysis",
    reasonCode: "E_SKILL_ENVIRONMENT_REQUIRED",
    repairAction: "prepare_environment",
  });
  expect(runner.pending?.payload).toMatchObject({
    repairAction: "prepare_environment",
    candidates: [{ id: "workspace/log-analysis" }],
  });
  await runner.decide(runner.pending!.approvalId, "approve", { mode: "retry" });
  await waitFor(() => runner.pending?.gate === "AGENT_SKILL_REPAIR");
});

describe("Skill Tool Loop recovery", () => {
  it("restores an interrupted non-idempotent call as a safe confirmation gate without exposing its private input", () => {
    const taskId = "task-recovery-confirmation";
    const ticketKey = "MX-RECOVERY-CONFIRM";
    tickets.upsert({
      ...fakeTicket(ticketKey),
      components: "[]",
      labels: "[]",
      fix_versions: "[]",
      affects_versions: "[]",
      description_md: "",
      created_at: "2026-09-03T00:00:00.000Z",
      updated_at: "2026-09-03T00:00:00.000Z",
    });
    const runId = "agent-task-recovery-confirmation-agent-1";
    tasks.upsert({
      id: taskId,
      ticket_key: ticketKey,
      phase: "LOCATING",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      node_index: 5,
      output_json: JSON.stringify({
        _agentToolLoopRecovery: {
          version: 1,
          runs: {
            [runId]: {
              events: [
                {
                  type: "started",
                  at: "2026-09-03T00:00:00.000Z",
                  runId,
                  snapshot: { runId, state: "running", turns: 0, toolCalls: 0 },
                },
                {
                  type: "turn",
                  at: "2026-09-03T00:00:01.000Z",
                  runId,
                  turn: 1,
                  assistantText: "run",
                  finishReason: "tool_calls",
                  toolCalls: [
                    { callId: "write", name: "run_skill_script", inputSummary: "[private]" },
                  ],
                  snapshot: { runId, state: "running", turns: 1, toolCalls: 0 },
                },
                {
                  type: "tool-call",
                  at: "2026-09-03T00:00:02.000Z",
                  runId,
                  turn: 1,
                  callId: "write",
                  toolName: "run_skill_script",
                  kind: "script",
                  idempotent: false,
                  status: "running",
                  attempts: 1,
                  snapshot: { runId, state: "running", turns: 1, toolCalls: 1 },
                },
              ],
              privateEvents: [
                {
                  type: "turn",
                  runId,
                  turn: 1,
                  toolCalls: [
                    {
                      callId: "write",
                      name: "run_skill_script",
                      input: { secret: "never-rendered" },
                    },
                  ],
                },
              ],
            },
          },
        },
      }),
      pending_json: null,
      last_error: null,
      created_at: "2026-09-03T00:00:00.000Z",
      updated_at: "2026-09-03T00:00:00.000Z",
    });
    const restored = new TaskRegistry({
      tickets,
      tasks,
      audit,
      gate: new GateManager(),
      jira: fakeJira,
      workflow,
      downloadRoot: path.join(dir, "downloads-recovery-confirmation"),
      sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
      onEvent: () => undefined,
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
    restored.restorePersisted();
    const runner = restored.get(taskId)!;
    expect(runner.pending).toMatchObject({ gate: "AGENT_TOOL_RECOVERY" });
    expect(runner.output.agentSkillRecovery).toMatchObject({
      status: "awaiting_confirmation",
      pendingAction: "retry_or_abandon",
      calls: [{ callId: "write", idempotent: false }],
    });
    expect(JSON.stringify(runner.output.agentSkillRecovery)).not.toContain("never-rendered");
    const stored = JSON.parse(tasks.get(taskId)!.output_json!);
    expect(stored.agentSkillRecovery).toMatchObject({ status: "awaiting_confirmation" });
    // The only durable terminal update created by recovery is interruption; it does not republish success/audit artifacts.
    expect(
      stored._agentToolLoopRecovery.runs[runId].events.filter(
        (event: { type: string; status?: string }) =>
          event.type === "tool-call" && event.status === "interrupted",
      ),
    ).toHaveLength(1);
  });
});
