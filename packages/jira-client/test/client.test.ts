import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JiraRestClient } from "../src/client";
import { TypedError } from "@mx/shared-ipc";

let server: http.Server;
let baseUrl = "";

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = req.url ?? "";
    const respond = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.startsWith("/rest/api/3/issue/MX-1")) {
      respond(200, {
        key: "MX-1",
        self: "https://jira.example.com/rest/api/3/issue/MX-1",
        fields: {
          summary: "启动崩溃",
          issuetype: { name: "Bug" },
          status: { name: "Open" },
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
      });
      return;
    }
    if (url.startsWith("/rest/api/3/search")) {
      respond(200, { issues: [] });
      return;
    }
    if (url.startsWith("/rest/api/3/issue/")) {
      respond(404, { errorMessages: ["not found"] });
      return;
    }
    respond(500, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});

afterAll(() => {
  server.close();
});

describe("JiraRestClient（S5 兜底）", () => {
  it("getIssue 字段映射", async () => {
    const client = new JiraRestClient({ baseUrl, tokenProvider: async () => "tok" });
    const t = await client.getIssue("MX-1");
    expect(t.key).toBe("MX-1");
    expect(t.title).toBe("启动崩溃");
    expect(t.type).toBe("Bug");
    expect(t.assignee).toBe("zhangsan");
    expect(t.components).toEqual(["启动"]);
    expect(t.url).toBe("https://jira.example.com/browse/MX-1");
  });

  it("404 映射 E_NOT_FOUND", async () => {
    const client = new JiraRestClient({ baseUrl, tokenProvider: async () => "tok" });
    await expect(client.getIssue("MX-9")).rejects.toThrow(TypedError);
  });

  it("RestProvider 面：has/call 路由", async () => {
    const client = new JiraRestClient({ baseUrl, tokenProvider: async () => "tok" });
    expect(client.has("jira.getIssue")).toBe(true);
    expect(client.has("jira.transition")).toBe(false);
    const t = (await client.call("jira.getIssue", { key: "MX-1" })) as { key: string };
    expect(t.key).toBe("MX-1");
  });
});
