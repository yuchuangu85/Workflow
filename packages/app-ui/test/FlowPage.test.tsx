// 流程可视化页组件测试（S17：管道渲染/审批弹窗/approve 调用）。
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BridgeInvokeResult, IpcBridge, TaskView } from "../src/bridge";
import { FlowPage } from "../src/pages/FlowPage";

function makeBridge(
  view: TaskView,
  extra?: (channel: string, payload: unknown) => BridgeInvokeResult | undefined,
): {
  bridge: IpcBridge;
  calls: Array<{ channel: string; payload: unknown }>;
} {
  const calls: Array<{ channel: string; payload: unknown }> = [];
  const bridge: IpcBridge = {
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      const custom = extra?.(channel, payload);
      if (custom !== undefined) return custom;
      if (channel === "task.get") return { ok: true, data: view };
      return { ok: true, data: {} };
    },
    on: () => () => undefined,
  };
  return { bridge, calls };
}

const baseView: TaskView = {
  taskId: "t1",
  ticketKey: "MX-1",
  phase: "PLAN_READY",
  status: "RUNNING",
  nodeIndex: 6,
  updatedAt: "2026-02-04T00:00:00.000Z",
  output: { ticket: { key: "MX-1" } },
  pending: { approvalId: "ap1", gate: "G1", payload: { title: "修复方案审批", plan: "dev 占位" } },
  group: "human",
  live: true,
};

describe("FlowPage（S17）", () => {
  it("渲染流程管道 4 阶段全部节点与状态徽标", async () => {
    const { bridge } = makeBridge(baseView);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText("MX-1 分析流程")).toBeTruthy();
    expect(screen.getByText("N1 拉取工单")).toBeTruthy();
    expect(screen.getByText("N16 同步走单")).toBeTruthy();
    expect(screen.getByText("获取")).toBeTruthy();
    expect(screen.getByText("验证走单")).toBeTruthy();
  });

  it("pending 时弹出审批弹窗并可批准", async () => {
    const { bridge, calls } = makeBridge(baseView);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText("修复方案审批（G1）")).toBeTruthy();
    fireEvent.click(screen.getByText("批准"));
    await vi.waitFor(() => {
      expect(calls.some((c) => c.channel === "task.approve")).toBe(true);
    });
    const approve = calls.find((c) => c.channel === "task.approve");
    expect(approve?.payload).toMatchObject({
      taskId: "t1",
      approvalId: "ap1",
      decision: "approve",
    });
  });

  it("G4 走单表单：未选流转禁用批准", async () => {
    const view: TaskView = {
      ...baseView,
      phase: "TRANSITIONING",
      nodeIndex: 15,
      pending: {
        approvalId: "ap4",
        gate: "G4",
        payload: {
          title: "走单",
          transitions: [
            { id: "21", name: "Resolve" },
            { id: "31", name: "Close" },
          ],
        },
      },
    };
    const { bridge, calls } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText("走单（G4）")).toBeTruthy();
    const approveBtn = screen.getByText("批准") as HTMLButtonElement;
    expect(approveBtn.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("目标流转"), { target: { value: "21" } });
    expect((screen.getByText("批准") as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByText("批准"));
    await vi.waitFor(() => {
      expect(calls.some((c) => c.channel === "task.approve")).toBe(true);
    });
  });

  it("失败的运行中任务重试后立即刷新任务视图", async () => {
    const view: TaskView = { ...baseView, pending: null, phase: "FAILED", status: "RUNNING" };
    const { bridge, calls } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    await screen.findByRole("button", { name: "重试" });
    const initialGetCount = calls.filter((call) => call.channel === "task.get").length;
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({ channel: "task.retry", payload: { taskId: "t1" } });
      expect(calls.filter((call) => call.channel === "task.get").length).toBeGreaterThan(initialGetCount);
    });
  });

  it("重试失败时显示错误而不是静默", async () => {
    const view: TaskView = { ...baseView, pending: null, phase: "FAILED", status: "RUNNING" };
    const { bridge } = makeBridge(view, (channel) =>
      channel === "task.retry"
        ? { ok: false, error: { code: "E_TASK_STATE", message: "仅失败任务可重试" } }
        : undefined,
    );
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect((await screen.findByText("仅失败任务可重试")).className).toBe("error-message");
  });

  it("归档失败任务不显示无法执行的重试按钮", async () => {
    const view: TaskView = { ...baseView, pending: null, phase: "FAILED", live: false };
    const { bridge } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);

    await screen.findByText("MX-1 分析流程");
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });

  it("暂停/中止按钮按状态显示", async () => {
    const view: TaskView = { ...baseView, pending: null, status: "PAUSED" };
    const { bridge } = makeBridge(view);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText("▶ 恢复")).toBeTruthy();
    expect(screen.queryByText("⏸ 暂停")).toBeNull();
  });
});
