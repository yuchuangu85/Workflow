// FlowPage 导出对话框测试（S19：格式单选联动文件名/导出调用/总结卡）。
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BridgeInvokeResult, IpcBridge, TaskView } from "../src/bridge";
import { FlowPage } from "../src/pages/FlowPage";

// jsdom does not implement the modal dialog methods.
if (!HTMLDialogElement.prototype.showModal) {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { value(this: HTMLDialogElement) { this.open = true; }, configurable: true },
    close: { value(this: HTMLDialogElement) { this.open = false; }, configurable: true },
  });
}

async function actEvent(event: () => void): Promise<void> {
  await act(async () => {
    event();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const reportConfig = (format?: "md" | "html"): BridgeInvokeResult => ({
  ok: true,
  data: { root: "/tmp", configured: true, ...(format ? { format } : {}) },
});

function makeBridge(view: TaskView, getConfig = async () => reportConfig("md")): {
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
      if (channel === "report.preview") return { ok: true, data: { markdown: "# MX-1 分析报告\n\n报告正文\n\n`<div>堆栈片段</div>`" } };
      if (channel === "report.getConfig") return getConfig();
      if (channel === "report.export") {
        const { fileName } = payload as { fileName: string };
        return { ok: true, data: { path: "/tmp/" + fileName, fileName } };
      }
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
  it("查看报告在导出报告前，只读预览当前任务的报告", async () => {
    const { bridge, calls } = makeBridge(baseView);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    const download = await screen.findByRole("button", { name: /导出报告/ });
    const view = screen.getByRole("button", { name: "查看报告" });
    expect(view.nextElementSibling).toBe(download);
    expect(calls.some(({ channel }) => channel === "report.preview")).toBe(false);

    fireEvent.click(view);
    expect(await screen.findByRole("dialog", { name: "查看报告" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: "MX-1 分析报告" })).toBeTruthy();
    expect(screen.getByText("报告正文")).toBeTruthy();
    expect(screen.getByText("<div>堆栈片段</div>")).toBeTruthy();
    expect(calls).toContainEqual({ channel: "report.preview", payload: { taskId: "t1" } });
    expect(calls.some(({ channel }) => channel === "report.getConfig" || channel === "report.export" || channel === "app.openPath")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("导出对话框：格式切换联动文件名 + 导出调用", async () => {
    const { bridge, calls } = makeBridge(baseView);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    await screen.findByText("⤓ 导出报告");
    expect(calls.filter((call) => call.channel === "task.get")).toHaveLength(1);
    expect(calls.filter((call) => call.channel === "task.timeline.get")).toHaveLength(2);
    fireEvent.click(screen.getByText("⤓ 导出报告"));
    expect(await screen.findByText("导出报告")).toBeTruthy();
    const nameInput = screen.getByLabelText("导出文件名") as HTMLInputElement;
    await waitFor(() => expect(nameInput.value).toBe("MX-1-analysis-report.md"));
    expect((screen.getByRole("radio", { name: "Markdown" }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByText("HTML（自包含单文件）"));
    expect((screen.getByLabelText("导出文件名") as HTMLInputElement).value).toBe(
      "MX-1-analysis-report.html",
    );
    await actEvent(() => fireEvent.click(screen.getByText("导出")));
    await vi.waitFor(() => {
      expect(calls.some((c) => c.channel === "report.export")).toBe(true);
    });
    const exp = calls.find((c) => c.channel === "report.export");
    expect(exp?.payload).toEqual({ taskId: "t1", format: "html", fileName: "MX-1-analysis-report.html" });

    expect(await screen.findByRole("button", { name: "打开报告" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "打开报告位置" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开报告" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "app.openPath",
        payload: { path: "/tmp/MX-1-analysis-report.html", reveal: false },
      });
    });
    fireEvent.click(screen.getByRole("button", { name: "打开报告位置" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "app.openPath",
        payload: { path: "/tmp/MX-1-analysis-report.html", reveal: true },
      });
    });
  });

  it.each([
    ["旧配置", async () => reportConfig()],
    ["配置读取失败", async () => ({ ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: "unavailable" } })],
    ["配置 IPC 拒绝", async () => { throw new Error("unavailable"); }],
  ])("%s 时使用 HTML 默认值", async (_, getConfig) => {
    const { bridge, calls } = makeBridge(baseView, getConfig);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    const open = await screen.findByRole("button", { name: "⤓ 导出报告" });
    await actEvent(() => fireEvent.click(open));
    expect((screen.getByRole("radio", { name: /HTML/ }) as HTMLInputElement).checked).toBe(true);
    const exportButton = screen.getByRole<HTMLButtonElement>("button", { name: "导出" });
    expect(exportButton.disabled).toBe(false);
    await actEvent(() => fireEvent.click(exportButton));
    expect(calls).toContainEqual({
      channel: "report.export",
      payload: { taskId: "t1", format: "html", fileName: "MX-1-analysis-report.html" },
    });
  });

  it("等待配置时禁止直接导出，手动选择和文件名不会被迟到的配置覆盖", async () => {
    let resolveConfig!: (config: BridgeInvokeResult) => void;
    const config = new Promise<BridgeInvokeResult>((resolve) => { resolveConfig = resolve; });
    const { bridge, calls } = makeBridge(baseView, () => config);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "⤓ 导出报告" }));
    const exportButton = screen.getByRole<HTMLButtonElement>("button", { name: "导出" });
    expect(exportButton.disabled).toBe(true);
    fireEvent.click(exportButton);
    expect(calls.some(({ channel }) => channel === "report.export")).toBe(false);
    fireEvent.click(screen.getByRole("radio", { name: /HTML/ }));
    expect(exportButton.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText("导出文件名"), { target: { value: "custom.html" } });
    await actEvent(() => resolveConfig(reportConfig("md")));
    await actEvent(() => fireEvent.click(exportButton));
    expect(calls).toContainEqual({
      channel: "report.export",
      payload: { taskId: "t1", format: "html", fileName: "custom.html" },
    });
  });

  it("每次打开读取配置，忽略前一次弹窗的配置结果", async () => {
    let resolveFirst!: (config: BridgeInvokeResult) => void;
    const first = new Promise<BridgeInvokeResult>((resolve) => { resolveFirst = resolve; });
    const getConfig = vi.fn(async () => reportConfig("md")).mockReturnValueOnce(first);
    const { bridge } = makeBridge(baseView, getConfig);
    render(<FlowPage bridge={bridge} taskId="t1" onBack={vi.fn()} />);
    const open = await screen.findByRole("button", { name: "⤓ 导出报告" });
    fireEvent.click(open);
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await actEvent(() => fireEvent.click(open));
    await actEvent(() => resolveFirst(reportConfig("html")));
    expect(getConfig).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText<HTMLInputElement>("导出文件名").value).toBe("MX-1-analysis-report.md");
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Markdown" }).checked).toBe(true);
  });

  it("只读分析完成后保留宿主预览和导出，不显示修复总结", async () => {
    const { bridge, calls } = makeBridge({
      ...baseView,
      output: { analysisWorkflow: {
        version: 1, status: "completed", stage: "complete",
        result: {
          mode: "offline", summary: "Crash 证据摘要", report: "宿主提供的报告",
          categories: ["crash"], evidence: [{ id: "log-1", fileName: "crash.log", sha256: "a".repeat(64), lineCount: 20 }],
        },
      } },
    });
    const onBack = vi.fn();
    render(<FlowPage bridge={bridge} taskId="t1" onBack={onBack} />);
    expect(await screen.findByText("分析完成")).toBeTruthy();
    expect(screen.getByText("Jira Agent 分析（只读）")).toBeTruthy();
    expect(screen.getByText("离线证据摘要")).toBeTruthy();
    expect(screen.getByText("Crash 证据摘要")).toBeTruthy();
    expect(screen.getByText("分类：crash")).toBeTruthy();
    expect(screen.getByText("证据文件：1")).toBeTruthy();
    expect(screen.getByText("N3 日志分析")).toBeTruthy();
    expect(screen.queryByText("N5 源码定位")).toBeNull();
    expect(screen.queryByText("N16 同步走单")).toBeNull();
    expect(screen.queryByText("任务完成总结")).toBeNull();
    expect(screen.queryByRole("button", { name: /暂停|继续执行|中止|重试/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "查看报告" }));
    expect(await screen.findByRole("heading", { name: "MX-1 分析报告" })).toBeTruthy();
    expect(calls).toContainEqual({ channel: "report.preview", payload: { taskId: "t1" } });
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await actEvent(() => fireEvent.click(screen.getByRole("button", { name: "⤓ 导出报告" })));
    await actEvent(() => fireEvent.click(screen.getByRole("button", { name: "导出" })));
    expect(calls.find(({ channel }) => channel === "report.export")?.payload).toMatchObject({ taskId: "t1", format: "md" });
    fireEvent.click(screen.getByRole("button", { name: /回列表/ }));
    expect(onBack).toHaveBeenCalledOnce();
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
