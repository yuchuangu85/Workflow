import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuditWriter, TaskSessionRow } from "@jira/core-storage";
import type {
  TaskDeliveryEffect,
  TaskDeliveryPreview,
  TaskReleaseObservation,
} from "@jira/shared-ipc";
import type {
  createTaskReleaseRuntime,
  TaskReleaseContext,
  TaskReleaseInput,
} from "../src/task-release";
import { createTaskDeliveryAdapters } from "../src/task-delivery-adapters";
import { hashText, type BoundPolicy } from "../src/jira-fix-write-policy";
import { TaskJiraDelivery, type TaskDeliveryApproval } from "../src/task-jira-delivery";
import { TaskJiraRepair, type TaskRepairView } from "../src/task-jira-repair";

const roots: string[] = [];
const services = new Set<{ close(): Promise<void> }>();
const timeout = 360_000;
afterEach(async () => {
  for (const service of services) await service.close();
  services.clear();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
}, 90_000);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();

async function fixture() {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "wf-task-delivery-")));
  roots.push(root);
  const repository = path.join(root, "source");
  const workRoot = path.join(root, "isolated");
  const target = "value.mjs";
  const unrelated = "unrelated.txt";
  const original = "export const value = 1;\n";
  const fixed = "export const value = 2;\n";
  const ticketKey = "TEST-7";
  const taskId = "task-delivery-fixture";
  fs.mkdirSync(repository);
  git(repository, "init", "--quiet", "--template=");
  fs.writeFileSync(path.join(repository, target), original);
  fs.writeFileSync(path.join(repository, unrelated), "base\n");
  git(repository, "add", ".");
  git(
    repository,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "base",
  );
  const baseHead = git(repository, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repository, unrelated), "user staged this\n");
  git(repository, "add", unrelated);
  fs.writeFileSync(path.join(repository, target), "// user working copy\n");
  const sourceIndex = fs.readFileSync(path.join(repository, ".git", "index"));

  const verification = [{ command: process.execPath, args: ["--check", target] }];
  let row: TaskSessionRow = {
    id: taskId,
    ticket_key: ticketKey,
    phase: "DONE",
    queue_state: "RUNNING",
    workspace: null,
    source_repos: "[]",
    branch: null,
    pending_json: null,
    created_at: "2026-11-25",
    updated_at: "2026-11-25",
    output_json: JSON.stringify({
      analysisWorkflow: { version: 1, status: "completed", result: { report: "Fixture evidence" } },
    }),
  };
  const repair = new TaskJiraRepair({
    tasks: {
      get: (id) => (id === taskId ? structuredClone(row) : undefined),
      upsert: (value) => {
        row = structuredClone(value);
      },
    },
    audit: { append: vi.fn<AuditWriter["append"]>() },
    workRoot,
    repositories: () => [{ id: "source", path: repository }],
    commands: () => verification,
    model: () => ({
      profile: { id: "test", revision: 1, configHash: "fixture" },
      displayLabel: "fixture model",
      invoke: async () => ({
        summary: "Correct the stale constant",
        replacements: [
          {
            path: target,
            before: "value = 1",
            after: "value = 2",
          },
        ],
      }),
    }),
    confirm: async () => true,
  });
  services.add(repair);
  const view = () =>
    (JSON.parse(row.output_json!).repairWorkflow ?? undefined) as TaskRepairView | undefined;
  const waitFor = (status: TaskRepairView["status"]) =>
    vi.waitUntil(
      () => {
        const state = view();
        if (state?.status === "failed" || state?.status === "interrupted") {
          throw new Error(state.reason ?? `Phase 3 ${state.status}`);
        }
        return state?.status === status;
      },
      { timeout: 90_000 },
    );
  repair.plan({ taskId, repositoryId: "source", paths: [target], commandId: "phase3-plan" });
  await waitFor("planned");
  const planId = view()!.plan!.id;
  repair.apply({ taskId, planId, commandId: "phase3-apply" });
  await waitFor("verified");
  const source = repair.deliverySource(taskId, planId);
  const workspace = path.join(workRoot, source.workspaceId!);

  const policy: BoundPolicy = {
    p: {
      version: 1,
      ticketKey,
      site: "https://jira.example.invalid",
      exclusiveOwner: true,
      repository,
      stages: ["deliver"],
      allowedFiles: [target],
      writeAccountId: "acct:1",
      author: { name: "Delivery Fixture", email: "delivery@example.invalid" },
      verification,
    },
    dir: root,
    binding: hashText("fixture delivery policy"),
  };
  type Jira = ReturnType<Parameters<typeof createTaskDeliveryAdapters>[0]["jira"]>;
  const remoteComments: { key: string; body: string; id: string }[] = [];
  let readbackVisible = true;
  const getIssue = vi.fn(async (key: string) => ({ key }) as Awaited<ReturnType<Jira["getIssue"]>>);
  const issueWritePermission = vi.fn<Jira["issueWritePermission"]>().mockResolvedValue(true);
  const addComment = vi.fn<Jira["addComment"]>(async (key, body, options) => {
    await options?.beforeWrite?.();
    if (typeof body !== "string") throw new Error("Expected the approved plain-text comment");
    remoteComments.push({ key, body, id: String(56 + remoteComments.length) });
    throw new Error("Lost the POST reply after Jira stored the comment");
  });
  const confirmPostedComment = vi.fn<Jira["confirmPostedComment"]>(
    async (key, body, account, id) =>
      readbackVisible && account === policy.p.writeAccountId
        ? (remoteComments.find((c) => c.key === key && c.body === body && (!id || c.id === id))
            ?.id ?? null)
        : null,
  );
  const makeAdapters = () =>
    createTaskDeliveryAdapters({
      home: root,
      policy: () => policy,
      checkSite: () => {},
      jira: () => ({
        getIssue,
        issueWritePermission,
        addComment,
        confirmPostedComment,
        currentAccountId: async () => policy.p.writeAccountId!,
      }),
    });
  const confirm = vi
    .fn<(approval: TaskDeliveryApproval) => Promise<boolean>>()
    .mockResolvedValue(true);
  const file = path.join(root, "delivery.sqlite");
  const open = (release?: ReturnType<typeof createTaskReleaseRuntime>) => {
    const service = new TaskJiraDelivery({
      file,
      source: (task, plan) => repair.deliverySource(task, plan),
      adapters: makeAdapters(),
      release,
      confirm,
      now: () => 1_000,
    });
    services.add(service);
    return service;
  };
  const records = path.join(root, "task-delivery-records");
  const req = (effect: TaskDeliveryEffect) => ({ taskId, planId, effect });
  const isolated = path.join(workspace, "repo.git");
  const assertSourceUnchanged = () => {
    expect(git(repository, "rev-parse", "HEAD")).toBe(baseHead);
    expect(fs.readFileSync(path.join(repository, ".git", "index"))).toEqual(sourceIndex);
    expect(fs.readFileSync(path.join(repository, target), "utf8")).toBe("// user working copy\n");
  };
  return {
    taskId,
    planId,
    ticketKey,
    baseHead,
    target,
    unrelated,
    fixed,
    workspace,
    isolated,
    records,
    open,
    req,
    confirm,
    issueWritePermission,
    addComment,
    confirmPostedComment,
    remoteComments,
    setReadbackVisible: (visible: boolean) => {
      readbackVisible = visible;
    },
    assertSourceUnchanged,
  };
}

