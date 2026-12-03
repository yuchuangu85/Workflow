// 工单详情页富文本描述渲染：Jira HTML 按渲染结果展示，可切原文，纯文本仍按原样。
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge, TaskView } from "../src/bridge";
import { TicketDetailPage } from "../src/pages/TicketDetailPage";

const JIRA_HTML =
  '<p><span style="font-size:10.5pt; font-weight:bolder">DEFECT DESCRIPTION:</span></p>\n' +
  '<p style="margin-bottom:14px">Home screen grid从4*5更改为5*5后，文件夹的第二屏应用消失</p>\n' +
  "<script>alert(1)</script>";

function detail(descriptionMd: string, comments: unknown[] = []) {
  return {
    key: "MX-1",
    title: "文件夹第二屏应用消失",
    type: "Defect",
    status: "Open",
    priority: "High",
    assignee: null,
    reporter: null,
    project: "MX",
    components: [],
    labels: [],
    fixVersions: [],
    affectsVersions: [],
    descriptionMd,
    environment: null,
    url: "",
    createdAt: null,
    updatedAt: "2026-08-25T00:00:00.000Z",
    attachments: [],
    comments,
  };
}

function bridge(ticketDetail: unknown, tasks: TaskView[] = []): IpcBridge {
  return {
    invoke: vi.fn(async (channel: string) => {
      if (channel === "ticket.get") return { ok: true, data: ticketDetail };
      if (channel === "task.list") return { ok: true, data: tasks };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    }),
    on: vi.fn(() => () => undefined),
  };
}

function renderPage(ticketDetail: unknown, tasks: TaskView[] = []): void {
  render(
    <TicketDetailPage
      bridge={bridge(ticketDetail, tasks)}
      ticketKey="MX-1"
      onBack={() => undefined}
      onOpenFlow={() => undefined}
    />,
  );
}

