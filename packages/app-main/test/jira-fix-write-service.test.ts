import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  FixSnapshot,
  FixWriteStage,
  FixWritePlan,
  FixWriteExecuteRequest,
} from "@jira/shared-ipc";
import { JiraFixWriteService } from "../src/jira-fix-write-service";
import type {
  JiraFixWritePort,
  FixWriteEffect,
  FixWriteSend,
  FixWriteOutcome,
  FixWriteProbe,
} from "../src/jira-fix-write-port";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const commit = "a".repeat(40),
  parent = "b".repeat(40),
  tree = "c".repeat(40);
const actor = { id: "local", capabilities: ["read", "approve"], human: false };
const reader = { ...actor, capabilities: ["read"] };
const steps: Record<FixWriteStage, FixWriteEffect[]> = {
  repair: ["repair"],
  deliver: ["commit", "record", "comment"],
  transition: ["transition"],
};
const patch = "diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-A\n+B\n";
function snap(taskId: string): FixSnapshot {
  return {
    schemaVersion: 1,
    taskId,
    agentRunId: "agent-" + taskId,
    ticketKey: taskId === "peer" ? "MX-2" : "MX-1",
    phase: "analyzed",
    revision: 9,
    updatedAt: "2026-11-19T00:00:00Z",
    highWatermark: 9,
    evidence: [{ id: "log-1", sha256: sha("input") }],
  };
}
function good(
  effect: FixWriteEffect,
  operationId: string,
  taskId = "task",
): Record<string, unknown> {
  if (effect === "repair")
    return {
      binding: sha("bind"),
      verified: {
        binding: sha("bind"),
        workspaceId: "private-workspace",
        baseHead: parent,
        tree,
        patchSha256: sha(patch),
        verification: [{ index: 0, commandSha256: sha("cmd"), passed: true }],
      },
    };
  if (effect === "commit") return { commitSha: commit, parent, tree, operationId };
  if (effect === "record") return { commitSha: commit, recordId: taskId, sha256: sha("record") };
  if (effect === "comment") return { commitSha: commit, commentId: "123", bodySha256: sha("body") };
  return { previousStatusId: "12", statusId: "13", commitSha: commit, releaseId: "rel-1" };
}
const execute = (p: FixWritePlan, commandId: string): FixWriteExecuteRequest => ({
  taskId: p.taskId,
  stage: p.stage,
  commandId,
  expectedRevision: p.revision,
  intentHash: p.intentHash!,
});
describe("M3 durable native gates and write journal", () => {
  let root: string, file: string, service: JiraFixWriteService;
  let tag: string, clock: number;
  const send = vi.fn<(v: FixWriteSend) => Promise<FixWriteOutcome>>();
  const probe =
    vi.fn<(v: FixWriteProbe) => Promise<{ proof: Record<string, unknown> } | undefined>>();
  const confirm = vi.fn<(v: FixWritePlan) => Promise<boolean>>();
  function bind(input: FixWriteSend) {
    if (input.step.effect === "record") input.bindPayload(sha("record"));
    if (input.step.effect === "comment") input.bindPayload(sha("body"));
  }
  const port: JiraFixWritePort = {
    prepare: async ({ stage }) => ({
      repoKey: "repo-1",
      siteKey: "site-1",
      steps: steps[stage].map((effect) => ({
        effect,
        digest: sha(tag + effect),
        display: effect + " reviewed arguments",
      })),
      ...(stage === "repair"
        ? { patch: { sha256: sha(patch), files: ["file"], diff: patch } }
        : {}),
      ...(stage === "transition" ? { transitionId: "7" } : {}),
      scope: ["repo-1", "file"],
    }),
    send,
    probe,
  };
  const open = (native = true, f = file) => {
    service = new JiraFixWriteService({
      file: f,
      snapshot: snap,
      port,
      now: () => clock,
      confirm: native ? confirm : undefined,
      ttlMs: 90_000,
    });
  };
  const plan = (stage: FixWriteStage, taskId = "task") => service.plan({ taskId, stage }, actor);
  const run = async (stage: FixWriteStage, key: string, taskId = "task") =>
    service.execute(execute(await plan(stage, taskId), key), actor);
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "fix-write-"));
    file = path.join(root, "ledger.sqlite");
    clock = Date.now();
    tag = "a";
    send.mockReset();
    probe.mockReset();
    confirm.mockReset();
    send.mockImplementation(async (r) => {
      bind(r);
      return { status: "completed", proof: good(r.step.effect, r.operationId, r.snapshot.taskId) };
    });
    probe.mockResolvedValue(undefined);
    confirm.mockResolvedValue(true);
    open();
  });
  afterEach(async () => {
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  it("honors Phase 4's durable barrier even on a different task with a pre-existing preview", async () => {
    const preexisting = await plan("repair", "peer");
    expect(preexisting.canExecute).toBe(true);
    const db = new DatabaseSync(file);
    try {
      db.prepare(
        `INSERT INTO task_delivery_step
        (operation,task,plan,ticket,repo,effect,binding,policy,status,receipt)
        VALUES (?,?,?,?,?,?,?,?,?,NULL)`,
      ).run(
        "phase4-op",
        "task-center",
        "repair-plan",
        "MX-1",
        "repo-1",
        "comment",
        sha("body"),
        sha("policy"),
        "unknown",
      );
      await expect(
        service.execute(execute(preexisting, "cross-gate"), actor),
      ).rejects.toMatchObject({
        code: "E_GATE_REQUIRED",
      });
      expect(send).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      db.prepare("UPDATE task_delivery_step SET status='completed' WHERE operation=?").run(
        "phase4-op",
      );
      expect((await plan("repair", "peer")).canExecute).toBe(true);
      expect((await plan("repair", "task")).canExecute).toBe(false);
    } finally {
      db.close();
    }
  });
  it("G1, G2 and G4 are separate, concrete decisions; only the same task's completed receipts open a later stage", async () => {
    expect((await plan("deliver")).canExecute).toBe(false);
    expect((await plan("transition")).canExecute).toBe(false);
    const p = await plan("repair");
    expect(p.patch?.diff).toBe(patch);
    expect(send).not.toHaveBeenCalled();
    const r = execute(p, "a");
    expect((await service.execute(r, actor)).phase).toBe("verified_local");
    expect((await plan("repair")).canExecute).toBe(false);
    expect((await plan("deliver", "peer")).canExecute).toBe(false);
    expect((await run("deliver", "b")).phase).toBe("completed_local");
    const done = await run("transition", "c");
    expect(done.phase).toBe("transitioned");
    expect(done.receipts.map((v) => v.effect)).toEqual([
      "repair",
      "commit",
      "record",
      "comment",
      "transition",
    ]);
    expect(done.receipts[1].summary).toContain(commit);
    expect(done.receipts[3].summary).toContain("123");
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(send.mock.calls.map(([v]) => v.step.effect)).toEqual([
      "repair",
      "commit",
      "record",
      "comment",
      "transition",
    ]);
    expect((await service.execute(r, actor)).revision).toBe(done.revision);
    expect(JSON.stringify(done)).not.toContain("private-workspace");
    await service.close();
    open();
    expect(await service.execute(r, actor)).toEqual(done);
    await expect(service.execute({ ...r, expectedRevision: 0 }, actor)).rejects.toThrow(/身份冲突/);
    expect(send).toHaveBeenCalledTimes(5);
  });
  it("denies headless, unauthorized, expired and changed inputs (also after native confirmation)", async () => {
    expect((await service.plan({ stage: "repair", taskId: "task" }, reader)).canExecute).toBe(
      false,
    );
    const p = await plan("repair"),
      req = execute(p, "a");
    await expect(service.execute(req, reader)).rejects.toThrow(/权限/);
    await expect(service.execute(req, { ...actor, id: "other" })).rejects.toThrow(/失效/);
    clock += 100000;
    await expect(service.execute(req, actor)).rejects.toThrow(/失效/);
    const fresh = execute(await plan("repair"), "b");
    tag = "changed";
    await expect(service.execute(fresh, actor)).rejects.toThrow(/失效/);
    const approved = execute(await plan("repair"), "c");
    confirm.mockImplementationOnce(async () => {
      tag = "changed-again";
      return true;
    });
    await expect(service.execute(approved, actor)).rejects.toThrow(/失效/);
    confirm.mockResolvedValueOnce(false);
    await expect(run("repair", "d")).rejects.toThrow(/未通过/);
    expect(send).not.toHaveBeenCalled();
    await service.close();
    open(false);
    expect((await plan("repair")).canExecute).toBe(false);
  });
  it("coalesces duplicate commands, excludes peers and never mistakes a live sender for a crashed one", async () => {
    let unlock!: (v: FixWriteOutcome) => void;
    send.mockImplementationOnce(
      () =>
        new Promise((r) => {
          unlock = r;
        }),
    );
    const p = await plan("repair"),
      peer = await plan("repair", "peer"),
      req = execute(p, "a");
    const one = service.execute(req, actor),
      two = service.execute(req, actor);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const live = await service.status({ taskId: "task" }, reader);
    expect(live.phase).toBe("executing");
    expect(probe).not.toHaveBeenCalled();
    await expect(service.execute(execute(peer, "peer"), actor)).rejects.toThrow();
    await expect(service.execute({ ...req, stage: "deliver" }, actor)).rejects.toThrow(/冲突/);
    unlock({ status: "completed", proof: good("repair", live.receipts[0].id) });
    expect(await one).toEqual(await two);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("preserves successful substeps, blocks unknown writes even on another task, and only reconciles exact readback", async () => {
    await run("repair", "a");
    send.mockImplementation(async (r) => {
      const { step, operationId } = r;
      bind(r);
      if (step.effect === "comment") throw new Error("sensitive raw error");
      return { status: "completed", proof: good(step.effect, operationId) };
    });
    const req = execute(await plan("deliver"), "b");
    const mixed = await service.execute(req, actor);
    expect(mixed.phase).toBe("outcome_unknown");
    expect(mixed.receipts.map((r) => r.status)).toEqual([
      "completed",
      "completed",
      "completed",
      "outcome_unknown",
    ]);
    const other = await plan("repair", "peer");
    expect(other.canExecute).toBe(false);
    expect(other.blockers.join()).toContain("未结算");
    expect(JSON.stringify(mixed)).not.toContain("sensitive raw error");
    expect((await service.execute(req, actor)).phase).toBe("outcome_unknown");
    await service.close();
    open();
    probe
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async (c) => ({ proof: good("comment", c.operationId) }));
    const count = send.mock.calls.length;
    expect((await service.status({ taskId: "task" }, reader)).phase).toBe("outcome_unknown");
    await service.status({ taskId: "task" }, reader);
    expect(probe).toHaveBeenCalledTimes(1);
    clock += 5001;
    expect((await service.status({ taskId: "task" }, reader)).phase).toBe("completed_local");
    expect(send).toHaveBeenCalledTimes(count);
    expect((await plan("repair", "peer")).canExecute).toBe(true);
  });
  it("treats a verification failure as failed, not verified; a wrong proof is unknown, not evidence", async () => {
    send.mockResolvedValueOnce({ status: "failed", reason: "sensitive private stdout" });
    const failure = await run("repair", "failed");
    expect(failure.phase).toBe("failed");
    expect(JSON.stringify(failure)).not.toContain("private stdout");
    expect((await plan("repair")).canExecute).toBe(false);
    expect((await plan("deliver")).canExecute).toBe(false);
    send.mockImplementationOnce(async (r) => ({
      status: "completed",
      proof: {
        ...good("repair", r.operationId),
        verified: {
          ...(good("repair", r.operationId).verified as object),
          patchSha256: sha("unreviewed"),
        },
      },
    }));
    expect((await run("repair", "bad-proof", "peer")).phase).toBe("outcome_unknown");
  });
  it("requires a durable immutable concrete payload before accepting or reconciling a record/comment", async () => {
    await run("repair", "r");
    send.mockImplementation(async (r) => {
      if (r.step.effect === "record") {
        r.bindPayload(sha("other"));
        r.bindPayload(sha("other"));
        expect(() => r.bindPayload(sha("record"))).toThrow(/已变化/);
      }
      return { status: "completed", proof: good(r.step.effect, r.operationId) };
    });
    const state = await run("deliver", "d");
    expect(state.phase).toBe("outcome_unknown");
    const unknown = state.receipts.find((r) => r.status === "outcome_unknown")!;
    expect(unknown.effect).toBe("record");
    probe.mockResolvedValue({ proof: good("record", unknown.id) });
    expect((await service.status({ taskId: "task" }, reader)).phase).toBe("outcome_unknown");
    expect(probe.mock.calls[0][0].boundPayloadSha256).toBe(sha("other"));
    expect(send.mock.calls.map(([r]) => r.step.effect)).not.toContain("comment");
  });
  it("stops at the first failed delivery step and never accepts a comment/record bound to another local commit", async () => {
    await run("repair", "r");
    send.mockImplementation(async ({ step, operationId }) => ({
      status: "completed",
      proof:
        step.effect === "record"
          ? { ...good("record", operationId), commitSha: "d".repeat(40) }
          : good(step.effect, operationId),
    }));
    const bad = await run("deliver", "d");
    expect(bad.receipts.map((r) => [r.effect, r.status])).toEqual([
      ["repair", "completed"],
      ["commit", "completed"],
      ["record", "outcome_unknown"],
      ["comment", "failed"],
    ]);
    expect(send.mock.calls.map(([r]) => r.step.effect)).toEqual(["repair", "commit", "record"]);
    expect((await plan("transition")).canExecute).toBe(false);
  });
  it("will not show an incomplete, altered or unsafe exact diff even if the adapter advertises it", async () => {
    const orig = port.prepare.bind(port);
    const prepare = vi.spyOn(port, "prepare");
    try {
      prepare.mockImplementationOnce(async (c) => ({
        ...(await orig(c)),
        patch: { sha256: sha("different"), files: ["file"], diff: patch },
      }));
      const bad = await plan("repair");
      expect(bad.canExecute).toBe(false);
      expect(bad.patch).toBeUndefined();
      const sensitive = patch + "+Bearer abcdefghijk123456\n";
      prepare.mockImplementationOnce(async (c) => ({
        ...(await orig(c)),
        patch: { sha256: sha(sensitive), files: ["file"], diff: sensitive },
      }));
      const unsafe = await plan("repair");
      expect(unsafe.canExecute).toBe(false);
      expect(JSON.stringify(unsafe)).not.toContain("abcdefghijk");
    } finally {
      prepare.mockRestore();
    }
  });
  it("reports a failed G4 transition without erasing successful local delivery receipts", async () => {
    await run("repair", "r");
    const delivered = await run("deliver", "d");
    expect(delivered.phase).toBe("completed_local");
    send.mockResolvedValueOnce({
      status: "failed",
      reason: "verified refusal; transition did not occur",
    });
    const req = execute(await plan("transition"), "t");
    const failed = await service.execute(req, actor);
    expect(failed.phase).toBe("failed");
    expect(failed.receipts.slice(0, -1)).toEqual(delivered.receipts);
    expect(failed.receipts.at(-1)).toMatchObject({ effect: "transition", status: "failed" });
    await service.close();
    open();
    expect(await service.status({ taskId: "task" }, reader)).toEqual(failed);
    expect(await service.execute(req, actor)).toEqual(failed);
    expect(send).toHaveBeenCalledTimes(5);
  });

  // For each real sender, capture the same durable SQLite cut both before transport and
  // after the fake destination has accepted the effect but before the caller got its receipt.
  // Neither cut can prove success locally; the owner must treat both as unknown until read-back.
  const order = [...steps.repair, ...steps.deliver, ...steps.transition];
  it.each(order.flatMap((effect) => ["before", "after"].map((cut) => ({ effect, cut }))))(
    "restarts safely at $effect: $cut external send, before durable settlement",
    async ({ effect, cut }) => {
      const stage =
        effect === "repair" ? "repair" : effect === "transition" ? "transition" : "deliver";
      if (stage !== "repair") await run("repair", "r");
      if (stage === "transition") await run("deliver", "d");
      let release: (() => void) | undefined;
      const external = new Map<string, Record<string, unknown>>();
      send.mockImplementation(async (r) => {
        bind(r);
        const proof = good(r.step.effect, r.operationId);
        if (r.step.effect !== effect) return { status: "completed", proof };
        if (cut === "after") external.set(r.operationId, proof);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { status: "outcome_unknown" };
      });
      const peerReq = execute(await plan("repair", "peer"), "peer-write");
      const req = execute(await plan(stage), "crash-edge");
      const live = service.execute(req, actor);
      await vi.waitFor(() => expect(release).toBeTypeOf("function"));
      const before = await service.status({ taskId: "task" }, reader);
      expect(before.phase).toBe("executing");
      const target = before.receipts.find((r) => r.effect === effect)!;
      expect(target.status).toBe("executing");
      expect(external.has(target.id)).toBe(cut === "after");
      const copy = path.join(root, "crash.sqlite");
      const db = new DatabaseSync(file);
      try {
        db.prepare("VACUUM INTO ?").run(copy);
      } finally {
        db.close();
        release!();
      }
      await live;
      await service.close();
      open(true, copy);
      const after = await service.status({ taskId: "task" }, reader);
      expect(after.phase).toBe("outcome_unknown");
      const prefix = order.slice(0, order.indexOf(effect));
      expect(after.receipts.filter((r) => r.status === "completed").map((r) => r.effect)).toEqual(
        prefix,
      );
      expect(after.receipts.filter((r) => r.status === "completed")).toEqual(
        before.receipts.filter((r) => r.status === "completed"),
      );
      expect(after.receipts.find((r) => r.id === target.id)?.status).toBe("outcome_unknown");
      const suffix = steps[stage].slice(steps[stage].indexOf(effect) + 1);
      expect(after.receipts.filter((r) => r.status === "failed").map((r) => r.effect)).toEqual(
        suffix,
      );
      for (const r of after.receipts.filter((r) => r.status === "failed"))
        expect(r.summary).toContain("未发送");
      expect((await plan("repair", "peer")).canExecute).toBe(false);
      await expect(service.execute(peerReq, actor)).rejects.toThrow();
      expect(await service.execute(req, actor)).toEqual(after);
      const calls = [...prefix, effect];
      expect(send.mock.calls.map(([r]) => r.step.effect)).toEqual(calls);

      // Lost ACK can converge through an exact read only. Before-send absence remains unknown.
      probe.mockImplementation(async ({ operationId }) => {
        const proof = external.get(operationId);
        return proof ? { proof } : undefined;
      });
      clock += 5001;
      const observed = await service.status({ taskId: "task" }, reader);
      expect(observed.receipts.find((r) => r.id === target.id)?.status).toBe(
        cut === "after" ? "completed" : "outcome_unknown",
      );
      expect(await service.execute(req, actor)).toEqual(observed);
      expect(send.mock.calls.map(([r]) => r.step.effect)).toEqual(calls);
    },
  );
  it("does not infer successful writes from missing proof or replay a crash after granting a send permit", async () => {
    let release!: (v: FixWriteOutcome) => void;
    send.mockImplementationOnce(
      () =>
        new Promise((r) => {
          release = r;
        }),
    );
    const req = execute(await plan("repair"), "once");
    const live = service.execute(req, actor);
    await vi.waitFor(() => expect(send).toHaveBeenCalled());
    const copy = path.join(root, "crash.sqlite"),
      db = new DatabaseSync(file);
    try {
      db.prepare("VACUUM INTO ?").run(copy);
    } finally {
      db.close();
    }
    release({ status: "completed", proof: { unexpected: "value" } });
    expect((await live).phase).toBe("outcome_unknown");
    await service.close();
    open(true, copy);
    expect((await service.status({ taskId: "task" }, reader)).phase).toBe("outcome_unknown");
    expect((await service.execute(req, actor)).phase).toBe("outcome_unknown");
    expect(send).toHaveBeenCalledTimes(1);
  });
});
