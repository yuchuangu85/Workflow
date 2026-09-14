import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { toAdf } from "../src/adf";
import { JiraRestClient } from "../src/client";

interface CapturedRequest {
  method: string;
  pathname: string;
  search: string;
  body?: Record<string, unknown>;
}

interface StatusFixture {
  id: string;
  name: string;
}

let server: http.Server;
let baseUrl = "";
const temporaryDirectories: string[] = [];
const requests: CapturedRequest[] = [];

const fixture = {
  currentStatus: { id: "open", name: "Open" } as StatusFixture,
  transitionTarget: { id: "done", name: "Done" } as StatusFixture,
  statusAfterTransition: { id: "done", name: "Done" } as StatusFixture,
  transitionPosts: 0,
  commentPosts: 0,
  issueReads: 0,
  dropTransitionResponse: false,
  slowIssueMs: 0,
  slowTransitionResponseMs: 0,
  slowCommentResponseMs: 0,
};

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "jira-p1-contract-"));
  temporaryDirectories.push(directory);
  return directory;
}

function client(): JiraRestClient {
  return new JiraRestClient({
    baseUrl,
    tokenProvider: async () => "local-test-token",
    idempotencyDir: path.join(temporaryDirectory(), "jira-effects"),
    maxRetries: 0,
  });
}

function issue(status: StatusFixture = fixture.currentStatus): Record<string, unknown> {
  return {
    key: "P1-1",
    fields: {
      summary: "P1 contract",
      issuetype: { name: "Bug" },
      status,
      priority: { name: "High" },
      project: { key: "P1" },
      components: [],
      labels: [],
      fixVersions: [],
      versions: [],
      description: toAdf("existing description"),
      environment: toAdf("existing environment"),
      customfield_10001: toAdf("multiline custom value"),
      created: "2026-09-10T00:00:00.000Z",
      updated: "2026-09-11T00:00:00.000Z",
    },
  };
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown> | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
}

