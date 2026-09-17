// FlowPage 导出对话框测试（S19：格式单选联动文件名/导出调用/总结卡）。
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge, TaskView } from "../src/bridge";
import { FlowPage } from "../src/pages/FlowPage";

async function actEvent(event: () => void): Promise<void> {
  await act(async () => {
    event();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function makeBridge(view: TaskView): {
  bridge: IpcBridge;
  calls: Array<{ channel: string; payload: unknown }>;
} {
  const calls: Array<{ channel: string; payload: unknown }> = [];
  const bridge: IpcBridge = {
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "task.get") return { ok: true, data: view };
      if (channel === "task.timeline.get") {
        return { ok: true, data: { items: [], nextCursor: 0, highWatermark: 0 } };
      }
      if (channel === "report.export")
        return {
          ok: true,
          data: { path: "/tmp/MX-1-analysis-report.md", fileName: "MX-1-analysis-report.md" },
        };
      return { ok: true, data: {} };
    },
    on: () => () => undefined,
  };
  return { bridge, calls };
}

const baseView: TaskView = {
  taskId: "t1",
  ticketKey: "MX-1",
  phase: "DONE",
  status: "RUNNING",
  nodeIndex: 16,
  updatedAt: "2026-02-04T00:00:00.000Z",
  output: {
    commit: { hash: "a1b2c3d", branch: "fix/MX-1" },
    walkOrder: { status: "Resolved" },
    route: { agents: ["crash-agent"] },
    validation: { passed: true },
  },
  pending: null,
  group: "done",
  live: true,
};

describe("FlowPage 导出（S19）", () => {
  it("导出对话框：格式切换联动文件名 + 导出调用", async () => {
    const { bridge, calls } = makeBridge(baseView);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    await screen.findByText("⤓ 导出报告");
    expect(calls.filter((call) => call.channel === "task.get")).toHaveLength(1);
    expect(calls.filter((call) => call.channel === "task.timeline.get")).toHaveLength(2);
    fireEvent.click(screen.getByText("⤓ 导出报告"));
    expect(await screen.findByText("导出报告")).toBeTruthy();
    const nameInput = screen.getByLabelText("导出文件名") as HTMLInputElement;
    expect(nameInput.value).toBe("MX-1-analysis-report.md");
    fireEvent.click(screen.getByText("HTML（自包含单文件）"));
    expect((screen.getByLabelText("导出文件名") as HTMLInputElement).value).toBe(
      "MX-1-analysis-report.html",
    );
    await actEvent(() => fireEvent.click(screen.getByText("导出")));
    await vi.waitFor(() => {
      expect(calls.some((c) => c.channel === "report.export")).toBe(true);
    });
    const exp = calls.find((c) => c.channel === "report.export");
    expect(exp?.payload).toMatchObject({ taskId: "t1", format: "html" });

    expect(await screen.findByRole("button", { name: "打开报告" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开报告位置" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开报告" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "app.openPath",
        payload: { path: "/tmp/MX-1-analysis-report.md", reveal: false },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "打开报告位置" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "app.openPath",
        payload: { path: "/tmp/MX-1-analysis-report.md", reveal: true },
      });
    });
  });

  it("DONE 总结卡：一键复制复盘报告", async () => {
    const { bridge } = makeBridge(baseView);
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    expect(await screen.findByText("任务完成总结")).toBeTruthy();
    await actEvent(() => fireEvent.click(screen.getByText("一键复制复盘报告")));
    await vi.waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        [
          "【复盘报告】MX-1",
          "Agent: crash-agent",
          "最终 commit: a1b2c3d（fix/MX-1）",
          "Jira 新状态: Resolved",
          "验证结论: 通过",
        ].join("\n"),
      );
    });
  });
});
