import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { openDatabase, TicketDao, TicketSearch } from "@jira/core-storage";
import type { JiraRestClient } from "@jira/jira-client";
import type { JiraTicketSource } from "../src/jira-mcp-source";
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
  it("searchLocal 返回本地结果；没有任务时不伪造本地状态", async () => {
    const h = createSearchHandlers({ search: new TicketSearch(db), tickets });
    const out = await h.searchLocal({ query: "启动崩溃" });
    const result = out.find((r) => r.key === "MX-100");
    expect(result).toMatchObject({ key: "MX-100", source: "local" });
    expect(result).not.toHaveProperty("localStatus");
  });

  it("searchLocal 投影对应工单的持久化任务状态", async () => {
    const h = createSearchHandlers({
      search: new TicketSearch(db),
      tickets,
      taskByTicket: (key) =>
        key === "MX-100"
          ? { phase: "ANALYZING", status: "RUNNING", queueState: "RUNNING", group: "active" }
          : undefined,
    });

    await expect(h.searchLocal({ query: "启动崩溃" })).resolves.toContainEqual(
      expect.objectContaining({
        key: "MX-100",
        localStatus: "active",
        localPhase: "ANALYZING",
        localTaskStatus: "RUNNING",
        localQueueState: "RUNNING",
      }),
    );
  });

  it("searchJira 未配置 Jira MCP 时拒绝查询", async () => {
    const h = createSearchHandlers({ search: new TicketSearch(db), tickets });
    await expect(h.searchJira({ mode: "simple", conditions: { text: "x" } })).rejects.toThrow();
  });

  it("searchJira 只走 Jira MCP 数据源", async () => {
    const jiraMcp = {
      search: async () => [fakeTicket("MX-101")],
    } as unknown as JiraTicketSource;
    const h = createSearchHandlers({
      search: new TicketSearch(db),
      tickets,
      jiraMcp,
      taskByTicket: (key) =>
        key === "MX-101" ? { phase: "FAILED", status: "FAILED", group: "failed" } : undefined,
    });
    await expect(h.searchJira({ mode: "simple", conditions: { text: "x" } })).resolves.toEqual([
      expect.objectContaining({
        key: "MX-101",
        source: "jira",
        localStatus: "failed",
        localPhase: "FAILED",
        localTaskStatus: "FAILED",
      }),
    ]);
  });

  it("自然语言查询将原文委托给 Jira MCP 数据源", async () => {
    const searchNaturalLanguage = async (
      query: string,
      options?: { projectKey?: string; maxResults?: number },
    ) => {
      expect(query).toBe("查询本周登录失败的问题");
      expect(options?.projectKey).toBe("MX");
      return [fakeTicket("MX-103")];
    };
    const jiraMcp = { searchNaturalLanguage } as unknown as JiraTicketSource;
    const h = createSearchHandlers({
      search: new TicketSearch(db),
      tickets,
      jiraMcp,
      taskByTicket: (key) =>
        key === "MX-103" ? { phase: "REVIEWING", status: "PAUSED", group: "human" } : undefined,
    });

    await expect(
      h.searchNaturalLanguage({ query: "查询本周登录失败的问题", projectName: "MX" }),
    ).resolves.toEqual([
      expect.objectContaining({
        key: "MX-103",
        source: "jira",
        localStatus: "human",
        localPhase: "REVIEWING",
        localTaskStatus: "PAUSED",
      }),
    ]);
  });

  it("JQL 工单查询可不指定模块，也会在指定时固定项目范围", async () => {
    const seen: string[] = [];
    const jiraMcp = {
      search: async (jql: string) => {
        seen.push(jql);
        return [fakeTicket("MX-102")];
      },
    } as unknown as JiraTicketSource;
    const h = createSearchHandlers({ search: new TicketSearch(db), tickets, jiraMcp });

    await h.searchJira({ mode: "jql", jql: 'status = "Open"' });
    await h.searchJira({ mode: "jql", projectName: "MX", jql: 'status = "Open"' });
    expect(seen).toEqual([
      'status = "Open" ORDER BY updated DESC',
      'project = "MX" AND (status = "Open") ORDER BY updated DESC',
    ]);
  });
});
// —— S14 ticket 业务闭环 handlers ——
import { encodeJson, type TicketRow } from "@jira/core-storage";
import type { JiraTicket } from "@jira/jira-client";
import { JiraWorkflowService } from "@jira/task-core";
import { TypedError } from "@jira/shared-ipc";
import { createDownloadHandlers, createTicketHandlers } from "../src/handlers";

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
    const remote = {
      getIssue: async (key: string) => {
        remoteCalled = true;
        return fakeTicket(key);
      },
      listAttachments: async () => [],
      listComments: async () => [],
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({
      tickets: dao,
      jiraMcp: remote as unknown as JiraTicketSource,
      jira: remote,
      workflow: new JiraWorkflowService({ jira: remote }),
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
    const remote = {
      getIssue: async (key: string) => fakeTicket(key),
      listAttachments: async () => [],
      listComments: async () => [],
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({
      tickets: dao,
      jiraMcp: remote as unknown as JiraTicketSource,
      jira: remote,
      workflow: new JiraWorkflowService({ jira: remote }),
    });
    const out = await h.get({ key: "MX-300" });
    expect(out.key).toBe("MX-300");
    expect(dao.get("MX-300")?.key).toBe("MX-300");
  });

  it("pull 游标拉取并入库", async () => {
    const jiraMcp = {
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
    } as unknown as JiraTicketSource;
    const h = createTicketHandlers({
      tickets: dao,
      jiraMcp,
    });
    await expect(h.pull({ cursor: 0, pageSize: 2 })).rejects.toThrow(/模块名称/);
    const p1 = await h.pull({ projectName: "MX", cursor: 0, pageSize: 2 });
    expect(p1.issues).toHaveLength(2);
    expect(p1.nextCursor).toBe(2);
    expect(dao.get("MX-400")).toBeDefined();
    const p2 = await h.pull({ projectName: "MX", cursor: 2, pageSize: 2 });
    expect(p2.nextCursor).toBeNull();
    expect(dao.get("MX-402")).toBeDefined();
  });

  it("transition/comment/clone 未配置 workflow 抛 E_AUTH", async () => {
    const h = createTicketHandlers({ tickets: dao });
    await expect(h.transition({ key: "MX-1", transitionId: "21" })).rejects.toThrow();
    await expect(h.comment({ key: "MX-1", body: "x" })).rejects.toThrow();
    await expect(h.clone({ sourceKey: "MX-1" })).rejects.toThrow();
  });

  it("ticket.transition IPC 禁止绕过 TaskRunner 直达 Jira 写操作", async () => {
    let writes = 0;
    const jira = {
      async transition() {
        writes += 1;
        return { status: "Resolved", previousStatus: "Open" };
      },
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({
      tickets: dao,
      jira,
      workflow: new JiraWorkflowService({ jira }),
    });
    await expect(h.transition({ key: "MX-1", transitionId: "21" })).rejects.toThrow(TypedError);
    expect(writes).toBe(0);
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
    const res = await h.comment({ key: "MX-1", body: "已修复", idempotencyKey: "comment-test-1" });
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
    await h.duplicateConfirm({
      fromKey: "MX-1",
      toKey: "MX-2",
      relation: "duplicate",
      idempotencyKey: "dup-test-1",
    });
    await h.duplicateConfirm({
      fromKey: "MX-1",
      toKey: "MX-3",
      relation: "relates",
      idempotencyKey: "dup-test-2",
    });
    await h.duplicateConfirm({ fromKey: "MX-1", toKey: "MX-4", idempotencyKey: "dup-test-3" });
    expect(linked).toEqual([
      { from: "MX-1", to: "MX-2" },
      { from: "MX-1", to: "MX-3" },
      { from: "MX-1", to: "MX-4" },
    ]);
  });
});
// —— S16 增量拉取游标与筛选器 handlers ——
import { FilterDao, PullStateDao } from "@jira/core-storage";
import { createFilterHandlers } from "../src/handlers";

describe("IPC ticket handlers（S16 增量拉取/筛选器）", () => {
  const db3 = openDatabase(":memory:");
  const dao3 = new TicketDao(db3);
  const pullState = new PullStateDao(db3);
  const filters = new FilterDao(db3);

  it("二次拉取接上次游标（验收）", async () => {
    const seen: number[] = [];
    const jiraMcp = {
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
    } as unknown as JiraTicketSource;
    const h = createTicketHandlers({ tickets: dao3, jiraMcp, pullState });
    const conds = [{ id: "c1", field: "project", op: "eq", value: ["MX"] }] as const;
    const p1 = await h.pull({
      projectName: "MX",
      conditions: conds as unknown as Parameters<typeof h.pull>[0] extends never
        ? never
        : { id: string; field: "project"; op: "eq"; value: string[] }[],
      logic: "AND",
    });
    expect(p1.stats.finished).toBe(false);
    expect(seen).toEqual([0]);
    expect(pullState.get(p1.stats.fingerprint)).toEqual(
      expect.objectContaining({ cursor: 2, total_fetched: 2, finished: 0 }),
    );
    expect(dao3.get("MX-500")).toBeDefined();
    expect(dao3.get("MX-501")).toBeDefined();
    // 不带 cursor 的二次拉取：从持久化游标继续（2）。
    const p2 = await h.pull({
      projectName: "MX",
      conditions: conds as unknown as { id: string; field: "project"; op: "eq"; value: string[] }[],
      logic: "AND",
    });
    expect(seen).toEqual([0, 2]);
    expect(p2.stats.finished).toBe(true);
    expect(dao3.get("MX-502")).toBeDefined();
  });

  it("reset 清除游标从头拉取", async () => {
    const seen: number[] = [];
    const jiraMcp = {
      async searchPage(_jql: string, o: { startAt?: number }) {
        seen.push(o.startAt ?? 0);
        return { issues: [], total: 0, startAt: o.startAt ?? 0, isLast: true };
      },
    } as unknown as JiraTicketSource;
    const h = createTicketHandlers({ tickets: dao3, jiraMcp, pullState });
    const conds = [{ id: "c2", field: "status", op: "eq", value: ["Open"] }] as unknown as {
      id: string;
      field: "status";
      op: "eq";
      value: string[];
    }[];
    await h.pull({ projectName: "MX", conditions: conds, logic: "AND" });
    await h.pull({ projectName: "MX", conditions: conds, logic: "AND" });
    // 已 finished 的历史条件集走增量（updated 条件），游标归零。
    expect(seen).toEqual([0, 0]);
    await h.pull({ projectName: "MX", conditions: conds, logic: "AND", reset: true });
    expect(seen).toEqual([0, 0, 0]);
  });

  it("pull 条件编译为 JQL 透传（filterId 解析）", async () => {
    const jqls: string[] = [];
    const jiraMcp = {
      async searchPage(jql: string, o: { startAt?: number }) {
        jqls.push(jql);
        return { issues: [], total: 0, startAt: o.startAt ?? 0, isLast: true };
      },
    } as unknown as JiraTicketSource;
    filters.upsert({
      id: "flt_9",
      name: "崩溃单",
      logic: "AND",
      conditions: JSON.stringify([{ id: "c1", field: "project", op: "eq", value: ["MX"] }]),
      updated_at: new Date().toISOString(),
    });
    const h = createTicketHandlers({ tickets: dao3, jiraMcp, pullState, filters });
    await h.pull({ projectName: "MX", filterId: "flt_9" });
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

describe("ticket.attachmentDownload aria2 接入与流式回退", () => {
  const attachDb = openDatabase(":memory:");
  const attachDao = new TicketDao(attachDb);
  const attachmentMaxBytes = 2 * 1024 * 1024 * 1024;

  interface ProgressEvt {
    phase: string;
    percent: number;
    message: string;
  }

  // 等待终态事件（done/failed），attachmentDownload 是 fire-and-forget。
  function waitTerminal(events: ProgressEvt[]): Promise<ProgressEvt> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + 2000;
      const timer = setInterval(() => {
        const terminal = events.find((e) => e.phase === "done" || e.phase === "failed");
        if (terminal) {
          clearInterval(timer);
          resolve(terminal);
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error("超时未收到终态事件"));
        }
      }, 10);
    });
  }

  function attachmentArtifacts(root: string, key: string): string[] {
    const directory = path.join(root, key);
    return fs.existsSync(directory) ? fs.readdirSync(directory) : [];
  }

  it("aria2 可用时走分片下载器并透传进度，不调用 Jira 流或 Buffer API", async () => {
    const events: ProgressEvt[] = [];
    let descriptorCalled = false;
    let streamCalled = false;
    let bufferCalled = false;
    const jira = {
      listAttachments: async () => [{ id: "att1", filename: "big.zip", size: 11 }],
      attachmentDownloadDescriptor: async () => {
        descriptorCalled = true;
        return { url: "https://jira/att1", headers: { authorization: "Bearer x" } };
      },
      downloadAttachmentStream: async () => {
        streamCalled = true;
        return new Response();
      },
      downloadAttachment: async () => {
        bufferCalled = true;
        return Buffer.from("");
      },
    } as unknown as JiraRestClient;
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-"));
    const aria2 = {
      isAvailable: async () => true,
      download: async (req: {
        onProgress?: (p: { percent: number }) => void;
        dir: string;
        filename: string;
        maxBytesPerSecond?: number;
      }) => {
        expect(req.dir).toBe(fs.realpathSync.native(path.join(dlDir, ".jira-attachment-staging")));
        expect(fs.statSync(req.dir).mode & 0o777).toBe(0o700);
        expect(req.filename).toMatch(/^download-dl_.+\.part$/);
        expect(req.filename).not.toBe("big.zip");
        expect(req.maxBytesPerSecond).toBe(4096);
        req.onProgress?.({ percent: 42 });
        const staging = path.join(req.dir, req.filename);
        expect(fs.statSync(staging).mode & 0o777).toBe(0o600);
        fs.writeFileSync(staging, "aria2-bytes", { mode: 0o644 });
        expect(fs.statSync(staging).mode & 0o777).toBe(0o600);
        expect(fs.existsSync(path.join(req.dir, "big.zip"))).toBe(false);
        return { path: staging };
      },
    };
    const h = createTicketHandlers({
      tickets: attachDao,
      jira,
      aria2,
      attachmentDownloadBytesPerSecond: () => 4096,
      downloadRoot: dlDir,
      onEvent: (_topic, payload) => events.push(payload as ProgressEvt),
    });
    const { jobId } = await h.attachmentDownload({ key: "MX-9", attachmentId: "att1" });
    expect(jobId).toMatch(/^dl_/);
    const terminal = await waitTerminal(events);
    expect(terminal.phase).toBe("done");
    expect(descriptorCalled).toBe(true);
    expect(streamCalled).toBe(false);
    expect(bufferCalled).toBe(false);
    expect(events.some((e) => e.percent === 42)).toBe(true);
    const saved = path.join(fs.realpathSync.native(dlDir), "MX-9", "big.zip");
    expect(fs.readFileSync(saved, "utf8")).toBe("aria2-bytes");
    expect(fs.statSync(saved).mode & 0o777).toBe(0o600);
    expect(attachmentArtifacts(dlDir, "MX-9")).toEqual(["big.zip"]);
    fs.rmSync(dlDir, { recursive: true, force: true });
  });

  it("拒绝非 canonical Jira key，且不会访问 Jira", async () => {
    let listCalled = false;
    const jira = {
      listAttachments: async () => {
        listCalled = true;
        return [];
      },
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({ tickets: attachDao, jira });
    for (const key of ["A-1", "mx-9", "MX-09", "MX-9/../../OTHER-1", "../MX-9", "MX_9"]) {
      await expect(h.attachmentDownload({ key, attachmentId: "att1" })).rejects.toThrow(
        /canonical Jira key/,
      );
    }
    expect(listCalled).toBe(false);
  });

  it("未知或跨工单 attachmentId 在 descriptor/stream 前 fail closed", async () => {
    const events: ProgressEvt[] = [];
    let descriptorCalled = false;
    let streamCalled = false;
    const jira = {
      listAttachments: async (key: string) => {
        expect(key).toBe("MX-9");
        return [{ id: "belongs-to-MX-9", filename: "owned.log", size: 1 }];
      },
      attachmentDownloadDescriptor: async () => {
        descriptorCalled = true;
        return { url: "https://jira/foreign", headers: {} };
      },
      downloadAttachmentStream: async () => {
        streamCalled = true;
        return new Response("foreign");
      },
    } as unknown as JiraRestClient;
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-"));
    const h = createTicketHandlers({
      tickets: attachDao,
      jira,
      aria2: { isAvailable: async () => true, download: async () => ({ path: "" }) },
      downloadRoot: dlDir,
      onEvent: (_topic, payload) => events.push(payload as ProgressEvt),
    });
    await h.attachmentDownload({ key: "MX-9", attachmentId: "belongs-to-OTHER-1" });
    const terminal = await waitTerminal(events);
    expect(terminal.phase).toBe("failed");
    expect(terminal.message).toContain("不属于");
    expect(descriptorCalled).toBe(false);
    expect(streamCalled).toBe(false);
    expect(fs.existsSync(path.join(dlDir, "MX-9"))).toBe(false);
    fs.rmSync(dlDir, { recursive: true, force: true });
  });

  it("在 aria2 或流式下载前按工单附件元数据安全校验 2 GiB 上限", async () => {
    for (const [size, expectedMessage] of [
      [attachmentMaxBytes + 1, "2 GiB"],
      [-1, "元数据无效"],
      [1.5, "元数据无效"],
      [Number.NaN, "元数据无效"],
      [Number.MAX_SAFE_INTEGER + 1, "元数据无效"],
      [undefined, "元数据无效"],
    ] as const) {
      const events: ProgressEvt[] = [];
      let availabilityChecked = false;
      let descriptorCalled = false;
      let streamCalled = false;
      const jira = {
        listAttachments: async () => [{ id: "att", filename: "budget.bin", size }],
        attachmentDownloadDescriptor: async () => {
          descriptorCalled = true;
          return { url: "https://jira/att", headers: {} };
        },
        downloadAttachmentStream: async () => {
          streamCalled = true;
          return new Response("x");
        },
      } as unknown as JiraRestClient;
      const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-"));
      const h = createTicketHandlers({
        tickets: attachDao,
        jira,
        aria2: {
          isAvailable: async () => {
            availabilityChecked = true;
            return true;
          },
          download: async () => ({ path: "" }),
        },
        downloadRoot: dlDir,
        onEvent: (_topic, payload) => events.push(payload as ProgressEvt),
      });

      await h.attachmentDownload({ key: "MX-9", attachmentId: "att" });
      const terminal = await waitTerminal(events);
      expect(terminal.phase).toBe("failed");
      expect(terminal.message).toContain(expectedMessage);
      expect(availabilityChecked).toBe(false);
      expect(descriptorCalled).toBe(false);
      expect(streamCalled).toBe(false);
      expect(fs.existsSync(path.join(dlDir, "MX-9"))).toBe(false);
      fs.rmSync(dlDir, { recursive: true, force: true });
    }
  });

  it("aria2 下载后以 lstat 拒绝超过 2 GiB 的 staging 文件并清理", async () => {
    const events: ProgressEvt[] = [];
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-"));
    const jira = {
      listAttachments: async () => [{ id: "att", filename: "oversized.bin", size: 1 }],
      attachmentDownloadDescriptor: async () => ({ url: "https://jira/att", headers: {} }),
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({
      tickets: attachDao,
      jira,
      aria2: {
        isAvailable: async () => true,
        download: async ({ dir, filename }: { dir: string; filename: string }) => {
          const staging = path.join(dir, filename);
          fs.writeFileSync(staging, "x", { mode: 0o600 });
          fs.truncateSync(staging, attachmentMaxBytes + 1);
          return { path: staging };
        },
      },
      downloadRoot: dlDir,
      onEvent: (_topic, payload) => events.push(payload as ProgressEvt),
    });

    await h.attachmentDownload({ key: "MX-9", attachmentId: "att" });
    const terminal = await waitTerminal(events);
    expect(terminal.phase).toBe("failed");
    expect(terminal.message).toContain("2 GiB");
    expect(fs.existsSync(path.join(dlDir, "MX-9", "oversized.bin"))).toBe(false);
    expect(fs.readdirSync(path.join(dlDir, ".jira-attachment-staging"))).toEqual([]);
    fs.rmSync(dlDir, { recursive: true, force: true });
  });

  it("aria2 不可用时增量流式落盘且不调用 Buffer API", async () => {
    const events: ProgressEvt[] = [];
    let bufferCalled = false;
    let streamOptions: { maxBytes?: number } | undefined;
    const jira = {
      listAttachments: async () => [{ id: "att2", filename: "small.txt", size: 5 }],
      downloadAttachmentStream: async (_id: string, options: { maxBytes?: number }) => {
        streamOptions = options;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("hel"));
              controller.enqueue(new TextEncoder().encode("lo"));
              controller.close();
            },
          }),
          { headers: { "content-length": "5" } },
        );
      },
      downloadAttachment: async () => {
        bufferCalled = true;
        return Buffer.from("buffer fallback must not run");
      },
    } as unknown as JiraRestClient;
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-"));
    const aria2 = { isAvailable: async () => false, download: async () => ({ path: "" }) };
    const h = createTicketHandlers({
      tickets: attachDao,
      jira,
      aria2,
      downloadRoot: dlDir,
      onEvent: (_topic, payload) => events.push(payload as ProgressEvt),
    });
    await h.attachmentDownload({ key: "MX-9", attachmentId: "att2" });
    const terminal = await waitTerminal(events);
    expect(terminal.phase).toBe("done");
    expect(streamOptions).toEqual({ maxBytes: attachmentMaxBytes });
    expect(bufferCalled).toBe(false);
    expect(fs.readFileSync(path.join(dlDir, "MX-9", "small.txt"), "utf8")).toBe("hello");
    expect(attachmentArtifacts(dlDir, "MX-9")).toEqual(["small.txt"]);
    fs.rmSync(dlDir, { recursive: true, force: true });
  });

  it("流式响应超过显式上限时取消并且不留下最终或临时文件", async () => {
    const events: ProgressEvt[] = [];
    let cancelled = false;
    let bufferCalled = false;
    const jira = {
      listAttachments: async () => [{ id: "att3", filename: "too-large.bin", size: 1 }],
      downloadAttachmentStream: async () =>
        new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-length": String(attachmentMaxBytes + 1) } },
        ),
      downloadAttachment: async () => {
        bufferCalled = true;
        return Buffer.from("");
      },
    } as unknown as JiraRestClient;
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-"));
    const h = createTicketHandlers({
      tickets: attachDao,
      jira,
      aria2: { isAvailable: async () => false, download: async () => ({ path: "" }) },
      downloadRoot: dlDir,
      onEvent: (_topic, payload) => events.push(payload as ProgressEvt),
    });
    await h.attachmentDownload({ key: "MX-9", attachmentId: "att3" });
    const terminal = await waitTerminal(events);
    expect(terminal).toMatchObject({ phase: "failed", percent: 0 });
    expect(terminal.message).toContain("2 GiB");
    expect(cancelled).toBe(true);
    expect(bufferCalled).toBe(false);
    expect(attachmentArtifacts(dlDir, "MX-9")).toEqual([]);
    fs.rmSync(dlDir, { recursive: true, force: true });
  });

  it("流读取失败时清理同目录临时文件且不发布最终文件", async () => {
    const events: ProgressEvt[] = [];
    let reads = 0;
    const jira = {
      listAttachments: async () => [{ id: "att4", filename: "broken.bin", size: 7 }],
      downloadAttachmentStream: async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              reads += 1;
              if (reads === 1) controller.enqueue(new TextEncoder().encode("partial"));
              else controller.error(new Error("stream exploded"));
            },
          }),
        ),
      downloadAttachment: async () => Buffer.from("must not run"),
    } as unknown as JiraRestClient;
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-"));
    const h = createTicketHandlers({
      tickets: attachDao,
      jira,
      downloadRoot: dlDir,
      onEvent: (_topic, payload) => events.push(payload as ProgressEvt),
    });
    await h.attachmentDownload({ key: "MX-9", attachmentId: "att4" });
    const terminal = await waitTerminal(events);
    expect(terminal.phase).toBe("failed");
    expect(terminal.message).toContain("stream exploded");
    expect(attachmentArtifacts(dlDir, "MX-9")).toEqual([]);
    fs.rmSync(dlDir, { recursive: true, force: true });
  });

  it("拒绝 hostile 附件文件名，不创建临时文件也不调用下载流", async () => {
    const events: ProgressEvt[] = [];
    let streamCalled = false;
    const jira = {
      listAttachments: async () => [{ id: "hostile", filename: "bad\0name.log", size: 1 }],
      downloadAttachmentStream: async () => {
        streamCalled = true;
        return new Response("x");
      },
    } as unknown as JiraRestClient;
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-"));
    const h = createTicketHandlers({
      tickets: attachDao,
      jira,
      downloadRoot: dlDir,
      onEvent: (_topic, payload) => events.push(payload as ProgressEvt),
    });
    await h.attachmentDownload({ key: "MX-9", attachmentId: "hostile" });
    const terminal = await waitTerminal(events);
    expect(terminal.phase).toBe("failed");
    expect(terminal.message).toContain("文件名非法");
    expect(streamCalled).toBe(false);
    expect(fs.existsSync(path.join(dlDir, "MX-9"))).toBe(false);
    fs.rmSync(dlDir, { recursive: true, force: true });
  });

  it.skipIf(process.platform === "win32")(
    "拒绝 symlink 下载根目录、工单目录和目标路径",
    async () => {
      const cases: Array<(base: string, root: string) => void> = [
        (base, root) => {
          const realRoot = path.join(base, "real-root");
          fs.mkdirSync(realRoot);
          fs.symlinkSync(realRoot, root, "dir");
        },
        (base, root) => {
          fs.mkdirSync(root);
          const outside = path.join(base, "outside-ticket");
          fs.mkdirSync(outside);
          fs.symlinkSync(outside, path.join(root, "MX-9"), "dir");
        },
        (base, root) => {
          fs.mkdirSync(root);
          const outside = path.join(base, "outside-staging");
          fs.mkdirSync(outside);
          fs.symlinkSync(outside, path.join(root, ".jira-attachment-staging"), "dir");
        },
        (base, root) => {
          const ticket = path.join(root, "MX-9");
          fs.mkdirSync(ticket, { recursive: true });
          const danglingTarget = path.join(base, "missing-outside.log");
          fs.symlinkSync(danglingTarget, path.join(ticket, "safe.log"));
        },
      ];
      for (const setup of cases) {
        const events: ProgressEvt[] = [];
        let descriptorCalled = false;
        let streamCalled = false;
        const jira = {
          listAttachments: async () => [{ id: "att", filename: "safe.log", size: 1 }],
          attachmentDownloadDescriptor: async () => {
            descriptorCalled = true;
            return { url: "https://jira/att", headers: {} };
          },
          downloadAttachmentStream: async () => {
            streamCalled = true;
            return new Response("x");
          },
        } as unknown as JiraRestClient;
        const base = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-symlink-"));
        const root = path.join(base, "downloads");
        setup(base, root);
        const h = createTicketHandlers({
          tickets: attachDao,
          jira,
          aria2: { isAvailable: async () => true, download: async () => ({ path: "" }) },
          downloadRoot: root,
          onEvent: (_topic, payload) => events.push(payload as ProgressEvt),
        });
        await h.attachmentDownload({ key: "MX-9", attachmentId: "att" });
        const terminal = await waitTerminal(events);
        expect(terminal.phase).toBe("failed");
        expect(terminal.message).toMatch(/符号链接|可信/);
        expect(descriptorCalled).toBe(false);
        expect(streamCalled).toBe(false);
        fs.rmSync(base, { recursive: true, force: true });
      }
    },
  );

  it("仅在私有 staging 目录清理过期 partial，且合法 Jira 文件名不冲突", async () => {
    const events: ProgressEvt[] = [];
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-"));
    const ticketDir = path.join(dlDir, "MX-9");
    const stagingDir = path.join(dlDir, ".jira-attachment-staging");
    fs.mkdirSync(ticketDir);
    fs.mkdirSync(stagingDir, { mode: 0o755 });
    const staleTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (let index = 0; index < 40; index += 1) {
      const partial = path.join(stagingDir, `download-old-${index}.part`);
      fs.writeFileSync(partial, "stale");
      fs.utimesSync(partial, staleTime, staleTime);
    }
    const freshPartial = path.join(stagingDir, "download-active.part");
    fs.writeFileSync(freshPartial, "active");
    const validJiraFilename = path.join(ticketDir, ".jira-attachment-old-0.part");
    fs.writeFileSync(validJiraFilename, "valid jira attachment");
    let finalVisibleDuringStream = false;
    const jira = {
      listAttachments: async () => [{ id: "att", filename: "recovered.log", size: 9 }],
      downloadAttachmentStream: async () => {
        finalVisibleDuringStream = fs.existsSync(path.join(ticketDir, "recovered.log"));
        return new Response("recovered");
      },
    } as unknown as JiraRestClient;
    const h = createTicketHandlers({
      tickets: attachDao,
      jira,
      downloadRoot: dlDir,
      onEvent: (_topic, payload) => events.push(payload as ProgressEvt),
    });
    await h.attachmentDownload({ key: "MX-9", attachmentId: "att" });
    const terminal = await waitTerminal(events);
    expect(terminal.phase).toBe("done");
    expect(finalVisibleDuringStream).toBe(false);
    expect(fs.readFileSync(path.join(ticketDir, "recovered.log"), "utf8")).toBe("recovered");
    expect(fs.statSync(path.join(ticketDir, "recovered.log")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(stagingDir).mode & 0o777).toBe(0o700);
    expect(fs.readFileSync(freshPartial, "utf8")).toBe("active");
    expect(fs.readFileSync(validJiraFilename, "utf8")).toBe("valid jira attachment");
    const staleRemaining = fs
      .readdirSync(stagingDir)
      .filter((name) => /^download-old-\d+\.part$/.test(name));
    expect(staleRemaining).toHaveLength(8);
    expect(fs.readdirSync(stagingDir).filter((name) => name.startsWith("download-dl_"))).toEqual(
      [],
    );
    fs.rmSync(dlDir, { recursive: true, force: true });
  });

  it("缺少 Jira 流式能力时 fail closed，绝不回退 Buffer API", async () => {
    const events: ProgressEvt[] = [];
    let bufferCalled = false;
    const jira = {
      listAttachments: async () => [{ id: "att5", filename: "legacy.bin", size: 6 }],
      downloadAttachment: async () => {
        bufferCalled = true;
        return Buffer.from("legacy");
      },
    } as unknown as JiraRestClient;
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-dl-"));
    const h = createTicketHandlers({
      tickets: attachDao,
      jira,
      downloadRoot: dlDir,
      onEvent: (_topic, payload) => events.push(payload as ProgressEvt),
    });
    await h.attachmentDownload({ key: "MX-9", attachmentId: "att5" });
    const terminal = await waitTerminal(events);
    expect(terminal.phase).toBe("failed");
    expect(terminal.message).toContain("不支持附件流式下载");
    expect(bufferCalled).toBe(false);
    expect(attachmentArtifacts(dlDir, "MX-9")).toEqual([]);
    fs.rmSync(dlDir, { recursive: true, force: true });
  });
});

