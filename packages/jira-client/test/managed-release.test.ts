import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JiraRestClient } from "../src/client";

// Windows cannot fsync a directory handle. Exercise real receipt files and coalescing,
// but do not make this hook test depend on directory durability on Windows.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  if (process.platform !== "win32") return actual;
  return {
    ...actual,
    fsyncSync(fd: number) {
      if (!actual.fstatSync(fd).isDirectory()) actual.fsyncSync(fd);
    },
  };
});

const options = { baseUrl: "https://fixture.invalid", tokenProvider: async () => "fixture" };
const key = "TEST-1";
const syncField = "customfield_10700";
const fields = {
  status: { id: "10", name: "Fixed" },
  issuetype: { id: "100", name: "Bug" },
  labels: ["release"],
  assignee: { accountId: "cloud:42", displayName: "Not an account ID" },
  [syncField]: { id: "31", value: "Yes" },
};
const issue = { key, id: "12345", fields };

afterEach(() => vi.unstubAllGlobals());

describe("getManagedReleaseIssue", () => {
  it("requests only exact Cloud fields without updating history, and uses IDs rather than display values", async () => {
    const fetch = vi.fn(async (url: URL, init: RequestInit) => {
      expect(init.method).toBe("GET");
      expect(url.pathname).toBe(`/rest/api/3/issue/${key}`);
      expect([...url.searchParams]).toEqual([
        ["fields", `status,issuetype,labels,assignee,${syncField}`],
        ["updateHistory", "false"],
      ]);
      return Response.json(issue);
    });
    vi.stubGlobal("fetch", fetch);
    await expect(
      new JiraRestClient(options).getManagedReleaseIssue(key, syncField),
    ).resolves.toEqual({
      key,
      issueId: "12345",
      issueTypeId: "100",
      issueType: "Bug",
      statusId: "10",
      statusName: "Fixed",
      labels: ["release"],
      syncOptionId: "31",
      assigneeAccountId: "cloud:42",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("accepts explicit null sync and assignee with an empty label list", async () => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        ...issue,
        fields: { ...fields, labels: [], assignee: null, [syncField]: null },
      }),
    );
    await expect(
      new JiraRestClient(options).getManagedReleaseIssue(key, syncField),
    ).resolves.toMatchObject({
      labels: [],
      syncOptionId: null,
      assigneeAccountId: null,
    });
  });

  it.each(["status", "customfield_", "customfield_123,labels", "customfield_123&expand=names"])(
    "rejects an invalid field selector (%s) before transport",
    async (id) => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      await expect(
        new JiraRestClient(options).getManagedReleaseIssue(key, id),
      ).rejects.toMatchObject({ code: "E_VALIDATION" });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["missing key", { ...issue, key: undefined }],
    ["wrong canonical key", { ...issue, key: "TEST-2" }],
    ["missing issue ID", { ...issue, id: undefined }],
    ["numeric issue ID", { ...issue, id: 12345 }],
    ["missing fields", { ...issue, fields: undefined }],
    ["incomplete status", { ...issue, fields: { ...fields, status: { id: "10" } } }],
    ["incomplete issue type", { ...issue, fields: { ...fields, issuetype: { name: "Bug" } } }],
    ["missing labels", { ...issue, fields: { ...fields, labels: undefined } }],
    ["malformed labels", { ...issue, fields: { ...fields, labels: ["release", 123] } }],
    ["approval control characters", { ...issue, fields: { ...fields, labels: ["release\u202e"] } }],
    [
      "missing sync field",
      { ...issue, fields: { ...fields, [syncField]: undefined, customfield_999: null } },
    ],
    ["sync without option ID", { ...issue, fields: { ...fields, [syncField]: { value: "Yes" } } }],
    ["sync with a null option ID", { ...issue, fields: { ...fields, [syncField]: { id: null } } }],
    ["missing assignee field", { ...issue, fields: { ...fields, assignee: undefined } }],
    [
      "display-name-only assignee",
      { ...issue, fields: { ...fields, assignee: { displayName: "Cloud user" } } },
    ],
    [
      "assignee with a null account ID",
      { ...issue, fields: { ...fields, assignee: { accountId: null } } },
    ],
  ])("fails closed on %s", async (_label, response) => {
    vi.stubGlobal("fetch", async () => Response.json(response));
    await expect(
      new JiraRestClient(options).getManagedReleaseIssue(key, syncField),
    ).rejects.toMatchObject({ code: "E_SERVER" });
  });
});

const expected = { fromStatusId: "10", toStatusId: "20" };
const transitionId = "6";

