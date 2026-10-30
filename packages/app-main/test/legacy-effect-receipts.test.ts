import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase, TaskDao, type TaskEffectRow } from "@jira/core-storage";
import { approvalPayloadHash } from "@jira/task-core";
import type { WorkflowEffectApproval } from "@jira/shared-ipc";
import { projectTaskEffectReceipts } from "../src/legacy-effect-receipts";
import { TaskEffects } from "../src/task-effects";

const now = "2026-10-30T00:00:00.000Z";
const gitHash = "a".repeat(40);
const patchHash = "b".repeat(64);
const productionResults: Record<string, Record<string, unknown>> = {
  "repair-patch": {
    workspace: { repositoryId: "repo-1", sourcePath: "/Users/private/source", workspace: "/private/worktree",
      branch: "fix/MX-1", baseHead: gitHash, remote: "origin" },
    diff: { patch: "exact patch", stat: "1 file changed", files: ["src/main.ts"], nameStatus: "M\tsrc/main.ts", sha256: patchHash },
  },
  commit: { hash: gitHash, shortHash: gitHash.slice(0, 8), subject: "fix(MX-1): repair", message: "fix(MX-1): repair", branch: "fix/MX-1" },
  push: { remote: "origin", branch: "fix/MX-1", commitHash: gitHash, pushedAt: now },
  "jira-transition": { key: "MX-1", transitionId: "31", previousStatus: "In Progress", status: "Done", applied: true },
};
const publicResults: Record<string, Record<string, unknown>> = {
  "repair-patch": { patchSha256: patchHash },
  commit: { hash: gitHash, shortHash: gitHash.slice(0, 8) },
  push: { commitHash: gitHash, pushedAt: now },
  "jira-transition": { previousStatus: "In Progress", status: "Done", applied: true },
};
const cleanup: Array<() => void> = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
function effect(kind = "commit", overrides: Partial<TaskEffectRow> = {}): TaskEffectRow {
  return { task_id: "task-1", attempt: 2, kind, operation_key: `task-1:2:${kind}`,
    request_json: JSON.stringify({ workspace: "/Users/private/workspace", patch: "exact patch" }),
    checkpoint_json: JSON.stringify({ phase: "COMMITTED", nodeIndex: 10 }),
    status: "completed", result_json: JSON.stringify({ ...productionResults[kind], stdout: "password=topsecret", privatePath: "/private/worktree" }), ...overrides };
}
function approval(source: TaskEffectRow, overrides: Record<string, unknown> = {}): WorkflowEffectApproval {
  const gates: Record<string, string> = { "repair-patch": "G1", commit: "G2", push: "G3", "jira-transition": "G4" };
  return { schemaVersion: 1, approvalRef: `ap_${gates[source.kind]}_fixture`, businessRunId: source.task_id,
    gate: gates[source.kind], attempt: source.attempt, payloadHash: "c".repeat(64),
    effectRequestHash: approvalPayloadHash(JSON.parse(source.request_json)), consumedAt: now,
    ...overrides } as WorkflowEffectApproval;
}
const project = (effects: TaskEffectRow[]) => projectTaskEffectReceipts({ agentRunId: "agent-1", businessTaskId: "task-1", effects, now });