function command({ taskId, planId, effect, intentHash }: TaskDeliveryPreview, commandId: string) {
  return { taskId, planId, effect, intentHash, commandId };
}

async function approve(
  service: TaskJiraDelivery,
  request: ReturnType<Awaited<ReturnType<typeof fixture>>["req"]>,
) {
  const preview = await service.preview(request);
  await expect(service.execute(command(preview, request.effect))).resolves.toEqual({
    approved: true,
  });
}

function releaseProbe({ acknowledge }: { acknowledge: boolean }) {
  let statusReadback = false;
  let posted = false;
  const observation = (acknowledged: boolean): TaskReleaseObservation => ({
    statusId: posted ? "30" : "20",
    statusName: posted ? "READY TO RELEASE" : "Open",
    targetReached: posted,
    jiraAcknowledged: acknowledged,
    launcherLabel: true,
    labelsPreserved: true,
    syncToMain: statusReadback,
    assigneePreserved: true,
    commentVerified: true,
    testIssueVerified: true,
  });
  const context = { version: 1, releaseId: "test-release" } as TaskReleaseContext;
  const send = vi.fn(async (permit: () => void, onAccepted: () => void) => {
    permit();
    posted = true;
    if (acknowledge) onAccepted();
    // Simulates interruption even if Jira already changed its target status.
    throw new Error("release transport interrupted");
  });
  const runtime = {
    prepare: vi.fn(async (input: TaskReleaseInput) => {
      if (!(await input.verifyComment())) throw new Error("Exact phase 4 comment not verified");
      return { context, reviewText: "Pinned fixture one-step release", guard: () => {}, send };
    }),
    observe: vi.fn(
      async (input: TaskReleaseInput, saved: TaskReleaseContext, acknowledged: boolean) => {
        expect(saved).toEqual(context);
        expect(await input.verifyComment()).toBe(true);
        return {
          observation: observation(acknowledged),
          // Even an overoptimistic port must not settle a row without a durable acknowledgement.
          ...(statusReadback
            ? {
                receipt: {
                  commitSha: input.commitSha,
                  releaseId: saved.releaseId,
                  issueId: "70",
                  previousStatusId: "20",
                  statusId: "30",
                  statusName: "READY TO RELEASE",
                },
              }
            : {}),
        };
      },
    ),
  } satisfies ReturnType<typeof createTaskReleaseRuntime>;
  return {
    runtime,
    send,
    completeReadback: () => {
      statusReadback = true;
    },
    driftTarget: () => {
      posted = false;
    },
  };
}

