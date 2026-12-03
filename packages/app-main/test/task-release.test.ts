import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { JiraRestClient, JiraTicket, ManagedReleaseIssue } from "@jira/jira-client";
import { afterEach, expect, it, vi } from "vitest";
import { windowsPrivate } from "../src/jira-fix-write-git";
import type * as GitWrite from "../src/jira-fix-write-git";
import { taskDeliveryPrivateDirectory, type BoundPolicy } from "../src/jira-fix-write-policy";
import {
  createTaskReleaseRuntime,
  type TaskReleaseInput,
  type TaskReleasePolicy,
} from "../src/task-release";

vi.mock("../src/jira-fix-write-git", async (importOriginal) => {
  const original = await importOriginal<typeof GitWrite>();
  return { ...original, windowsPrivate: vi.fn(original.windowsPrivate) };
});

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(windowsPrivate).mockReset();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function setup(ordinary = false, realAcl = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wf-task-release-")));
  roots.push(root);
  const control = path.join(root, "control");
  const repository = path.join(root, "source");
  // The first test uses the real Windows ACL path end to end; avoid repetitive PowerShell
  // subprocesses in the remaining cases while keeping all private-file identity checks.
  if (process.platform === "win32" && !realAcl) {
    vi.mocked(windowsPrivate).mockImplementation(() => {});
    fs.mkdirSync(control);
  }
  taskDeliveryPrivateDirectory(control, true);
  fs.mkdirSync(repository);
  const config = path.join(control, "release.json");
  vi.stubEnv("MX_AGENT_TASK_RELEASE_POLICY", config);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const policy: TaskReleasePolicy = {
    version: 1,
    exclusiveOwner: true,
    ticketKey: ordinary ? "PRODUCT-12" : "LAUNCHER-12",
    site: "https://jira.example.invalid",
    writeAccountId: "owner:12",
    repository,
    releasePublicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    issueTypeId: "100",
    issueType: ordinary ? "Defect" : "Defect_new",
    transitionId: "45",
    fromStatusId: "10",
    toStatusId: "20",
    toStatusName: ordinary ? "Verified_SW" : "Ready to Release",
    syncFieldId: "customfield_12345",
    syncYesOptionId: "90",
    ...(ordinary ? { testIssue: "LAUNCHER-34", testStatusId: "30" } : {}),
  };
  const { ticketKey, site, writeAccountId } = policy;
  const phase4Policy: BoundPolicy = {
    dir: path.join(root, "phase4"),
    binding: "phase4-binding",
    p: {
      version: 1,
      exclusiveOwner: true,
      ticketKey,
      site,
      repository,
      writeAccountId,
      stages: ["deliver"],
      allowedFiles: ["src.ts"],
      verification: [],
      author: { name: "Owner", email: "owner@example.invalid" },
    },
  };
  const identity = {
    taskId: "task-release-fixture",
    planId: "plan-12",
    ticketKey,
    repositoryId: "source:12",
    commitSha: "a".repeat(40),
    recordId: "record-12",
    recordSha256: "b".repeat(64),
    commentId: "301",
    bodySha256: "c".repeat(64),
  };
  const input: TaskReleaseInput = {
    ...identity,
    phase4Policy,
    operationId: "operation-12",
    verifyComment: vi.fn(async () => true),
  };
  const issue: ManagedReleaseIssue = {
    key: ticketKey,
    issueId: "501",
    issueTypeId: policy.issueTypeId,
    issueType: policy.issueType,
    statusId: policy.fromStatusId,
    statusName: "Assigned",
    labels: ["Keep", "Launcher"],
    syncOptionId: policy.syncYesOptionId,
    assigneeAccountId: "developer:12",
  };
  const testIssue = { key: policy.testIssue, statusId: policy.testStatusId } as JiraTicket;
  const offered = [
    {
      id: policy.transitionId,
      name: "Release",
      requiredFields: [] as string[],
      to: { id: policy.toStatusId, name: policy.toStatusName },
    },
  ];
  let justBeforeWrite = () => {};
  const posted = vi.fn();
  const transition = vi.fn<JiraRestClient["transition"]>(async (_key, _id, _fields, opts) => {
    await opts?.beforeTransitionPost?.();
    justBeforeWrite();
    opts?.beforeWrite?.();
    posted();
    opts?.onTransitionAccepted?.();
    // Acknowledgment must survive polling failure. The runtime may observe separately.
    throw new Error("polling timed out after the POST response");
  });
  const jira = {
    getManagedReleaseIssue: vi.fn(async () => structuredClone(issue)),
    getIssue: vi.fn(async () => structuredClone(testIssue)),
    getTransitions: vi.fn(async () => structuredClone(offered)),
    issueWritePermission: vi.fn(async () => true),
    currentAccountId: vi.fn(async () => writeAccountId),
    transition,
  };
  const clock = { now: Date.parse("2026-11-25T12:00:00Z") };
  const checkSite = vi.fn();
  const runtime = createTaskReleaseRuntime({ jira: () => jira, checkSite, now: () => clock.now });
  const factFile = path.join(control, `${input.taskId}.task-release.json`);
  function writeFact(changes: Record<string, unknown> = {}, tamper = false) {
    const bytes = Buffer.from(
      JSON.stringify(
        {
          version: 1,
          deliveryVerified: true,
          ...identity,
          site,
          releaseId: "delivery-12",
          testIssue: policy.testIssue ?? "",
          fromStatusId: policy.fromStatusId,
          toStatusId: policy.toStatusId,
          transitionId: policy.transitionId,
          expiresAt: "2026-11-26T00:00:00Z",
          ...changes,
        },
        null,
        2,
      ),
    ); // The signature is over the bytes, not a reserialized object.
    const signature = sign(null, bytes, privateKey);
    if (tamper) signature[0] ^= 1;
    fs.writeFileSync(
      factFile,
      JSON.stringify({
        payload: bytes.toString("base64"),
        signature: signature.toString("base64"),
      }),
      { mode: 0o600 },
    );
  }
  fs.writeFileSync(config, JSON.stringify(policy), { mode: 0o600 });
  writeFact();
  return {
    runtime,
    checkSite,
    input,
    policy,
    issue,
    testIssue,
    offered,
    jira,
    posted,
    clock,
    writeFact,
    factFile,
    target() {
      issue.statusId = policy.toStatusId;
      issue.statusName = policy.toStatusName;
    },
    atWire(callback: () => void) {
      justBeforeWrite = callback;
    },
  };
}