function stubTransition(events: string[], post: () => Response, statusAfterPost = "20") {
  let posted = false;
  const fetch = vi.fn(async (url: URL, init: RequestInit) => {
    if (init.method === "POST") {
      events.push("post");
      posted = true;
      return post();
    }
    if (url.pathname.endsWith("/transitions")) {
      events.push("metadata");
      return Response.json({ transitions: [{ id: transitionId, to: { id: "20" }, fields: {} }] });
    }
    events.push(posted ? "poll" : "issue");
    return Response.json({
      key,
      fields: { status: { id: posted ? statusAfterPost : "10", name: "Status" } },
    });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("managed transition hooks", () => {
  it("checks the precondition after metadata and acknowledges a 204 before polling, even if polling cannot confirm", async () => {
    const events: string[] = [];
    stubTransition(events, () => new Response(null, { status: 204 }), "10");
    await expect(
      new JiraRestClient(options).transition(
        key,
        transitionId,
        {},
        {
          expected,
          pollAttempts: 0,
          beforeTransitionPost: async () => {
            events.push("precondition");
          },
          onTransitionAccepted: () => {
            events.push("accepted");
          },
        },
      ),
    ).rejects.toMatchObject({ code: "E_TIMEOUT" });
    expect(events).toEqual(["metadata", "issue", "precondition", "post", "accepted", "poll"]);
  });

  it("does not retry, acknowledge, or poll after a lost POST response", async () => {
    const events: string[] = [];
    stubTransition(events, () => {
      throw new TypeError("lost response");
    });
    await expect(
      new JiraRestClient({ ...options, maxRetries: 3 }).transition(
        key,
        transitionId,
        {},
        {
          expected,
          beforeTransitionPost: async () => {
            events.push("precondition");
          },
          onTransitionAccepted: () => {
            events.push("accepted");
          },
        },
      ),
    ).rejects.toMatchObject({ code: "E_TIMEOUT" });
    expect(events).toEqual(["metadata", "issue", "precondition", "post"]);
  });

  it("does not acknowledge or poll after a non-2xx POST", async () => {
    const events: string[] = [];
    stubTransition(events, () => new Response(null, { status: 403 }));
    await expect(
      new JiraRestClient(options).transition(
        key,
        transitionId,
        {},
        {
          expected,
          onTransitionAccepted: () => {
            events.push("accepted");
          },
        },
      ),
    ).rejects.toMatchObject({ code: "E_AUTH" });
    expect(events).toEqual(["metadata", "issue", "post"]);
  });

  it("propagates a rejected precondition without sending a POST", async () => {
    const events: string[] = [];
    stubTransition(events, () => new Response(null, { status: 204 }));
    const rejection = new Error("release issue fields changed");
    await expect(
      new JiraRestClient(options).transition(
        key,
        transitionId,
        {},
        {
          expected,
          beforeTransitionPost: async () => {
            throw rejection;
          },
          onTransitionAccepted: () => {
            events.push("accepted");
          },
        },
      ),
    ).rejects.toBe(rejection);
    expect(events).toEqual(["metadata", "issue"]);
  });

  it("does not start hooks when existing metadata fails the expected transition check", async () => {
    const events: string[] = [];
    stubTransition(events, () => new Response(null, { status: 204 }));
    await expect(
      new JiraRestClient(options).transition(
        key,
        transitionId,
        {},
        {
          expected: { ...expected, fromStatusId: "99" },
          beforeTransitionPost: async () => {
            events.push("precondition");
          },
          onTransitionAccepted: () => {
            events.push("accepted");
          },
        },
      ),
    ).rejects.toMatchObject({ code: "E_CONFLICT" });
    expect(events).toEqual(["metadata", "issue"]);
  });

  it("does not enter POST transport if the scoped operation aborts during the precondition", async () => {
    const events: string[] = [];
    const controller = new AbortController();
    const onEgress = vi.fn();
    stubTransition(events, () => new Response(null, { status: 204 }));
    await expect(
      new JiraRestClient({ ...options, onEgress }).transition(
        key,
        transitionId,
        {},
        {
          expected,
          signal: controller.signal,
          beforeTransitionPost: async () => {
            controller.abort();
          },
          onTransitionAccepted: () => {
            events.push("accepted");
          },
        },
      ),
    ).rejects.toMatchObject({ code: "E_ABORTED" });
    expect(events).toEqual(["metadata", "issue"]);
    expect(onEgress.mock.calls.map(([event]) => event.method)).toEqual(["GET", "GET"]);
  });

  it("runs hooks only for the idempotency owner, not a concurrent joiner or a completed replay", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-managed-transition-"));
    try {
      const events: string[] = [];
      stubTransition(events, () => new Response(null, { status: 204 }));
      const client = new JiraRestClient({ ...options, idempotencyDir: dir });
      const opts = { expected, idempotencyKey: "test-managed-transition" };
      let entered!: () => void, release!: () => void;
      const preconditionStarted = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const resumePrecondition = new Promise<void>((resolve) => {
        release = resolve;
      });
      const owner = client.transition(
        key,
        transitionId,
        {},
        {
          ...opts,
          beforeTransitionPost: async () => {
            events.push("owner precondition");
            entered();
            await resumePrecondition;
          },
          onTransitionAccepted: () => {
            events.push("owner accepted");
          },
        },
      );
      await Promise.race([
        preconditionStarted,
        owner.then(() => {
          throw new Error("owner did not enter precondition");
        }),
      ]);
      const otherOpts = {
        ...opts,
        beforeTransitionPost: vi.fn(async () => undefined),
        onTransitionAccepted: vi.fn(),
      };
      const joiner = client.transition(key, transitionId, {}, otherOpts);
      release();
      const result = await owner;
      await expect(joiner).resolves.toEqual(result);
      await expect(client.transition(key, transitionId, {}, otherOpts)).resolves.toEqual(result);
      expect(otherOpts.beforeTransitionPost).not.toHaveBeenCalled();
      expect(otherOpts.onTransitionAccepted).not.toHaveBeenCalled();
      expect(events).toEqual([
        "metadata",
        "issue",
        "owner precondition",
        "post",
        "owner accepted",
        "poll",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
