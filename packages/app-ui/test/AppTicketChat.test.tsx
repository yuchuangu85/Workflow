import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type { BridgeInvokeResult, IpcBridge, TaskView } from "../src/bridge";

vi.mock("../src/components/TicketChatPanel", () => ({
  TicketChatPanel: ({ ticketKey, onClose }: { ticketKey?: string; onClose: () => void }) => (
    <>
      <p>{ticketKey ?? "No ticket context"}</p>
      <button onClick={onClose}>Close chat</button>
    </>
  ),
}));

vi.mock("../src/pages/TicketListPage", () => ({
  TicketListPage: ({ onOpen }: { onOpen: (key: string) => void }) => (
    <button onClick={() => onOpen("MX-1")}>Open ticket</button>
  ),
}));

vi.mock("../src/pages/TicketDetailPage", () => ({
  TicketDetailPage: ({ onBack }: { onBack: () => void }) => (
    <button onClick={onBack}>Back from ticket</button>
  ),
}));

vi.mock("../src/pages/TaskCenterPage", () => ({
  TaskCenterPage: ({ onOpenFlow }: { onOpenFlow: (taskId: string) => void }) => (
    <>
      <button onClick={() => onOpenFlow("task-a")}>Open task A</button>
      <button onClick={() => onOpenFlow("task-b")}>Open task B</button>
    </>
  ),
}));

function shellBridge(getTask?: (taskId: string) => Promise<BridgeInvokeResult>): IpcBridge {
  return {
    invoke: async (channel, payload) => {
      if (channel === "task.get" && getTask) return getTask((payload as { taskId: string }).taskId);
      if (channel === "task.timeline.get") {
        return { ok: true, data: { items: [], nextCursor: 0, highWatermark: 0 } };
      }
      return { ok: true, data: [] };
    },
    on: () => () => undefined,
  };
}

function taskResult(taskId: string, ticketKey: string): BridgeInvokeResult {
  const data: TaskView = {
    taskId,
    ticketKey,
    phase: "DONE",
    status: "COMPLETED",
    nodeIndex: 16,
    updatedAt: "2026-11-25T00:00:00.000Z",
    output: {},
    pending: null,
    group: "done",
    live: false,
  };
  return { ok: true, data };
}

const chatToggle = () => screen.getByRole("button", { name: "AI 聊天" });
const chat = () => within(screen.getByRole("complementary"));

describe("global ticket chat shell", () => {
  it("starts closed, follows ticket detail without closing on navigation, and can be closed", async () => {
    render(<App bridge={shellBridge()} />);
    await act(async () => {});
    const toggle = chatToggle();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe("ticket-chat-aside");
    expect(screen.queryByRole("complementary")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("main").nextElementSibling?.id).toBe("ticket-chat-aside");
    expect(chat().getByText("No ticket context")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open ticket" }));
    });
    expect(chat().getByText("MX-1")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Back from ticket" }));
    });
    expect(chat().getByText("No ticket context")).toBeTruthy();

    fireEvent.click(chat().getByRole("button", { name: "Close chat" }));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("complementary")).toBeNull();
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });

  it("publishes only the loaded Flow ticket and clears it while another task loads", async () => {
    let resolveTaskB!: (result: BridgeInvokeResult) => void;
    const taskB = new Promise<BridgeInvokeResult>((resolve) => {
      resolveTaskB = resolve;
    });
    const getTask = vi.fn(async (taskId: string) =>
      taskId === "task-a" ? taskResult("task-a", "MX-2") : taskB,
    );
    render(<App bridge={shellBridge(getTask)} />);
    fireEvent.click(chatToggle());
    const openTasks = () => {
      fireEvent.click(screen.getByRole("button", { name: "任务中心" }));
    };
    openTasks();
    fireEvent.click(screen.getByRole("button", { name: "Open task A" }));
    expect(await chat().findByText("MX-2")).toBeTruthy();

    openTasks();
    expect(chat().getByText("No ticket context")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open task B" }));
    await waitFor(() => expect(getTask).toHaveBeenCalledWith("task-b"));
    expect(chat().getByText("No ticket context")).toBeTruthy();
    await act(async () => resolveTaskB(taskResult("task-b", "MX-3")));
    expect(chat().getByText("MX-3")).toBeTruthy();
  });

  it("does not forward a Flow view belonging to a different task", async () => {
    const bridge = shellBridge(async () => taskResult("task-b", "MX-3"));
    render(<App bridge={bridge} />);
    fireEvent.click(chatToggle());
    fireEvent.click(screen.getByRole("button", { name: "任务中心" }));
    fireEvent.click(screen.getByRole("button", { name: "Open task A" }));
    await screen.findByRole("heading", { name: /^MX-3 / });
    expect(chat().getByText("No ticket context")).toBeTruthy();
  });
});
