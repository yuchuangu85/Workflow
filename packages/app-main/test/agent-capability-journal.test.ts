import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentCapabilityJournal, type AgentCapabilityHandler, type AgentCapabilityContext } from "../src/agent-capability-journal";
import type { AgentCapabilityCommand } from "@jira/shared-ipc";

const homes: string[] = [];
const journals: AgentCapabilityJournal[] = [];
const command = (commandId = "command-1"): AgentCapabilityCommand => ({
  schemaVersion: 1, commandId, toolInvocationId: "tool-1", capability: "jira.comment",
  scope: { ticket: "MX-1", project: "MX" }, input: { text: "exact approved comment" },
});
const context = (overrides: Partial<AgentCapabilityContext> = {}): AgentCapabilityContext => ({
  agentRunId: "agent-run-1", signal: new AbortController().signal,
  authorize: () => ({ allowed: true }), ...overrides,
});
function fixture(execute: AgentCapabilityHandler["execute"] = async () => ({ applied: true }),
  overrides: Partial<AgentCapabilityHandler> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-capability-"));
  homes.push(home);
  const file = path.join(home, "journal.sqlite");
  const handler: AgentCapabilityHandler = { capability: "jira.comment", effect: "write",
    inputSchema: { type: "object", required: ["text"], properties: { text: { type: "string" } }, additionalProperties: false },
    execute, ...overrides };
  const open = () => {
    const journal = new AgentCapabilityJournal({ file, handlers: [handler] });
    journals.push(journal); return journal;
  };
  return { journal: open(), open, file };
}
afterEach(() => {
  for (const journal of journals.splice(0)) journal.close();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe("host-owned capability execution journal", () => {
  it("binds exact run/tool/request/scope identities and deduplicates before invoking a write", async () => {
    const execute = vi.fn(async () => ({ applied: true }));
    const { journal, open } = fixture(execute);
    const receipt = await journal.execute(command(), context());
    expect(receipt).toMatchObject({ status: "completed", intent: {
      agentRunId: "agent-run-1", commandId: "command-1", toolInvocationId: "tool-1",
      capability: "jira.comment", effect: "write", scope: { ticket: "MX-1", project: "MX" },
      requestHash: expect.stringMatching(/^[a-f0-9]{64}$/), scopeHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    } });
    expect(await journal.execute(command(), context())).toEqual(receipt);
    await expect(journal.execute({ ...command(), scope: { ticket: "MX-2" } }, context())).rejects.toMatchObject({ code: "E_CONFLICT" });
    journal.close();
    const restored = open();
    expect(await restored.execute(command(), context())).toEqual(receipt);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(() => restored.get(receipt.id, "other-run")).toThrow();
    expect(restored.list("other-run")).toEqual([]);
  });

  it("rejects model self-grants and unsupported capabilities, and preserves a denied receipt", async () => {
    const execute = vi.fn(async () => ({}));
    const { journal } = fixture(execute);
    await expect(journal.execute({ ...command(), grants: ["jira.write"] } as never, context())).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(journal.execute({ ...command(), capability: "host.shell" }, context())).rejects.toMatchObject({ code: "E_PERMISSION" });
    const receipt = await journal.execute(command(), context({ authorize: () => ({ allowed: false }) }));
    expect(receipt.status).toBe("rejected");
    expect(await journal.execute(command(), context())).toEqual(receipt);
    expect(execute).not.toHaveBeenCalled();
  });

  it("requires schema-bound inputs and handler-owned write/permission declarations", async () => {
    const execute = vi.fn(async () => ({}));
    const { journal } = fixture(execute);
    await expect(journal.execute({ ...command(), input: { shell: "unsafe" } }, context())).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(journal.execute({ ...command(), effect: "read" } as never, context())).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(journal.execute({ ...command(), approvalRef: "self-approved" } as never, context())).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("links permission to the exact intent and rechecks host authority before executing", async () => {
    let allowed = true;
    const execute = vi.fn(async () => ({}));
    const { journal } = fixture(execute, { requiresPermission: true });
    const authorize = vi.fn(() => ({ allowed }));
    const requestPermission = vi.fn(async (intent) => {
      expect(intent.scope).toEqual(command().scope);
      expect(intent.requestHash).toMatch(/^[a-f0-9]{64}$/);
      allowed = false;
      return { approved: true, approvalRef: "human-approval-1" };
    });
    const denied = await journal.execute(command(), context({ authorize, requestPermission }));
    expect(denied.status).toBe("rejected");
    expect(denied.intent.approvalRef).toBe("human-approval-1");
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    expect(requestPermission).toHaveBeenCalledTimes(1);
  });

  it("cannot replace root authorization with a permission callback and denies missing/declined approval", async () => {
    const execute = vi.fn(async () => ({}));
    const { journal } = fixture(execute, { requiresPermission: true });
    const requestPermission = vi.fn(async () => ({ approved: true, approvalRef: "approval" }));
    expect((await journal.execute(command("no-root"), context({ authorize: () => ({ allowed: false }), requestPermission }))).status).toBe("rejected");
    expect(requestPermission).not.toHaveBeenCalled();
    expect((await journal.execute(command("no-callback"), context())).status).toBe("rejected");
    expect((await journal.execute(command("declined"), context({ requestPermission: async () => ({ approved: false, approvalRef: "decline" }) }))).status).toBe("rejected");
    expect(execute).not.toHaveBeenCalled();
  });

  it("requires a host gate approval reference to remain current at execution time", async () => {
    const execute = vi.fn(async () => ({}));
    const { journal } = fixture(execute, { requiresPermission: true });
    let calls = 0;
    const receipt = await journal.execute(command(), context({ authorize: () => (++calls === 1
      ? { allowed: true, approvalRef: "gate-proof-1" } : { allowed: true }) }));
    expect(receipt.status).toBe("rejected");
    expect(execute).not.toHaveBeenCalled();
  });

  it("records a successful exact approval reference without exposing raw credentials or host paths", async () => {
    const { journal } = fixture(async () => ({ password: "secret", reasoning: "private-chain", file: "/private/var/folders/private" }), { requiresPermission: true });
    const receipt = await journal.execute(command(), context({ requestPermission: async () => ({ approved: true, approvalRef: "exact-human-decision" }) }));
    expect(receipt).toMatchObject({ status: "completed", intent: { approvalRef: "exact-human-decision" } });
    const output = JSON.stringify(receipt);
    expect(output).not.toContain("secret"); expect(output).not.toContain("private-chain");
    expect(output).not.toContain("/private/var");
  });

  it("does not execute twice for concurrent duplicate commands and records before the port runs", async () => {
    let release!: () => void;
    const execute = vi.fn(async (intent) => {
      expect(journal.list(intent.agentRunId)[0].status).toBe("executing");
      await new Promise<void>((resolve) => { release = resolve; });
      return { known: true };
    });
    const { journal } = fixture(execute);
    const first = journal.execute(command(), context());
    const second = journal.execute(command(), context());
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    release();
    expect(await second).toEqual(await first);
  });

  it("marks crash-during-write outcome_unknown and never replays the command", async () => {
    const execute = vi.fn(async () => ({}));
    const { journal, file, open } = fixture(execute);
    const receipt = await journal.execute(command(), context());
    journal.close();
    const db = new DatabaseSync(file);
    db.prepare("UPDATE agent_capability_receipt SET snapshot=? WHERE id=?").run(JSON.stringify({ ...receipt, status: "executing" }), receipt.id);
    db.close();
    const restored = open();
    expect(restored.get(receipt.id, "agent-run-1").status).toBe("outcome_unknown");
    expect((await restored.execute(command(), context())).status).toBe("outcome_unknown");
    await expect(restored.execute(command("crash-new-run-replay"), context({ agentRunId: "new-run-after-crash" })))
      .rejects.toMatchObject({ code: "E_CONFLICT" });
    await expect(restored.execute({ ...command("write-retry"), retryOfReceiptId: receipt.id }, context())).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("retains unknown write outcome on cancellation even if the port completes late", async () => {
    let release!: () => void;
    const controller = new AbortController();
    const execute = vi.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { applied: true };
    });
    const { journal } = fixture(execute);
    const flight = journal.execute(command(), context({ signal: controller.signal }));
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    controller.abort();
    const receipt = await flight;
    expect(receipt.status).toBe("outcome_unknown");
    release(); await new Promise((resolve) => setTimeout(resolve, 10));
    expect(journal.get(receipt.id, "agent-run-1")).toEqual(receipt);
    expect((await journal.execute(command(), context())).status).toBe("outcome_unknown");
    await expect(journal.execute(command("cancel-new-run-replay"), context({ agentRunId: "new-run-after-cancel" })))
      .rejects.toMatchObject({ code: "E_CONFLICT" });
  });

  it("records failed writes as unknown rather than assuming a thrown timeout means no effect", async () => {
    const { journal } = fixture(async () => { throw new Error("remote request timed out after applying write"); });
    const receipt = await journal.execute(command(), context());
    expect(receipt.status).toBe("outcome_unknown");
    expect(receipt.error?.code).toBe("E_AGENT_CAPABILITY_OUTCOME_UNKNOWN");
    expect(JSON.stringify(receipt)).not.toContain("remote request");
  });

  it("blocks the exact unknown write under new command/run identities despite fresh approval and after restart", async () => {
    const execute = vi.fn(async () => { throw new Error("unknown remote write"); });
    const { journal, open } = fixture(execute, { requiresPermission: true });
    const approved = context({ requestPermission: async () => ({ approved: true, approvalRef: "approval-original" }) });
    const original = await journal.execute(command(), approved);
    expect(original.status).toBe("outcome_unknown");
    expect(await journal.execute(command(), approved)).toEqual(original);
    await expect(journal.execute(command("new-command"), context({
      authorize: () => ({ allowed: true, approvalRef: "fresh-host-approval" }),
    }))).rejects.toMatchObject({ code: "E_CONFLICT" });
    await expect(journal.execute({ ...command("manager-child"), toolInvocationId: "new-tool-call" }, context({
      agentRunId: "another-run", authorize: () => ({ allowed: true, approvalRef: "new-run-approval" }),
    }))).rejects.toMatchObject({ code: "E_CONFLICT" });
    journal.close();
    const restored = open();
    await expect(restored.execute(command("after-restart"), context({
      agentRunId: "restart-run", authorize: () => ({ allowed: true, approvalRef: "new-approval" }),
    }))).rejects.toMatchObject({ code: "E_CONFLICT" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(restored.list("agent-run-1")).toEqual([original]);
  });

  it("backfills a barrier when reopening a historical unknown write and does not block different exact intents", async () => {
    const execute = vi.fn(async () => ({ applied: true }));
    const { journal, file, open } = fixture(execute);
    const original = await journal.execute(command(), context());
    journal.close();
    const db = new DatabaseSync(file);
    db.prepare("UPDATE agent_capability_receipt SET snapshot=? WHERE id=?").run(JSON.stringify({ ...original, status: "outcome_unknown" }), original.id);
    db.close();
    const restored = open();
    await expect(restored.execute(command("historical-replay"), context({ agentRunId: "other-run" }))).rejects.toMatchObject({ code: "E_CONFLICT" });
    expect((await restored.execute({ ...command("different-input"), input: { text: "different comment" } }, context())).status).toBe("completed");
    expect((await restored.execute({ ...command("different-scope"), scope: { ticket: "MX-2", project: "MX" } }, context())).status).toBe("completed");
    restored.close();
    const otherCapability = new AgentCapabilityJournal({ file, handlers: [{ capability: "jira.resolve", effect: "write", inputSchema: { type: "object" }, execute }] });
    journals.push(otherCapability);
    expect((await otherCapability.execute({ ...command("different-capability"), capability: "jira.resolve" }, context())).status).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it("rechecks the unknown barrier after a pending permission and does not execute an already-accepted duplicate", async () => {
    let rejectFirst!: (error: Error) => void;
    let approveSecond!: (value: { approved: boolean; approvalRef: string }) => void;
    const execute = vi.fn(async () => new Promise((_, reject) => { rejectFirst = reject; }));
    const { journal } = fixture(execute, { requiresPermission: true });
    const first = journal.execute(command(), context({ authorize: () => ({ allowed: true, approvalRef: "first-approval" }) }));
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    const second = journal.execute(command("permission-waiter"), context({ agentRunId: "second-run",
      requestPermission: () => new Promise((resolve) => { approveSecond = resolve; }),
    }));
    await vi.waitFor(() => expect(approveSecond).toBeTypeOf("function"));
    rejectFirst(new Error("external write unknown"));
    expect((await first).status).toBe("outcome_unknown");
    approveSecond({ approved: true, approvalRef: "fresh-exact-approval" });
    expect(await second).toMatchObject({ status: "rejected", error: { code: "E_AGENT_CAPABILITY_UNKNOWN_WRITE_BARRIER" } });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("does not apply unknown-write barriers to host-declared reads or intentionally repeated completed writes", async () => {
    const execute = vi.fn(async () => ({ applied: true }));
    const { journal, file } = fixture(execute);
    const first = await journal.execute(command(), context());
    expect((await journal.execute(command("new-completed-write"), context({ agentRunId: "new-run" }))).status).toBe("completed");
    journal.close();
    const db = new DatabaseSync(file);
    db.prepare("UPDATE agent_capability_receipt SET snapshot=? WHERE id=?").run(JSON.stringify({ ...first, status: "outcome_unknown" }), first.id);
    db.close();
    const read = new AgentCapabilityJournal({ file, handlers: [{ capability: "jira.comment", effect: "read", safeRetry: true,
      inputSchema: { type: "object" }, execute }] });
    journals.push(read);
    expect((await read.execute(command("host-read"), context())).status).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it("records cancellation before execution without calling the controlled port", async () => {
    const execute = vi.fn(async () => ({}));
    const { journal } = fixture(execute);
    const controller = new AbortController(); controller.abort();
    const receipt = await journal.execute(command(), context({ signal: controller.signal }));
    expect(receipt.status).toBe("cancelled");
    expect(journal.get(receipt.id, "agent-run-1")).toEqual(receipt);
    expect(execute).not.toHaveBeenCalled();
  });

  it("closes accepted and executing receipts durably without late state mutation", async () => {
    const execute = vi.fn(async () => ({}));
    const { journal, open } = fixture(execute);
    const flight = journal.execute(command(), context());
    journal.close();
    const receipt = await flight;
    expect(receipt.status).toBe("cancelled");
    expect(execute).not.toHaveBeenCalled();
    expect(open().get(receipt.id, "agent-run-1")).toEqual(receipt);
  });

  it("rechecks root authorization even for noninteractive reads and never permits approval mutation to change scope", async () => {
    const execute = vi.fn(async () => ({}));
    const { journal } = fixture(execute);
    let checks = 0;
    const receipt = await journal.execute(command(), context({ authorize: (intent) => {
      checks++; intent.scope.ticket = "MX-FORGED";
      return { allowed: checks === 1 };
    } }));
    expect(receipt.status).toBe("rejected");
    expect(receipt.intent.scope.ticket).toBe("MX-1");
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not automatically retry a safe read interrupted by a host restart", async () => {
    const execute = vi.fn(async () => ({ safe: true }));
    const { journal, file, open } = fixture(execute, { effect: "read", safeRetry: true });
    const receipt = await journal.execute(command(), context());
    journal.close();
    const db = new DatabaseSync(file);
    db.prepare("UPDATE agent_capability_receipt SET snapshot=? WHERE id=?").run(JSON.stringify({ ...receipt, status: "executing" }), receipt.id);
    db.close();
    const restored = open();
    expect((await restored.execute(command(), context())).status).toBe("failed");
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await restored.execute({ ...command("safe-read-retry"), retryOfReceiptId: receipt.id }, context())).status).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(2);
    expect(restored.list("agent-run-1")).toHaveLength(2);
  });

  it("permits only explicit same-input read retries and preserves every original receipt", async () => {
    const execute = vi.fn(async () => { throw new Error("read timeout"); });
    const { journal } = fixture(execute, { effect: "read", safeRetry: true });
    const failed = await journal.execute(command(), context());
    expect(failed.status).toBe("failed");
    expect((await journal.execute(command(), context())).id).toBe(failed.id);
    expect(execute).toHaveBeenCalledTimes(1);
    const retry = await journal.execute({ ...command("explicit-retry"), retryOfReceiptId: failed.id }, context());
    expect(retry.id).not.toBe(failed.id);
    expect(journal.list("agent-run-1")).toHaveLength(2);
    await expect(journal.execute({ ...command("changed-retry"), input: { text: "different" }, retryOfReceiptId: failed.id }, context())).rejects.toMatchObject({ code: "E_CONFLICT" });
    expect(execute).toHaveBeenCalledTimes(2);
  });
});
