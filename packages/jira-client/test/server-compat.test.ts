import { afterEach, describe, expect, it, vi } from "vitest";
import { JiraRestClient } from "../src/client";

const issue = (key = "SRV-1"): Record<string, unknown> => ({
  key,
  fields: {
    summary: "Server issue",
    issuetype: { name: "Bug" },
    status: { id: "1", name: "Open" },
    priority: { name: "High" },
    assignee: { displayName: "Server User" },
    reporter: { displayName: "Reporter" },
    project: { key: "SRV" },
    components: [],
    labels: [],
    fixVersions: [],
    versions: [],
    description: "plain server description",
    environment: null,
    created: "2026-09-01T00:00:00.000Z",
    updated: "2026-09-02T00:00:00.000Z",
  },
});

function json(body: unknown, init: ResponseInit = {}): Response {
  return Response.json(body, init);
}

function client(deployment?: "cloud" | "server" | "auto", tokenProvider = vi.fn(async () => "secret")): JiraRestClient {
  return new JiraRestClient({ baseUrl: "https://jira.example/jira", tokenProvider, deployment, maxRetries: 0 });
}

afterEach(() => vi.unstubAllGlobals());

describe("Jira Server bounded read compatibility", () => {
  it("reproduces the Jira 8 symptom without replaying the failed v3 request and caches Server discovery", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/jira/rest/api/2/serverInfo") return json({ deploymentType: "Server" });
      if (url.pathname.startsWith("/jira/rest/api/3/")) return new Response(null, { status: 302, headers: { location: "/login.jsp" } });
      if (url.pathname === "/jira/rest/api/2/issue/SRV-1") return json(issue());
      if (url.pathname === "/jira/rest/api/2/issue/SRV-1/comment") return json({ comments: [] });
      return json({}, { status: 404 });
    });
    vi.stubGlobal("fetch", fetch);

    const cached = client("auto");
    await expect(cached.getIssue("SRV-1")).resolves.toMatchObject({ key: "SRV-1", title: "Server issue" });
    await cached.listComments("SRV-1");

    const paths = fetch.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(paths.filter((path) => path === "/jira/rest/api/2/serverInfo")).toHaveLength(1);
    expect(paths).not.toContain("/jira/rest/api/3/issue/SRV-1");
    expect(paths.filter((path) => path === "/jira/rest/api/2/issue/SRV-1")).toHaveLength(1);
  });

  it("keeps package-default Cloud routes unchanged and recognizes Cloud in auto mode", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/jira/rest/api/2/serverInfo") return json({ deploymentType: "Cloud" });
      if (path === "/jira/rest/api/3/issue/CLD-1") return json(issue("CLD-1"));
      return json({}, { status: 404 });
    });
    vi.stubGlobal("fetch", fetch);

    await client().getIssue("CLD-1");
    await client("auto").getIssue("CLD-1");
    expect(fetch.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      "/jira/rest/api/3/issue/CLD-1",
      "/jira/rest/api/2/serverInfo",
      "/jira/rest/api/3/issue/CLD-1",
    ]);
  });

  it("rejects unknown deployment types without falling back to either API", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json({ deploymentType: "Hybrid" }));
    vi.stubGlobal("fetch", fetch);
    await expect(client("auto").getIssue("SRV-1")).rejects.toMatchObject({ code: "E_SERVER" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("bounds and propagates cancellation during auto discovery", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>((_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const pending = client("auto").getIssue("SRV-1", { signal: controller.signal, timeoutMs: 5_000 });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "E_ABORTED" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses legacy exact-total search and username user search on Server", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/jira/rest/api/2/search") return json({ startAt: 7, maxResults: 2, total: 10, issues: [issue("SRV-8"), issue("SRV-9")] });
      if (url.pathname === "/jira/rest/api/2/user/search") return json([{ name: "alice", displayName: "Alice", active: true }]);
      return json({}, { status: 404 });
    });
    vi.stubGlobal("fetch", fetch);
    const server = client("server");

    await expect(server.searchPage("project = SRV", { startAt: 7, maxResults: 2 })).resolves.toMatchObject({
      startAt: 7, total: 10, totalExact: true, isLast: false,
      issues: [{ key: "SRV-8" }, { key: "SRV-9" }],
    });
    await expect(server.searchUsers("alice", { startAt: 3, maxResults: 4 })).resolves.toEqual([
      { accountId: "alice", displayName: "Alice", active: true },
    ]);

    const searchUrl = new URL(String(fetch.mock.calls[0]?.[0]));
    expect(searchUrl.searchParams.get("startAt")).toBe("7");
    expect(searchUrl.searchParams.get("maxResults")).toBe("2");
    const userUrl = new URL(String(fetch.mock.calls[1]?.[0]));
    expect(userUrl.searchParams.get("username")).toBe("alice");
    expect(userUrl.searchParams.has("query")).toBe(false);
  });

  it("routes the bounded Server read surface through v2", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/jira/rest/api/2/issue/SRV-1/comment") return json({ comments: [{ id: "c1", author: { displayName: "Alice" }, created: "now", body: "ok" }] });
      if (url.pathname === "/jira/rest/api/2/issue/SRV-1" && url.searchParams.get("fields") === "attachment") return json({ fields: { attachment: [{ id: "123", filename: "a.txt", size: 5, mimeType: "text/plain", created: "now" }] } });
      if (url.pathname === "/jira/rest/api/2/issue/SRV-1/transitions") return json({ transitions: [{ id: "2", name: "Close", to: { id: "6", name: "Closed" }, fields: {} }] });
      if (url.pathname === "/jira/rest/api/2/project") return json([{ id: "1", key: "SRV", name: "Server" }]);
      if (url.pathname === "/jira/rest/api/2/project/SRV") return json({ id: "1", key: "SRV", name: "Server" });
      if (url.pathname === "/jira/rest/api/2/status") return json([{ id: "1", name: "Open", description: "" }]);
      return json({}, { status: 404 });
    });
    vi.stubGlobal("fetch", fetch);
    const server = client("server");

    await expect(server.listComments("SRV-1")).resolves.toEqual([{ id: "c1", author: "Alice", created: "now", body: "ok" }]);
    await expect(server.listAttachments("SRV-1")).resolves.toEqual([{ id: "123", filename: "a.txt", size: 5, mimeType: "text/plain", created: "now" }]);
    await expect(server.getTransitions("SRV-1")).resolves.toEqual([{ id: "2", name: "Close", to: { id: "6", name: "Closed" }, requiredFields: [] }]);
    await expect(server.listProjects()).resolves.toMatchObject({ values: [{ key: "SRV" }], total: 1, isLast: true });
    await expect(server.getProject("SRV")).resolves.toMatchObject({ key: "SRV" });
    await expect(server.listStatuses()).resolves.toEqual([{ id: "1", name: "Open", description: "" }]);
    expect(fetch.mock.calls.every(([input]) => new URL(String(input)).pathname.startsWith("/jira/rest/api/2/"))).toBe(true);
  });

  it("rejects missing or malformed attachment sizes instead of treating them as zero", async () => {
    for (const size of [undefined, -1, 1.5, "not-a-number"] as const) {
      const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/jira/rest/api/2/issue/SRV-1" && url.searchParams.get("fields") === "attachment") {
          return json({
            fields: {
              attachment: [
                { id: "123", filename: "broken.log", size, mimeType: "text/plain", created: "now" },
              ],
            },
          });
        }
        return json({}, { status: 404 });
      });
      vi.stubGlobal("fetch", fetch);

      await expect(client("server").listAttachments("SRV-1")).rejects.toMatchObject({ code: "E_SERVER" });
    }
  });

  it("vets Server attachment metadata before streaming or releasing an auth descriptor", async () => {
    const tokenProvider = vi.fn(async () => "secret");
    const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/jira/rest/api/2/attachment/123") return json({ content: "https://jira.example/jira/secure/attachment/123/report.txt" });
      if (url.pathname === "/jira/secure/attachment/123/report.txt") return new Response("bytes", { status: 200 });
      return json({}, { status: 404 });
    });
    vi.stubGlobal("fetch", fetch);
    const server = client("server", tokenProvider);

    const descriptor = await server.attachmentDownloadDescriptor("123");
    expect(descriptor).toEqual({
      url: "https://jira.example/jira/secure/attachment/123/report.txt",
      headers: { authorization: "Bearer secret" },
    });
    const response = await server.downloadAttachmentStream("123");
    expect(await response.text()).toBe("bytes");
    expect(fetch.mock.calls.map(([input]) => String(input))).not.toContain("https://jira.example/jira/rest/api/3/attachment/content/123?redirect=false");
  });

  it.each([
    "https://evil.example/secure/attachment/123/report.txt",
    "https://jira.example/jira/secure/attachment/999/report.txt",
    "https://jira.example/jira/plugins/servlet/anything/123",
    "https://user:pass@jira.example/jira/secure/thumbnail/123/report.png",
  ])("rejects malicious Server attachment content URL %s without forwarding credentials", async (content) => {
    const tokenProvider = vi.fn(async () => "secret");
    const fetch = vi.fn<typeof globalThis.fetch>(async () => json({ content }));
    vi.stubGlobal("fetch", fetch);

    await expect(client("server", tokenProvider).attachmentDownloadDescriptor("123")).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(tokenProvider).toHaveBeenCalledTimes(1);
  });

  it("blocks Server mutations and unverified create metadata before dispatch", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    vi.stubGlobal("fetch", fetch);
    const server = client("server");
    const unsupported = { code: "E_VALIDATION", message: expect.stringContaining("Jira Server") };

    await expect(server.addComment("SRV-1", "comment")).rejects.toMatchObject(unsupported);
    await expect(server.updateComment("SRV-1", "1", "comment")).rejects.toMatchObject(unsupported);
    await expect(server.updateIssue("SRV-1", { description: "description" })).rejects.toMatchObject(unsupported);
    await expect(server.createIssue({ projectKey: "SRV", issueType: "Bug", summary: "new" })).rejects.toMatchObject(unsupported);
    await expect(server.transition("SRV-1", "2", {})).rejects.toMatchObject(unsupported);
    await expect(server.createIssueLink("Relates", "SRV-1", "SRV-2")).rejects.toMatchObject(unsupported);
    await expect(server.cloneIssue("SRV-1")).rejects.toMatchObject(unsupported);
    await expect(server.getCreateMeta("SRV", "Bug")).rejects.toMatchObject(unsupported);
    expect(fetch).not.toHaveBeenCalled();
  });
});