describe("Jira task Phase 4 delivery", () => {
  it(
    "gates Phase 4 and Phase 5 independently and recovers a durable Jira acknowledgement after restart",
    async () => {
      const f = await fixture();
      const release = releaseProbe({ acknowledge: true });
      const service = f.open(release.runtime);
      await expect(service.preview(f.req("transition"))).rejects.toMatchObject({
        code: "E_TASK_STATE",
      });
      const before = await service.preview(f.req("commit"));
      const denied = command(before, "commit-denied");
      f.confirm.mockResolvedValueOnce(false);
      await expect(service.execute(denied)).resolves.toEqual({ approved: false });
      await expect(service.execute(denied)).resolves.toEqual({ approved: false });
      expect(f.confirm).toHaveBeenCalledTimes(1);
      expect(service.view(f.taskId)).toBeUndefined();
      expect(git(f.isolated, "rev-parse", "HEAD")).toBe(f.baseHead);
      expect(fs.existsSync(f.records)).toBe(false);

      await approve(service, f.req("commit"));
      const commit = service.view(f.taskId)?.steps.commit?.receipt;
      expect(commit?.commitSha).toMatch(/^[a-f0-9]{40}$/);
      expect(commit?.commitSha).not.toBe(f.baseHead);
      expect(git(f.isolated, "rev-parse", "HEAD")).toBe(commit?.commitSha);
      expect(git(f.isolated, "rev-parse", "HEAD^")).toBe(f.baseHead);
      expect(git(f.isolated, "show", `HEAD:${f.target}`)).toBe(f.fixed.trimEnd());
      expect(git(f.isolated, "show", `HEAD:${f.unrelated}`)).toBe("base");
      f.assertSourceUnchanged();
      expect(fs.existsSync(f.records)).toBe(false);
      await expect(
        service.preview({ ...f.req("comment"), template: "current-project" }),
      ).rejects.toMatchObject({ code: "E_TASK_STATE" });

      await approve(service, f.req("record"));
      const record = service.view(f.taskId)?.steps.record;
      expect(record).toMatchObject({
        status: "completed",
        receipt: { commitSha: commit?.commitSha },
      });
      const recordId = record?.receipt?.recordId;
      expect(recordId).toBeTruthy();
      const saved = fs.readFileSync(path.join(f.records, `${recordId}.md`), "utf8");
      expect(saved).toContain(commit?.commitSha);
      expect(record?.receipt?.recordSha256).toBe(hashText(saved));
      await expect(service.preview(f.req("comment"))).rejects.toMatchObject({
        code: "E_VALIDATION",
      });
      const preview = await service.preview({ ...f.req("comment"), template: "current-project" });
      expect(f.addComment).not.toHaveBeenCalled();
      await expect(service.execute(command(preview, "comment"))).resolves.toEqual({
        approved: true,
      });
      expect(f.confirm.mock.calls.map(([approval]) => approval.effect)).toEqual([
        "commit",
        "commit",
        "record",
        "comment",
      ]);
      expect(f.addComment).toHaveBeenCalledTimes(1);
      const posted = f.remoteComments[0]!;
      expect(posted.key).toBe(f.ticketKey);
      expect(posted.body).toContain(commit?.commitSha);
      expect(preview.reviewText).toContain(posted.body);
      await expect(service.preview(f.req("transition"))).rejects.toMatchObject({
        code: "E_CONFLICT",
      });
      expect(release.runtime.prepare).not.toHaveBeenCalled();
      await service.reconcile(f.req("comment"));
      const request = f.req("transition");
      const ready = await service.preview(request);
      const deny = command(ready, "release-denied");
      f.confirm.mockResolvedValueOnce(false);
      await expect(service.execute(deny)).resolves.toEqual({ approved: false });
      expect(release.send).not.toHaveBeenCalled();
      await approve(service, request);
      const partial = service.view(f.taskId)?.steps.transition;
      expect(partial).toMatchObject({
        status: "partial",
        observation: { targetReached: true, jiraAcknowledged: true, syncToMain: false },
      });
      expect(partial?.receipt).toBeUndefined();
      await service.close();
      services.delete(service);
      const resumed = f.open(release.runtime);
      expect(resumed.view(f.taskId)?.steps.transition).toEqual(partial);
      release.completeReadback();
      const observed = await resumed.reconcile(request);
      expect(observed.steps.transition).toMatchObject({
        status: "completed",
        receipt: { releaseId: "test-release", commitSha: commit?.commitSha },
      });
      expect(release.send).toHaveBeenCalledTimes(1);
      f.assertSourceUnchanged();
    },
    timeout,
  );

  it(
    "recovers an ambiguous comment, but target status alone cannot settle a lost release POST",
    async () => {
      const f = await fixture();
      const release = releaseProbe({ acknowledge: false });
      const service = f.open();
      await approve(service, f.req("commit"));
      await approve(service, f.req("record"));
      const request = { ...f.req("comment"), template: "current-project" };
      const preview = await service.preview(request);
      const alternate = await service.preview(request);
      const first = command(preview, "first-post");
      f.setReadbackVisible(false);
      await expect(service.execute(first)).resolves.toEqual({ approved: true });
      const unknown = service.view(f.taskId);
      expect(unknown?.steps.comment).toMatchObject({ status: "unknown" });
      expect(unknown?.steps.comment?.receipt).toBeUndefined();
      expect(f.remoteComments).toHaveLength(1);
      expect(f.addComment.mock.calls[0]?.[2]?.idempotencyKey).toBeUndefined();
      expect(f.remoteComments[0]!.body).toContain(unknown!.steps.comment!.operationId);
      await expect(service.execute(command(alternate, "another-post"))).rejects.toMatchObject({
        code: "E_CONFLICT",
      });
      await service.close();
      services.delete(service);

      const restarted = f.open(release.runtime);
      expect(restarted.view(f.taskId)).toEqual(unknown);
      await expect(restarted.execute(first)).resolves.toEqual({ approved: true });
      await expect(restarted.preview(request)).rejects.toMatchObject({ code: "E_CONFLICT" });
      f.issueWritePermission.mockClear();
      f.confirmPostedComment.mockClear();
      await expect(restarted.reconcile(f.req("comment"))).resolves.toEqual(unknown);
      expect(f.confirmPostedComment).toHaveBeenCalledTimes(1);
      f.setReadbackVisible(true);
      const receipt = await restarted.reconcile(f.req("comment"));
      expect(receipt.steps.comment).toMatchObject({
        status: "completed",
        operationId: unknown?.steps.comment?.operationId,
        receipt: {
          commitSha: unknown?.steps.commit?.receipt?.commitSha,
          commentId: "56",
          bodySha256: hashText(f.remoteComments[0]!.body),
        },
      });
      expect(restarted.view(f.taskId)).toEqual(receipt);
      expect(f.confirmPostedComment).toHaveBeenCalledTimes(2);
      expect(f.confirm).toHaveBeenCalledTimes(3);
      expect(f.issueWritePermission).not.toHaveBeenCalled();
      expect(f.addComment).toHaveBeenCalledTimes(1);
      expect(f.remoteComments).toHaveLength(1);
      const request5 = f.req("transition");
      release.completeReadback();
      const preview5 = await restarted.preview(request5);
      const command5 = command(preview5, "release-lost");
      await expect(restarted.execute(command5)).resolves.toEqual({ approved: true });
      expect(restarted.view(f.taskId)?.steps.transition).toMatchObject({
        status: "partial",
        observation: { targetReached: true, jiraAcknowledged: false },
      });
      await restarted.close();
      services.delete(restarted);
      const last = f.open(release.runtime);
      await expect(last.execute(command5)).resolves.toEqual({ approved: true });
      await expect(last.preview(request5)).rejects.toMatchObject({ code: "E_CONFLICT" });
      expect((await last.reconcile(request5)).steps.transition?.receipt).toBeUndefined();
      release.driftTarget();
      expect((await last.reconcile(request5)).steps.transition).toMatchObject({
        status: "partial",
        observation: { targetReached: false, jiraAcknowledged: false },
      });
      expect(release.send).toHaveBeenCalledTimes(1);
    },
    timeout,
  );

  it(
    "does not transfer a preview to another plan or commit after the verified checkout drifts during approval",
    async () => {
      const f = await fixture();
      const service = f.open();
      const preview = await service.preview(f.req("commit"));
      await expect(
        service.execute({ ...command(preview, "wrong-plan"), planId: "different-plan" }),
      ).rejects.toMatchObject({ code: "E_GATE_REQUIRED" });
      expect(f.confirm).not.toHaveBeenCalled();
      f.confirm.mockImplementationOnce(async () => {
        fs.writeFileSync(path.join(f.workspace, "checkout", f.target), "export const value = 3;\n");
        return true;
      });
      await expect(service.execute(command(preview, "stale-patch"))).rejects.toThrow();
      expect(f.confirm).toHaveBeenCalledTimes(1);
      expect(service.view(f.taskId)).toBeUndefined();
      expect(git(f.isolated, "rev-parse", "HEAD")).toBe(f.baseHead);
      f.assertSourceUnchanged();
      expect(f.addComment).not.toHaveBeenCalled();
    },
    timeout,
  );
});