describe("download.engineStatus 引擎状态", () => {
  it("aria2 可用时报告 aria2 引擎", async () => {
    const h = createDownloadHandlers({
      aria2: { isAvailable: async () => true, download: async () => ({ path: "" }) },
    });
    const status = await h.engineStatus();
    expect(status.engine).toBe("aria2");
    expect(status.aria2Available).toBe(true);
  });

  it("aria2 不可用或未注入时回退内置引擎", async () => {
    const unavailable = createDownloadHandlers({
      aria2: { isAvailable: async () => false, download: async () => ({ path: "" }) },
    });
    expect((await unavailable.engineStatus()).engine).toBe("builtin");
    const missing = createDownloadHandlers({});
    const status = await missing.engineStatus();
    expect(status.engine).toBe("builtin");
    expect(status.aria2Available).toBe(false);
  });

  it("isAvailable 抛错时安全回退内置引擎", async () => {
    const h = createDownloadHandlers({
      aria2: {
        isAvailable: async () => {
          throw new Error("boom");
        },
        download: async () => ({ path: "" }),
      },
    });
    expect((await h.engineStatus()).engine).toBe("builtin");
  });
});

describe("download.start 通用 URL 下载", () => {
  it("records a sanitized direct-download egress target", async () => {
    const egress: Array<{ type: string; target: string; method: string; path: string }> = [];
    const h = createDownloadHandlers({
      aria2: {
        isAvailable: async () => true,
        download: async () => ({ path: "/tmp/download.txt" }),
      },
      onEgress: (event) => egress.push(event),
      onEvent: () => undefined,
    });
    const { jobId } = h.start({ url: "https://download.example.test/path/log.txt?token=secret" });
    expect(jobId).toMatch(/^dl_/);
    expect(egress).toEqual([
      {
        type: "download.egress",
        target: "https://download.example.test",
        method: "GET",
        path: "/path/log.txt",
      },
    ]);
  });

  interface ProgressEvt {
    jobId: string;
    phase: string;
    percent: number;
    message: string;
  }

  function waitTerminal(events: ProgressEvt[]): Promise<ProgressEvt> {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + 2000;
      const timer = setInterval(() => {
        const terminal = events.find((e) => e.phase === "done" || e.phase === "failed");
        if (terminal) {
          clearInterval(timer);
          resolve(terminal);
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error("超时未收到终态事件"));
        }
      }, 10);
    });
  }

  it("传入 URL 走 aria2 分片下载并透传进度，落盘到 <root>/<从URL推断的文件名>", async () => {
    const events: ProgressEvt[] = [];
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-gdl-"));
    let downloadedTo = "";
    const aria2 = {
      isAvailable: async () => true,
      download: async (req: {
        url: string;
        dir: string;
        filename: string;
        onProgress?: (p: { percent: number }) => void;
        maxBytesPerSecond?: number;
      }) => {
        expect(req.maxBytesPerSecond).toBe(4096);
        req.onProgress?.({ percent: 55 });
        downloadedTo = path.join(req.dir, req.filename);
        return { path: downloadedTo };
      },
    };
    const h = createDownloadHandlers({
      aria2,
      downloadRootResolver: () => dlDir,
      maxBytesPerSecond: () => 4096,
      onEvent: (_t, payload) => events.push(payload as ProgressEvt),
    });
    const { jobId } = h.start({ url: "https://logs.example.com/app/server-2026.log" });
    expect(jobId).toMatch(/^dl_/);
    const terminal = await waitTerminal(events);
    expect(terminal.phase).toBe("done");
    expect(downloadedTo).toBe(path.join(dlDir, "server-2026.log"));
    expect(terminal.message).toBe(downloadedTo);
    expect(events.some((e) => e.percent === 55)).toBe(true);
    fs.rmSync(dlDir, { recursive: true, force: true });
  });

  it("aria2 不可用时回退有界流式下载", async () => {
    const events: ProgressEvt[] = [];
    const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-gdl-"));
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-length": "9" }),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("log-bytes"));
            controller.close();
          },
        }),
      }) as Response) as typeof globalThis.fetch;
    try {
      const h = createDownloadHandlers({
        aria2: { isAvailable: async () => false, download: async () => ({ path: "" }) },
        downloadRootResolver: () => dlDir,
        maxBytesPerSecond: () => 1024 * 1024 * 1024,
        onEvent: (_t, payload) => events.push(payload as ProgressEvt),
      });
      h.start({ url: "https://logs.example.com/a/b/trace.log" });
      const terminal = await waitTerminal(events);
      expect(terminal.phase).toBe("done");
      expect(fs.readFileSync(path.join(dlDir, "trace.log"), "utf8")).toBe("log-bytes");
    } finally {
      globalThis.fetch = realFetch;
      fs.rmSync(dlDir, { recursive: true, force: true });
    }
  });

  it("缺 URL / 非法 URL / 非 http 协议都抛校验错", () => {
    const h = createDownloadHandlers({});
    expect(() => h.start({})).toThrow(/URL/);
    expect(() => h.start({ url: "not a url" })).toThrow(/URL/);
    expect(() => h.start({ url: "file:///etc/passwd" })).toThrow(/http/);
  });
});
