// 任务中心页测试（UI §2 分组 / §8.1 双徽标 / 状态列 / 查看入口）。
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge, TaskView } from "../src/bridge";
import { TaskCenterPage } from "../src/pages/TaskCenterPage";

function view(over: Partial<TaskView>): TaskView {
  return {
    taskId: "t1",
    ticketKey: "MX-1",
    phase: "ANALYZING",
    status: "RUNNING",
    nodeIndex: 3,
    updatedAt: "2026-08-25T02:00:00.000Z",
    output: {},
    pending: null,
    group: "active",
    live: true,
    ticketTitle: "启动时偶发崩溃",
    jiraStatus: "Open",
    ...over,
  };
}

function makeBridge(rows: TaskView[]) {
  let paused = false;
  const invoke = vi.fn(async (channel: string) => {
    if (channel === "task.list") return { ok: true, data: rows } as const;
    if (channel === "task.pauseQueue") paused = true;
    if (channel === "task.resumeQueue") paused = false;
    if (channel === "task.queueSnapshot") {
      return {
        ok: true,
        data: { paused, maxConcurrentTasks: 3, queued: [], waitingLock: [] },
      } as const;
    }
    return { ok: true, data: { ok: true } } as const;
  });
  const bridge: IpcBridge = { invoke, on: () => () => undefined };
  return { bridge, invoke };
}

describe("任务中心", () => {
  it("渲染双徽标、分组计数并按分组过滤", async () => {
    const rows = [
      view({}),
      view({ taskId: "t2", ticketKey: "MX-2", phase: "REVIEWING", group: "human" }),
      view({ taskId: "t3", ticketKey: "MX-3", phase: "FAILED", group: "failed" }),
    ];
    const { bridge } = makeBridge(rows);
    render(<TaskCenterPage bridge={bridge} onOpenFlow={vi.fn()} onOpenTicket={vi.fn()} />);

    // 双徽标：Jira 状态与本地状态并排（§8.1），三行各一个 Jira 徽标。
    expect(await screen.findAllByText("Open")).toHaveLength(3);
    // 分组标签也叫「失败」，本地状态徽标要在表格里查，别撞到工具栏。
    const table = screen.getByRole("table");
    expect(within(table).getByText("状态")).toBeTruthy();
    expect(within(table).getAllByText("运行中")).toHaveLength(2);
    expect(within(table).getAllByText("失败")).toHaveLength(2);
    for (const label of ["分析中", "待审批", "失败"]) {
      expect(within(table).getAllByText(label).length).toBeGreaterThan(0);
    }

    // 分组标签计数
    const humanTab = screen.getByRole("button", { name: /待人工/ });
    expect(humanTab.textContent).toContain("1");

    fireEvent.click(humanTab);
    expect(screen.getByText("MX-2")).toBeTruthy();
    expect(screen.queryByText("MX-1")).toBeNull();
    expect(screen.queryByText("MX-3")).toBeNull();
  });

  it("等待审批的任务显示门禁号并可进入分析流程页", async () => {
    const onOpenFlow = vi.fn();
    const { bridge } = makeBridge([
      view({
        phase: "REVIEWING",
        group: "human",
        pending: { approvalId: "ap1", gate: "G1", payload: {} },
      }),
    ]);
    render(<TaskCenterPage bridge={bridge} onOpenFlow={onOpenFlow} onOpenTicket={vi.fn()} />);

    expect(await screen.findByText("G1")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看" }));
    expect(onOpenFlow).toHaveBeenCalledWith("t1");
  });

  it("已保存的待审批任务只显示查看，避免暗示可在重启后直接审批", async () => {
    const { bridge } = makeBridge([
      view({
        live: false,
        phase: "COMMITTED",
        group: "human",
        pending: { approvalId: "ap2", gate: "G2", payload: { title: "确认提交" } },
      }),
    ]);
    render(<TaskCenterPage bridge={bridge} onOpenFlow={vi.fn()} onOpenTicket={vi.fn()} />);

    expect(await screen.findByRole("button", { name: "查看" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "审批" })).toBeNull();
  });

  it("所有任务的操作统一为查看并进入分析流程", async () => {
    const onOpenFlow = vi.fn();
    const { bridge } = makeBridge([
      view({ taskId: "t1", status: "RUNNING" }),
      view({ taskId: "t2", phase: "FAILED", status: "ABORTED", group: "failed" }),
      view({ taskId: "t3", phase: "DONE", status: "RUNNING", group: "done" }),
    ]);
    render(<TaskCenterPage bridge={bridge} onOpenFlow={onOpenFlow} onOpenTicket={vi.fn()} />);

    const viewButtons = await screen.findAllByRole("button", { name: "查看" });
    expect(viewButtons).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "进入分析流程" })).toBeNull();
    expect(screen.queryByRole("button", { name: "继续" })).toBeNull();
    expect(screen.queryByRole("button", { name: "暂停" })).toBeNull();
    expect(screen.queryByRole("button", { name: "恢复" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
    expect(screen.queryByRole("button", { name: "中止" })).toBeNull();

    fireEvent.click(viewButtons[0]);
    expect(onOpenFlow).toHaveBeenCalledWith("t1");
  });


  it("排队任务提供队首、移出和暂停动作，全局队列可暂停后恢复", async () => {
    const { bridge, invoke } = makeBridge([
      view({ taskId: "queued-1", queueState: "QUEUED" }),
      view({ taskId: "lock-1", queueState: "WAITING_LOCK" }),
    ]);
    render(<TaskCenterPage bridge={bridge} onOpenFlow={vi.fn()} onOpenTicket={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "暂停队列" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("task.pauseQueue", {}));
    expect(await screen.findByRole("button", { name: "恢复队列" })).toBeTruthy();

    fireEvent.click(screen.getAllByRole("button", { name: "移到队首" })[0]!);
    fireEvent.click(screen.getAllByRole("button", { name: "移出队列" })[0]!);
    fireEvent.click(screen.getAllByRole("button", { name: "暂停排队" })[0]!);
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("task.moveToFront", { taskId: "queued-1" });
      expect(invoke).toHaveBeenCalledWith("task.removeFromQueue", { taskId: "queued-1" });
      expect(invoke).toHaveBeenCalledWith("task.pauseInQueue", { taskId: "queued-1" });
    });
  });

  it("归档任务也通过查看进入分析流程", async () => {
    const onOpenFlow = vi.fn();
    const { bridge } = makeBridge([view({ live: false, phase: "FAILED", group: "failed" })]);
    render(<TaskCenterPage bridge={bridge} onOpenFlow={onOpenFlow} onOpenTicket={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "查看" }));
    expect(onOpenFlow).toHaveBeenCalledWith("t1");
  });

  it("列表为空时给出去工单中心的引导", async () => {
    const { bridge } = makeBridge([]);
    render(<TaskCenterPage bridge={bridge} onOpenFlow={vi.fn()} onOpenTicket={vi.fn()} />);

    expect(await screen.findByText(/暂无任务/)).toBeTruthy();
  });
});
