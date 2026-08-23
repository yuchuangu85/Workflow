import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { JiraRestClient } from "../src/client";
import { TypedError } from "@mx/shared-ipc";

let server: http.Server;
let baseUrl = "";

// 假 Jira 服务器可变状态（每测试重置）。
const state = {
  status: "Open",
  transitionCalls: 0,
  failTransitionOnce: false,
  searchTotal: 0,
  searchIssues: [] as Array<Record<string, unknown>>,
  lastLink: null as { type: string; inward: string; outward: string } | null,
  lastTransitionBody: null as Record<string, unknown> | null,
  lastCommentBody: null as { body: string } | null,
};

function ticket(key: string, status: string): Record<string, unknown> {
  return {
    key,
    self: "https://jira.example.com/rest/api/3/issue/" + key,
    fields: {
      summary: "启动崩溃",
      issuetype: { name: "Bug" },
      status: { name: status },
      priority: { name: "P1" },
      assignee: { displayName: "zhangsan" },
      reporter: { displayName: "lisi" },
      project: { key: "MX" },
      components: [{ name: "启动" }],
      labels: ["crash"],
      fixVersions: [{ name: "8.3.0" }],
      versions: [],
      description: "复现步骤",
      environment: "Android 14",
      attachment: [],
      updated: "2026-02-04T00:00:00.000Z",
    },
  };
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    const path = url.pathname;
    const respond = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const readBody = (): Promise<Record<string, unknown>> =>
      new Promise((resolve) => {
        let data = "";
        req.on("data", (c: Buffer) => (data += c.toString("utf8")));
        req.on("end", () => resolve(data ? (JSON.parse(data) as Record<string, unknown>) : {}));
      });

    void (async () => {
      if (path === "/rest/api/3/issue/MX-1" && req.method === "GET") {
        respond(200, ticket("MX-1", state.status));
        return;
      }
      if (path === "/rest/api/3/issue/MX-1/transitions" && req.method === "GET") {
        respond(200, {
          transitions: [
            { id: "21", name: "Resolve" },
            { id: "31", name: "Close" },
          ],
        });
        return;
      }
      if (path === "/rest/api/3/issue/MX-1/transitions" && req.method === "POST") {
        const body = await readBody();
        state.lastTransitionBody = body;
        if (state.failTransitionOnce && state.transitionCalls === 0) {
          state.transitionCalls += 1;
          respond(409, { errorMessages: ["conflict"] });
          return;
        }
        state.transitionCalls += 1;
        state.status = "Resolved";
        respond(204, undefined);
        return;
      }
      if (path === "/rest/api/3/issue/CLONE-1" && req.method === "GET") {
        respond(200, {
          key: "CLONE-1",
          self: "https://jira.example.com/rest/api/3/issue/CLONE-1",
          fields: {
            summary: "源头单",
            issuetype: { name: "Bug" },
            status: { name: "Open" },
            priority: { name: "P1" },
            project: { key: "MX" },
            components: [{ name: "网络" }],
            labels: ["dup"],
            fixVersions: [],
            versions: [],
            description: "源描述",
            updated: "2026-02-04T00:00:00.000Z",
          },
        });
        return;
      }
      if (path === "/rest/api/3/issue" && req.method === "POST") {
        respond(201, { key: "MX-100" });
        return;
      }
      if (path === "/rest/api/3/issueLink" && req.method === "POST") {
        const body = await readBody();
        state.lastLink = {
          type: (body.type as { name: string }).name,
          inward: (body.inwardIssue as { key: string }).key,
          outward: (body.outwardIssue as { key: string }).key,
        };
        respond(201, {});
        return;
      }
      if (path === "/rest/api/3/issue/createmeta" && req.method === "GET") {
        respond(200, {
          projects: [
            {
              issuetypes: [
                {
                  name: "Bug",
                  fields: {
                    environment: { name: "环境", required: false, allowedValues: [] },
                    customfield_1: {
                      required: true,
                      allowedValues: [{ name: "A" }, { name: "B" }],
                    },
                  },
                },
              ],
            },
          ],
        });
        return;
      }
      if (path === "/rest/api/3/search" && req.method === "GET") {
        const startAt = Number(url.searchParams.get("startAt") ?? 0);
        const maxResults = Number(url.searchParams.get("maxResults") ?? 50);
        respond(200, {
          issues: state.searchIssues.slice(startAt, startAt + maxResults),
          total: state.searchTotal,
          startAt,
        });
        return;
      }
      if (
        path.startsWith("/rest/api/3/issue/") &&
        path.endsWith("/comment") &&
        req.method === "GET"
      ) {
        respond(200, {
          comments: [
            {
              id: "1",
              author: { displayName: "zs" },
              created: "2026-02-04T00:00:00Z",
              body: "已修复",
            },
          ],
        });
        return;
      }
      if (
        path.startsWith("/rest/api/3/issue/") &&
        path.endsWith("/comment") &&
        req.method === "POST"
      ) {
        const body = await readBody();
        state.lastCommentBody = body as { body: string };
        respond(201, { id: "c1" });
        return;
      }
      if (path.startsWith("/rest/api/3/issue/")) {
        respond(404, { errorMessages: ["not found"] });
        return;
      }
      respond(500, {});
    })().catch(() => respond(500, {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  state.status = "Open";
  state.transitionCalls = 0;
  state.failTransitionOnce = false;
  state.searchTotal = 0;
  state.searchIssues = [];
  state.lastLink = null;
  state.lastTransitionBody = null;
  state.lastCommentBody = null;
});

const client = () => new JiraRestClient({ baseUrl, tokenProvider: async () => "tok" });

describe("JiraRestClient（S5 兜底）", () => {
  it("getIssue 字段映射", async () => {
    const t = await client().getIssue("MX-1");
    expect(t.key).toBe("MX-1");
    expect(t.title).toBe("启动崩溃");
    expect(t.type).toBe("Bug");
    expect(t.assignee).toBe("zhangsan");
    expect(t.components).toEqual(["启动"]);
    expect(t.url).toBe("https://jira.example.com/browse/MX-1");
  });

  it("404 映射 E_NOT_FOUND", async () => {
    await expect(client().getIssue("MX-9")).rejects.toThrow(TypedError);
  });

  it("RestProvider 面：has/call 路由", async () => {
    const c = client();
    expect(c.has("jira.getIssue")).toBe(true);
    expect(c.has("jira.searchPage")).toBe(true);
    expect(c.has("jira.transition")).toBe(false);
    const t = (await c.call("jira.getIssue", { key: "MX-1" })) as { key: string };
    expect(t.key).toBe("MX-1");
  });
});

describe("JiraRestClient（S14 业务闭环）", () => {
  it("searchPage 游标分页与 isLast 判定", async () => {
    state.searchTotal = 5;
    state.searchIssues = ["MX-1", "MX-2", "MX-3", "MX-4", "MX-5"].map((k) => ticket(k, "Open"));
    const p1 = await client().searchPage("project=MX ORDER BY updated DESC", {
      startAt: 0,
      maxResults: 3,
    });
    expect(p1.issues).toHaveLength(3);
    expect(p1.total).toBe(5);
    expect(p1.isLast).toBe(false);
    const p2 = await client().searchPage("project=MX", { startAt: 3, maxResults: 3 });
    expect(p2.issues).toHaveLength(2);
    expect(p2.isLast).toBe(true);
  });

  it("transition 不可达目标抛 E_CONFLICT（不 POST）", async () => {
    await expect(client().transition("MX-1", "99", {})).rejects.toThrow(TypedError);
    expect(state.transitionCalls).toBe(0);
  });

  it("transition 走通：可达校验→POST→回查状态变更", async () => {
    const out = await client().transition(
      "MX-1",
      "21",
      { resolution: "Fixed", comment: "已修复", fixVersions: ["8.3.0"] },
      { pollAttempts: 0 },
    );
    expect(out.previousStatus).toBe("Open");
    expect(out.status).toBe("Resolved");
    expect(state.lastTransitionBody).toMatchObject({ transition: { id: "21" } });
  });

  it("409 冲突重拉工作流后重试成功", async () => {
    state.failTransitionOnce = true;
    const out = await client().transition("MX-1", "21", {}, { pollAttempts: 0 });
    expect(state.transitionCalls).toBe(2);
    expect(out.status).toBe("Resolved");
  });

  it("cloneIssue 复制源单字段", async () => {
    const res = await client().cloneIssue("CLONE-1", { summary: "克隆单" });
    expect(res.key).toBe("MX-100");
    expect(res.sourceKey).toBe("CLONE-1");
  });

  it("markDuplicate 方向：from=outward, to=inward", async () => {
    await client().markDuplicate("MX-1", "MX-2");
    expect(state.lastLink).toEqual({ type: "Duplicate", inward: "MX-2", outward: "MX-1" });
  });

  it("relateIssues 链接方向", async () => {
    await client().relateIssues("MX-1", "MX-3");
    expect(state.lastLink).toEqual({ type: "Relates", inward: "MX-3", outward: "MX-1" });
  });

  it("getCreateMeta 解析必填字段与可选值", async () => {
    const meta = await client().getCreateMeta("MX", "Bug");
    const custom = meta.fields.find((f) => f.id === "customfield_1");
    expect(custom?.required).toBe(true);
    expect(custom?.allowedValues).toEqual(["A", "B"]);
    expect(meta.fields.find((f) => f.id === "environment")?.required).toBe(false);
  });

  it("addComment 回写只增", async () => {
    const res = await client().addComment("MX-1", "已修复，见 commit abc123");
    expect(res.commentId).toBe("c1");
    expect(state.lastCommentBody).toEqual({ body: "已修复，见 commit abc123" });
  });

  it("listComments 分页透传", async () => {
    const comments = await client().listComments("MX-1", { startAt: 0, maxResults: 10 });
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toBe("已修复");
  });
});
