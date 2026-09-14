// S23 历史归档 handlers：持久化任务、导出报告与审计时间线的只读查询。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import type { TaskSessionRow, TicketRow } from "@jira/core-storage";
import { createArchiveHandlers } from "../src/handlers";

function seedTicket(tickets: TicketDao, key: string, title = "启动崩溃"): void {
  const now = "2026-08-25T08:00:00.000Z";
  tickets.upsert({
    key,
    title,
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
    url: null,
    created_at: now,
    updated_at: now,
  } satisfies TicketRow);
}

function seedTask(tasks: TaskDao, taskId: string, ticketKey: string): void {
  tasks.upsert({
    id: taskId,
    ticket_key: ticketKey,
    phase: "DONE",
    queue_state: "RUNNING",
    workspace: null,
    source_repos: "[]",
    branch: null,
    created_at: "2026-08-25T08:00:00.000Z",
    updated_at: "2026-08-25T10:00:00.000Z",
  } satisfies TaskSessionRow);
}

function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-archive-"));
  const db = openDatabase(path.join(root, "storage.db"));
  const tickets = new TicketDao(db);
  const tasks = new TaskDao(db);
  const audit = new AuditWriter(db);
  return {
    root,
    tickets,
    tasks,
    audit,
    handlers: createArchiveHandlers({
      tasks,
      tickets,
      audit,
      reportsRoot: path.join(root, "reports"),
    }),
  };
}

describe("archive handlers（S23）", () => {
  it("列出重启后仍存在的任务，并支持类型与关键词筛选", () => {
    const { handlers, tickets, tasks } = createFixture();
    seedTicket(tickets, "MX-301", "启动崩溃");
    seedTask(tasks, "task-301", "MX-301");

    expect(handlers.list({ kind: "task" })).toEqual([
      expect.objectContaining({
        id: "task:task-301",
        kind: "task",
        ticketKey: "MX-301",
        title: "启动崩溃",
        phase: "DONE",
        live: false,
      }),
    ]);
    expect(handlers.list({ query: "崩溃" })).toHaveLength(1);
    expect(handlers.list({ query: "不存在" })).toEqual([]);
  });

  it("排除仍在运行的任务", () => {
    const { handlers, tickets, tasks } = createFixture();
    seedTicket(tickets, "MX-300", "仍在分析");
    tasks.upsert({
      id: "task-300",
      ticket_key: "MX-300",
      phase: "ANALYZING",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: "[]",
      branch: null,
      created_at: "2026-08-25T08:00:00.000Z",
      updated_at: "2026-08-25T10:00:00.000Z",
    } satisfies TaskSessionRow);

    expect(handlers.list({ kind: "task" })).toEqual([]);
  });

  it("读取受 reports 根目录约束的 Markdown 报告，忽略非报告文件", () => {
    const { handlers, root, tickets } = createFixture();
    seedTicket(tickets, "MX-302", "登录失败");
    const reportDir = path.join(root, "reports", "MX-302");
    fs.mkdirSync(reportDir, { recursive: true });
    fs.writeFileSync(path.join(reportDir, "MX-302-analysis-report.md"), "# 登录失败复盘\n");
    fs.writeFileSync(path.join(reportDir, "debug.log"), "not a report");

    const reports = handlers.list({ kind: "report" });
    expect(reports).toEqual([
      expect.objectContaining({
        id: "report:MX-302:MX-302-analysis-report.md",
        kind: "report",
        reportFormat: "md",
        ticketKey: "MX-302",
        live: false,
      }),
    ]);

    expect(handlers.get({ id: reports[0]?.id })).toEqual(
      expect.objectContaining({ reportContent: "# 登录失败复盘\n", timeline: [] }),
    );
  });

  it("返回持久化任务的追加式审计时间线，并校验未知条目", () => {
    const { handlers, tickets, tasks, audit } = createFixture();
    seedTicket(tickets, "MX-303");
    seedTask(tasks, "task-303", "MX-303");
    audit.append({
      actor: "system",
      action: "node.finished",
      taskId: "task-303",
      payload: { node: "N14" },
    });
    audit.append({
      actor: "human",
      action: "task.aborted",
      taskId: "task-303",
      payload: { reason: "等待外部依赖" },
    });

    const detail = handlers.get({ id: "task:task-303" });
    expect(detail.timeline).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: "node.finished", text: "N14" }),
        expect.objectContaining({ action: "task.aborted", text: "等待外部依赖" }),
      ]),
    );
    expect(() => handlers.get({ id: "report:MX-303:../../outside.md" })).toThrow();
    expect(() => handlers.get({ id: "missing" })).toThrow();
  });
});
