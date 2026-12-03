import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TICKET_CHAT_CHANNELS as channels,
  type TicketChatView,
  TypedError,
} from "@jira/shared-ipc";
import { registerTicketChatHandlers, TicketChatService } from "../src/ticket-chat";
import { ExternalOperationRegistry } from "../src/external-operations";

const models = {
  selectedId: "alpha",
  models: [
    { id: "alpha", name: "Codex A", agent: "codex" as const, model: "model-a" },
    { id: "beta", name: "Claude B", agent: "claude" as const, model: "model-b" },
  ],
};
type Options = ConstructorParameters<typeof TicketChatService>[0];
type Generate = ReturnType<Options["resolve"]>["generate"];
let root: string;
let file: string;
let chat: TicketChatService;
let resolve: ReturnType<typeof vi.fn<Options["resolve"]>>;
let generate: ReturnType<typeof vi.fn<Generate>>;

function open() {
  return new TicketChatService({ file, resolve, models: () => models });
}
function identity(view: TicketChatView) {
  return { ticketKey: view.session.ticketKey, sessionId: view.session.id };
}
function begin(view: TicketChatView, content: string, profileId = "alpha") {
  return { ...identity(view), requestId: randomUUID(), profileId, content };
}
const assistant = (view: TicketChatView) => view.messages.at(-1);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "workflow-ticket-chat-"));
  file = join(root, "history.sqlite");
  generate = vi.fn(async ({ onDelta }) => {
    onDelta("re");
    return "reply";
  });
  resolve = vi.fn((id, override) => {
    const profile = models.models.find((model) => model.id === id);
    if (!profile) throw new TypedError("E_NOT_FOUND", "Missing profile");
    return {
      connectionName: profile.name,
      agent: profile.agent,
      model: override ?? profile.model,
      generate,
    };
  });
  chat = open();
});

afterEach(async () => {
  await chat.close();
  rmSync(root, { recursive: true, force: true });
});

