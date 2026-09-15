// DuplicatePanel 组件测试（S20：查找→结果组→确认动作→克隆对话框）。
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { DuplicatePanel } from "../src/components/DuplicatePanel";

function makeBridge(): { bridge: IpcBridge; calls: Array<{ channel: string; payload: unknown }> } {
  const calls: Array<{ channel: string; payload: unknown }> = [];
  const bridge: IpcBridge = {
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "ticket.duplicate.find") return { ok: true, data: { jobId: "dup_1" } };
      if (channel === "ticket.duplicate.result") {
        return {
          ok: true,
          data: {
            groups: [
              {
                id: "grp_MX-1_MX-2",
                representative: "MX-1",
                members: ["MX-1", "MX-2"],
                confidence: 0.92,
              },
            ],
            decisions: [
              {
                a: "MX-1",
                b: "MX-2",
                relation: "duplicate",
                confidence: 0.92,
                reason: "规则",
                differences: ["版本"],
              },
            ],
            candidates: [],
          },
        };
      }
      if (channel === "ticket.duplicate.confirm") return { ok: true, data: { ok: true } };
      return { ok: true, data: {} };
    },
    on: (topic, handler) => {
      if (topic === "task.progress") {
        // 同步触发完成事件（测试环境避免残留定时器）。
        handler({ jobId: "dup_1", phase: "done", percent: 100, message: "完成：1 组" });
      }
      return () => undefined;
    },
  };
  return { bridge, calls };
}

describe("DuplicatePanel（S20）", () => {
  it("byKey 查找 → 结果组渲染 → 确认重复调用", async () => {
    const { bridge, calls } = makeBridge();
    render(<DuplicatePanel bridge={bridge} mode="byKey" baseKey="MX-1" onClose={vi.fn()} />);
    await act(async () => {
      fireEvent.click(screen.getByText("开始查找"));
    });
    expect(calls.some((c) => c.channel === "ticket.duplicate.find")).toBe(true);
    expect(await screen.findByText(/重复组 #/)).toBeTruthy();
    expect(screen.getByText(/代表: MX-1/)).toBeTruthy();
    expect(screen.getByText(/MX-1 ↔ MX-2: duplicate/)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByText("确认重复（写 duplicate 链接）"));
    });
    await vi.waitFor(() => {
      const confirmCall = calls.find((c) => c.channel === "ticket.duplicate.confirm");
      expect(confirmCall?.payload).toMatchObject({ groupId: "grp_MX-1_MX-2", action: "link" });
    });
  });

  it("克隆对话框预填标题可编辑 → 创建克隆单", async () => {
    const { bridge, calls } = makeBridge();
    render(<DuplicatePanel bridge={bridge} mode="byKey" baseKey="MX-1" onClose={vi.fn()} />);
    await act(async () => {
      fireEvent.click(screen.getByText("开始查找"));
    });
    await screen.findByText(/重复组 #/);
    const cloneBtns = screen.getAllByText("克隆为新单");
    await act(async () => {
      fireEvent.click(cloneBtns[0]);
    });
    expect(screen.getByText("克隆为新单（预填可编辑，UI §5.3）")).toBeTruthy();
    const titleInput = screen.getByLabelText("克隆标题") as HTMLInputElement;
    expect(titleInput.value).toBe("MX-1（克隆）");
    await act(async () => {
      fireEvent.change(titleInput, { target: { value: "MX-1 拆分单" } });
    });
    await act(async () => {
      fireEvent.click(screen.getByText("创建克隆单"));
      await vi.waitFor(() => {
        const confirmCall = calls.find((c) => c.channel === "ticket.duplicate.confirm");
        expect(confirmCall?.payload).toMatchObject({ action: "clone" });
        expect(
          (confirmCall?.payload as { params: { overrides: { summary: string } } }).params.overrides
            .summary,
        ).toBe("MX-1 拆分单");
      });
    });
  });

  it("batch 模式带筛选条件透传", async () => {
    const { bridge, calls } = makeBridge();
    const conditions = [{ id: "c1", field: "project", op: "eq", value: ["MX"] }];
    render(
      <DuplicatePanel
        bridge={bridge}
        mode="batch"
        conditions={conditions}
        logic="AND"
        onClose={vi.fn()}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByText("开始查找"));
    });
    await vi.waitFor(() => {
      const findCall = calls.find((c) => c.channel === "ticket.duplicate.find");
      expect(findCall?.payload).toMatchObject({ mode: "batch" });
    });
  });
});
