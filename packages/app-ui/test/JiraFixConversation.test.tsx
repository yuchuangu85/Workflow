import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  ConversationCreate,
  ConversationChange,
  ConversationGet,
  ConversationSend,
  ConversationListPage,
  ConversationSummary,
  ConversationTurn,
  ConversationView,
} from "@jira/shared-ipc";
import { JiraFixConversation } from "../src/components/JiraFixConversation";

const taskId = "fix-a",
  id = "conv-a";
const initial: ConversationSummary = {
  schemaVersion: 1,
  taskId,
  conversationId: id,
  agentRunId: "run-a",
  revision: 1,
  archived: false,
  ticketKey: "MX-1",
  mode: "evidence",
  requiresHistory: false,
  updatedAt: "2026-11-01T00:00:00Z",
};
const turn = (seq: number): ConversationTurn => ({
  seq,
  turnId: "turn-" + seq,
  question: "question " + seq,
  createdAt: initial.updatedAt,
  status: "completed",
  useHistory: seq > 1,
  answer: {
    text: "<b>not html</b>",
    citations: [{ kind: "evidence", id: "fixture-log", sha256: "a".repeat(64) }],
    suggestedStage: "deliver",
  },
});
function fixture(s: Partial<ConversationSummary> = {}, turns: ConversationTurn[] = []) {
  let view: ConversationView = { session: { ...initial, ...s }, turns };
  const api = {
    chatList: vi.fn(async (): Promise<ConversationListPage> => ({ sessions: [view.session] })),
    chatCreate: vi.fn(async (req: ConversationCreate) => ({
      schemaVersion: 1 as const,
      conversationId: id,
      commandId: req.commandId,
      acceptedRevision: 1,
    })),
    chatGet: vi.fn(async (request: ConversationGet) => {
      expect(request.conversationId).toBe(id);
      return structuredClone(view);
    }),
    chatSend: vi.fn(async (req: ConversationSend) => {
      view = {
        session: { ...view.session, requiresHistory: true, revision: view.session.revision + 1 },
        turns: [...view.turns, { ...turn(view.turns.length + 1), question: req.question }],
      };
      return {
        schemaVersion: 1 as const,
        conversationId: id,
        commandId: req.commandId,
        acceptedRevision: view.session.revision,
        turnId: view.turns.at(-1)!.turnId,
      };
    }),
    chatArchive: vi.fn(async (req: ConversationChange) => {
      view = {
        ...view,
        session: { ...view.session, archived: true, revision: view.session.revision + 1 },
      };
      return {
        schemaVersion: 1 as const,
        conversationId: id,
        commandId: req.commandId,
        acceptedRevision: view.session.revision,
      };
    }),
  };
  render(<JiraFixConversation api={api} taskId={taskId} />);
  return {
    api,
    setView: (next: ConversationView) => {
      view = next;
    },
    open: async () => {
      fireEvent.click(screen.getByTestId("fix-chat-open"));
      fireEvent.click(await screen.findByTestId("fix-chat-select-" + id));
      await screen.findByTestId("fix-chat-question");
    },
  };
}

