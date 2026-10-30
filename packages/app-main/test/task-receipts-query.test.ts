import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao } from "@jira/core-storage";
import { createTaskHandlers, createTicketHandlers } from "../src/handlers";
import type { JiraWorkflowService } from "@jira/task-core";
import type { TicketDao } from "@jira/core-storage";
import type { TaskRegistry } from "../src/task-runner";
import { ExternalOperationRegistry } from "../src/external-operations";
import { runExternalCli } from "../src/external-cli";
import { createSecureIpcMain } from "../src/ipc-security";

const dispose: Array<() => void> = [];
afterEach(() => { for (const fn of dispose.splice(0).reverse()) fn(); });
function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "task-receipts-query-"));
  dispose.push(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "tasks.db");
  const db = openDatabase(file); dispose.push(() => db.close());
  db.prepare("INSERT INTO ticket(key,title,updated_at) VALUES ('MX-1','fixture','now')").run();
  const tasks = new TaskDao(db);
  for (const id of ["task-1", "task-2"]) tasks.upsert({ id, ticket_key: "MX-1", phase: "DONE", queue_state: "DONE",
    workspace: null, source_repos: "[]", branch: null, created_at: "now", updated_at: "now" });
  const registry = { get: vi.fn(() => undefined) } as unknown as TaskRegistry;
  const handlers = createTaskHandlers({ registry, tasks, audit: new AuditWriter(db) });
  const seed = (taskId: string, attempt: number, status: "pending" | "completed" = "pending") => {
    tasks.claimEffect({ task_id: taskId, attempt, kind: "commit", operation_key: `${taskId}-${attempt}`,
      request_json: JSON.stringify({ workspace: "/private/worktree", token: "secret-token" }), checkpoint_json: "{}" });
    if (status === "completed") tasks.completeEffect(taskId, "commit", JSON.stringify({ hash: "a".repeat(40), stdout: "secret-token" }), attempt);
  };
  return { db, tasks, file, registry, handlers, seed };
}

describe("read-only workflow capability receipts", () => {
  it("queries historical and no-Agent attempts with a stable cursor and no execution authority", () => {
    const f = fixture(); f.seed("task-1", 0); f.seed("task-2", 0); f.seed("task-1", 1, "completed");
    const first = f.handlers.receipts({ taskId: "task-1", limit: 1 });
    expect(first).toMatchObject({ hasMore: true, receipts: [{ status: "outcome_unknown", owner: "workflow",
      intent: { businessRunId: "task-1", capability: "git.commit" }, provenance: { attempt: 0, approvalStatus: "legacy_unavailable" } }] });
    expect(first.receipts[0]!.intent.agentRunId).toBeUndefined();
    const second = f.handlers.receipts({ taskId: "task-1", cursor: first.nextCursor, limit: 1 });
    expect(second).toMatchObject({ hasMore: false, receipts: [{ status: "completed", provenance: { attempt: 1 } }] });
    expect(second.nextCursor).toBeGreaterThan(first.nextCursor);
    expect(f.handlers.receipts({ taskId: "task-1", cursor: second.nextCursor })).toEqual({ receipts: [], nextCursor: second.nextCursor, hasMore: false });
    const encoded = JSON.stringify([first, second]);
    expect(encoded).not.toContain("secret-token"); expect(encoded).not.toContain("/private/worktree");
    expect(f.tasks.effect("task-1", "commit")?.status).toBe("pending");
    const reopened = openDatabase(f.file); dispose.push(() => reopened.close());
    const recovered = createTaskHandlers({ registry: f.registry, tasks: new TaskDao(reopened), audit: new AuditWriter(reopened) });
    expect(recovered.receipts({ taskId: "task-1", limit: 1 })).toEqual(first);
  });

  it.each([null, {}, { taskId: "" }, { taskId: "task-1", cursor: -1 }, { taskId: "task-1", cursor: 1.5 },
    { taskId: "task-1", cursor: Number.MAX_SAFE_INTEGER + 1 }, { taskId: "task-1", limit: 0 },
    { taskId: "task-1", limit: 101 }, { taskId: "task-1", attempt: 1 }, { taskId: "task-1", approvalRef: "forged" }])("rejects invalid or authority-shaped payload %j", payload => {
    const f = fixture(); expect(() => f.handlers.receipts(payload)).toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
  });

  it("applies the same read grant and strict schema to CLI/MCP and never grants writes", async () => {
    const f = fixture(); f.seed("task-1", 0);
    const operations = new ExternalOperationRegistry(); operations.handle("task.receipts", (_event, payload) => f.handlers.receipts(payload));
    expect(operations.list(["read"])).toMatchObject([{ name: "task.receipts", annotations: { readOnlyHint: true } }]);
    for (const origin of ["cli", "mcp"] as const) {
      await expect(operations.call("task.receipts", { taskId: "task-1" }, origin, ["read"])).resolves.toMatchObject({ receipts: [{ status: "outcome_unknown" }] });
      await expect(operations.call("task.receipts", { taskId: "task-1" }, origin, ["control", "approve"])).rejects.toMatchObject({ code: "E_PERMISSION" });
      await expect(operations.call("task.receipts", { taskId: "task-1", approvalRef: "forged" }, origin, ["read"])).rejects.toMatchObject({ code: "E_VALIDATION" });
    }
    expect(() => f.handlers.receipts({ taskId: "absent" })).toThrowError(expect.objectContaining({ code: "E_NOT_FOUND" }));
    expect(f.tasks.effect("task-1", "commit")?.status).toBe("pending");
  });

  it("uses the public CLI call command and GUI envelope for the same no-Agent receipt", async () => {
    const f = fixture(); f.seed("task-1", 0);
    const registry = new ExternalOperationRegistry(); registry.handle("task.receipts", (_event, payload) => f.handlers.receipts(payload));
    const print = vi.fn();
    await runExternalCli(["call", "task.receipts", "--params", '{"taskId":"task-1"}'], { home: "/unused", print,
      client: { list: async () => registry.list(["read"]), call: (name, payload) => registry.call(name, payload, "cli", ["read"]),
        status: async () => ({}), stop: async () => ({}) } });
    const cli = JSON.parse(String(print.mock.calls[0]![0]));
    let handle!: (event: unknown, payload: unknown) => unknown;
    createSecureIpcMain({ handle: (_channel, handler) => { handle = handler; } }, { isTrustedSender: event => event === "gui" })
      .handle("task.receipts", (_event, payload) => f.handlers.receipts(payload));
    const envelope = { kind: "req", requestId: "read-receipt", channel: "task.receipts", payload: { taskId: "task-1" }, meta: { ts: 0 } };
    expect(await handle("gui", envelope)).toMatchObject({ kind: "res", ok: true, data: cli });
    expect(await handle("untrusted", envelope)).toMatchObject({ ok: false, error: { code: "E_PERMISSION" } });
    expect(f.tasks.effect("task-1", "commit")?.status).toBe("pending");
  });
});

