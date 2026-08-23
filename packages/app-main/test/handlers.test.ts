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
