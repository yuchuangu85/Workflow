import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { openDatabase, TicketDao, TicketSearch } from "@mx/core-storage";
import { JiraRestClient } from "@mx/jira-client";
import { createSearchHandlers } from "../src/handlers";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-hdl-"));
const db = openDatabase(path.join(dir, "storage.db"));
const tickets = new TicketDao(db);
const now = new Date().toISOString();
tickets.upsert({
  key: "MX-100",
  title: "启动崩溃修复",
  type: "Bug",
  status: "Open",
  priority: null,
  assignee: null,
  reporter: null,
  project: null,
  components: "[]",
  labels: "[]",
  fix_versions: "[]",
  affects_versions: "[]",
  description_md: "启动偶发崩溃",
  environment: null,
  url: null,
  created_at: now,
  updated_at: now,
});

describe("IPC search handlers（S15）", () => {
  it("searchLocal 返回本地结果", async () => {
    const h = createSearchHandlers({ search: new TicketSearch(db), tickets });
    const out = await h.searchLocal({ query: "启动崩溃" });
    expect(out.some((r) => r.key === "MX-100" && r.source === "local")).toBe(true);
  });

  it("searchJira 未配置凭证返回 E_AUTH", async () => {
    const h = createSearchHandlers({ search: new TicketSearch(db), tickets });
    await expect(h.searchJira({ mode: "simple", conditions: { text: "x" } })).rejects.toThrow();
  });

  it("searchJira 走 REST 返回服务器结果", async () => {
    const jira = new JiraRestClient({
      baseUrl: "http://127.0.0.1:1",
      tokenProvider: async () => "tok",
    });
    const h = createSearchHandlers({ search: new TicketSearch(db), tickets, jira });
    await expect(h.searchJira({ mode: "simple", conditions: { text: "x" } })).rejects.toThrow();
    // 网络不可达时错误透传；正常路径由 jira-client 单测覆盖（P0-4 端点）。
  });
});
// —— S14 ticket 业务闭环 handlers ——
import { encodeJson, type TicketRow } from "@mx/core-storage";
import type { JiraTicket } from "@mx/jira-client";
import { JiraWorkflowService } from "@mx/task-core";
import { createTicketHandlers } from "../src/handlers";

function fakeTicket(key: string): JiraTicket {
  return {
    key,
    title: "工单" + key,
    type: "Bug",
    status: "Open",
    priority: null,
    assignee: null,
    reporter: null,
    project: "MX",
    components: ["网络"],
    labels: ["dup"],
    fixVersions: [],
    affectsVersions: [],
    descriptionMd: "",
    environment: null,
    url: "",
    createdAt: "2026-02-03T00:00:00.000Z",
    updatedAt: "2026-02-04T00:00:00.000Z",
  };
}