describe("Jira mutation receipt read transport", () => {
  it("binds all read entries to the existing journal reader without approving or sending", async () => {
    const operationReceipt = vi.fn(() => ({ schemaVersion: 1, id: "jira-receipt-1", status: "outcome_unknown" }));
    const handlers = createTicketHandlers({ tickets: {} as TicketDao, workflow: { operationReceipt } as unknown as JiraWorkflowService });
    const registry = new ExternalOperationRegistry(); registry.handle("ticket.receipt", (_event, payload) => handlers.receipt(payload));
    for (const origin of ["cli", "mcp"] as const) {
      expect(await registry.call("ticket.receipt", { idempotencyKey: "comment-command-1" }, origin, ["read"]))
        .toEqual(operationReceipt.mock.results[0]!.value);
      await expect(registry.call("ticket.receipt", { idempotencyKey: "comment-command-1" }, origin, ["approve"]))
        .rejects.toMatchObject({ code: "E_PERMISSION" });
    }
    let handle!: (event: unknown, payload: unknown) => unknown;
    createSecureIpcMain({ handle: (_channel, handler) => { handle = handler; } }, { isTrustedSender: () => true })
      .handle("ticket.receipt", (_event, payload) => handlers.receipt(payload));
    expect(await handle({}, { kind: "req", requestId: "ticket-read", channel: "ticket.receipt", payload: { idempotencyKey: "comment-command-1" }, meta: { ts: 0 } }))
      .toMatchObject({ ok: true, data: { status: "outcome_unknown" } });
    expect(operationReceipt.mock.calls).toHaveLength(3);
  });

  it.each([{}, null, { idempotencyKey: " " }, { idempotencyKey: "x".repeat(1025) }, { idempotencyKey: "command", approve: true }])("rejects invalid receipt selectors %j before reading the journal", input => {
      const operationReceipt = vi.fn();
      const handlers = createTicketHandlers({ tickets: {} as TicketDao, workflow: { operationReceipt } as unknown as JiraWorkflowService });
      expect(() => handlers.receipt(input)).toThrowError(expect.objectContaining({ code: "E_VALIDATION" }));
      expect(operationReceipt).not.toHaveBeenCalled();
    });
});