describe("ticket chat", () => {
  it("persists multiple separate ticket threads and only sends the current thread's complete turns", async () => {
    const one = chat.create({ ticketKey: " mx-1 " });
    const another = chat.create({ ticketKey: "MX-1" });
    const two = chat.create({ ticketKey: "MX-2" });
    expect(chat.models()).toEqual(models);
    expect(chat.list({ ticketKey: "MX-1" })).toHaveLength(2);
    expect(chat.list({ ticketKey: "MX-2" })).toEqual([two.session]);
    expect(() => chat.get({ ...identity(one), ticketKey: "MX-2" })).toThrow(/没有此会话/);
    expect(() => chat.start({ ...begin(two, "bad"), ticketKey: "MX-1" })).toThrow(/没有此会话/);
    expect(() => chat.remove({ ...identity(two), ticketKey: "MX-1" })).toThrow(/没有此会话/);
    expect(() => chat.create({ ticketKey: "../secrets" })).toThrow(/工单号/);
    expect(chat.start(begin(one, "first prompt")).messages[1]?.status).toBe("running");
    await vi.waitFor(() => expect(assistant(chat.get(identity(one)))?.status).toBe("completed"));
    expect(chat.get(identity(one)).session.title).toBe("first prompt");
    const next = { ...begin(one, "second prompt", "beta"), model: "model-b-override" };
    expect(assistant(chat.start(next))).toMatchObject({
      agent: "claude",
      model: "model-b-override",
      connectionName: "Claude B",
    });
    expect(assistant(chat.start(next))?.status).toBe("running");
    expect(() => chat.start({ ...next, content: "different prompt" })).toThrow(/请求标识/);
    await vi.waitFor(() => expect(assistant(chat.get(identity(one)))?.status).toBe("completed"));
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(generate.mock.calls[1]![0].messages).toEqual([
      { role: "user", content: "first prompt" },
      { role: "assistant", content: "reply" },
      { role: "user", content: "second prompt" },
    ]);
    chat.start(begin(two, "other ticket"));
    await vi.waitFor(() => expect(assistant(chat.get(identity(two)))?.status).toBe("completed"));
    expect(generate.mock.calls[2]![0].messages).toEqual([
      { role: "user", content: "other ticket" },
    ]);
    expect(chat.get(identity(another)).messages).toEqual([]);
    expect(chat.rename({ ...identity(two), title: "Exact ticket" }).session.title).toBe(
      "Exact ticket",
    );
    await chat.close();
    chat = open();
    expect(chat.get(identity(one)).messages).toHaveLength(4);
    expect(chat.get(identity(two)).session.title).toBe("Exact ticket");
    expect(chat.remove(identity(two))).toEqual({ ok: true });
    expect(chat.list({ ticketKey: "MX-2" })).toEqual([]);
    expect(chat.list({ ticketKey: "MX-1" })).toHaveLength(2);
  });

  it("streams pending text, stops only the exact reply, and keeps it without feeding it back as context", async () => {
    let signal: AbortSignal | undefined;
    generate.mockImplementationOnce(async ({ onDelta, signal: active }) => {
      signal = active;
      onDelta("partial ");
      onDelta("answer");
      return new Promise<string>((_resolve, reject) =>
        active.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
      );
    });
    const thread = chat.create({ ticketKey: "MX-1" });
    const first = begin(thread, "to stop");
    chat.start(first);
    await vi.waitFor(() =>
      expect(assistant(chat.get(identity(thread)))?.content).toBe("partial answer"),
    );
    expect(assistant(chat.stop({ ...identity(thread), requestId: randomUUID() }))?.status).toBe(
      "running",
    );
    expect(() => chat.remove(identity(thread))).toThrow(/先停止/);
    expect(assistant(chat.stop(first))).toMatchObject({
      status: "stopped",
      content: "partial answer",
    });
    expect(signal?.aborted).toBe(true);
    const second = begin(thread, "fresh request");
    await vi.waitFor(() =>
      expect(assistant(chat.start(second))?.status).toMatch(/running|completed/),
    );
    await vi.waitFor(() => expect(assistant(chat.get(identity(thread)))?.status).toBe("completed"));
    expect(generate.mock.calls[1]![0].messages).toEqual([
      { role: "user", content: "fresh request" },
    ]);
    await chat.close();
    chat = open();
    expect(chat.get(identity(thread)).messages[1]).toMatchObject({
      status: "stopped",
      content: "partial answer",
    });
  });

  it("keeps safe failure codes and converts interrupted rows at restart without replay", async () => {
    generate.mockRejectedValueOnce(new TypedError("E_AUTH", "secret-error-not-returned"));
    const thread = chat.create({ ticketKey: "MX-10" });
    const first = begin(thread, "test failure");
    chat.start(first);
    await vi.waitFor(() =>
      expect(assistant(chat.get(identity(thread)))).toMatchObject({
        status: "failed",
        errorCode: "E_AUTH",
      }),
    );
    expect(JSON.stringify(chat.get(identity(thread)))).not.toContain("secret-error-not-returned");
    await chat.close();
    const db = new DatabaseSync(file);
    db.prepare("UPDATE turns SET status='running',errorCode=NULL WHERE requestId=?").run(
      first.requestId,
    );
    db.close();
    chat = open();
    expect(assistant(chat.get(identity(thread)))?.status).toBe("stopped");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("permits attached desktop IPC by grant but does not publish ticket chat to CLI or MCP", async () => {
    const registry = new ExternalOperationRegistry();
    registerTicketChatHandlers(registry, chat);
    const grants = ["read", "control"];
    expect(registry.list(grants, "desktop").map(({ name }) => name)).toEqual(
      expect.arrayContaining(Object.values(channels)),
    );
    expect(registry.list(grants, "cli")).toEqual([]);
    expect(registry.list(grants, "mcp")).toEqual([]);
    await expect(registry.call(channels.models, {}, "mcp", grants)).rejects.toMatchObject({
      code: "E_CHANNEL_UNKNOWN",
    });
    await expect(registry.call(channels.models, {}, "desktop", ["read"])).resolves.toEqual(models);
    await expect(
      registry.call(channels.create, { ticketKey: "MX-1" }, "desktop", ["read"]),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(
      registry.call(channels.create, { ticketKey: "MX-1" }, "desktop", grants),
    ).resolves.toMatchObject({ session: { ticketKey: "MX-1" } });
  });
});