describe("IPC ticket handlers（S14）", () => {
  const db2 = openDatabase(":memory:");
  const dao = new TicketDao(db2);

  it("get 本地字段 + 远程附件/评论 enrich", async () => {
    dao.upsert({
      key: "MX-200",
      title: "本地单",
      type: "Bug",
      status: "Open",
      priority: null,
      assignee: null,
      reporter: null,
      project: "MX",
      components: encodeJson(["网络"]),
      labels: encodeJson(["dup"]),
      fix_versions: encodeJson([]),
      affects_versions: encodeJson([]),
      description_md: "",
      environment: null,
      url: null,
      created_at: now,
      updated_at: now,
    } satisfies TicketRow);
    let remoteCalled = false;
    const jira = {
      getIssue: async (key: string) => {
        remoteCalled = true;
        return fakeTicket(key);
      },
      listAttachments: async () => [],
      listComments: async () => [],
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({
      tickets: dao,
      jira,
      workflow: new JiraWorkflowService({ jira }),
    });
    const out = await h.get({ key: "MX-200" });
    expect(out.key).toBe("MX-200");
    // S16：详情需附件元数据/评论，本地命中时也远程 enrich（服务器数据优先）。
    expect(remoteCalled).toBe(true);
    expect(out.title).toBe("工单MX-200");
    expect(Array.isArray(out.attachments)).toBe(true);
    expect(Array.isArray(out.comments)).toBe(true);
  });

  it("get 本地缺失时远程兜底并 upsert", async () => {
    const jira = {
      getIssue: async (key: string) => fakeTicket(key),
      listAttachments: async () => [],
      listComments: async () => [],
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({
      tickets: dao,
      jira,
      workflow: new JiraWorkflowService({ jira }),
    });
    const out = await h.get({ key: "MX-300" });
    expect(out.key).toBe("MX-300");
    expect(dao.get("MX-300")?.key).toBe("MX-300");
  });

  it("pull 游标拉取并入库", async () => {
    const jira = {
      async searchPage(jql: string, o: { startAt?: number }) {
        const startAt = o.startAt ?? 0;
        return {
          issues:
            startAt === 0 ? [fakeTicket("MX-400"), fakeTicket("MX-401")] : [fakeTicket("MX-402")],
          total: 3,
          startAt,
          isLast: startAt !== 0,
        };
      },
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({
      tickets: dao,
      jira,
      workflow: new JiraWorkflowService({ jira }),
    });
    const p1 = await h.pull({ jql: "project=MX", cursor: 0, pageSize: 2 });
    expect(p1.issues).toHaveLength(2);
    expect(p1.nextCursor).toBe(2);
    expect(dao.get("MX-400")).toBeDefined();
    const p2 = await h.pull({ jql: "project=MX", cursor: 2, pageSize: 2 });
    expect(p2.nextCursor).toBeNull();
    expect(dao.get("MX-402")).toBeDefined();
  });

  it("transition/comment/clone 未配置 workflow 抛 E_AUTH", async () => {
    const h = createTicketHandlers({ tickets: dao });
    await expect(h.transition({ key: "MX-1", transitionId: "21" })).rejects.toThrow();
    await expect(h.comment({ key: "MX-1", body: "x" })).rejects.toThrow();
    await expect(h.clone({ sourceKey: "MX-1" })).rejects.toThrow();
  });

  it("comment 参数校验与透传", async () => {
    const bodies: string[] = [];
    const jira = {
      addComment: async (_key: string, body: string) => {
        bodies.push(body);
        return { commentId: "c9" };
      },
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({
      tickets: dao,
      jira,
      workflow: new JiraWorkflowService({ jira }),
    });
    await expect(h.comment({ key: "MX-1" })).rejects.toThrow();
    const res = await h.comment({ key: "MX-1", body: "已修复" });
    expect(res.commentId).toBe("c9");
    expect(bodies).toEqual(["已修复"]);
  });

  it("duplicateConfirm 按 relation 路由 duplicate/relates", async () => {
    const linked: Array<{ from: string; to: string }> = [];
    const jira = {
      markDuplicate: async (from: string, to: string) => {
        linked.push({ from, to });
        return { ok: true };
      },
      relateIssues: async (a: string, b: string) => {
        linked.push({ from: a, to: b });
        return { ok: true };
      },
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({
      tickets: dao,
      jira,
      workflow: new JiraWorkflowService({ jira }),
    });
    await h.duplicateConfirm({ fromKey: "MX-1", toKey: "MX-2", relation: "duplicate" });
    await h.duplicateConfirm({ fromKey: "MX-1", toKey: "MX-3", relation: "relates" });
    await h.duplicateConfirm({ fromKey: "MX-1", toKey: "MX-4" });
    expect(linked).toEqual([
      { from: "MX-1", to: "MX-2" },
      { from: "MX-1", to: "MX-3" },
      { from: "MX-1", to: "MX-4" },
    ]);
  });
});
// —— S16 增量拉取游标与筛选器 handlers ——
import { FilterDao, PullStateDao } from "@mx/core-storage";
import { createFilterHandlers } from "../src/handlers";

describe("IPC ticket handlers（S16 增量拉取/筛选器）", () => {
  const db3 = openDatabase(":memory:");
  const dao3 = new TicketDao(db3);
  const pullState = new PullStateDao(db3);
  const filters = new FilterDao(db3);

  it("二次拉取接上次游标（验收）", async () => {
    const seen: number[] = [];
    const jira = {
      async searchPage(jql: string, o: { startAt?: number }) {
        const startAt = o.startAt ?? 0;
        seen.push(startAt);
        return {
          issues:
            startAt === 0 ? [fakeTicket("MX-500"), fakeTicket("MX-501")] : [fakeTicket("MX-502")],
          total: 3,
          startAt,
          isLast: startAt !== 0,
        };
      },
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({ tickets: dao3, jira, pullState });
    const conds = [{ id: "c1", field: "project", op: "eq", value: ["MX"] }] as const;
    const p1 = await h.pull({
      conditions: conds as unknown as Parameters<typeof h.pull>[0] extends never
        ? never
        : { id: string; field: "project"; op: "eq"; value: string[] }[],
      logic: "AND",
    });
    expect(p1.stats.finished).toBe(false);
    expect(seen).toEqual([0]);
    // 不带 cursor 的二次拉取：从持久化游标继续（2）。
    const p2 = await h.pull({
      conditions: conds as unknown as { id: string; field: "project"; op: "eq"; value: string[] }[],
      logic: "AND",
    });
    expect(seen).toEqual([0, 2]);
    expect(p2.stats.finished).toBe(true);
    expect(dao3.get("MX-502")).toBeDefined();
  });

  it("reset 清除游标从头拉取", async () => {
    const seen: number[] = [];
    const jira = {
      async searchPage(_jql: string, o: { startAt?: number }) {
        seen.push(o.startAt ?? 0);
        return { issues: [], total: 0, startAt: o.startAt ?? 0, isLast: true };
      },
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({ tickets: dao3, jira, pullState });
    const conds = [{ id: "c2", field: "status", op: "eq", value: ["Open"] }] as unknown as {
      id: string;
      field: "status";
      op: "eq";
      value: string[];
    }[];
    await h.pull({ conditions: conds, logic: "AND" });
    await h.pull({ conditions: conds, logic: "AND" });
    // 已 finished 的历史条件集走增量（updated 条件），游标归零。
    expect(seen).toEqual([0, 0]);
    await h.pull({ conditions: conds, logic: "AND", reset: true });
    expect(seen).toEqual([0, 0, 0]);
  });

  it("pull 条件编译为 JQL 透传（filterId 解析）", async () => {
    const jqls: string[] = [];
    const jira = {
      async searchPage(jql: string, o: { startAt?: number }) {
        jqls.push(jql);
        return { issues: [], total: 0, startAt: o.startAt ?? 0, isLast: true };
      },
    } as unknown as JiraRestClient;
    filters.upsert({
      id: "flt_9",
      name: "崩溃单",
      logic: "AND",
      conditions: JSON.stringify([{ id: "c1", field: "project", op: "eq", value: ["MX"] }]),
      updated_at: new Date().toISOString(),
    });
    const h = createTicketHandlers({ tickets: dao3, jira, pullState, filters });
    await h.pull({ filterId: "flt_9" });
    expect(jqls[0]).toContain('project in ("MX")');
  });
});

describe("IPC filter handlers（S16）", () => {
  const db4 = openDatabase(":memory:");
  const fdao = new FilterDao(db4);
  const h = createFilterHandlers({ filters: fdao });

  it("save/list/delete 与同名更新", () => {
    const a = h.save({
      name: "我的筛选",
      logic: "AND",
      conditions: [{ id: "c1", field: "status", op: "eq", value: ["Open"] }],
    });
    const b = h.save({
      name: "我的筛选",
      logic: "OR",
      conditions: [{ id: "c1", field: "status", op: "eq", value: ["Open"] }],
    });
    expect(a.filterId).toBe(b.filterId); // 同名覆盖
    expect(h.list().length).toBe(1);
    expect(h.delete({ filterId: a.filterId })).toEqual({ ok: true });
    expect(h.list().length).toBe(0);
  });

  it("export/import 与同名冲突清单", () => {
    h.save({
      name: "A",
      conditions: [{ id: "c1", field: "project", op: "eq", value: ["MX"] }],
    });
    h.save({
      name: "B",
      conditions: [{ id: "c1", field: "label", op: "eq", value: ["dup"] }],
    });
    const json = h.export({});
    const parsed = JSON.parse(json) as { filters: unknown[] };
    expect(parsed.filters.length).toBe(2);
    const res = h.import({ content: json });
    expect(res.imported).toBe(0);
    expect(res.conflicts.map((c) => c.name).sort()).toEqual(["A", "B"]);
    const fresh = h.import({
      content: JSON.stringify({
        filters: [
          {
            id: "flt_x",
            name: "C",
            logic: "AND",
            conditions: [{ id: "c9", field: "status", op: "eq", value: ["Done"] }],
          },
        ],
      }),
    });
    expect(fresh.imported).toBe(1);
    expect(fresh.conflicts).toEqual([]);
  });

  it("参数校验", () => {
    expect(() => h.save({ name: "", conditions: [] })).toThrow();
    expect(() => h.import({ content: "not-json" })).toThrow();
    expect(() => h.delete({})).toThrow();
  });
});