it("uses the Phase 4 permit, sends only the exact empty transition, and reconciles from saved context after expiry/config removal", async () => {
  const f = setup(false, true);
  const prepared = await f.runtime.prepare(f.input);
  expect(prepared.reviewText).toContain("owner:12");
  expect(prepared.reviewText).toContain('["Keep","Launcher"]');
  expect(prepared.reviewText).toContain("developer:12");
  expect(prepared.reviewText).toContain("customfield_12345 / 90");
  expect(prepared.reviewText).not.toContain("BEGIN PUBLIC KEY");
  const saved = JSON.parse(JSON.stringify(prepared.context));
  const permit = vi.fn();
  const accepted = vi.fn();
  await expect(prepared.send(permit, accepted)).rejects.toThrow("polling timed out");
  await expect(prepared.send(permit, accepted)).rejects.toThrow(/replayed/);
  expect(permit).toHaveBeenCalledTimes(2);
  expect(accepted).toHaveBeenCalledOnce();
  expect(f.posted).toHaveBeenCalledOnce();
  expect(f.jira.transition).toHaveBeenCalledWith(
    f.policy.ticketKey,
    "45",
    {},
    expect.objectContaining({
      expected: { fromStatusId: "10", toStatusId: "20" },
      onTransitionAccepted: accepted,
    }),
  );
  expect(f.jira.transition.mock.calls[0][3]).not.toHaveProperty("idempotencyKey");
  expect(f.jira.issueWritePermission).toHaveBeenCalledWith(f.policy.ticketKey, "TRANSITION_ISSUES");
  f.target();
  f.issue.statusName = "READY TO RELEASE";
  expect((await f.runtime.observe(f.input, saved, true)).observation.targetReached).toBe(false);
  f.target();
  f.issue.labels.reverse();
  f.clock.now = Date.parse("2026-11-27T00:00:00Z");
  fs.unlinkSync(f.factFile);
  vi.stubEnv("MX_AGENT_TASK_RELEASE_POLICY", "");
  const unacknowledged = await f.runtime.observe(f.input, saved, false);
  expect(unacknowledged.observation).toMatchObject({
    targetReached: true,
    jiraAcknowledged: false,
  });
  expect(unacknowledged.receipt).toBeUndefined();
  const verified = await f.runtime.observe(f.input, saved, true);
  expect(verified.receipt).toEqual({
    commitSha: f.input.commitSha,
    releaseId: "delivery-12",
    issueId: "501",
    previousStatusId: "10",
    statusId: "20",
    statusName: "Ready to Release",
  });
  expect(f.jira.getIssue).not.toHaveBeenCalled();
  expect(f.posted).toHaveBeenCalledOnce();
  await expect(
    f.runtime.observe({ ...f.input, operationId: "different" }, saved, true),
  ).rejects.toThrow(/ledger context/);
}, 60_000);

