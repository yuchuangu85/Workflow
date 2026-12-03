import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TICKET_CHAT_CHANNELS as chat,
  type TicketChatIdentity,
  type TicketChatModels,
  type TicketChatSession,
  type TicketChatView,
} from "@jira/shared-ipc";
import type { BridgeInvokeResult, IpcBridge } from "../src/bridge";
import { TicketChatPanel } from "../src/components/TicketChatPanel";
import { changeAppLanguage } from "../src/i18n";

const time = "2026-11-25T00:00:00Z";
const session = (id: string, ticketKey: string, title = id): TicketChatSession => ({
  id,
  ticketKey,
  title,
  updatedAt: time,
});
const one = session("a", "ONE-1", "First chat");
const two = session("b", "ONE-1", "Second chat");
const other = session("a", "TWO-2", "Other ticket");
const models: TicketChatModels = {
  selectedId: "default",
  models: [
    { id: "default", name: "Local", agent: "pi", model: "local-model" },
    { id: "alternate", name: "Work", agent: "claude", model: "work-model" },
  ],
};
const ok = (data: unknown): BridgeInvokeResult => ({ ok: true, data });
const view = (
  item: TicketChatSession,
  content = "",
  status: "running" | "completed" | "stopped" = "completed",
): TicketChatView => ({
  session: item,
  messages:
    content || status === "running"
      ? [{ id: "exact-turn:assistant", role: "assistant", content, status, createdAt: time }]
      : [],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup(
  handler: (channel: string, payload: unknown) => BridgeInvokeResult | Promise<BridgeInvokeResult>,
  ticketKey?: string,
) {
  const invoke = vi.fn(async (channel: string, payload: unknown): Promise<BridgeInvokeResult> =>
    handler(channel, payload),
  );
  const bridge: IpcBridge = { invoke, on: vi.fn(() => () => undefined) };
  const onClose = vi.fn();
  const panel = (key?: string) => (
    <TicketChatPanel bridge={bridge} ticketKey={key} onClose={onClose} />
  );
  const rendered = render(panel(ticketKey));
  return {
    invoke,
    onClose,
    navigate: (key?: string) => rendered.rerender(panel(key)),
    hide: () => rendered.rerender(<></>),
    unmount: rendered.unmount,
  };
}

function unexpected(channel: string): never {
  throw new Error(`Unexpected IPC channel: ${channel}`);
}

const messageBox = () => screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });
const history = () => screen.getByRole<HTMLSelectElement>("combobox", { name: "Chat history" });
const composer = () => screen.getByRole<HTMLButtonElement>("button", { name: "Send" });

