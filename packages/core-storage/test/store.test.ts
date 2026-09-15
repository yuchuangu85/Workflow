import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db";
import { ApprovalDao, TaskDao, TicketDao } from "../src/daos";
import { AuditWriter } from "../src/audit";
import { TicketSearch } from "../src/search";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-storage-"));
const file = path.join(dir, "test.db");
let db: ReturnType<typeof openDatabase>;

beforeAll(() => {
  db = openDatabase(file);
});
afterAll(() => {
  db.close();
});

const now = new Date().toISOString();

describe("core-storage（S2）", () => {
  it("ticket upsert/get/list CRUD", () => {
    const dao = new TicketDao(db);
    dao.upsert({
      key: "MX-1234",
      title: "启动偶发崩溃",
      type: "Bug",
      status: "Open",
      priority: "P1",
      assignee: "zhangsan",
      reporter: "lisi",
      project: "MX",
      components: JSON.stringify(["启动"]),
      labels: JSON.stringify(["crash"]),
      fix_versions: JSON.stringify([]),
      affects_versions: JSON.stringify(["8.2.0"]),
      description_md: "复现步骤",
      environment: "Android 14",
      url: "https://jira.example.com/browse/MX-1234",
      created_at: now,
      updated_at: now,
    });
    expect(dao.get("MX-1234")?.title).toBe("启动偶发崩溃");
    dao.upsert({ ...dao.get("MX-1234")!, title: "启动崩溃（更新）" });
    expect(dao.get("MX-1234")?.title).toBe("启动崩溃（更新）");
    expect(dao.list(10).length).toBeGreaterThanOrEqual(1);
  });

  it("task_session 与 approval upsert/get", () => {
    const tasks = new TaskDao(db);
    tasks.upsert({
      id: "task-1",
      ticket_key: "MX-1234",
      phase: "QUERYING",
      queue_state: "RUNNING",
      workspace: null,
      source_repos: JSON.stringify(["main-app"]),
      branch: null,
      node_index: 6,
      output_json: JSON.stringify({ plan: { summary: "修复方案" } }),
      pending_json: JSON.stringify({ approvalId: "ap-1", gate: "G1", payload: { title: "审批" } }),
      last_error: "等待人工审批",
      created_at: now,
      updated_at: now,
    });
    expect(tasks.get("task-1")?.phase).toBe("QUERYING");
    expect(tasks.get("task-1")).toMatchObject({
      node_index: 6,
      output_json: JSON.stringify({ plan: { summary: "修复方案" } }),
      pending_json: JSON.stringify({ approvalId: "ap-1", gate: "G1", payload: { title: "审批" } }),
      last_error: "等待人工审批",
    });
    expect(tasks.latestByTicket("MX-1234")?.id).toBe("task-1");
    const approvals = new ApprovalDao(db);
    approvals.upsert({
      id: "ap-1",
      task_id: "task-1",
      kind: "G4",
      status: "approved",
      approver_note: null,
      created_at: "1000",
      decided_at: "1001",
      payload_json: JSON.stringify({ key: "MX-1234" }),
      payload_hash: "hash-1",
      ticket_key: "MX-1234",
      transition_id: "21",
      expires_at: "9999999999999",
    });
    expect(approvals.get("ap-1")?.kind).toBe("G4");
    const expected = {
      taskId: "task-1",
      kind: "G4",
      ticketKey: "MX-1234",
      transitionId: "21",
      payloadHash: "hash-1",
    };
    expect(approvals.consume("ap-1", expected, 2000)).toBe(true);
    expect(approvals.consume("ap-1", expected, 2000)).toBe(false);
    expect(approvals.get("ap-1")?.status).toBe("consumed");
  });

  it("审计只增不改且脱敏", () => {
    const audit = new AuditWriter(db);
    audit.append({
      actor: "ai:crash",
      action: "tool.call",
      taskId: "task-1",
      traceId: "trace-1",
      payload: { tool: "source.locate", apiKey: "sk-secret-1234567890", ok: true },
    });
    const rows = audit.query({ taskId: "task-1" });
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const last = rows[0];
    expect(last.payload).toContain("[REDACTED]");
    expect(last.payload).not.toContain("sk-secret");
    expect(audit.export({ taskId: "task-1" }).split("\n").length).toBeGreaterThanOrEqual(1);
  });

  it("审计 timeline 以持久化 id 为游标，并只在成功写入后通知监听器", () => {
    const audit = new AuditWriter(db);
    const seen: number[] = [];
    audit.onAppended((row) => seen.push(row.id));
    const first = audit.append({
      actor: "system",
      action: "timeline.first",
      taskId: "timeline-task",
    });
    const second = audit.append({
      actor: "system",
      action: "timeline.second",
      taskId: "timeline-task",
    });
    audit.append({ actor: "system", action: "timeline.other", taskId: "other-task" });

    const initial = audit.timeline("timeline-task", { limit: 1 });
    expect(initial.rows.map((row) => row.id)).toEqual([second.id]);
    expect(initial.highWatermark).toBe(second.id);
    expect(initial.nextCursor).toBe(second.id);
    expect(seen).toEqual(expect.arrayContaining([first.id, second.id]));

    const third = audit.append({
      actor: "system",
      action: "timeline.third",
      taskId: "timeline-task",
    });
    const replay = audit.timeline("timeline-task", { afterId: initial.highWatermark, limit: 10 });
    expect(replay.rows.map((row) => row.id)).toEqual([third.id]);
    expect(replay.rows[0].action).toBe("timeline.third");
    expect(replay.nextCursor).toBe(third.id);
  });

  it("本地搜索：标题命中", () => {
    const search = new TicketSearch(db);
    const results = search.search("启动崩溃");
    expect(results.some((r) => r.key === "MX-1234")).toBe(true);
  });

  it("本地搜索在 ticket UPDATE 后同步标题、描述和标签", () => {
    const ticketDao = new TicketDao(db);
    const search = new TicketSearch(db);
    if (!search.supportsFts) return;
    const row = ticketDao.get("MX-1234")!;
    ticketDao.upsert({
      ...row,
      title: "更新后的渲染冻结",
      description_md: "新的描述包含像素错位",
      labels: JSON.stringify(["render-freeze"]),
      updated_at: new Date().toISOString(),
    });
    expect(search.search("渲染冻结").map((item) => item.key)).toContain("MX-1234");
    expect(search.search("像素错位").map((item) => item.key)).toContain("MX-1234");
    expect(search.search("启动崩溃").map((item) => item.key)).not.toContain("MX-1234");
  });

  it("本地搜索：带连字符的工单号按字面量匹配，不触发 FTS5 列语法", () => {
    const dao = new TicketDao(db);
    dao.upsert({ ...dao.get("MX-1234")!, key: "MX-18622", title: "工单 18622 登录失败" });
    const search = new TicketSearch(db);
    expect(search.search("MX-18622").some((r) => r.key === "MX-18622")).toBe(true);
  });
});