it("fails closed when disabled, signed facts mismatch or are invalid, or required Jira fields exist", async () => {
  const f = setup(true);
  const config = process.env.MX_AGENT_TASK_RELEASE_POLICY!;
  vi.stubEnv("MX_AGENT_TASK_RELEASE_POLICY", "");
  await expect(f.runtime.prepare(f.input)).rejects.toThrow(/disabled/);
  vi.stubEnv("MX_AGENT_TASK_RELEASE_POLICY", config);
  f.writeFact({}, true);
  await expect(f.runtime.prepare(f.input)).rejects.toThrow(/proof/);
  f.writeFact({ bodySha256: "d".repeat(64) });
  await expect(f.runtime.prepare(f.input)).rejects.toThrow(/proof/);
  expect(f.jira.getManagedReleaseIssue).not.toHaveBeenCalled();
  f.writeFact();
  f.offered[0].requiredFields.push("resolution");
  await expect(f.runtime.prepare(f.input)).rejects.toThrow(/one-step/);
  f.offered[0].requiredFields.length = 0;
  for (const wrongName of ["Resolved", "VERIFIED_SW"]) {
    f.offered[0].to.name = wrongName;
    await expect(f.runtime.prepare(f.input)).rejects.toThrow(/one-step/);
  }
  f.offered[0].to.name = "Verified_SW";
  f.issue.syncOptionId = null;
  await expect(f.runtime.prepare(f.input)).rejects.toThrow(/Sync to Main/);
  expect(f.jira.transition).not.toHaveBeenCalled();
}, 60_000);

it("rejects a pinned non-defect type even if Jira offers the configured target", async () => {
  const f = setup(true);
  f.issue.issueType = "Task";
  fs.writeFileSync(
    process.env.MX_AGENT_TASK_RELEASE_POLICY!,
    JSON.stringify({ ...f.policy, issueType: "Task" }),
  );
  await expect(f.runtime.prepare(f.input)).rejects.toThrow(/disabled or its private policy/);
  expect(f.jira.getManagedReleaseIssue).not.toHaveBeenCalled();
  expect(f.jira.transition).not.toHaveBeenCalled();
});

it("checks the live baseline again and refuses a changed assignee before the wire guard", async () => {
  const f = setup();
  const prepared = await f.runtime.prepare(f.input);
  f.issue.assigneeAccountId = null;
  await expect(prepared.send(vi.fn(), vi.fn())).rejects.toThrow(/baseline changed/);
  expect(f.posted).not.toHaveBeenCalled();
}, 60_000);

it.each(["expiry", "fact", "permit"] as const)(
  "blocks POST when %s changes at the wire",
  async (cause) => {
    const f = setup();
    const prepared = await f.runtime.prepare(f.input);
    let revoked = false;
    f.atWire(() => {
      if (cause === "expiry") f.clock.now = Date.parse("2026-11-26T00:00:00Z");
      if (cause === "fact") f.writeFact({ releaseId: "another-valid-proof" });
      if (cause === "permit") revoked = true;
    });
    const accepted = vi.fn();
    await expect(
      prepared.send(() => {
        if (revoked) throw new Error("no permit");
      }, accepted),
    ).rejects.toThrow(cause === "permit" ? /no permit/ : /proof/);
    expect(f.posted).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
  },
  60_000,
);

it("requires all live readbacks for the ordinary one-step Verified_SW receipt", async () => {
  const f = setup(true);
  const { context } = await f.runtime.prepare(f.input);
  f.target();
  f.issue.labels.push("Extra");
  f.issue.assigneeAccountId = null;
  f.issue.syncOptionId = "91";
  f.testIssue.statusId = "31";
  vi.mocked(f.input.verifyComment).mockResolvedValueOnce(false);
  const drift = await f.runtime.observe(f.input, context, true);
  expect(drift.observation).toMatchObject({
    statusName: "Verified_SW",
    targetReached: true,
    jiraAcknowledged: true,
    launcherLabel: true,
    labelsPreserved: false,
    syncToMain: false,
    assigneePreserved: false,
    commentVerified: false,
    testIssueVerified: false,
  });
  expect(drift.receipt).toBeUndefined();
  f.issue.labels.pop();
  f.issue.assigneeAccountId = "developer:12";
  f.issue.syncOptionId = "90";
  f.testIssue.statusId = "30";
  expect((await f.runtime.observe(f.input, context, true)).receipt?.testIssue).toBe("LAUNCHER-34");
  f.issue.issueId = "different";
  expect((await f.runtime.observe(f.input, context, true)).receipt).toBeUndefined();
  expect(f.jira.transition).not.toHaveBeenCalled();
}, 60_000);
