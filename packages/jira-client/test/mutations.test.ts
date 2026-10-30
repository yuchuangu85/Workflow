import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JiraMutationJournal } from "../src/mutations";
import { JiraRestClient } from "../src/client";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const childRunner = path.join(packageRoot, "node_modules", ".bin", "tsx");
const mutationsModuleUrl = pathToFileURL(path.join(packageRoot, "src", "mutations.ts")).href;
const childSource = String.raw`
import * as fs from "node:fs";

void (async () => {
  const { JiraMutationJournal } = await import(process.env.JOURNAL_MODULE_URL);
  const journal = new JiraMutationJournal(process.env.JOURNAL_NAMESPACE, process.env.JOURNAL_ROOT);
  try {
    const result = await journal.run(
      process.env.JOURNAL_KEY,
      JSON.parse(process.env.JOURNAL_INTENT),
      async () => {
        fs.appendFileSync(process.env.JOURNAL_EFFECT_FILE, "operation\n");
        if (process.env.JOURNAL_MODE === "fail") throw new Error("simulated uncertain response");
        return JSON.parse(process.env.JOURNAL_RESULT);
      },
    );
    process.stdout.write(JSON.stringify({ ok: true, pid: process.pid, result }));
  } catch (error) {
    process.stdout.write(
      JSON.stringify({
        ok: false,
        pid: process.pid,
        code: error && typeof error === "object" && "code" in error ? error.code : undefined,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
})();
`;

interface ChildResult {
  ok: boolean;
  pid: number;
  result?: unknown;
  code?: string;
  message?: string;
}

const tempRoots: string[] = [];

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jira-mutation-journal-"));
  tempRoots.push(root);
  return root;
}

function runChild(
  root: string,
  effectFile: string,
  options: {
    namespace?: string;
    key?: string;
    intent?: unknown;
    result?: unknown;
    mode?: "complete" | "fail";
  } = {},
): ChildResult {
  const child = spawnSync(childRunner, ["--eval", childSource], {
    cwd: packageRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      JOURNAL_MODULE_URL: mutationsModuleUrl,
      JOURNAL_NAMESPACE: options.namespace ?? "https://jira.example",
      JOURNAL_ROOT: root,
      JOURNAL_KEY: options.key ?? "mutation-1",
      JOURNAL_INTENT: JSON.stringify(options.intent ?? { action: "comment", key: "MX-1" }),
      JOURNAL_RESULT: JSON.stringify(options.result ?? { id: "10001", body: "saved" }),
      JOURNAL_MODE: options.mode ?? "complete",
      JOURNAL_EFFECT_FILE: effectFile,
    },
  });

  expect(child.error).toBeUndefined();
  expect(child.status, child.stderr).toBe(0);
  expect(child.stderr).toBe("");
  return JSON.parse(child.stdout) as ChildResult;
}