function json(
  res: http.ServerResponse,
  status: number,
  value?: unknown,
): void {
  if (value === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

function captured(method: string, pathname: string): CapturedRequest {
  const request = requests.find((item) => item.method === method && item.pathname === pathname);
  if (!request) throw new Error(`request not captured: ${method} ${pathname}`);
  return request;
}

beforeAll(async () => {
  server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const body = await readJsonBody(req);
      requests.push({
        method: req.method ?? "GET",
        pathname: url.pathname,
        search: url.search,
        ...(body === undefined ? {} : { body }),
      });

      if (req.method === "GET" && url.pathname === "/rest/api/3/issue/P1-1/transitions") {
        json(res, 200, {
          transitions: [
            {
              id: "21",
              name: "Complete",
              to: fixture.transitionTarget,
              fields: { resolution: { required: true }, comment: { required: false } },
            },
          ],
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/rest/api/3/issue/P1-1") {
        fixture.issueReads += 1;
        if (fixture.slowIssueMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, fixture.slowIssueMs));
        }
        json(res, 200, issue());
        return;
      }
      if (req.method === "POST" && url.pathname === "/rest/api/3/issue/P1-1/transitions") {
        fixture.transitionPosts += 1;
        fixture.currentStatus = fixture.statusAfterTransition;
        if (fixture.dropTransitionResponse) {
          req.socket.destroy();
          return;
        }
        if (fixture.slowTransitionResponseMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, fixture.slowTransitionResponseMs));
        }
        json(res, 204);
        return;
      }
      if (req.method === "POST" && url.pathname === "/rest/api/3/issue/P1-1/comment") {
        fixture.commentPosts += 1;
        if (fixture.slowCommentResponseMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, fixture.slowCommentResponseMs));
        }
        json(res, 201, { id: "comment-new" });
        return;
      }
      if (req.method === "PUT" && url.pathname === "/rest/api/3/issue/P1-1/comment/comment-1") {
        json(res, 200, { id: "comment-1" });
        return;
      }
      if (req.method === "PUT" && url.pathname === "/rest/api/3/issue/P1-1") {
        json(res, 204);
        return;
      }
      if (req.method === "POST" && url.pathname === "/rest/api/3/issue") {
        json(res, 201, { key: "P1-2" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/rest/api/3/project/search") {
        json(res, 200, {
          values: [{ id: "100", key: "P1", name: "P1 Project" }],
          startAt: 5,
          maxResults: 10,
          total: 1,
          isLast: true,
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/rest/api/3/project/P1") {
        json(res, 200, { id: "100", key: "P1", name: "P1 Project" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/rest/api/3/status") {
        json(res, 200, [{ id: "done", name: "Done", description: "Completed" }]);
        return;
      }
      if (req.method === "GET" && url.pathname === "/rest/api/3/user/search") {
        json(res, 200, [
          {
            accountId: "account-1",
            displayName: "Ada Lovelace",
            active: true,
            emailAddress: "ada@example.test",
          },
        ]);
        return;
      }
      if (req.method === "GET" && url.pathname === "/rest/api/3/issue/createmeta/P1/issuetypes") {
        json(res, 200, { values: [{ id: "10001", name: "Bug" }], total: 1, isLast: true });
        return;
      }
      if (req.method === "GET" && url.pathname === "/rest/api/3/issue/createmeta/P1/issuetypes/10001") {
        json(res, 200, {
          values: [
            { fieldId: "description", name: "Description", required: false },
            {
              fieldId: "customfield_10000",
              name: "Root cause",
              required: true,
              allowedValues: [{ value: "Application" }, { name: "Framework" }],
            },
          ],
          total: 2,
          isLast: true,
        });
        return;
      }
      json(res, 404, { errorMessages: ["not found"] });
    })().catch((error: unknown) => {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  requests.length = 0;
  fixture.currentStatus = { id: "open", name: "Open" };
  fixture.transitionTarget = { id: "done", name: "Done" };
  fixture.statusAfterTransition = { id: "done", name: "Done" };
  fixture.transitionPosts = 0;
  fixture.commentPosts = 0;
  fixture.issueReads = 0;
  fixture.dropTransitionResponse = false;
  fixture.slowIssueMs = 0;
  fixture.slowTransitionResponseMs = 0;
  fixture.slowCommentResponseMs = 0;
});

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("P1 Jira REST mutation contract", () => {
  it("serializes comment, create, update, and transition rich text as ADF", async () => {
    const jira = client();

    await jira.addComment("P1-1", "new comment");
    await jira.updateComment("P1-1", "comment-1", "updated comment");
    await jira.createIssue({
      projectKey: "P1",
      issueType: "Bug",
      summary: "created issue",
      description: "created description",
      environment: "Android 17",
      textareaFields: { customfield_10000: "created root cause" },
    });
    await jira.updateIssue("P1-1", {
      description: "updated description",
      environment: "updated environment",
      textareaFields: { customfield_10000: "updated root cause" },
    });
    await jira.transition(
      "P1-1",
      "21",
      { resolution: "Fixed", fixVersions: ["17.0"], comment: "transition comment" },
      { pollAttempts: 0 },
    );

    expect(captured("POST", "/rest/api/3/issue/P1-1/comment").body).toEqual({
      body: toAdf("new comment"),
    });
    expect(captured("PUT", "/rest/api/3/issue/P1-1/comment/comment-1").body).toEqual({
      body: toAdf("updated comment"),
    });
    expect(captured("POST", "/rest/api/3/issue").body).toEqual({
      fields: {
        customfield_10000: toAdf("created root cause"),
        project: { key: "P1" },
        issuetype: { name: "Bug" },
        summary: "created issue",
        description: toAdf("created description"),
        environment: toAdf("Android 17"),
      },
    });
    expect(captured("PUT", "/rest/api/3/issue/P1-1").body).toEqual({
      fields: {
        customfield_10000: toAdf("updated root cause"),
        description: toAdf("updated description"),
        environment: toAdf("updated environment"),
      },
    });
    expect(captured("POST", "/rest/api/3/issue/P1-1/transitions").body).toEqual({
      transition: { id: "21" },
      fields: {
        resolution: { name: "Fixed" },
        fixVersions: [{ name: "17.0" }],
      },
      update: { comment: [{ add: { body: toAdf("transition comment") } }] },
    });
  });

  it("applies each waiter's deadline to a shared keyed comment mutation without cancelling the writer", async () => {
    fixture.slowCommentResponseMs = 120;
    const jira = client();
    const idempotencyKey = "shared-comment-waiter";
    const writer = jira.addComment("P1-1", "shared comment", {
      idempotencyKey,
      timeoutMs: 1_000,
    });
    while (fixture.commentPosts === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    }

    const startedAt = Date.now();
    const waiter = jira.addComment("P1-1", "shared comment", {
      idempotencyKey,
      timeoutMs: 20,
    });

    await expect(waiter).rejects.toMatchObject({ code: "E_TIMEOUT" });
    expect(Date.now() - startedAt).toBeLessThan(100);
    await expect(writer).resolves.toEqual({ commentId: "comment-new" });
    expect(fixture.commentPosts).toBe(1);
  });

  it("requires the exact transition target status and rejects a wrong intermediate status", async () => {
    fixture.statusAfterTransition = { id: "review", name: "In Review" };

    await expect(
      client().transition("P1-1", "21", {}, { pollAttempts: 0 }),
    ).rejects.toMatchObject({ code: "E_TIMEOUT" });

    expect(fixture.transitionPosts).toBe(1);
    expect(fixture.currentStatus).toEqual({ id: "review", name: "In Review" });
  });

  it("throws after polling is exhausted without replaying the transition POST", async () => {
    fixture.statusAfterTransition = { id: "open", name: "Open" };

    await expect(
      client().transition("P1-1", "21", {}, { pollAttempts: 2, pollIntervalMs: 1 }),
    ).rejects.toMatchObject({
      code: "E_TIMEOUT",
      message: expect.stringContaining("轮询耗尽"),
    });

    expect(fixture.transitionPosts).toBe(1);
    expect(fixture.issueReads).toBe(4);
  });

  it("refuses a self-transition before dispatching a mutation", async () => {
    fixture.transitionTarget = { id: "open", name: "Open" };

    await expect(client().transition("P1-1", "21", {})).rejects.toMatchObject({
      code: "E_CONFLICT",
    });

    expect(fixture.transitionPosts).toBe(0);
  });

  it("does not replay a POST whose response was lost and blocks the same durable idempotency key", async () => {
    const jira = client();
    const options = { idempotencyKey: "transition-response-loss", pollAttempts: 0 };
    fixture.dropTransitionResponse = true;

    await expect(jira.transition("P1-1", "21", {}, options)).rejects.toMatchObject({
      code: "E_TIMEOUT",
      message: expect.stringContaining("远端结果未知"),
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    fixture.dropTransitionResponse = false;

    await expect(jira.transition("P1-1", "21", {}, options)).rejects.toMatchObject({
      code: "E_CONFLICT",
    });
    expect(fixture.transitionPosts).toBe(1);
  });

  it("enforces the total transition timeout across preflight and polling", async () => {
    fixture.slowIssueMs = 100;

    await expect(
      client().transition("P1-1", "21", {}, { timeoutMs: 20, pollAttempts: 0 }),
    ).rejects.toMatchObject({ code: "E_TIMEOUT" });

    expect(fixture.transitionPosts).toBe(0);
  });

  it("preserves E_ABORTED when an external signal cancels an in-flight transition POST", async () => {
    fixture.slowTransitionResponseMs = 100;
    const controller = new AbortController();
    const pending = client().transition("P1-1", "21", {}, {
      signal: controller.signal,
      timeoutMs: 1_000,
      pollAttempts: 0,
    });
    while (fixture.transitionPosts === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    }
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: "E_ABORTED" });
    expect(fixture.transitionPosts).toBe(1);
  });
});

describe("P1 Jira REST discovery and modern metadata contract", () => {
  it("exposes project, status, user discovery endpoints and RestProvider tools", async () => {
    const jira = client();

    await expect(jira.listProjects({ startAt: 5, maxResults: 10 })).resolves.toMatchObject({
      values: [{ id: "100", key: "P1", name: "P1 Project" }],
      isLast: true,
    });
    await expect(jira.getProject("P1")).resolves.toEqual({
      id: "100",
      key: "P1",
      name: "P1 Project",
    });
    await expect(jira.listStatuses()).resolves.toEqual([
      { id: "done", name: "Done", description: "Completed" },
    ]);
    await expect(jira.searchUsers("Ada Lovelace", { startAt: 2, maxResults: 3 })).resolves.toEqual([
      {
        accountId: "account-1",
        displayName: "Ada Lovelace",
        active: true,
        emailAddress: "ada@example.test",
      },
    ]);

    expect(captured("GET", "/rest/api/3/project/search").search).toBe("?startAt=5&maxResults=10");
    expect(captured("GET", "/rest/api/3/user/search").search).toBe(
      "?query=Ada%20Lovelace&startAt=2&maxResults=3",
    );
    for (const tool of [
      "jira.listProjects",
      "jira.getProject",
      "jira.listStatuses",
      "jira.searchUsers",
    ]) {
      expect(jira.has(tool)).toBe(true);
    }
    await expect(jira.call("jira.getProject", { key: "P1" })).resolves.toMatchObject({ key: "P1" });
  });

  it("selects and preserves requested multiline custom fields as ADF", async () => {
    const ticket = await client().getIssue("P1-1", {
      textareaFieldIds: ["customfield_10001"],
    });

    expect(ticket.descriptionAdf).toEqual(toAdf("existing description"));
    expect(ticket.environmentAdf).toEqual(toAdf("existing environment"));
    expect(ticket.textareaFields).toEqual({
      customfield_10001: toAdf("multiline custom value"),
    });
    const fields = new URLSearchParams(captured("GET", "/rest/api/3/issue/P1-1").search).get(
      "fields",
    );
    expect(fields?.split(",")).toContain("customfield_10001");
  });

  it("loads modern create metadata and preserves required fields and allowed values", async () => {
    const metadata = await client().getCreateMeta("P1", "Bug");

    expect(metadata).toEqual({
      projectKey: "P1",
      issueType: "Bug",
      fields: [
        {
          id: "description",
          name: "Description",
          required: false,
          allowedValues: [],
        },
        {
          id: "customfield_10000",
          name: "Root cause",
          required: true,
          allowedValues: ["Application", "Framework"],
        },
      ],
    });
    expect(captured("GET", "/rest/api/3/issue/createmeta/P1/issuetypes").search).toBe(
      "?startAt=0&maxResults=50",
    );
    expect(captured("GET", "/rest/api/3/issue/createmeta/P1/issuetypes/10001").search).toBe(
      "?startAt=0&maxResults=50",
    );
  });
});