describe("工单详情页描述渲染", () => {
  it("Jira HTML 描述按 HTML 渲染，样式与脚本被剥离", async () => {
    renderPage(detail(JIRA_HTML));

    const block = await screen.findByLabelText("工单描述");
    // 标签被真正解析，而不是当成纯文本显示出尖括号。
    expect(block.querySelector("p")).toBeTruthy();
    expect(block.textContent).toContain("DEFECT DESCRIPTION:");
    expect(block.textContent).toContain("文件夹的第二屏应用消失");
    expect(block.textContent).not.toContain("<p>");
    expect(block.innerHTML).not.toContain("style=");
    expect(block.querySelector("script")).toBeNull();
    expect(screen.getByText(/已过滤不安全标签/)).toBeTruthy();
  });

  it("可切换查看 HTML 原文再切回渲染结果", async () => {
    renderPage(detail(JIRA_HTML));
    fireEvent.click(await screen.findByRole("button", { name: "切换描述原文" }));

    // 原文视图里能看到标签本身。
    await waitFor(() => expect(screen.getByText(/<span style=/)).toBeTruthy());
    expect(screen.queryByLabelText("工单描述")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "切换描述原文" }));
    await waitFor(() => expect(screen.getByLabelText("工单描述")).toBeTruthy());
  });

  it("纯文本描述保持原样，不出现 HTML 切换入口", async () => {
    renderPage(detail("1.桌面存在超过一屏内容的文件夹\n2.长按桌面空白处"));

    const block = await screen.findByLabelText("工单描述");
    expect(block.textContent).toContain("1.桌面存在超过一屏内容的文件夹");
    expect(screen.queryByRole("button", { name: "切换描述原文" })).toBeNull();
  });

  it("空描述显示占位文案", async () => {
    renderPage(detail(""));
    expect(await screen.findByText("（无描述）")).toBeTruthy();
  });

  it("评论体是 HTML 时同样净化后渲染", async () => {
    renderPage(
      detail("纯文本描述", [
        { id: "c1", author: "马志欣", created: "2026-08-25", body: "<p><b>已复现</b></p>" },
      ]),
    );

    const comment = await screen.findByLabelText("评论内容");
    expect(comment.querySelector("b")?.textContent).toBe("已复现");
  });
  it("恢复转人工后提示新建任务且不显示重试", async () => {
    renderPage(detail("纯文本描述"), [
      {
        taskId: "task-manual",
        ticketKey: "MX-1",
        phase: "FAILED",
        status: "PAUSED",
        nodeIndex: 4,
        updatedAt: "2026-09-14T00:00:00.000Z",
        output: { recovery: { state: "manual_required" } },
        pending: null,
        group: "failed",
        live: true,
      },
    ]);

    expect(await screen.findByText("需人工核对后新建任务")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "重试" })).toBeNull();
  });

  it("创建任务失败时展示明确错误，不静默吞掉 rejected Promise", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "ticket.get") return { ok: true, data: detail("纯文本描述") };
      if (channel === "task.list") return { ok: true, data: [] };
      if (channel === "task.create") {
        return { ok: false, error: { code: "E_CONFLICT", message: "该工单已有运行中的任务" } };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    render(
      <TicketDetailPage
        bridge={{ invoke, on: () => () => undefined }}
        ticketKey="MX-1"
        onBack={vi.fn()}
        onOpenFlow={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "开始分析" }));
    expect((await screen.findByRole("alert")).textContent).toContain("该工单已有运行中的任务");
  });

  it("只读入口将宿主拒绝显示为错误，不回退到旧流程", async () => {
    const onOpenFlow = vi.fn();
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "ticket.get") return { ok: true, data: detail("纯文本描述") };
      if (channel === "task.list") return { ok: true, data: [] };
      if (channel === "task.create") {
        return { ok: false, error: { code: "E_VALIDATION", message: "当前宿主不支持只读分析" } };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    render(<TicketDetailPage bridge={{ invoke, on: () => () => undefined }}
      ticketKey="MX-1" onBack={vi.fn()} onOpenFlow={onOpenFlow} />);

    const button = await screen.findByRole("button", { name: "Jira Agent 分析（只读）" });
    fireEvent.click(button);
    expect((await screen.findByRole("alert")).textContent).toContain("当前宿主不支持只读分析");
    expect(invoke.mock.calls.filter(([channel]) => channel === "task.create")).toEqual([
      ["task.create", { key: "MX-1", execution: { mode: "analysis-only", commandId: expect.any(String) } }],
    ]);
    expect(invoke).not.toHaveBeenCalledWith("fix.start", expect.anything());
    expect(onOpenFlow).not.toHaveBeenCalled();
  });

  it("重试失败时展示明确错误并保留任务卡", async () => {
    const failedTask: TaskView = {
      taskId: "task-failed-error",
      ticketKey: "MX-1",
      phase: "FAILED",
      status: "RUNNING",
      nodeIndex: 4,
      updatedAt: "2026-09-14T00:00:00.000Z",
      output: {},
      pending: null,
      group: "failed",
      live: true,
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "ticket.get") return { ok: true, data: detail("纯文本描述") };
      if (channel === "task.list") return { ok: true, data: [failedTask] };
      if (channel === "task.retry") {
        return { ok: false, error: { code: "E_TASK_STATE", message: "任务仍在收尾，暂不能重试" } };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    render(
      <TicketDetailPage
        bridge={{ invoke, on: () => () => undefined }}
        ticketKey="MX-1"
        onBack={vi.fn()}
        onOpenFlow={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "重试" }));
    expect((await screen.findByRole("alert")).textContent).toContain("任务仍在收尾，暂不能重试");
    expect(screen.getByText("当前: FAILED（RUNNING）")).toBeTruthy();
  });

  it("刷新会真实回查 Jira 状态并重新读取详情", async () => {
    let refreshed = false;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "ticket.get") {
        return {
          ok: true,
          data: { ...detail("纯文本描述"), status: refreshed ? "Resolved" : "Open" },
        };
      }
      if (channel === "task.list") return { ok: true, data: [] };
      if (channel === "ticket.refreshStatus") {
        refreshed = true;
        return { ok: true, data: { key: "MX-1", status: "Resolved" } };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    render(
      <TicketDetailPage
        bridge={{ invoke, on: () => () => undefined }}
        ticketKey="MX-1"
        onBack={vi.fn()}
        onOpenFlow={vi.fn()}
      />,
    );

    expect(await screen.findByText("Open")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText("Resolved")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("ticket.refreshStatus", { key: "MX-1" });
  });

  it("Jira 状态刷新失败时保留详情并明确提示缓存可能过期", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "ticket.get") return { ok: true, data: detail("纯文本描述") };
      if (channel === "task.list") return { ok: true, data: [] };
      if (channel === "ticket.refreshStatus") {
        return { ok: false, error: { code: "E_SERVER", message: "Jira 网络不可用" } };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    render(
      <TicketDetailPage
        bridge={{ invoke, on: () => () => undefined }}
        ticketKey="MX-1"
        onBack={vi.fn()}
        onOpenFlow={vi.fn()}
      />,
    );

    expect(await screen.findByText("Open")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    const warning = await screen.findByRole("alert");
    expect(warning.textContent).toContain("Jira 状态刷新失败：Jira 网络不可用");
    expect(warning.textContent).toContain("本地缓存数据，可能已过期");
    expect(screen.getByText("Open")).toBeTruthy();
  });

  it("普通失败任务仍显示重试", async () => {
    renderPage(detail("纯文本描述"), [
      {
        taskId: "task-failed",
        ticketKey: "MX-1",
        phase: "FAILED",
        status: "RUNNING",
        nodeIndex: 4,
        updatedAt: "2026-09-14T00:00:00.000Z",
        output: {},
        pending: null,
        group: "failed",
        live: true,
      },
    ]);

    expect(await screen.findByRole("button", { name: "重试" })).toBeTruthy();
  });

});