function operationCount(effectFile: string): number {
  if (!fs.existsSync(effectFile)) return 0;
  return fs.readFileSync(effectFile, "utf8").split("\n").filter(Boolean).length;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe("JiraMutationJournal", () => {
  it("projects a completed exact-key receipt without exposing raw intent, key, namespace, host path or private result", async () => {
    const root = tempRoot();
    const namespace = "https://jira.private.example/site";
    const key = "comment:/Users/private/workspace:password=secret";
    const journal = new JiraMutationJournal(namespace, root);
    const operation = vi.fn(async () => ({ commentId: "private-comment", body: "private response", password: "secret" }));
    expect(journal.getReceipt(key)).toBeNull();
    await journal.run(key, { action: "comment", key: "MX-1", payload: { body: "private comment" },
      capability: "jira.admin", approvalRef: "forged" }, operation);
    const snapshot = journal.getReceipt(key)!;
    expect(snapshot).toMatchObject({ schemaVersion: 1, owner: "workflow", status: "completed", revision: 2,
      id: expect.stringMatching(/^jira-mutation-[a-f0-9]{64}$/),
      businessRunId: expect.stringMatching(/^jira-operation-[a-f0-9]{64}$/),
      intent: { capability: "jira.comment", effect: "write", requestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        scopeHash: expect.stringMatching(/^[a-f0-9]{64}$/), scope: { namespaceHash: expect.stringMatching(/^[a-f0-9]{64}$/) } },
      provenance: { source: "jira-mutation-journal", approvalAuthority: "host-operation", approvalStatus: "legacy_unavailable", timestamps: "recorded" },
    });
    expect(snapshot.intent).not.toHaveProperty("agentRunId");
    expect(snapshot.intent).not.toHaveProperty("approvalRef");
    expect(snapshot).not.toHaveProperty("approval");
    expect(snapshot).not.toHaveProperty("result");
    expect(JSON.stringify(snapshot)).not.toMatch(/Users|private|secret|password|admin|forged/);
    expect(Date.parse(snapshot.createdAt)).toBeLessThanOrEqual(Date.parse(snapshot.updatedAt));
    expect(new JiraMutationJournal(namespace, root).getReceipt(key)).toEqual(snapshot);
    await expect(journal.run(key, { action: "comment", key: "MX-1", payload: { body: "private comment" },
      capability: "jira.admin", approvalRef: "forged" }, operation)).resolves.toMatchObject({ commentId: "private-comment" });
    expect(journal.getReceipt(key)).toEqual(snapshot);
    expect(operation).toHaveBeenCalledTimes(1);
    const file = fs.readdirSync(root).find(name => name.endsWith(".json"))!;
    const stored = JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
    expect(stored.metadata).toMatchObject({ capability: "jira.comment", createdAt: snapshot.createdAt, updatedAt: snapshot.updatedAt });
    expect(JSON.stringify(stored.metadata)).not.toMatch(/private|secret|password|forged|Users/);
    expect(stored).not.toHaveProperty("intent");
  });

  it.each(["transition", "comment", "updateComment", "updateIssue", "createIssue", "link", "invented"])(
    "records only a host action allowlist capability for %s", async action => {
      const root = tempRoot();
      const journal = new JiraMutationJournal("https://jira.example", root);
      await journal.run("key", { action, capability: "jira.root" }, async () => ({ ok: true }));
      const expected: Record<string, string> = { transition: "jira.transition", comment: "jira.comment", updateComment: "jira.updateComment",
        updateIssue: "jira.updateIssue", createIssue: "jira.createIssue", link: "jira.link" };
      expect(journal.getReceipt("key")!.intent.capability).toBe(expected[action] ?? "jira.mutation");
    });

  it("keeps live and restarted lost-response claims unknown and never executes during receipt reads", async () => {
    const root = tempRoot();
    const journal = new JiraMutationJournal("https://jira.example", root);
    let reject!: (reason: Error) => void;
    const operation = vi.fn(() => new Promise<unknown>((_, fail) => { reject = fail; }));
    const flight = journal.run("key", { action: "link", payload: { body: "private" } }, operation);
    await vi.waitFor(() => expect(operation).toHaveBeenCalledTimes(1));
    const pending = journal.getReceipt("key")!;
    expect(pending).toMatchObject({ status: "outcome_unknown", revision: 1, intent: { capability: "jira.link" } });
    reject(new Error("response lost"));
    await expect(flight).rejects.toThrow("response lost");
    const restarted = new JiraMutationJournal("https://jira.example", root);
    expect(restarted.getReceipt("key")).toEqual(pending);
    await expect(restarted.run("key", { action: "link", payload: { body: "private" } }, operation)).rejects.toThrow("远端结果未知");
    expect(restarted.getReceipt("key")).toEqual(pending);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it.each(["pending", "completed"])("projects historical v1 %s rows by exact namespace/key without inventing metadata or approval", state => {
    const root = tempRoot();
    const namespace = "https://jira.example";
    const key = "legacy-key";
    const digest = createHash("sha256").update(namespace + "\0" + key).digest("hex");
    const file = path.join(root, digest + ".json");
    fs.writeFileSync(file, JSON.stringify({ version: 1, signature: "a".repeat(64), state,
      result: { body: "private text", path: "/Users/private/source" } }));
    const before = fs.readFileSync(file, "utf8");
    const snapshot = new JiraMutationJournal(namespace, root).getReceipt(key)!;
    expect(snapshot).toMatchObject({ id: `jira-mutation-${digest}`, createdAt: "1970-01-01T00:00:00.000Z",
      updatedAt: "1970-01-01T00:00:00.000Z", status: state === "pending" ? "outcome_unknown" : "completed",
      intent: { capability: "jira.mutation", requestHash: "a".repeat(64) },
      provenance: { timestamps: "projection", approvalStatus: "legacy_unavailable" } });
    expect(snapshot).not.toHaveProperty("result");
    expect(snapshot).not.toHaveProperty("approval");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(new JiraMutationJournal("https://other.example", root).getReceipt(key)).toBeNull();
  });

  it("isolates the same key by namespace and rejects transplanted or invalid metadata", async () => {
    const root = tempRoot();
    const first = new JiraMutationJournal("https://one.example", root);
    const second = new JiraMutationJournal("https://two.example", root);
    await first.run("same-key", { action: "comment" }, async () => "one");
    expect(second.getReceipt("same-key")).toBeNull();
    await second.run("same-key", { action: "link" }, async () => "two");
    const a = first.getReceipt("same-key")!; const b = second.getReceipt("same-key")!;
    expect(a.id).not.toBe(b.id);
    expect(a.intent.scopeHash).not.toBe(b.intent.scopeHash);
    const file = (namespace: string) => path.join(root, createHash("sha256").update(namespace + "\0same-key").digest("hex") + ".json");
    fs.copyFileSync(file("https://one.example"), file("https://two.example"));
    expect(() => second.getReceipt("same-key")).toThrow(/回执/);
    const data = JSON.parse(fs.readFileSync(file("https://one.example"), "utf8"));
    data.metadata.scopeHash = "b".repeat(64);
    fs.writeFileSync(file("https://one.example"), JSON.stringify(data));
    expect(() => first.getReceipt("same-key")).toThrow(/回执/);
    const original = JSON.parse(fs.readFileSync(file("https://two.example"), "utf8"));
    for (const invalid of [{ capability: "/Users/private/credential" }, { createdAt: "not-a-date" },
      { updatedAt: "1900-01-01T00:00:00.000Z" }, { unexpected: "password=secret" }]) {
      fs.writeFileSync(file("https://one.example"), JSON.stringify({ ...original, metadata: { ...original.metadata, ...invalid } }));
      expect(() => first.getReceipt("same-key")).toThrow(/回执/);
    }
  });

  it("rejects invalid key, corrupt/deep/oversized/symlink rows and does not create storage on reads", () => {
    const root = tempRoot();
    const missing = path.join(root, "absent");
    const journal = new JiraMutationJournal("https://jira.example", missing);
    expect(journal.getReceipt("key")).toBeNull();
    expect(fs.existsSync(missing)).toBe(false);
    expect(new JiraMutationJournal("https://jira.example").getReceipt("key")).toBeNull();
    for (const key of ["", "x".repeat(1025)]) expect(() => journal.getReceipt(key)).toThrow(/key/);
    const file = path.join(root, createHash("sha256").update("https://jira.example\0key").digest("hex") + ".json");
    const stored = new JiraMutationJournal("https://jira.example", root);
    for (const data of ["{broken", JSON.stringify({ version: 1, state: "completed", signature: "invalid" }),
      JSON.stringify({ version: 1, state: "completed", signature: "a".repeat(64), result: "x".repeat(1024 * 1024) }),
      `{"version":1,"state":"completed","signature":"${"a".repeat(64)}","result":${"[".repeat(100)}0${"]".repeat(100)}}`]) {
      fs.writeFileSync(file, data);
      expect(() => stored.getReceipt("key")).toThrow(/回执/);
    }
    fs.rmSync(file);
    fs.symlinkSync(path.join(root, "outside-private"), file);
    expect(() => stored.getReceipt("key")).toThrow(/回执/);
  });

  it("queries client receipts locally without invoking deployment discovery, credentials or transport", async () => {
    const root = tempRoot();
    const namespace = "https://jira.example";
    await new JiraMutationJournal(namespace, root).run("query-key", { action: "createIssue" }, async () => ({ key: "PRIVATE-1" }));
    const token = vi.fn(async () => "credential-secret");
    const fetchFn = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network must not run"));
    const client = new JiraRestClient({ baseUrl: namespace, tokenProvider: token, idempotencyDir: root, deployment: "auto" });
    expect(client.operationReceipt("query-key")).toMatchObject({ status: "completed", intent: { capability: "jira.createIssue" } });
    expect(client.operationReceipt("missing")).toBeNull();
    expect(token).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("uses the production client journal for standalone comments, clone/create, links, updates and transitions", async () => {
    const root = tempRoot();
    let status = "Open";
    const fetchFn = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      let data: unknown = {};
      if (init?.method === "GET" && url.pathname.endsWith("/transitions")) data = {
        transitions: [{ id: "31", name: "Done", to: { id: "Done", name: "Done" } }],
      };
      else if (init?.method === "GET" && url.pathname.includes("/issue/")) data = {
        key: "MX-1", fields: { summary: "private summary", project: { key: "MX" }, status: { id: status, name: status } },
      };
      else if (init?.method === "POST" && url.pathname.endsWith("/transitions")) status = "Done";
      else if (init?.method === "POST" && url.pathname.endsWith("/issue")) data = { key: "MX-NEW" };
      else if (url.pathname.includes("/comment")) data = { id: "10001" };
      return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
    });
    const client = new JiraRestClient({ baseUrl: "https://jira.example", tokenProvider: async () => "private-token", idempotencyDir: root });
    await client.addComment("MX-1", "private comment", { idempotencyKey: "comment" });
    await client.updateComment("MX-1", "10001", "private updated comment", { idempotencyKey: "edit-comment" });
    await client.updateIssue("MX-1", { description: "private description" }, { idempotencyKey: "edit-issue" });
    await client.createIssue({ projectKey: "MX", issueType: "Bug", summary: "private summary" }, { idempotencyKey: "create" });
    await client.cloneIssue("MX-1", {}, { idempotencyKey: "clone" });
    await client.relateIssues("MX-1", "MX-2", { idempotencyKey: "relate" });
    await client.markDuplicate("MX-1", "MX-3", { idempotencyKey: "duplicate" });
    await client.transition("MX-1", "31", {}, { idempotencyKey: "transition", pollAttempts: 0 });
    const calls = fetchFn.mock.calls.length;
    for (const [key, capability] of [["comment", "jira.comment"], ["edit-comment", "jira.updateComment"], ["edit-issue", "jira.updateIssue"],
      ["create", "jira.createIssue"], ["clone", "jira.createIssue"], ["relate", "jira.link"], ["duplicate", "jira.link"], ["transition", "jira.transition"]]) {
      const receipt = client.operationReceipt(key)!;
      expect(receipt).toMatchObject({ status: "completed", intent: { capability } });
      expect(JSON.stringify(receipt)).not.toMatch(/private|MX-1|MX-2|MX-3|MX-NEW|10001/);
    }
    expect(fetchFn).toHaveBeenCalledTimes(calls);
  });

  it("coalesces concurrent writes for the same persistent key across client instances", async () => {
    const root = tempRoot();
    const firstClient = new JiraMutationJournal("https://jira.example", root);
    const secondClient = new JiraMutationJournal("https://jira.example", root);
    let operations = 0;
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = firstClient.run("same-key", { action: "comment", body: "hello" }, async () => {
      operations += 1;
      await blocked;
      return { id: "10001", nested: { saved: true } };
    });
    const second = secondClient.run("same-key", { body: "hello", action: "comment" }, async () => {
      operations += 1;
      return { id: "should-not-run" };
    });

    release?.();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(operations).toBe(1);
    expect(firstResult).toEqual({ id: "10001", nested: { saved: true } });
    expect(secondResult).toEqual(firstResult);
    expect(secondResult).not.toBe(firstResult);
  });

  it("rejects reuse of a completed key for a mismatched intent", async () => {
    const root = tempRoot();
    await new JiraMutationJournal("https://jira.example", root).run(
      "same-key",
      { action: "comment", body: "first" },
      async () => ({ id: "10001" }),
    );
    let replayed = false;

    await expect(
      new JiraMutationJournal("https://jira.example", root).run(
        "same-key",
        { action: "comment", body: "different" },
        async () => {
          replayed = true;
          return { id: "10002" };
        },
      ),
    ).rejects.toMatchObject({ code: "E_CONFLICT" });
    expect(replayed).toBe(false);
  });

  it("returns a completed receipt after an actual child-process restart without replay", () => {
    const root = tempRoot();
    const effectFile = path.join(root, "effects.log");
    const first = runChild(root, effectFile, { result: { id: "10001", body: "original" } });
    const restarted = runChild(root, effectFile, { result: { id: "replayed", body: "wrong" } });

    expect(first).toMatchObject({ ok: true, result: { id: "10001", body: "original" } });
    expect(restarted).toMatchObject({ ok: true, result: { id: "10001", body: "original" } });
    expect(restarted.pid).not.toBe(first.pid);
    expect(operationCount(effectFile)).toBe(1);
    expect(new JiraMutationJournal("https://jira.example", root).getReceipt("mutation-1"))
      .toMatchObject({ status: "completed", intent: { capability: "jira.comment" } });
  });

  it("does not replay an uncertain failed operation after an actual child-process restart", () => {
    const root = tempRoot();
    const effectFile = path.join(root, "effects.log");
    const failed = runChild(root, effectFile, { mode: "fail" });
    const restarted = runChild(root, effectFile);

    expect(failed).toMatchObject({ ok: false, message: "simulated uncertain response" });
    expect(restarted).toMatchObject({ ok: false, code: "E_CONFLICT" });
    expect(restarted.message).toContain("远端结果未知");
    expect(restarted.pid).not.toBe(failed.pid);
    expect(operationCount(effectFile)).toBe(1);
    expect(new JiraMutationJournal("https://jira.example", root).getReceipt("mutation-1"))
      .toMatchObject({ status: "outcome_unknown", intent: { capability: "jira.comment" } });
  });

  it("rejects a corrupt persistent receipt without invoking the operation", () => {
    const root = tempRoot();
    const effectFile = path.join(root, "effects.log");
    const completed = runChild(root, effectFile);
    const receipts = fs.readdirSync(root).filter((name) => name.endsWith(".json"));
    expect(receipts).toHaveLength(1);
    fs.writeFileSync(path.join(root, receipts[0] as string), "{not-json", "utf8");

    const restarted = runChild(root, effectFile);

    expect(completed.ok).toBe(true);
    expect(restarted).toMatchObject({ ok: false, code: "E_CONFLICT" });
    expect(restarted.message).toContain("回执损坏");
    expect(restarted.pid).not.toBe(completed.pid);
    expect(operationCount(effectFile)).toBe(1);
  });
});
