// 任务中心数据面（IPC 契约 §5.4 task.list { filter? } / §6 queue.changed）：
// 内存 runner 与 task_session 归档行合并、分组映射、队列计数与角标事件。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@mx/core-storage";
import type { JiraTicket } from "@mx/jira-client";
import { GateManager } from "@mx/task-core";
import { createTaskHandlers, taskGroupOf } from "../src/handlers";
import { TaskRegistry } from "../src/task-runner";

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
const db = openDatabase(path.join(dir, "t.db"));
const tickets = new TicketDao(db);
const taskDao = new TaskDao(db);

function makeHarness() {
  const events: Array<{ topic: string; payload: unknown }> = [];
  const registry = new TaskRegistry({
    tickets,
    tasks: taskDao,
    audit: new AuditWriter(db),
    gate: new GateManager(),
    jira: undefined,
    ticketSource: { getIssue: vi.fn(async (key: string) => fakeTicket(key)) },
    workflow: undefined,
    downloadRoot: path.join(dir, "downloads"),
    sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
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
  });
  const handlers = createTaskHandlers({
    registry,
    tasks: taskDao,
    audit: new AuditWriter(db),
    tickets,
  });
  return { registry, handlers, events };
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

  it("按 filter.group 过滤，并支持按工单号取该单的任务", async () => {
    const { registry, handlers } = makeHarness();
    const runner = await registry.create("MX-102");
    await until(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED");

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
    await until(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED");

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

  it("内存里有 runner 时优先返回实时视图", async () => {
    const { registry, handlers } = makeHarness();
    const runner = await registry.create("MX-104");
    await until(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED");

    const view = handlers.get({ taskId: runner.state.id });
    expect(view.live).toBe(true);
    expect(view.pending?.gate).toBe("LOG_DOWNLOAD_DECISION");
  });

  it("两边都查不到才报 E_NOT_FOUND", () => {
    const { handlers } = makeHarness();
    expect(() => handlers.get({ taskId: "task_NOPE_1" })).toThrowError(
      expect.objectContaining({ code: "E_NOT_FOUND" }),
    );
  });
});

describe("queue.changed 与队列计数", () => {
  it("等待人工的任务计入 waitingHuman，暂停的计入 paused", async () => {
    const { registry, handlers } = makeHarness();
    const runner = await registry.create("MX-201");
    await until(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED");

    expect(handlers.queueCounts().waitingHuman).toBe(1);

    runner.pause();
    const paused = handlers.queueCounts();
    expect(paused.paused).toBe(1);
    expect(paused.waitingHuman).toBe(0);
    // 调度器尚未落地（task-queue-concurrency §2 planned），queued 恒为 0。
    expect(paused.queued).toBe(0);
  });

  it("状态变化后补发 queue.changed，顶栏角标不用轮询", async () => {
    const { registry, events } = makeHarness();
    const runner = await registry.create("MX-202");
    await until(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED");

    const queueEvents = events.filter((e) => e.topic === "queue.changed");
    expect(queueEvents.length).toBeGreaterThan(0);
    const last = queueEvents[queueEvents.length - 1]?.payload as { waitingHuman: number };
    expect(last.waitingHuman).toBe(1);
  });
});
