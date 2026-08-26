// 任务中心页测试（UI §2 分组 / §8.1 双徽标 / §5 操作列 / task-pause-abort-resume §4 中止确认）。
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BridgeInvokeResult, IpcBridge, TaskView } from "../src/bridge";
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

function makeBridge(rows: TaskView[], extra?: (channel: string, payload: unknown) => unknown) {
  const invoke = vi.fn(async (channel: string, payload: unknown): Promise<BridgeInvokeResult> => {
    const custom = extra?.(channel, payload);
    if (custom !== undefined) return custom as BridgeInvokeResult;
    if (channel === "task.list") return { ok: true, data: rows };
    return { ok: true, data: { ok: true } };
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
    for (const label of ["分析中", "待审批", "失败"]) {
      expect(within(table).getByText(label)).toBeTruthy();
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
    fireEvent.click(screen.getByRole("button", { name: "进入分析流程" }));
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

  it("暂停任务后重新拉取列表", async () => {
    const { bridge, invoke } = makeBridge([view({})]);
    render(<TaskCenterPage bridge={bridge} onOpenFlow={vi.fn()} onOpenTicket={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "暂停" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("task.pause", { taskId: "t1" }));
    // 操作成功后必须重取列表，否则徽标停在旧状态。
    await waitFor(() =>
      expect(invoke.mock.calls.filter((c) => c[0] === "task.list").length).toBeGreaterThan(1),
    );
  });

  it("中止需要填写原因并二次确认后才发请求", async () => {
    const { bridge, invoke } = makeBridge([view({})]);
    render(<TaskCenterPage bridge={bridge} onOpenFlow={vi.fn()} onOpenTicket={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "中止" }));
    const confirm = screen.getByRole<HTMLButtonElement>("button", { name: "确认中止" });
    // 原因为空时不允许提交（ABORTED 是终态，原因入审计）。
    expect(confirm.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("中止原因"), { target: { value: "需求变更" } });
    fireEvent.click(screen.getByRole("button", { name: "确认中止" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("task.abort", { taskId: "t1", reason: "需求变更" }),
    );
  });

  it("归档任务只可查看，控制类按钮不渲染", async () => {
    const { bridge } = makeBridge([view({ live: false, phase: "FAILED", group: "failed" })]);
    render(<TaskCenterPage bridge={bridge} onOpenFlow={vi.fn()} onOpenTicket={vi.fn()} />);

    expect(await screen.findByRole("button", { name: "查看" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "中止" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });

  it("操作失败显示错误而不是静默", async () => {
    const { bridge } = makeBridge([view({})], (channel) =>
      channel === "task.pause"
        ? { ok: false, error: { code: "E_NOT_FOUND", message: "任务不存在: t1" } }
        : undefined,
    );
    render(<TaskCenterPage bridge={bridge} onOpenFlow={vi.fn()} onOpenTicket={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "暂停" }));
    expect((await screen.findByText(/任务不存在/)).className).toBe("error-message");
  });

  it("列表为空时给出去工单中心的引导", async () => {
    const { bridge } = makeBridge([]);
    render(<TaskCenterPage bridge={bridge} onOpenFlow={vi.fn()} onOpenTicket={vi.fn()} />);

    expect(await screen.findByText(/暂无任务/)).toBeTruthy();
  });
});
