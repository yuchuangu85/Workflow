// 任务中心数据面（IPC 契约 §5.4 task.list { filter? } / §6 queue.changed）：
// 内存 runner 与 task_session 归档行合并、分组映射、队列计数与角标事件。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import type { JiraTicket } from "@jira/jira-client";
import { GateManager } from "@jira/task-core";
import { createTaskHandlers, publishTaskTimeline, taskGroupOf } from "../src/handlers";
import { TaskRegistry } from "../src/task-runner";
import type { AgentExecutionService } from "../src/agent-service";

function fakeTicket(key: string): JiraTicket {
  return {
    key,
    title: "标题" + key,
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
    descriptionMd: "描述",
    environment: null,
    url: "",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-02T00:00:00.000Z",
  };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-taskcenter-"));
fs.writeFileSync(path.join(dir, "Main.kt"), "fun main() {}\n");
const db = openDatabase(path.join(dir, "t.db"));
const tickets = new TicketDao(db);
const taskDao = new TaskDao(db);
const taskCenterAgentExecution: AgentExecutionService = {
  async route() {
    return {
      primary: ["task-center-agent"],
      confidence: 1,
      reason: "test",
      source: "l1",
      evidenceRefs: ["summary"],
    };
  },
  overrideRoute(input, agentIds, note) {
    return {
      primary: [...new Set(agentIds)],
      confidence: 1,
      reason: note ?? "人工改派",
      source: "override",
      evidenceRefs: input.evidence.summary ? ["summary"] : [],
    };
  },
  async analyze(input, agentIds) {
    const repoId = input.sourceRepository?.id ?? "source-main";
    return [
      {
        agentId: agentIds[0] ?? "task-center-agent",
        hypotheses: [
          {
            id: "H1",
            statement: "任务中心测试根因",
            confidence: 1,
            evidenceRefs: ["summary"],
            excluded: false,
          },
        ],
        suspects: [
          { repoId, file: "Main.kt", line: 1, hitBy: "symbol", score: 1, evidence: "Main" },
        ],
        planDraft: {
          strategy: "test",
          summary: "任务中心测试方案",
          rootCause: "任务中心测试根因",
          files: ["Main.kt"],
          risk: "low",
          testPlan: "test",
          patch: "test patch",
        },
        confidence: 1,
        evidenceRefs: ["summary"],
      },
    ];
  },
};

function isolatedTaskStore(taskId: string): TaskDao {
  return new Proxy(taskDao, {
    get(target, property) {
      if (property === "list" || property === "listRecoverable") {
        return () => {
          const row = target.get(taskId);
          return row ? [row] : [];
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function makeHarness(options: { maxConcurrentTasks?: number } = {}, taskStore: TaskDao = taskDao) {
  const events: Array<{ topic: string; payload: unknown }> = [];
  const audit = new AuditWriter(db);
  const registry = new TaskRegistry(
    {
      tickets,
      tasks: taskStore,
      audit,
      gate: new GateManager(),
      jira: undefined,
      ticketSource: { getIssue: vi.fn(async (key: string) => fakeTicket(key)) },
      workflow: undefined,
      downloadRoot: path.join(dir, "downloads"),
      sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
      agentExecution: taskCenterAgentExecution,
      onEvent: (topic, payload) => events.push({ topic, payload }),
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
    options,
  );
  const handlers = createTaskHandlers({
    registry,
    tasks: taskStore,
    audit,
    tickets,
  });
  return { registry, handlers, events, audit };
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待超时");
    await delay(20);
  }
}

afterAll(() => db.close());

describe("相位分组映射", () => {
  it("按 UI §8.1 把相位归到四个分组", () => {
    expect(taskGroupOf("ANALYZING")).toBe("active");
    expect(taskGroupOf("REVIEWING")).toBe("human");
    expect(taskGroupOf("VERIFYING")).toBe("human");
    expect(taskGroupOf("DONE")).toBe("done");
    expect(taskGroupOf("FAILED")).toBe("failed");
    expect(taskGroupOf("FETCHED", "RUNNING", true)).toBe("human");
  });

  it("中止是终态，按已结束归档而不是留在进行中", () => {
    // task-pause-abort-resume §4：ABORTED 不可恢复，相位可能还停在半路。
    expect(taskGroupOf("ANALYZING", "ABORTED")).toBe("done");
  });

  it("未知相位回退到进行中，不被列表吞掉", () => {
    expect(taskGroupOf("SOMETHING_NEW")).toBe("active");
  });
});

describe("task.list 任务中心列表", () => {
  it("补齐工单标题与 Jira 状态供双徽标使用", async () => {
    const { registry, handlers } = makeHarness();
    await registry.create("MX-101");

    const row = handlers.list().find((v) => v.ticketKey === "MX-101");
    expect(row?.ticketTitle).toBe("标题MX-101");
    expect(row?.jiraStatus).toBe("Open");
    expect(row?.live).toBe(true);
  });

  it("N4 持久化自动路由并等待 ROUTE_CONFIRM，批准后才进入 N5", async () => {
    const { registry, audit } = makeHarness();
    const runner = await registry.create("MX-ROUTE-CONFIRM");
    await until(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
    await until(() => runner.pending?.gate === "ROUTE_CONFIRM");

    expect(runner.state).toMatchObject({ phase: "ROUTING", nodeIndex: 3 });
    expect(runner.output.route).toMatchObject({
      agents: ["task-center-agent"],
      source: "l1",
      generation: 0,
    });
    expect(runner.output.agentResult).toBeUndefined();
    expect(JSON.parse(taskDao.get(runner.state.id)!.pending_json!)).toMatchObject({
      gate: "ROUTE_CONFIRM",
    });

    await runner.decide(runner.pending!.approvalId, "approve");
    await until(() => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    expect(runner.output.agentResult).toMatchObject({ agentId: "task-center-agent" });
    const confirmations = audit.query({ taskId: runner.state.id, action: "route.confirmed" });
    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]?.actor).toBe("human");
  });

  it("task.overrideRoute 仅在 ROUTE_CONFIRM 持久化人工路由并直接恢复 N5", async () => {
    const { registry, handlers, audit } = makeHarness();
    const runner = await registry.create("MX-ROUTE-OVERRIDE");
    await until(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
    await until(() => runner.pending?.gate === "ROUTE_CONFIRM");

    await expect(
      handlers.overrideRoute({ taskId: runner.state.id, agentIds: ["manual-agent"] }),
    ).resolves.toEqual({ ok: true });
    expect(runner.output.routeOverride).toMatchObject({
      agentIds: ["manual-agent"],
      source: "human",
      reason: "用户人工改派",
      evidenceRefs: ["summary"],
      generation: 0,
    });
    expect(JSON.parse(taskDao.get(runner.state.id)!.output_json)).toMatchObject({
      routeOverride: { agentIds: ["manual-agent"], source: "human", generation: 0 },
      route: {
        agents: ["manual-agent"],
        source: "override",
        overrideSource: "human",
        generation: 0,
      },
    });

    await until(() => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    expect(runner.output.agentResult).toMatchObject({ agentId: "manual-agent" });
    const decisions = audit.query({ taskId: runner.state.id, action: "route.decision" });
    const overrides = audit.query({ taskId: runner.state.id, action: "route.overridden" });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.actor).toBe("system");
    expect(overrides).toHaveLength(1);
    expect(overrides[0]?.actor).toBe("human");
  });

  it("task.overrideRoute 仅允许 ROUTE_CONFIRM，并拒绝非法 payload 与后续状态", async () => {
    const { registry, handlers } = makeHarness();
    await expect(handlers.overrideRoute({ taskId: "missing", agentIds: [] })).rejects.toThrow(
      "任务不存在",
    );
    await expect(
      handlers.overrideRoute({ taskId: "missing", agentIds: "manual-agent" }),
    ).rejects.toThrow("Agent 列表格式无效");

    const runner = await registry.create("MX-ROUTE-LATE");
    await until(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await expect(
      handlers.overrideRoute({ taskId: runner.state.id, agentIds: ["manual-agent"] }),
    ).rejects.toThrow("仅可在路由确认检查点人工改派");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
    await until(() => runner.pending?.gate === "ROUTE_CONFIRM");
    await runner.decide(runner.pending!.approvalId, "approve");
    await until(() => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    await until(() => !runner.isRunning);
    await expect(
      handlers.overrideRoute({ taskId: runner.state.id, agentIds: ["manual-agent"] }),
    ).rejects.toThrow("仅可在路由确认检查点人工改派");
  });

  it("task.records 从审计表返回可恢复的记录流", async () => {
    const { registry, handlers } = makeHarness();
    const runner = await registry.create("MX-103");
    await until(
      () => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED",
    );

    const records = handlers.records({ taskId: runner.state.id });
    expect(records.length).toBeGreaterThan(0);
    expect(records.some((record) => record.text.includes("N1 拉取工单"))).toBe(true);
    expect(
      records.every((record) => record.id > 0 && record.ts && record.actor && record.text),
    ).toBe(true);
  });

  it("task.timeline 用持久化 audit id 回放，并只广播成功写入后的同一记录", async () => {
    const { registry, handlers, audit } = makeHarness();
    const runner = await registry.create("MX-TIMELINE");
    await until(
      () => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED",
    );
    const initial = handlers.timeline({ taskId: runner.state.id });
    const events: Array<{ topic: string; payload: unknown }> = [];
    const stop = publishTaskTimeline(audit, (topic, payload) => events.push({ topic, payload }));
    const appended = audit.append({
      actor: "human",
      action: "timeline.replayed",
      taskId: runner.state.id,
      payload: { reason: "cursor regression" },
    });
    audit.append({ actor: "human", action: "timeline.other", taskId: "unrelated-task" });
    stop();

    const replay = handlers.timeline({ taskId: runner.state.id, afterId: initial.highWatermark });
    expect(replay.items).toEqual([
      expect.objectContaining({ id: appended.id, text: "cursor regression" }),
    ]);
    expect(replay.nextCursor).toBe(appended.id);
    expect(events).toContainEqual({
      topic: "task.timeline",
      payload: {
        taskId: runner.state.id,
        record: expect.objectContaining({ id: appended.id, text: "cursor regression" }),
        cursor: appended.id,
      },
    });
    // Publisher is application-wide; task isolation is enforced by the cursor query, not by
    // suppressing other task events on the shared Electron topic.
    expect(events).toContainEqual(
      expect.objectContaining({ payload: expect.objectContaining({ taskId: "unrelated-task" }) }),
    );
    expect(replay.items.map((item) => item.text)).not.toContain("timeline.other");
  });

  it("用户中止后可重试，记录流保留各轮记录并写入新一轮分界", async () => {
    const { registry, handlers, audit } = makeHarness();
    const runner = await registry.create("MX-RETRY-ABORT");
    await until(
      () => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED",
    );
    audit.append({
      actor: "system",
      action: "previous.run.record",
      taskId: runner.state.id,
      payload: { reason: "上一轮专属记录" },
    });

    runner.abort("用户中止");
    expect(runner.state.status).toBe("ABORTED");
    handlers.retry({ taskId: runner.state.id });
    await until(
      () => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED",
    );

    expect(runner.state.status).toBe("RUNNING");
    expect(handlers.records({ taskId: runner.state.id }).map((record) => record.text)).toEqual(
      expect.arrayContaining(["重新开始分析（保留此前记录）", "上一轮专属记录"]),
    );
    // 用户可见记录流与审计都保持只增可追溯。
    expect(
      audit
        .query({ taskId: runner.state.id, limit: 500 })
        .some((row) => row.action === "previous.run.record"),
    ).toBe(true);
  });

  it("按 filter.group 过滤，并支持按工单号取该单的任务", async () => {
    const { registry, handlers } = makeHarness();
    const runner = await registry.create("MX-102");
    await until(
      () => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED",
    );

    const human = handlers.list({ filter: { group: "human" } });
    expect(human.some((v) => v.taskId === runner.state.id)).toBe(true);
    expect(human.every((v) => v.group === "human")).toBe(true);
    expect(human.find((v) => v.taskId === runner.state.id)).toMatchObject({
      phase: "FETCHED",
      pending: { gate: "LOG_DOWNLOAD_DECISION" },
    });

    const byKey = handlers.list({ filter: { ticketKey: "MX-102" } });
    expect(byKey.every((v) => v.ticketKey === "MX-102")).toBe(true);
    expect(byKey.length).toBeGreaterThan(0);
  });

  it("registry 里没有的历史任务仍然可见，但标为 live=false", async () => {
    const { handlers } = makeHarness();
    // 模拟重启后的场景：只有 task_session 行，没有内存 runner。
    tickets.upsert({
      key: "MX-900",
      title: "历史任务",
      type: "Bug",
      status: "Closed",
      priority: "P2",
      assignee: null,
      reporter: null,
      project: "MX",
      components: "[]",
      labels: "[]",
      fix_versions: "[]",
      affects_versions: "[]",
      description_md: "",
      environment: null,
      url: "",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });
    taskDao.upsert({
      id: "task_MX-900_1",
      ticket_key: "MX-900",
      phase: "DONE",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      node_index: 9,
      output_json: JSON.stringify({ commit: { hash: "abc123" } }),
      pending_json: JSON.stringify({
        approvalId: "ap_MX-900_1",
        gate: "G2",
        payload: { title: "确认提交" },
      }),
      last_error: "等待提交确认",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });

    const row = handlers.list().find((v) => v.taskId === "task_MX-900_1");
    expect(row).toBeDefined();
    expect(row?.live).toBe(false);
    expect(row?.group).toBe("done");
    expect(row?.ticketTitle).toBe("历史任务");
    expect(row).toMatchObject({
      nodeIndex: 9,
      output: { commit: { hash: "abc123" } },
      pending: { approvalId: "ap_MX-900_1", gate: "G2", payload: { title: "确认提交" } },
      lastError: "等待提交确认",
    });
  });

  it("同一任务同时在内存和归档里时只出现一次，且用 runner 的实时数据", async () => {
    const { registry, handlers } = makeHarness();
    const runner = await registry.create("MX-103");
    await until(
      () => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED",
    );

    const rows = handlers.list().filter((v) => v.taskId === runner.state.id);
    expect(rows).toHaveLength(1);
    // runner 视图才有 pending/output，归档行没有。
    expect(rows[0]?.live).toBe(true);
    expect(rows[0]?.pending?.gate).toBe("LOG_DOWNLOAD_DECISION");
  });
});

describe("task.get 任务详情", () => {
  it("registry 里没有的历史任务也能打开详情，返回 live=false 的只读视图", () => {
    // 之前 get 只查 registry，列表里看得见的归档任务点「查看」会报「任务不存在」。
    const { handlers } = makeHarness();
    // task_session.ticket_key 有外键，先落工单行。
    tickets.upsert({
      key: "MX-901",
      title: "历史详情",
      type: "Bug",
      status: "Closed",
      priority: "P2",
      assignee: null,
      reporter: null,
      project: "MX",
      components: "[]",
      labels: "[]",
      fix_versions: "[]",
      affects_versions: "[]",
      description_md: "",
      environment: null,
      url: "",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });
    taskDao.upsert({
      id: "task_MX-901_1",
      ticket_key: "MX-901",
      phase: "DONE",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });

    const view = handlers.get({ taskId: "task_MX-901_1" });
    expect(view.taskId).toBe("task_MX-901_1");
    expect(view.live).toBe(false);
    expect(view.ticketKey).toBe("MX-901");
    expect(view.group).toBe("done");
    expect(view.pending).toBeNull();
  });

  it("归档任务视图将历史绝对日志路径降为文件名", () => {
    tickets.upsert({
      key: "MX-902",
      title: "日志路径脱敏",
      type: "Bug",
      status: "Open",
      priority: "P2",
      assignee: null,
      reporter: null,
      project: "MX",
      components: "[]",
      labels: "[]",
      fix_versions: "[]",
      affects_versions: "[]",
      description_md: "",
      environment: null,
      url: "",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });
    taskDao.upsert({
      id: "task_MX-902_1",
      ticket_key: "MX-902",
      phase: "DONE",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      output_json: JSON.stringify({
        logFiles: ["/private/var/folders/secret/device.log"],
        _logArtifactDirectory: "/private/var/folders/secret/private-artifacts",
        _logArtifact: { directory: "/private/var/folders/secret/private-artifacts" },
        _savedLogArtifact: { directory: "/Users/example/configured-downloads/MX-902/logs-private" },
      }),
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });

    const { handlers } = makeHarness();
    const output = handlers.get({ taskId: "task_MX-902_1" }).output;
    expect(output).toMatchObject({ logFiles: ["device.log"] });
    expect(output).not.toHaveProperty("_logArtifactDirectory");
    expect(output).not.toHaveProperty("_logArtifact");
    expect(output).not.toHaveProperty("_savedLogArtifact");
  });

  it("任务视图会脱敏 live 和归档 lastError 中的主机路径", async () => {
    tickets.upsert({
      key: "MX-903",
      title: "错误路径脱敏",
      type: "Bug",
      status: "Open",
      priority: "P2",
      assignee: null,
      reporter: null,
      project: "MX",
      components: "[]",
      labels: "[]",
      fix_versions: "[]",
      affects_versions: "[]",
      description_md: "",
      environment: null,
      url: "",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });
    taskDao.upsert({
      id: "task_MX-903_1",
      ticket_key: "MX-903",
      phase: "FAILED",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      output_json: "{}",
      pending_json: null,
      last_error:
        "日志目录不存在: /private/var/folders/secret/jira-log-download-123; Windows: C:\\Users\\secret\\artifact.log; UNC: \\\\server\\share\\artifact.log",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });
    const { handlers } = makeHarness();
    const archived = handlers.get({ taskId: "task_MX-903_1" });
    expect(archived.lastError).toContain("[REDACTED_PATH]");
    expect(archived.lastError).not.toContain("/private/var/folders/secret");
    expect(archived.lastError).not.toContain("C:\\Users\\secret");
    expect(archived.lastError).not.toContain("\\server\\share");

    const { registry, handlers: liveHandlers } = makeHarness();
    const liveRunner = await registry.create("MX-104");
    await until(() => liveRunner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    liveRunner.state.lastError = "private: /private/var/folders/secret/jira-log-download-live";
    const live = liveHandlers.get({ taskId: liveRunner.state.id });
    expect(live.lastError).toContain("[REDACTED_PATH]");
    expect(live.lastError).not.toContain("/private/var/folders/secret");
  });

  it("内存里有 runner 时优先返回实时视图", async () => {
    const { registry, handlers } = makeHarness();
    const runner = await registry.create("MX-104");
    await until(
      () => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED",
    );

    const view = handlers.get({ taskId: runner.state.id });
    expect(view.live).toBe(true);
    expect(view.pending?.gate).toBe("LOG_DOWNLOAD_DECISION");
  });

  it("主进程重启后恢复 ROUTE_CONFIRM，并可改派后继续 N5", async () => {
    const first = makeHarness();
    const runner = await first.registry.create("MX-105");
    await until(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
    await until(() => runner.pending?.gate === "ROUTE_CONFIRM");
    expect(runner.output.route).toMatchObject({
      agents: ["task-center-agent"],
      source: "l1",
      generation: 0,
    });

    const restarted = makeHarness();
    restarted.registry.restorePersisted();
    const restored = restarted.handlers.get({ taskId: runner.state.id });
    expect(restored).toMatchObject({
      live: true,
      phase: "ROUTING",
      nodeIndex: 3,
      pending: { gate: "ROUTE_CONFIRM", approvalId: runner.pending?.approvalId },
      output: {
        route: { agents: ["task-center-agent"], source: "l1", generation: 0 },
      },
    });

    await restarted.handlers.overrideRoute({
      taskId: runner.state.id,
      agentIds: ["recovered-agent"],
    });
    await until(
      () =>
        restarted.handlers.get({ taskId: runner.state.id }).pending?.gate ===
        "SOURCE_LOCATE_CONFIRM",
    );
    const continued = restarted.handlers.get({ taskId: runner.state.id });
    expect(continued.output).toMatchObject({
      routeOverride: { agentIds: ["recovered-agent"], source: "human", generation: 0 },
      route: {
        agents: ["recovered-agent"],
        source: "override",
        overrideSource: "human",
        generation: 0,
      },
      agentResult: { agentId: "recovered-agent" },
    });
    expect(continued.pending?.gate).toBe("SOURCE_LOCATE_CONFIRM");
  });

  it("主进程重启后恢复 FAILED 任务，并允许从流程页重试", async () => {
    const taskId = "task_MX-107_1";
    tickets.upsert({
      key: "MX-107",
      title: "失败后可重试",
      type: "Bug",
      status: "Open",
      priority: "P1",
      assignee: null,
      reporter: null,
      project: "MX",
      components: "[]",
      labels: "[]",
      fix_versions: "[]",
      affects_versions: "[]",
      description_md: "描述",
      environment: null,
      url: "",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });
    taskDao.upsert({
      id: taskId,
      ticket_key: "MX-107",
      phase: "FAILED",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      node_index: 4,
      output_json: JSON.stringify({ ticket: fakeTicket("MX-107") }),
      pending_json: null,
      last_error: "分析失败",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });
    const isolatedTasks = isolatedTaskStore(taskId);
    const { registry, handlers } = makeHarness({}, isolatedTasks);

    registry.restorePersisted();
    expect(handlers.get({ taskId })).toMatchObject({
      live: true,
      phase: "FAILED",
      status: "PAUSED",
      lastError: "分析失败",
    });

    await handlers.retry({ taskId });
    expect(handlers.get({ taskId }).live).toBe(true);
    expect(handlers.get({ taskId }).phase).not.toBe("FAILED");
  });

  it("主进程重启后恢复 ABORTED 任务，并显示可重试的 live 流程", async () => {
    const taskId = "task_MX-108_1";
    tickets.upsert({
      key: "MX-108",
      title: "中止后可重试",
      type: "Bug",
      status: "Open",
      priority: "P1",
      assignee: null,
      reporter: null,
      project: "MX",
      components: "[]",
      labels: "[]",
      fix_versions: "[]",
      affects_versions: "[]",
      description_md: "描述",
      environment: null,
      url: "",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });
    taskDao.upsert({
      id: taskId,
      ticket_key: "MX-108",
      phase: "ANALYZING",
      queue_state: "ABORTED",
      workspace: null,
      source_repos: "[]",
      branch: null,
      node_index: 3,
      output_json: JSON.stringify({ ticket: fakeTicket("MX-108") }),
      pending_json: null,
      last_error: "用户中止",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });
    const isolatedTasks = isolatedTaskStore(taskId);
    const { registry, handlers } = makeHarness({}, isolatedTasks);

    registry.restorePersisted();
    expect(handlers.get({ taskId })).toMatchObject({
      live: true,
      phase: "ANALYZING",
      status: "ABORTED",
      queueState: "PAUSED_BY_USER",
      lastError: "用户中止",
    });

    await handlers.retry({ taskId });
    expect(handlers.get({ taskId })).toMatchObject({
      live: true,
      phase: "QUERYING",
      status: "RUNNING",
    });
  });

  it("重启后没有 pending 的未结束任务显示可继续执行，并可恢复到流程节点", async () => {
    const taskId = "task_MX-106_1";
    tickets.upsert({
      key: "MX-106",
      title: "可继续任务",
      type: "Bug",
      status: "Open",
      priority: "P1",
      assignee: null,
      reporter: null,
      project: "MX",
      components: "[]",
      labels: "[]",
      fix_versions: "[]",
      affects_versions: "[]",
      description_md: "",
      environment: null,
      url: "",
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });
    taskDao.upsert({
      id: taskId,
      ticket_key: "MX-106",
      phase: "QUERYING",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      node_index: 0,
      output_json: "{}",
      pending_json: null,
      last_error: null,
      created_at: "2026-08-01T00:00:00.000Z",
      updated_at: "2026-08-01T00:00:00.000Z",
    });
    // 该测试只恢复目标任务，避免共享测试数据库中的其他未结束任务占用并发槽。
    const isolatedTasks = isolatedTaskStore(taskId);
    const { registry, handlers } = makeHarness({}, isolatedTasks);

    registry.restorePersisted();
    const restored = handlers.get({ taskId });
    expect(restored).toMatchObject({
      live: true,
      status: "PAUSED",
      queueState: "PAUSED_BY_USER",
      phase: "QUERYING",
      pending: null,
    });

    await handlers.resume({ taskId });
    await until(() => handlers.get({ taskId }).pending?.gate === "LOG_DOWNLOAD_DECISION");
    expect(handlers.get({ taskId }).status).toBe("RUNNING");
  });

  it("两边都查不到才报 E_NOT_FOUND", () => {
    const { handlers } = makeHarness();
    expect(() => handlers.get({ taskId: "task_NOPE_1" })).toThrowError(
      expect.objectContaining({ code: "E_NOT_FOUND" }),
    );
  });
});

describe("并发槽与 FIFO 队列", () => {
  it("等待人工的任务释放执行槽位，后续任务无需中止前序任务即可补位", async () => {
    const { registry, handlers } = makeHarness({ maxConcurrentTasks: 1 });
    const first = await registry.create("MX-QUEUE-1");
    await until(
      () => first.pending?.gate === "LOG_DOWNLOAD_DECISION" || first.state.phase === "FAILED",
    );
    expect(first.pending?.gate).toBe("LOG_DOWNLOAD_DECISION");

    const second = await registry.create("MX-QUEUE-2");
    await until(
      () => second.pending?.gate === "LOG_DOWNLOAD_DECISION" || second.state.phase === "FAILED",
    );
    expect(second.queueState).toBe("RUNNING");
    expect(handlers.queueCounts()).toMatchObject({ queued: 0, waitingHuman: 2, running: 0 });
  });

  it("任务终态结束不阻塞其他等待人工的任务", async () => {
    const { registry, handlers } = makeHarness({ maxConcurrentTasks: 1 });
    const first = await registry.create("MX-QUEUE-3");
    await until(
      () => first.pending?.gate === "LOG_DOWNLOAD_DECISION" || first.state.phase === "FAILED",
    );
    await first.decide(first.pending!.approvalId, "approve", { mode: "skip" });
    await until(() => first.pending?.gate === "ROUTE_CONFIRM" || first.state.phase === "FAILED");
    expect(first.pending?.gate).toBe("ROUTE_CONFIRM");
    await first.decide(first.pending!.approvalId, "approve");
    await until(
      () => first.pending?.gate === "SOURCE_LOCATE_CONFIRM" || first.state.phase === "FAILED",
    );
    expect(first.pending?.gate).toBe("SOURCE_LOCATE_CONFIRM");
    await first.decide(first.pending!.approvalId, "approve");
    await until(() => first.pending?.gate === "G1" || first.state.phase === "FAILED");
    expect(first.pending?.gate).toBe("G1");

    const second = await registry.create("MX-QUEUE-4");
    await until(
      () => second.pending?.gate === "LOG_DOWNLOAD_DECISION" || second.state.phase === "FAILED",
    );
    expect(second.queueState).toBe("RUNNING");

    await first.decide(first.pending!.approvalId, "reject", undefined, "测试终止");
    expect(first.state.phase).toBe("FAILED");
    expect(second.pending?.gate).toBe("LOG_DOWNLOAD_DECISION");
    expect(handlers.queueCounts()).toMatchObject({ queued: 0, waitingHuman: 1, running: 0 });
  });
});

describe("queue.changed 与队列计数", () => {
  it("等待人工的任务计入 waitingHuman，暂停的计入 paused", async () => {
    const { registry, handlers } = makeHarness();
    const runner = await registry.create("MX-201");
    await until(
      () => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED",
    );

    expect(handlers.queueCounts().waitingHuman).toBe(1);

    runner.pause();
    const paused = handlers.queueCounts();
    expect(paused.paused).toBe(1);
    expect(paused.waitingHuman).toBe(0);
    // 暂停任务释放槽位；当前没有排队任务，因此 queued 为 0。
    expect(paused.queued).toBe(0);
  });

  it("状态变化后补发 queue.changed，顶栏角标不用轮询", async () => {
    const { registry, events } = makeHarness();
    const runner = await registry.create("MX-202");
    await until(
      () => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED",
    );

    const queueEvents = events.filter((e) => e.topic === "queue.changed");
    expect(queueEvents.length).toBeGreaterThan(0);
    const last = queueEvents[queueEvents.length - 1]?.payload as { waitingHuman: number };
    expect(last.waitingHuman).toBe(1);
  });
});

describe("P1-06 queue IPC handlers", () => {
  it("批量入队按输入顺序保留重复项并返回逐项失败", async () => {
    const { registry, handlers } = makeHarness();
    const create = vi.spyOn(registry, "create").mockImplementation(async (key: string) => {
      if (key === "MX-BAD") {
        const error = new Error("已有运行中任务") as Error & { code?: string };
        error.code = "E_CONFLICT";
        throw error;
      }
      return { state: { id: `task-${key}-${create.mock.calls.length}` } } as never;
    });

    await expect(handlers.queue({ keys: ["MX-1", "MX-BAD", "MX-1"] })).resolves.toEqual({
      queued: ["task-MX-1-1", "task-MX-1-3"],
      results: [
        { key: "MX-1", ok: true, taskId: "task-MX-1-1" },
        {
          key: "MX-BAD",
          ok: false,
          error: { code: "E_CONFLICT", message: "已有运行中任务" },
        },
        { key: "MX-1", ok: true, taskId: "task-MX-1-3" },
      ],
    });
    expect(create.mock.calls.map(([key]) => key)).toEqual(["MX-1", "MX-BAD", "MX-1"]);
  });

  it("批量入队拒绝非字符串、空 key 与超出上限的输入，不静默跳过", async () => {
    const { registry, handlers } = makeHarness();
    const create = vi.spyOn(registry, "create");

    await expect(handlers.queue({ keys: ["MX-1", 7] })).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
    await expect(handlers.queue({ keys: ["  "] })).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
    await expect(
      handlers.queue({ keys: Array.from({ length: 101 }, (_, i) => `MX-${i}`) }),
    ).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("队列控制只校验 taskId 并委托 Registry API", () => {
    const { registry, handlers } = makeHarness();
    const queueRegistry = registry as typeof registry & {
      moveToFront(taskId: string): void;
      removeQueued(taskId: string): void;
      pauseInQueue(taskId: string): void;
      pauseQueue(): void;
      resumeQueue(): void;
      queueSnapshot(): {
        paused: boolean;
        maxConcurrentTasks: number;
        queued: string[];
        waitingLock: string[];
      };
    };
    queueRegistry.moveToFront = vi.fn();
    queueRegistry.removeQueued = vi.fn();
    queueRegistry.pauseInQueue = vi.fn();
    queueRegistry.pauseQueue = vi.fn();
    queueRegistry.resumeQueue = vi.fn();
    queueRegistry.queueSnapshot = vi.fn(() => ({
      paused: true,
      maxConcurrentTasks: 3,
      queued: ["t2", "t1"],
      waitingLock: ["t3"],
    }));

    expect(handlers.moveToFront({ taskId: "t1" })).toEqual({ ok: true });
    expect(handlers.removeFromQueue({ taskId: "t2" })).toEqual({ ok: true });
    expect(handlers.pauseInQueue({ taskId: "t3" })).toEqual({ ok: true });
    expect(handlers.pauseQueue()).toEqual({ ok: true });
    expect(handlers.resumeQueue()).toEqual({ ok: true });
    expect(handlers.queueSnapshot()).toEqual({
      paused: true,
      maxConcurrentTasks: 3,
      queued: ["t2", "t1"],
      waitingLock: ["t3"],
    });
    expect(queueRegistry.moveToFront).toHaveBeenCalledWith("t1");
    expect(queueRegistry.removeQueued).toHaveBeenCalledWith("t2");
    expect(queueRegistry.pauseInQueue).toHaveBeenCalledWith("t3");
    expect(queueRegistry.pauseQueue).toHaveBeenCalledTimes(1);
    expect(queueRegistry.resumeQueue).toHaveBeenCalledTimes(1);
    expect(() => handlers.moveToFront({})).toThrowError(/任务 id/);
  });
});
