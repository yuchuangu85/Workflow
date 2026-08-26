// S23 历史归档页面：列表筛选、详情展示和工单跳转。
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { ArchivePage } from "../src/pages/ArchivePage";

const task = {
  id: "task:task-401",
  kind: "task" as const,
  taskId: "task-401",
  ticketKey: "MX-401",
  title: "启动崩溃",
  status: "RUNNING",
  phase: "DONE",
  updatedAt: "2026-08-25T10:00:00.000Z",
  live: false as const,
};

const report = {
  id: "report:MX-402:MX-402-analysis-report.md",
  kind: "report" as const,
  ticketKey: "MX-402",
  title: "登录失败",
  status: "Open",
  updatedAt: "2026-08-25T11:00:00.000Z",
  live: false as const,
  reportFormat: "md" as const,
  reportPath: "MX-402/MX-402-analysis-report.md",
};

const htmlReport = {
  id: "report:MX-403:MX-403-analysis-report.html",
  kind: "report" as const,
  ticketKey: "MX-403",
  title: "界面渲染异常",
  status: "Open",
  updatedAt: "2026-08-25T12:00:00.000Z",
  live: false as const,
  reportFormat: "html" as const,
  reportPath: "MX-403/MX-403-analysis-report.html",
};

function makeBridge(): { bridge: IpcBridge; invoke: ReturnType<typeof vi.fn> } {
  const invoke = vi.fn(async (channel: string, payload: unknown) => {
    if (channel === "archive.list") {
      const kind = (payload as { kind?: string }).kind;
      const items = kind === "task" ? [task] : kind === "report" ? [report, htmlReport] : [report, htmlReport, task];
      return { ok: true, data: items };
    }
    if (channel === "archive.get") {
      const id = (payload as { id?: string }).id;
      if (id === task.id) {
        return {
          ok: true,
          data: {
            ...task,
            timeline: [{ ts: "2026-08-25T10:00:00.000Z", action: "node.finished", text: "N14" }],
          },
        };
      }
      if (id === htmlReport.id) {
        return {
          ok: true,
          data: {
            ...htmlReport,
            timeline: [],
            reportContent: "<!doctype html><html><head><style>h1{color:red}</style></head><body><h1>界面渲染异常</h1></body></html>",
          },
        };
      }
      return { ok: true, data: { ...report, timeline: [], reportContent: "# 登录失败复盘" } };
    }
    return { ok: true, data: [] };
  });
  return { bridge: { invoke, on: () => () => undefined }, invoke };
}

describe("ArchivePage（S23）", () => {
  it("加载归档列表，并在筛选后请求对应类型", async () => {
    const { bridge, invoke } = makeBridge();
    render(<ArchivePage bridge={bridge} onOpenTicket={() => undefined} />);

    expect(await screen.findByText("MX-401")).toBeTruthy();
    expect(screen.getByText("MX-402")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "归档任务" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("archive.list", { kind: "task", query: "" }),
    );
    expect(screen.queryByText("MX-402")).toBeNull();
  });

  it("查看任务时间线与报告原文，并可跳转关联工单", async () => {
    const { bridge } = makeBridge();
    const onOpenTicket = vi.fn();
    render(<ArchivePage bridge={bridge} onOpenTicket={onOpenTicket} />);

    fireEvent.click(await screen.findByText("MX-401"));
    expect(await screen.findByText("node.finished")).toBeTruthy();
    expect(screen.getByText("N14")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看工单" }));
    expect(onOpenTicket).toHaveBeenCalledWith("MX-401");

    fireEvent.click(screen.getByRole("button", { name: "复盘报告" }));
    fireEvent.click(await screen.findByText("MX-402"));
    expect(await screen.findByText("# 登录失败复盘")).toBeTruthy();

    fireEvent.click(await screen.findByText("MX-403"));
    const frame = await screen.findByTitle("MX-403 复盘报告");
    expect(frame.getAttribute("srcdoc")).not.toBeNull();
    expect((frame as HTMLIFrameElement).srcdoc).toContain("<h1>界面渲染异常</h1>");
    expect(screen.queryByText("<!doctype html>")).toBeNull();
  });
});