describe("workflow TaskEffects to public receipt read-only projection", () => {
  it.each([["repair-patch", "repair-patch"], ["commit", "git.commit"], ["push", "git.push"], ["jira-transition", "jira.transition"]])("projects the authoritative %s ledger as %s without fabricating approval or execution time", (kind, capability) => {
      const source = effect(kind);
      const receipt = project([source])[0]!;
      expect(receipt).toMatchObject({ schemaVersion: 1, owner: "workflow", businessRunId: "task-1", status: "completed",
        createdAt: now, updatedAt: now, provenance: { source: "workflow-task-effects", attempt: 2, kind,
          approvalAuthority: "workflow-gate", timestamps: "projection", operationKeyHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
        intent: { agentRunId: "agent-1", effect: "write", capability, scope: { businessTaskId: "task-1", effectAttempt: 2,
          operationKeyHash: expect.stringMatching(/^[a-f0-9]{64}$/) }, requestHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
      });
      expect(receipt.intent).not.toHaveProperty("approvalRef");
      expect(receipt.result).toEqual(publicResults[kind]);
      expect(JSON.stringify(receipt)).not.toMatch(/topsecret|Users|private|exact patch|password|stdout/);
      expect(source).toEqual(effect(kind));
    });

  it.each<[string, unknown]>([
    ["repair-patch", { hash: gitHash }],
    ["repair-patch", { shortHash: "a".repeat(8) }],
    ["repair-patch", { sha256: patchHash }],
    ["repair-patch", { diff: { sha256: "b".repeat(40) } }],
    ["repair-patch", { diff: { sha256: "z".repeat(64) } }],
    ["commit", { status: "failed" }],
    ["commit", { previousStatus: "Open" }],
    ["commit", { shortHash: "a".repeat(8) }],
    ["commit", { commitHash: gitHash }],
    ...[8, 39, 41, 63, 65].map((length): [string, unknown] => ["commit", { hash: "a".repeat(length) }]),
    ["commit", { hash: "z".repeat(40) }],
    ["push", { pushedAt: now }],
    ["push", { commitHash: gitHash }],
    ["push", { hash: gitHash, pushedAt: now }],
    ["push", { commitHash: "a".repeat(8), pushedAt: now }],
    ["push", { commitHash: gitHash, pushedAt: "not-a-date" }],
    ["push", { commitHash: gitHash, pushedAt: "1" }],
    ["push", { commitHash: gitHash, pushedAt: "2026-02-30T00:00:00.000Z" }],
    ["jira-transition", { status: "Done" }],
    ["jira-transition", { previousStatus: "Open" }],
    ["jira-transition", { status: "Done", previousStatus: "Open" }],
    ["jira-transition", { status: "Done", previousStatus: "Open", applied: "true" }],
    ["jira-transition", { status: "Done", applied: true }],
    ["jira-transition", { status: "Done", previousStatus: "/Users/private", applied: true }],
    ["jira-transition", { status: false, previousStatus: "Open", applied: true }],
  ])("keeps %s with absent or wrong-kind completion evidence unknown: %j", (kind, result) => {
    const receipt = project([effect(kind, { result_json: JSON.stringify(result) })])[0]!;
    expect(receipt.status).toBe("outcome_unknown");
    expect(receipt.error?.code).toBe("E_WORKFLOW_EFFECT_RECEIPT_INVALID");
    expect(receipt).not.toHaveProperty("result");
  });

  it.each([40, 64])("accepts a full %i-character Git object identity for commit and push", length => {
    const hash = "a".repeat(length);
    expect(project([effect("commit", { result_json: JSON.stringify({ hash }) })])[0])
      .toMatchObject({ status: "completed", result: { hash } });
    expect(project([effect("push", { result_json: JSON.stringify({ commitHash: hash, pushedAt: "2026-10-30T00:00:00Z" }) })])[0])
      .toMatchObject({ status: "completed", result: { commitHash: hash, pushedAt: now } });
  });

  it.each([null, "Open"])("preserves a definite Jira response without claiming the transition applied (previousStatus %j)", previousStatus => {
    const receipt = project([effect("jira-transition", { result_json: JSON.stringify({
      key: "MX-1", transitionId: "31", previousStatus, status: "Open", applied: false,
    }) })])[0]!;
    // A completed call is not successful business delivery: the explicit negative outcome remains visible.
    expect(receipt).toMatchObject({ status: "completed", result: { previousStatus, status: "Open", applied: false } });
    expect(receipt).not.toHaveProperty("error");
  });

  it.each([undefined, null])("projects historical business effects without inventing an Agent run or approval proof (%j)", approval_json => {
    const source = effect("commit", { approval_json });
    const receipt = projectTaskEffectReceipts({ businessTaskId: "task-1", effects: [source] })[0]!;
    expect(receipt).toMatchObject({ owner: "workflow", businessRunId: "task-1", status: "completed",
      provenance: { approvalStatus: "legacy_unavailable", timestamps: "projection" },
      intent: { businessRunId: "task-1" } });
    expect(receipt.intent).not.toHaveProperty("agentRunId");
    expect(receipt.intent).not.toHaveProperty("approvalRef");
    expect(receipt).not.toHaveProperty("approval");
    const agentReceipt = project([source])[0]!;
    expect(agentReceipt.id).toBe(receipt.id);
    expect(agentReceipt.intent.requestHash).toBe(receipt.intent.requestHash);
    expect(projectTaskEffectReceipts({ businessTaskId: "task-1", agentRunId: "../fake", effects: [source] })).toEqual([]);
  });

  it.each(["repair-patch", "commit", "push", "jira-transition"])("projects an immutable consumed %s approval association and actual recorded times", kind => {
    const source = effect(kind, { created_at: "2026-10-29T23:59:59.000Z", updated_at: "2026-10-30T00:00:01.000Z" });
    const proof = approval(source, { authorizationId: "automation_fixture", proposalRef: "agent-run-proposal" });
    source.approval_json = JSON.stringify(proof);
    const receipt = project([source])[0]!;
    expect(receipt).toMatchObject({ status: "completed", createdAt: source.created_at, updatedAt: source.updated_at,
      provenance: { approvalStatus: "verified", timestamps: "recorded" }, approval: proof,
      intent: { businessRunId: "task-1", agentRunId: "agent-1", approvalRef: proof.approvalRef } });
    expect(JSON.stringify(receipt)).not.toMatch(/Users|private|exact patch|password|stdout/);
    expect(source.approval_json).toBe(JSON.stringify(proof));
  });

  it.each([
    { created_at: null, updated_at: null },
    { created_at: "invalid", updated_at: now },
    { created_at: now, updated_at: "invalid" },
    { created_at: "2026-10-30T00:00:01.000Z", updated_at: now },
  ])("does not verify an approval without a valid ledger time interval: %j", dates => {
    const source = effect("commit", dates);
    source.approval_json = JSON.stringify(approval(source));
    const receipt = project([source])[0]!;
    expect(receipt.provenance).toMatchObject({ approvalStatus: "invalid", timestamps: "projection" });
    expect(receipt).not.toHaveProperty("approval");
    expect(receipt.intent).not.toHaveProperty("approvalRef");
  });

  it.each<Record<string, unknown>>([
    { schemaVersion: 2 }, { businessRunId: "task-2" }, { attempt: 1 }, { attempt: undefined }, { attempt: 2.5 },
    { gate: "G1" }, { effectRequestHash: "d".repeat(64) }, { payloadHash: "invalid" },
    { approvalRef: "/Users/private/approval" }, { approvalRef: "approve\npassword=secret" },
    { authorizationId: "../approval" }, { proposalRef: "file:///private/proposal" },
    { consumedAt: "invalid" }, { consumedAt: "2026-02-30T00:00:00.000Z" },
    { consumedAt: "2026-10-29T23:59:58.000Z" }, { consumedAt: "2026-10-30T00:00:02.000Z" },
    { hidden: "password=secret" },
  ])("does not expose references from malformed or wrong-bound approval evidence: %j", invalid => {
    const source = effect("commit", { created_at: "2026-10-29T23:59:59.000Z", updated_at: "2026-10-30T00:00:01.000Z" });
    source.approval_json = JSON.stringify(approval(source, invalid));
    const receipt = project([source])[0]!;
    expect(receipt.status).toBe("completed");
    expect(receipt.provenance?.approvalStatus).toBe("invalid");
    expect(receipt).not.toHaveProperty("approval");
    expect(receipt.intent).not.toHaveProperty("approvalRef");
    expect(JSON.stringify(receipt)).not.toMatch(/approve|secret|file:\/\/\//);
  });

  it("binds approval to the exact request including key ordering semantics, without changing the public hash dialect", () => {
    const source = effect("commit", { request_json: '{"z":1,"Ä":2,"a":3}', created_at: now, updated_at: now });
    const proof = approval(source);
    source.approval_json = JSON.stringify(proof);
    expect(project([source])[0]!.provenance?.approvalStatus).toBe("verified");
    const reordered = { ...source, request_json: '{"a":3,"Ä":2,"z":1}' };
    expect(project([reordered])[0]!.approval).toEqual(proof);
    expect(project([reordered])[0]!.intent.requestHash).toBe(project([source])[0]!.intent.requestHash);
    const changed = project([{ ...source, request_json: '{"a":4,"Ä":2,"z":1}' }])[0]!;
    expect(changed.provenance?.approvalStatus).toBe("invalid");
    expect(changed).not.toHaveProperty("approval");
    const invalid = project([{ ...source, request_json: "{broken" }])[0]!;
    expect(invalid).toMatchObject({ status: "outcome_unknown", provenance: { approvalStatus: "invalid" } });
    expect(invalid.intent).not.toHaveProperty("approvalRef");
  });

  it("keeps a consumed approval association separate from an unknown send outcome", () => {
    const source = effect("push", { status: "pending", result_json: null, created_at: now, updated_at: now });
    source.approval_json = JSON.stringify(approval(source));
    expect(project([source])[0]).toMatchObject({ status: "outcome_unknown",
      provenance: { approvalStatus: "verified" }, approval: { gate: "G3" } });
  });

  it.each(["", "{broken", "null", "true", JSON.stringify({ ...approval(effect()), payload: "x".repeat(20_000) })])(
    "bounds and rejects present invalid approval data without changing a definite effect result", approval_json => {
      const receipt = project([effect("commit", { approval_json, created_at: now, updated_at: now })])[0]!;
      expect(receipt).toMatchObject({ status: "completed", provenance: { approvalStatus: "invalid" } });
      expect(receipt).not.toHaveProperty("approval");
      expect(receipt.intent).not.toHaveProperty("approvalRef");
      expect(JSON.stringify(receipt).length).toBeLessThan(3000);
    });

  it.each([
    { created_at: null, updated_at: null },
    { created_at: now, updated_at: null },
    { created_at: "1", updated_at: now },
    { created_at: "2026-02-30T00:00:00.000Z", updated_at: now },
    { created_at: "2026-10-30T00:00:01.000Z", updated_at: now },
  ])("uses explicit projection dates rather than fabricating absent/invalid ledger timestamps: %j", times => {
    const receipt = project([effect("commit", times)])[0]!;
    expect(receipt).toMatchObject({ createdAt: now, updatedAt: now, provenance: { timestamps: "projection" } });
  });

  it("keeps pending send permits as unknown even when a result or success-looking stdout exists", () => {
    const receipt = project([effect("push", { status: "pending", result_json: JSON.stringify({
      ...productionResults.push, ok: true, stdout: "push completed",
    }) })])[0]!;
    expect(receipt.status).toBe("outcome_unknown");
    expect(receipt.error?.code).toBe("E_WORKFLOW_EFFECT_OUTCOME_UNKNOWN");
    expect(receipt).not.toHaveProperty("result");
    expect(JSON.stringify(receipt)).not.toContain("push completed");
  });

  it("hashes exact canonical requests, not the redacted projection or key ordering", () => {
    const a = project([effect("commit", { request_json: '{"a":1,"b":{"c":2}}' })])[0]!;
    const b = project([effect("commit", { request_json: '{"b":{"c":2},"a":1}' })])[0]!;
    const changed = project([effect("commit", { request_json: '{"a":1,"b":{"c":3}}' })])[0]!;
    expect(a.intent.requestHash).toBe(b.intent.requestHash);
    expect(a.id).toBe(b.id);
    expect(changed.intent.requestHash).not.toBe(a.intent.requestHash);
    expect(changed.id).toBe(a.id);
  });

  it("rejects cross-task rows and unsupported effect kinds without creating execution authority", () => {
    expect(project([effect("commit", { task_id: "other-task" }), effect("model-guessed-write")])).toEqual([]);
    const before = [effect()]; const original = structuredClone(before);
    expect(project(before)).toEqual(project(before));
    expect(before).toEqual(original);
  });

  it("does not infer completion from malformed/absent results or request data", () => {
    for (const result_json of [null, "{broken", "null", "true", '"completed"', '{"stdout":"success"}']) {
      const receipt = project([effect("commit", { result_json })])[0]!;
      expect(receipt.status).toBe("outcome_unknown");
      expect(receipt.error?.code).toBe("E_WORKFLOW_EFFECT_RECEIPT_INVALID");
    }
    const invalid = project([effect("commit", { request_json: "not JSON" })])[0]!;
    expect(invalid.status).toBe("outcome_unknown");
    expect(invalid.intent.requestHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it("keeps valid completion evidence bounded and discards oversized raw outputs", () => {
    const receipt = project([effect("commit", { result_json: JSON.stringify({ hash: "a".repeat(40), stdout: "x".repeat(300_000) }) })])[0]!;
    expect(receipt.status).toBe("outcome_unknown");
    expect(JSON.stringify(receipt).length).toBeLessThan(3000);
    expect(project(Array.from({ length: 300 }, (_, index) => effect("commit", { attempt: index, operation_key: `task-1:${index}:commit` })))).toHaveLength(100);
    const nested = `${"[".repeat(100)}0${"]".repeat(100)}`;
    expect(project([effect("commit", { request_json: nested })])[0]!.status).toBe("outcome_unknown");
    expect(project([effect("commit", { request_json: "1e999" })])[0]!.status).toBe("outcome_unknown");
  });

  it("uses opaque operation identities and epoch projection time when no observation time is supplied", () => {
    const receipt = projectTaskEffectReceipts({ agentRunId: "agent-1", businessTaskId: "task-1", effects: [effect()] })[0]!;
    expect(receipt.createdAt).toBe("1970-01-01T00:00:00.000Z");
    expect(receipt.intent.commandId).not.toContain("task-1:2:commit");
    expect(receipt.intent.toolInvocationId).not.toContain("task-1:2:commit");
  });

  it("projects the actual durable TaskEffects permit without executing, and reflects only authoritative reconciliation", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-effect-projection-"));
    cleanup.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const db = openDatabase(path.join(home, "tasks.sqlite")); cleanup.push(() => db.close());
    db.prepare("INSERT INTO ticket (key,title,updated_at) VALUES (?,?,?)").run("MX-1", "fixture", now);
    const tasks = new TaskDao(db);
    tasks.upsert({ id: "task-1", ticket_key: "MX-1", phase: "COMMITTED", queue_state: "RUNNING", workspace: null,
      source_repos: "[]", branch: null, created_at: now, updated_at: now });
    const effects = new TaskEffects(tasks, "task-1", 2);
    const execute = vi.fn(async () => { throw new Error("external response lost"); });
    const input = { kind: "commit", request: { patch: "exact" }, checkpoint: { phase: "COMMITTED", nodeIndex: 10 }, execute };
    await expect(effects.run(input)).rejects.toThrow("response lost");
    const pending = project(tasks.effects("task-1", 2));
    expect(pending[0]!.status).toBe("outcome_unknown");
    expect(project(tasks.effects("task-1", 2))).toEqual(pending);
    await expect(effects.run(input)).rejects.toThrow(/结果未知/);
    await effects.run({ ...input, reconcile: async () => ({ hash: "a".repeat(40) }) });
    const completed = project(tasks.effects("task-1", 2));
    expect(completed[0]!.id).toBe(pending[0]!.id);
    expect(completed[0]!.status).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(tasks.effect("task-1", "commit", 2)!.status).toBe("completed");
  });
});
