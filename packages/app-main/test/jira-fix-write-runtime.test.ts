import { expect, it, vi, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { generateKeyPairSync, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { FixSnapshot, FixWriteStage } from "@jira/shared-ipc";
import {
  loadWritePolicy,
  hashText,
  deliveryFact,
  privateJson,
  type WritePolicy,
} from "../src/jira-fix-write-policy";
import { createJiraFixWriteRuntime, type WriteRuntimeOptions } from "../src/jira-fix-write-runtime";
import { JiraFixWriteService } from "../src/jira-fix-write-service";
const roots: string[] = [];
const open: JiraFixWriteService[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-write-runtime-")));
  roots.push(root);
  const dir = path.join(root, "ops"),
    repository = path.join(root, "repo"),
    home = path.join(root, "owner");
  for (const d of [dir, repository, home]) fs.mkdirSync(d, { mode: 0o700 });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repository,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: os.devNull,
      },
    }).trim();
  git("init", "-q");
  fs.writeFileSync(path.join(repository, "value.js"), "const value = 1;\n");
  git("add", "value.js");
  git("-c", "user.name=fixture", "-c", "user.email=f@invalid.dev", "commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const snap: FixSnapshot = {
    schemaVersion: 1,
    taskId: "fix-" + "a".repeat(64),
    agentRunId: "run",
    ticketKey: "TEST-99",
    revision: 9,
    phase: "analyzed",
    updatedAt: new Date().toISOString(),
    highWatermark: 9,
    evidence: [],
    report: "fixture analyzed",
  };
  const keys = generateKeyPairSync("ed25519");
  const p: WritePolicy = {
    version: 1,
    ticketKey: snap.ticketKey,
    site: "https://fixture.invalid",
    exclusiveOwner: true,
    stages: ["repair", "deliver", "transition"],
    repository,
    allowedFiles: ["value.js"],
    writeAccountId: "acct:1",
    author: { name: "Test", email: "test@invalid.dev" },
    verification: [{ command: process.execPath, args: ["--check", "value.js"] }],
    transition: {
      releasePublicKey: String(keys.publicKey.export({ type: "spki", format: "pem" })),
      id: "6",
      fromStatusId: "10",
      toStatusId: "20",
      testIssue: "TST-9",
      testStatusId: "70",
    },
  };
  const file = path.join(dir, "policy.json");
  const save = (file: string, obj: unknown) =>
    fs.writeFileSync(file, JSON.stringify(obj), { mode: 0o600 });
  save(file, p);
  const policy = () => loadWritePolicy(file);
  const b = policy();
  snap.writePolicyHash = b.binding;
  const proposals = path.join(dir, snap.taskId + ".repair.json");
  const proposal = {
    version: 1,
    taskId: snap.taskId,
    ticketKey: snap.ticketKey,
    reportSha256: hashText(snap.report!),
    analysisRevision: snap.revision,
    baseHead: base,
    rootCause: "stale constant in fixture",
    replacements: [{ path: "value.js", before: "value = 1", after: "value = 2" }],
  };
  save(proposals, proposal);
  let body = "",
    author = "acct:1",
    state = "10";
  const jira = {
    currentAccountId: vi.fn(async () => p.writeAccountId!),
    getIssue: vi.fn(async (key: string) => ({
      key,
      statusId: key === snap.ticketKey ? state : "70",
    })),
    issueWritePermission: vi.fn(async () => true),
    getTransitions: vi.fn(async () => [{ id: "6", to: { id: "20" }, requiredFields: [] }]),
    addComment: vi.fn(async (_k: string, text: string) => {
      body = text;
      throw new Error("response lost AFTER comment write");
    }),
    confirmPostedComment: vi.fn(async (_key: string, expected: string, acct: string, id?: string) =>
      expected === body && acct === author && (id === undefined || id === "56") ? "56" : null),
    transition: vi.fn(async () => {
      state = "20";
      return { confirmed: true, previousStatusId: "10", statusId: "20" };
    }),
    hasConfirmedTransition: vi.fn(() => false),
  };
  const port = createJiraFixWriteRuntime({
    home,
    policy,
    checkSite: () => {},
    jira: () => jira as unknown as ReturnType<WriteRuntimeOptions["jira"]>,
  });
  let now = Date.now();
  const service = new JiraFixWriteService({
    file: path.join(home, "effects.db"),
    snapshot: () => snap,
    port,
    confirm: async () => true,
    now: () => now,
  });
  open.push(service);
  const actor = { id: "local", capabilities: ["read", "approve"], human: false };
  const plan = (stage: FixWriteStage) => service.plan({ stage, taskId: snap.taskId }, actor);
  async function run(stage: FixWriteStage) {
    const q = await plan(stage);
    expect(q.blockers).toEqual([]);
    return service.execute(
      {
        taskId: snap.taskId,
        stage,
        commandId: "key-" + stage,
        expectedRevision: q.revision,
        intentHash: q.intentHash!,
      },
      actor,
    );
  }
  return {
    root,
    dir,
    p,
    snap,
    base,
    git,
    policy,
    b,
    save,
    proposal,
    proposals,
    jira,
    run,
    plan,
    port,
    keys,
    status: () => service.status({ taskId: snap.taskId }, actor),
    tick: () => {
      now += 6000;
    },
    setAuthor: (a: string) => {
      author = a;
    },
  };
}
it.skipIf(!process.getuid)(
  "keeps denied, old and unbound analyses read-only, and rejects non-private or linked proposals",
  async () => {
    const f = fixture();
    delete f.snap.writePolicyHash;
    expect((await f.plan("repair")).canExecute).toBe(false);
    f.snap.writePolicyHash = f.b.binding;
    f.save(f.proposals, { ...f.proposal, reportSha256: "0".repeat(64) });
    expect((await f.plan("repair")).canExecute).toBe(false);
    fs.chmodSync(f.proposals, 0o644);
    expect(() => privateJson(f.proposals)).toThrow();
    fs.rmSync(f.proposals);
    fs.symlinkSync("policy.json", f.proposals);
    expect(() => privateJson(f.proposals)).toThrow();
    expect(f.jira.addComment).not.toHaveBeenCalled();
    expect(f.git("rev-parse", "HEAD")).toBe(f.base);
  },
);
it.skipIf(!process.getuid)(
  "exact readback only after lost Jira response; independently signed delivery required for transition",
  async () => {
    const f = fixture();
    expect((await f.run("repair")).phase).toBe("verified_local");
    const d = await f.run("deliver");
    expect(d.phase).toBe("outcome_unknown");
    expect(f.jira.addComment).toHaveBeenCalledTimes(1);
    f.setAuthor("another-user");
    expect((await f.status()).phase).toBe("outcome_unknown");
    f.tick();
    f.setAuthor(f.p.writeAccountId!);
    expect((await f.status()).phase).toBe("completed_local");
    expect((await f.plan("deliver")).canExecute).toBe(false);
    expect(f.jira.addComment).toHaveBeenCalledTimes(1);
    expect((await f.plan("transition")).canExecute).toBe(false);
    expect(f.jira.transition).not.toHaveBeenCalled();
    const plan = await f.port.prepare({ snapshot: f.snap, stage: "repair", previous: [] });
    const repositoryId = plan.repoKey;
    const commit = f.jira.addComment.mock.calls[0][1].match(/[0-9a-f]{40}(?=；任务)/)![0];
    const fact = {
      version: 1,
      taskId: f.snap.taskId,
      ticketKey: f.snap.ticketKey,
      site: f.p.site,
      repositoryId,
      commitSha: commit,
      releaseId: "build-7",
      testIssue: "TST-9",
      fromStatusId: "10",
      toStatusId: "20",
      transitionId: "6",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };
    const attest = (x: unknown) => {
      const bytes = Buffer.from(JSON.stringify(x));
      f.save(path.join(f.dir, f.snap.taskId + ".release.json"), {
        payload: bytes.toString("base64"),
        signature: sign(null, bytes, f.keys.privateKey).toString("base64"),
      });
    };
    attest({ ...fact, commitSha: "0".repeat(40) });
    expect(() => deliveryFact(f.b, f.snap, repositoryId, commit)).toThrow();
    expect((await f.plan("transition")).canExecute).toBe(false);
    attest(fact);
    const result = await f.run("transition");
    expect(result.receipts.at(-1)?.status).toBe("completed");
    expect(f.jira.transition).toHaveBeenCalledTimes(1);
    expect((await f.plan("transition")).canExecute).toBe(false);
    expect(f.git("rev-parse", "HEAD")).toBe(f.base);
    expect(f.git("status", "--porcelain")).toBe("");
  },
  120_000,
);

it.skipIf(!process.getuid)(
  "does not commit when the grouped delivery is already known to be impossible",
  async () => {
    const f = fixture();
    await f.run("repair");
    const records = path.join(f.root, "owner", "jira-fix-records");
    fs.mkdirSync(records, { mode: 0o700 });
    const target = path.join(records, f.snap.taskId + ".md");
    fs.writeFileSync(target, "unrelated record", { mode: 0o600 });
    expect((await f.plan("deliver")).canExecute).toBe(false);
    fs.unlinkSync(target);
    f.jira.issueWritePermission.mockResolvedValue(false);
    expect((await f.plan("deliver")).canExecute).toBe(false);
    expect((await f.status()).receipts.map((r) => r.effect)).toEqual(["repair"]);
    expect(f.jira.addComment).not.toHaveBeenCalled();
  },
);
