import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, TaskDao } from "@jira/core-storage";
import { approvalPayloadHash, GateManager, type ApprovalBinding } from "@jira/task-core";
import { TaskEffects } from "../src/task-effects";
import { projectTaskEffectReceipts } from "../src/legacy-effect-receipts";
const dispose: Array<() => void> = [];
afterEach(() => { for (const fn of dispose.splice(0).reverse()) fn(); });
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "effect-approval-")); dispose.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "tasks.db"); const db = openDatabase(file); dispose.push(() => db.close());
  db.prepare("INSERT INTO ticket(key,title,updated_at) VALUES('MX-1','fixture','now')").run();
  const tasks = new TaskDao(db);
  tasks.upsert({ id: "task-1", ticket_key: "MX-1", phase: "COMMITTED", queue_state: "RUNNING", workspace: null, source_repos: "[]", branch: null, created_at: "now", updated_at: "now" });
  const gate = new GateManager();
  const payload = { patchSha256: "b".repeat(64), files: ["Main.kt"] };
  const approval = gate.request("task-1", "G2", payload); gate.approve(approval.approvalId);
  const binding: ApprovalBinding = { taskId: "task-1", kind: "G2", payloadHash: approvalPayloadHash(payload) };
  const request = { workspace: "/Users/private/worktree", ...payload };
  const effects = (attempt = 0) => new TaskEffects(tasks, "task-1", attempt, { approvalRecord: id => gate.get(id), proposalRef: "execution-proposal-1" });
  return { file, db, tasks, gate, approval, binding, request, effects };
}
describe("business effect approval linkage", () => {
  it("durably records the consumed exact Gate before sending and reads the same public proof after reopen without another write", async () => {
    const f = fixture(); const send = vi.fn(async () => ({ hash: "a".repeat(40) }));
    await f.effects().run({ kind: "commit", request: f.request, checkpoint: { phase: "COMMITTED", nodeIndex: 10 },
      execute: async (_key, recordApproval) => {
        f.gate.consume(f.approval.approvalId, f.binding); recordApproval(f.approval.approvalId, f.binding);
        expect(JSON.parse(f.tasks.effect("task-1", "commit")!.approval_json!)).toMatchObject({ approvalRef: f.approval.approvalId,
          businessRunId: "task-1", attempt: 0, effectRequestHash: approvalPayloadHash(f.request), proposalRef: "execution-proposal-1" });
        return send();
      } });
    const reopened = openDatabase(f.file); dispose.push(() => reopened.close());
    const receipts = projectTaskEffectReceipts({ businessTaskId: "task-1", effects: new TaskDao(reopened).effects("task-1") });
    expect(receipts[0]).toMatchObject({ status: "completed", provenance: { approvalStatus: "verified", timestamps: "recorded" },
      intent: { approvalRef: f.approval.approvalId, businessRunId: "task-1" }, approval: { gate: "G2", payloadHash: f.binding.payloadHash } });
    expect(receipts[0]!.intent.agentRunId).toBeUndefined();
    await f.effects().run({ kind: "commit", request: f.request, checkpoint: { phase: "COMMITTED", nodeIndex: 10 }, execute: send });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(["unconsumed", "wrong-task", "wrong-kind", "wrong-payload"])("rejects %s proof before its sender runs", async mode => {
    const f = fixture(); const send = vi.fn(async () => ({ hash: "a".repeat(40) }));
    if (mode !== "unconsumed") f.gate.consume(f.approval.approvalId, f.binding);
    const binding = { ...f.binding, ...(mode === "wrong-task" ? { taskId: "other-task" } : {}),
      ...(mode === "wrong-kind" ? { kind: "G3" as const } : {}), ...(mode === "wrong-payload" ? { payloadHash: "c".repeat(64) } : {}) };
    await expect(f.effects().run({ kind: "commit", request: f.request, checkpoint: { phase: "COMMITTED", nodeIndex: 10 },
      execute: async (_key, recordApproval) => { recordApproval(f.approval.approvalId, binding); return send(); } })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled(); expect(f.tasks.effect("task-1", "commit")!.status).toBe("pending");
  });
  it("does not attach a consumed approval to a second attempt and leaves a lost response unknown with its original proof", async () => {
    const f = fixture(); f.gate.consume(f.approval.approvalId, f.binding);
    const send = vi.fn(async () => { throw new Error("response lost"); });
    const execute = async (_key: string, recordApproval: (id: string, binding: ApprovalBinding) => void) => {
      recordApproval(f.approval.approvalId, f.binding); return send();
    };
    const input = { kind: "commit", request: f.request, checkpoint: { phase: "COMMITTED", nodeIndex: 10 }, execute };
    await expect(f.effects().run(input)).rejects.toThrow("response lost");
    await expect(f.effects(1).run(input)).rejects.toThrow();
    const receipt = projectTaskEffectReceipts({ businessTaskId: "task-1", effects: f.tasks.effects("task-1") })[0]!;
    expect(receipt).toMatchObject({ status: "outcome_unknown", approval: { approvalRef: f.approval.approvalId } });
    await expect(f.effects().run(input)).rejects.toThrow(/结果未知/); expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([
    ["repair-patch", "G1"], ["commit", "G2"], ["push", "G3"], ["jira-transition", "G4"],
  ] as const)("never sends %s when its consumed %s proof cannot be persisted", async (kind, gateKind) => {
    const f = fixture();
    const approval = f.gate.request("task-1", gateKind, f.request);
    const binding: ApprovalBinding = { taskId: "task-1", kind: gateKind, payloadHash: approvalPayloadHash(f.request),
      ...(gateKind === "G4" ? { ticketKey: "MX-1", transitionId: "21" } : {}) };
    f.gate.approve(approval.approvalId, undefined, { ...binding, payload: f.request });
    const persist = vi.spyOn(f.tasks, "bindEffectApproval").mockImplementation(() => { throw new Error("proof storage failed"); });
    const send = vi.fn(async () => ({ hash: "a".repeat(40) }));
    const execute = vi.fn(async (_key: string, recordApproval: (id: string, binding: ApprovalBinding) => void) => {
      f.gate.consume(approval.approvalId, binding);
      recordApproval(approval.approvalId, binding);
      return send();
    });
    const input = { kind, request: f.request, checkpoint: { phase: "COMMITTED", nodeIndex: 10 }, execute };
    await expect(f.effects().run(input)).rejects.toThrow("proof storage failed");
    expect(send).not.toHaveBeenCalled();
    expect(f.gate.get(approval.approvalId)?.status).toBe("consumed");
    expect(f.tasks.effect("task-1", kind)).toMatchObject({ status: "pending", approval_json: null });
    persist.mockRestore();
    await expect(f.effects().run(input)).rejects.toThrow(/结果未知/);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });
});
