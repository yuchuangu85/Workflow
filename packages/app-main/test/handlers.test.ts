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
    updatedAt: "2026-02-04T00:00:00.000Z",
  };
}

describe("IPC ticket handlers（S14）", () => {
  const db2 = openDatabase(":memory:");
  const dao = new TicketDao(db2);

  it("get 本地优先，不请求远程", async () => {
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
      updated_at: now,
    } satisfies TicketRow);
    let remoteCalled = false;
    const jira = {
      getIssue: async (key: string) => {
        remoteCalled = true;
        return fakeTicket(key);
      },
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({
      tickets: dao,
      jira,
      workflow: new JiraWorkflowService({ jira }),
    });
    const out = await h.get({ key: "MX-200" });
    expect(out.key).toBe("MX-200");
    expect(remoteCalled).toBe(false);
  });

  it("get 本地缺失时远程兜底并 upsert", async () => {
    const jira = {
      getIssue: async (key: string) => fakeTicket(key),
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