describe("TicketChatPanel", () => {
  beforeEach(async () => {
    await changeAppLanguage("en");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("creates explicitly, selects a saved model, sends only typed content, polls Markdown, and stops the displayed turn", async () => {
    vi.useFakeTimers();
    const created = session("created", "ONE-1", "");
    const latePoll = deferred<BridgeInvokeResult>();
    let polls = 0;
    const { invoke } = setup((channel) => {
      if (channel === chat.models) return ok(models);
      if (channel === chat.list) return ok([]);
      if (channel === chat.create) return ok(view(created));
      if (channel === chat.start) return ok(view({ ...created, title: "Question" }, "", "running"));
      if (channel === chat.get)
        return ++polls === 1
          ? ok(
              view(
                created,
                "**Partial reply**\n\n![external](https://images.invalid/a.png)",
                "running",
              ),
            )
          : latePoll.promise;
      if (channel === chat.stop) return ok(view(created, "**Partial reply**", "stopped"));
      return unexpected(channel);
    }, "ONE-1");
    await act(async () => {});
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith(chat.models, {});
    expect(invoke).toHaveBeenCalledWith(chat.list, { ticketKey: "ONE-1" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    });
    expect(invoke).toHaveBeenCalledWith(chat.create, { ticketKey: "ONE-1" });
    expect(within(history()).getByRole("option", { name: "New chat" }).hasAttribute("value")).toBe(
      true,
    );
    expect(screen.getByText(/prior completed turns may be sent/)).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "AI connection and model" }), {
      target: { value: "alternate" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Model ID (optional)" }), {
      target: { value: " pinned-model " },
    });
    fireEvent.change(messageBox(), { target: { value: "Question\nsecond line" } });
    expect(fireEvent.keyDown(messageBox(), { key: "Enter", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(messageBox(), { key: "Enter", keyCode: 229 })).toBe(true);
    expect(invoke.mock.calls.some(([channel]) => channel === chat.start)).toBe(false);
    await act(async () => {
      expect(fireEvent.keyDown(messageBox(), { key: "Enter" })).toBe(false);
    });
    expect(invoke).toHaveBeenCalledWith(chat.start, {
      ticketKey: "ONE-1",
      sessionId: "created",
      profileId: "alternate",
      requestId: expect.any(String),
      content: "Question\nsecond line",
      model: "pinned-model",
    });
    expect(screen.getByRole("status").textContent).toContain("Generating response");
    await act(() => vi.advanceTimersByTimeAsync(450));
    expect(screen.getByText("Partial reply").tagName).toBe("STRONG");
    expect(invoke).toHaveBeenCalledWith(chat.get, { ticketKey: "ONE-1", sessionId: "created" });
    await act(() => vi.advanceTimersByTimeAsync(900));
    expect(polls).toBe(2);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    });
    expect(invoke).toHaveBeenCalledWith(chat.stop, {
      ticketKey: "ONE-1",
      sessionId: "created",
      requestId: "exact-turn",
    });
    expect(screen.getByText("Response stopped.")).toBeTruthy();
    await act(async () => {
      latePoll.resolve(ok(view(created, "Stale stream", "running")));
    });
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(screen.queryByText("Stale stream")).toBeNull();
    expect(polls).toBe(2);
    expect(composer().disabled).toBe(true);
    expect(invoke.mock.calls.every(([channel]) => channel.startsWith("ticketChat."))).toBe(true);
  });

  it("scopes transcript and drafts to the selected session and ticket, ignoring delayed reads", async () => {
    const lateOtherSession = deferred<BridgeInvokeResult>();
    const lateOriginal = deferred<BridgeInvokeResult>();
    let readsOfOne = 0;
    const { navigate, invoke } = setup((channel, payload) => {
      if (channel === chat.models) return ok(models);
      const { ticketKey, sessionId } = payload as TicketChatIdentity;
      if (channel === chat.list) return ok(ticketKey === "ONE-1" ? [one, two] : [other]);
      if (channel === chat.get && ticketKey === "TWO-2")
        return ok(view(other, "Other ticket response"));
      if (channel === chat.get && sessionId === two.id) return lateOtherSession.promise;
      if (channel === chat.get)
        return ++readsOfOne === 1 ? ok(view(one, "First ticket response")) : lateOriginal.promise;
      return unexpected(channel);
    }, "ONE-1");
    await screen.findByText("First ticket response");
    fireEvent.change(messageBox(), { target: { value: "Private draft" } });
    fireEvent.change(history(), { target: { value: "b" } });
    expect(messageBox().value).toBe("");
    expect(screen.queryByText("First ticket response")).toBeNull();
    fireEvent.change(history(), { target: { value: "a" } });
    await act(async () => {
      lateOtherSession.resolve(ok(view(two, "Stale session response")));
    });
    expect(screen.queryByText("Stale session response")).toBeNull();
    navigate("TWO-2");
    await screen.findByText("Other ticket response");
    await act(async () => {
      lateOriginal.resolve(ok(view(one, "Stale ticket response")));
    });
    expect(screen.queryByText("Stale ticket response")).toBeNull();
    expect(history().value).toBe("a");
    expect(messageBox().value).toBe("");
    expect(invoke.mock.calls.filter(([channel]) => channel === chat.models)).toHaveLength(1);
  });

  it.each(["switching tickets", "closing the panel"])(
    "recovers an in-flight start after %s without re-sending",
    async (exit) => {
      const pending = deferred<BridgeInvokeResult>();
      let current = view(one);
      const { invoke, navigate, hide } = setup((channel, payload) => {
        if (channel === chat.models) return ok(models);
        const { ticketKey } = payload as TicketChatIdentity;
        if (channel === chat.list) return ok(ticketKey === "ONE-1" ? [one] : []);
        if (channel === chat.get) return ok(current);
        if (channel === chat.start) return pending.promise;
        return unexpected(channel);
      }, "ONE-1");
      await screen.findByText("Send a message to start the conversation.");
      fireEvent.change(messageBox(), { target: { value: "Question" } });
      fireEvent.click(composer());
      if (exit === "switching tickets") {
        navigate("TWO-2");
        await screen.findByText("Start a new chat for this ticket.");
      } else {
        hide();
      }
      navigate("ONE-1");
      expect(invoke.mock.calls.filter(([channel]) => channel === chat.get)).toHaveLength(1);
      current = view(one, "Recovered response", "running");
      pending.resolve(ok(current));
      await screen.findByRole("button", { name: "Stop" });
      expect(screen.getByText("Recovered response")).toBeTruthy();
      expect(invoke.mock.calls.filter(([channel]) => channel === chat.start)).toHaveLength(1);
    },
  );

  it("stops polling on unmount and resumes a running session when reopened", async () => {
    vi.useFakeTimers();
    let snapshot = view(one, "Open reply", "running");
    const handler = (channel: string) => {
      if (channel === chat.models) return ok(models);
      if (channel === chat.list) return ok([one]);
      if (channel === chat.get) return ok(snapshot);
      return unexpected(channel);
    };
    const first = setup(handler, "ONE-1");
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    first.unmount();
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(first.invoke.mock.calls.filter(([channel]) => channel === chat.get)).toHaveLength(1);
    expect(first.invoke.mock.calls.some(([channel]) => channel === chat.stop)).toBe(false);

    const reopened = setup(handler, "ONE-1");
    await act(async () => {});
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    snapshot = view(one, "Finished while reopened");
    await act(() => vi.advanceTimersByTimeAsync(450));
    expect(screen.getByText("Finished while reopened")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1500));
    expect(reopened.invoke.mock.calls.filter(([channel]) => channel === chat.get)).toHaveLength(2);
  });

  it("retains a manually selected key across non-ticket routes and refreshes model guidance", async () => {
    let connections: TicketChatModels = { selectedId: null, models: [] };
    const { invoke, navigate, onClose } = setup((channel, payload) => {
      if (channel === chat.models) return ok(connections);
      if (channel === chat.list)
        return ok((payload as TicketChatIdentity).ticketKey === "ONE-1" ? [one] : []);
      if (channel === chat.get) return ok(view(one));
      return unexpected(channel);
    });
    await screen.findByText(/Settings → AI Connections/);
    expect(invoke.mock.calls.some(([channel]) => channel === chat.list)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Use ticket" }));
    expect(screen.getByRole("alert").textContent).toContain("Enter a Jira ticket key");
    fireEvent.change(screen.getByRole("textbox", { name: "Jira ticket key" }), {
      target: { value: "one-1" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Use ticket" }));
    await screen.findByText("Send a message to start the conversation.");
    fireEvent.change(messageBox(), { target: { value: "Draft" } });
    expect(composer().disabled).toBe(true);
    connections = models;
    fireEvent.click(screen.getByRole("button", { name: "Refresh models" }));
    await waitFor(() => expect(composer().disabled).toBe(false));
    navigate("TWO-2");
    await screen.findByText("Start a new chat for this ticket.");
    navigate();
    await screen.findByRole("option", { name: "First chat" });
    expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Jira ticket key" }).value).toBe(
      "ONE-1",
    );
    fireEvent.click(screen.getByRole("button", { name: "Close ticket chat" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows a safe send error, retains the draft, and retries the same request ID", async () => {
    let starts = 0;
    const { invoke } = setup((channel) => {
      if (channel === chat.models) return ok(models);
      if (channel === chat.list) return ok([one]);
      if (channel === chat.get) return ok(view(one));
      if (channel === chat.start && ++starts === 1)
        return {
          ok: false,
          error: { code: "E_SERVER", message: "internal provider secret", detail: "sensitive" },
        };
      if (channel === chat.start) return ok(view(one, "Done"));
      return unexpected(channel);
    }, "ONE-1");
    await screen.findByText("Send a message to start the conversation.");
    fireEvent.change(messageBox(), { target: { value: "Draft" } });
    fireEvent.click(composer());
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not send the message. Your draft was kept.",
    );
    expect(messageBox().value).toBe("Draft");
    fireEvent.click(composer());
    await screen.findByText("Done");
    expect(screen.queryByRole("alert")).toBeNull();
    const requests = invoke.mock.calls.filter(([channel]) => channel === chat.start);
    expect(requests).toHaveLength(2);
    expect(requests[0]?.[1]).toEqual(requests[1]?.[1]);
  });

  it("renames and explicitly confirms deletion of only the selected session", async () => {
    const { invoke } = setup((channel, payload) => {
      if (channel === chat.models) return ok(models);
      if (channel === chat.list) return ok([one, two]);
      if (channel === chat.get)
        return ok(view((payload as TicketChatIdentity).sessionId === one.id ? one : two));
      if (channel === chat.rename) return ok(view({ ...one, title: "Renamed" }));
      if (channel === chat.remove) return ok({ ok: true });
      return unexpected(channel);
    }, "ONE-1");
    fireEvent.click(await screen.findByRole("button", { name: "Rename chat" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Chat name" }), {
      target: { value: "Renamed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByRole("option", { name: "Renamed" });
    expect(invoke).toHaveBeenCalledWith(chat.rename, {
      ticketKey: "ONE-1",
      sessionId: one.id,
      title: "Renamed",
    });
    fireEvent.click(screen.getByRole("button", { name: "Delete chat" }));
    expect(invoke.mock.calls.some(([channel]) => channel === chat.remove)).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(history().value).toBe(two.id));
    expect(invoke).toHaveBeenCalledWith(chat.remove, { ticketKey: "ONE-1", sessionId: one.id });
    expect(screen.queryByRole("option", { name: "Renamed" })).toBeNull();
  });
});