describe("task conversation is a read-only projection", () => {
  it("creates only on explicit request, renders citations as text and stage as non-executable", async () => {
    const { api } = fixture();
    expect(api.chatList).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("fix-chat-open"));
    expect(api.chatCreate).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByTestId("fix-chat-create"));
    await screen.findByTestId("fix-chat-question");
    expect(api.chatCreate).toHaveBeenCalledExactlyOnceWith({
      taskId,
      mode: "evidence",
      commandId: expect.any(String),
    });
    fireEvent.change(screen.getByTestId("fix-chat-question"), {
      target: { value: "提交这次修复？" },
    });
    fireEvent.click(screen.getByTestId("fix-chat-send"));
    const item = await screen.findByTestId("fix-chat-turn-1");
    expect(api.chatSend).toHaveBeenCalledExactlyOnceWith({
      conversationId: id,
      expectedRevision: 1,
      question: "提交这次修复？",
      commandId: expect.any(String),
    });
    expect(item.textContent).toContain("<b>not html</b>");
    expect(item.textContent).toContain("fixture-log");
    expect(within(item).queryByRole("button")).toBeNull();
    expect(screen.getByTestId("fix-chat-projection")).toBeTruthy();
    expect(api.chatArchive).not.toHaveBeenCalled();
  });
  it("requires history opt-in at the displayed revision, does not resend on conflict and archives without cancelling the task", async () => {
    const { api, open, setView } = fixture({ revision: 3, requiresHistory: true }, [turn(1)]);
    await open();
    fireEvent.change(screen.getByTestId("fix-chat-question"), { target: { value: "追问" } });
    const send = screen.getByTestId("fix-chat-send") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(screen.getByTestId("fix-chat-history"));
    api.chatSend.mockImplementationOnce(async () => {
      setView({
        session: { ...initial, revision: 5, requiresHistory: true },
        turns: [turn(1), turn(2)],
      });
      throw Error("revision conflict");
    });
    fireEvent.click(send);
    await screen.findByTestId("fix-chat-turn-2");
    expect((await screen.findByRole("alert")).textContent).toContain("revision conflict");
    expect(api.chatSend).toHaveBeenCalledExactlyOnceWith({
      conversationId: id,
      expectedRevision: 3,
      question: "追问",
      useHistory: true,
      commandId: expect.any(String),
    });
    expect(send.disabled).toBe(true);
    expect((screen.getByTestId("fix-chat-question") as HTMLTextAreaElement).value).toBe("追问");
    fireEvent.click(screen.getByTestId("fix-chat-archive"));
    await screen.findByTestId("fix-chat-archived");
    expect(api.chatArchive).toHaveBeenCalledExactlyOnceWith({
      conversationId: id,
      expectedRevision: 5,
      commandId: expect.any(String),
    });
    expect(screen.queryByTestId("fix-chat-send")).toBeNull();
  });
  it("reads older turns by cursor without duplicating or sending them, refreshes external changes", async () => {
    const { api, open, setView } = fixture();
    setView({
      session: { ...initial, revision: 6, requiresHistory: true },
      turns: [turn(3)],
      nextBefore: 3,
    });
    await open();
    api.chatGet.mockResolvedValueOnce({
      session: { ...initial, revision: 6, requiresHistory: true },
      turns: [turn(1), turn(2)],
    });
    fireEvent.click(screen.getByTestId("fix-chat-earlier"));
    await screen.findByTestId("fix-chat-turn-1");
    expect(api.chatGet).toHaveBeenCalledWith({ conversationId: id, before: 3, limit: 20 });
    expect(
      within(screen.getByTestId("fix-chat-turns"))
        .getAllByTestId(/^fix-chat-turn-\d+$/)
        .map((el) => el.dataset.testid),
    ).toEqual(["fix-chat-turn-1", "fix-chat-turn-2", "fix-chat-turn-3"]);
    setView({ session: { ...initial, revision: 8, requiresHistory: true }, turns: [turn(4)] });
    fireEvent.click(screen.getByTestId("fix-chat-refresh"));
    await screen.findByTestId("fix-chat-turn-4");
    expect(api.chatSend).not.toHaveBeenCalled();
  });
  it("polls an idle session whose remote turn already settled, preserving older turns and the user's draft", async () => {
    const { open, setView, api } = fixture({ revision: 3, requiresHistory: true }, [turn(1)]);
    await open();
    fireEvent.change(screen.getByTestId("fix-chat-question"), {
      target: { value: "unfinished draft" },
    });
    fireEvent.click(screen.getByTestId("fix-chat-history"));
    setView({
      session: { ...initial, revision: 5, requiresHistory: true },
      turns: [{ ...turn(2), taskRevision: 22 }],
    });
    await screen.findByTestId("fix-chat-turn-2", {}, { timeout: 3500 });
    expect(screen.getByTestId("fix-chat-turn-1")).toBeTruthy();
    expect(screen.getByTestId("fix-chat-turn-2").textContent).toContain("r22");
    expect((screen.getByTestId("fix-chat-question") as HTMLTextAreaElement).value).toBe(
      "unfinished draft",
    );
    expect((screen.getByTestId("fix-chat-history") as HTMLInputElement).checked).toBe(false);
    expect(api.chatSend).not.toHaveBeenCalled();
  });
  it("refuses mismatched task history after a refresh", async () => {
    const { open, setView } = fixture();
    await open();
    setView({ session: { ...initial, taskId: "other" }, turns: [turn(999)] });
    fireEvent.click(screen.getByTestId("fix-chat-refresh"));
    await screen.findAllByRole("alert");
    await waitFor(() =>
      expect((screen.getByTestId("fix-chat-archive") as HTMLButtonElement).disabled).toBe(true),
    );
    expect(screen.queryByTestId("fix-chat-turn-999")).toBeNull();
  });
});
