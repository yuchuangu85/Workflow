import { describe, expect, it, vi } from "vitest";
import { IPC_CHANNEL_ALLOWLIST, type ConversationView } from "@jira/shared-ipc";
import type { AttachKeys } from "../src/fix-follow";
import { runExternalCli } from "../src/external-cli";
import {
  ExternalOperationRegistry,
  currentExternalOperationAuthority,
} from "../src/external-operations";
import { registerConversationHandlers } from "../src/jira-fix-ipc";

function entry() {
  const registry = new ExternalOperationRegistry();
  const ops = { create: vi.fn(), send: vi.fn(), archive: vi.fn(), list: vi.fn(), get: vi.fn() };
  registerConversationHandlers(registry, ops, () => ({
    id: "user",
    capabilities: currentExternalOperationAuthority()!.grants,
    human: false,
  }));
  return { registry, ops };
}
function cli(call = vi.fn(), keys?: AttachKeys) {
  const print = vi.fn();
  return {
    print,
    call,
    run: (...args: string[]) =>
      runExternalCli(args, {
        home: "/unused",
        print,
        attachKeys: keys,
        client: { call, status: vi.fn(), stop: vi.fn(), list: vi.fn() },
      }),
  };
}
describe("M4 external and terminal boundaries", () => {
  it("publishes exactly five scoped operations and never accepts authority, history or business payloads from clients", async () => {
    const { registry, ops } = entry();
    expect(
      registry
        .list(["read"])
        .map((o) => o.name)
        .sort(),
    ).toEqual(["conversation.get", "conversation.list"]);
    const names = registry
      .list(["read", "control"])
      .map((o) => o.name)
      .sort();
    expect(names).toEqual([
      "conversation.archive",
      "conversation.create",
      "conversation.get",
      "conversation.list",
      "conversation.send",
    ]);
    expect(names.every((n) => IPC_CHANNEL_ALLOWLIST.has(n))).toBe(true);
    const cmd = { conversationId: "c", commandId: "k", expectedRevision: 2, question: "why?" };
    await expect(registry.call("conversation.send", cmd, "cli", ["read"])).rejects.toMatchObject({
      code: "E_PERMISSION",
    });
    for (const extra of [
      { history: [] },
      { actor: "desktop" },
      { approved: true },
      { threadId: "opaque" },
      { tool: "fix.writeExecute" },
      { taskId: "peer" },
      { question: "   " },
      { question: "x".repeat(2049) },
    ]) {
      await expect(
        registry.call("conversation.send", { ...cmd, ...extra }, "mcp", [
          "read",
          "control",
          "approve",
        ]),
      ).rejects.toMatchObject({ code: "E_VALIDATION" });
    }
    expect(ops.send).not.toHaveBeenCalled();
    ops.send.mockReturnValue({ acceptedRevision: 3 });
    await expect(
      registry.call("conversation.send", cmd, "cli", ["read", "control"]),
    ).resolves.toEqual({ acceptedRevision: 3 });
    expect(ops.send.mock.calls[0][0]).toEqual(cmd);
  });
  it("keeps conversation, task and command IDs distinct; never auto-rebases or retries a rejected command", async () => {
    const c = cli();
    c.call.mockResolvedValue({});
    await c.run("chat", "create", "task1", "--mode", "local-model", "--command-id", "create-1");
    expect(c.call.mock.calls[0]).toEqual([
      "conversation.create",
      { taskId: "task1", commandId: "create-1", mode: "local-model" },
    ]);
    await c.run(
      "chat",
      "send",
      "conv",
      "--revision",
      "3",
      "--command-id",
      "ask",
      "--question",
      "why?",
      "--json",
    );
    expect(c.call.mock.calls[1]).toEqual([
      "conversation.send",
      { conversationId: "conv", expectedRevision: 3, commandId: "ask", question: "why?" },
    ]);
    c.call.mockRejectedValueOnce(
      Object.assign(new Error("stale revision"), { code: "E_CONFLICT" }),
    );
    await expect(
      c.run(
        "chat",
        "send",
        "conv",
        "--revision",
        "3",
        "--command-id",
        "ask2",
        "--use-history",
        "--question",
        "commit the change",
      ),
    ).rejects.toThrow(/stale/);
    expect(c.call.mock.calls[2]).toEqual([
      "conversation.send",
      {
        conversationId: "conv",
        expectedRevision: 3,
        commandId: "ask2",
        question: "commit the change",
        useHistory: true,
      },
    ]);
    await c.run("chat", "archive", "conv", "--revision", "4", "--command-id", "archive");
    expect(c.call.mock.calls[3]).toEqual([
      "conversation.archive",
      { conversationId: "conv", expectedRevision: 4, commandId: "archive" },
    ]);
    await expect(c.run("chat", "send", "conv", "--question", "hello")).rejects.toThrow(/revision/);
    await expect(c.run("chat", "list", "task", "--limit", "21")).rejects.toThrow(/limit/);
    await expect(c.run("chat", "select", "task")).rejects.toThrow(/terminal/);
    expect(c.call).toHaveBeenCalledTimes(4);
  });
  it("the terminal selector only lists/reads; pages older sessions by cursor, renders control characters harmlessly", async () => {
    const presses = ["n", "1"],
      stop = vi.fn();
    const c = cli(vi.fn(), (fn) => {
      queueMicrotask(() => fn(presses.shift()!));
      return stop;
    });
    const session = {
      schemaVersion: 1 as const,
      conversationId: "older",
      taskId: "T",
      ticketKey: "MX-1",
      agentRunId: "R",
      revision: 4,
      mode: "evidence" as const,
      archived: true,
      requiresHistory: true,
      updatedAt: "now",
    };
    const view: ConversationView = {
      session,
      turns: [
        {
          seq: 1,
          turnId: "turn",
          createdAt: "now",
          status: "completed",
          useHistory: false,
          question: "why\u001b[2J",
          answer: { text: "no evidence", citations: [] },
        },
      ],
    };
    c.call
      .mockResolvedValueOnce({
        sessions: [{ ...session, conversationId: "recent" }],
        nextBefore: 3,
      })
      .mockResolvedValueOnce({ sessions: [session] })
      .mockResolvedValueOnce(view);
    await c.run("chat", "select", "T");
    expect(c.call.mock.calls.map(([n, p]) => [n, p])).toEqual([
      ["conversation.list", { taskId: "T", limit: 10 }],
      ["conversation.list", { taskId: "T", limit: 10, before: 3 }],
      ["conversation.get", { conversationId: "older" }],
    ]);
    expect(stop).toHaveBeenCalledTimes(2);
    const rendered = c.print.mock.calls.at(-1)![0];
    expect(rendered).toContain("no evidence");
    expect(rendered).not.toContain("\u001b");
    expect(rendered).toContain("archived");
  });
});
