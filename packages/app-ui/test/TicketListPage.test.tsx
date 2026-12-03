import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BridgeInvokeResult, IpcBridge } from "../src/bridge";
import { TicketListPage } from "../src/pages/TicketListPage";

describe("工单中心 Jira MCP 必填门禁", () => {
  it("未配置时显示阻断提示并禁用远程操作", async () => {
    const bridge: IpcBridge = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === "ticket.searchLocal") return { ok: true, data: [] };
        if (channel === "jiraMcp.getConfig") {
          return { ok: true, data: { configured: false, config: null } };
        }
        return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
      }),
      on: () => () => undefined,
    };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);
    expect((await screen.findByRole("alert")).textContent).toContain("需要配置 Jira MCP");
    fireEvent.click(screen.getByRole("button", { name: "Jira 条件查询" }));
    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "增量拉取" }).disabled).toBe(
        true,
      ),
    );
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "批量导入" }).disabled).toBe(true);
  });

  it("MCP 状态变化时重读 Jira 配置，移除服务器后重新阻断远程查询", async () => {
    let configured = true;
    let statusChanged: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const bridge: IpcBridge = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured } };
        return { ok: true, data: [] };
      }),
      on: (topic, listener) => {
        if (topic === "mcp.status_changed") {
          statusChanged = () => listener({});
          return unsubscribe;
        }
        return () => undefined;
      },
    };
    const { unmount } = render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("自然语言查询"), { target: { value: "登录问题" } });
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "MCP 自然语言查询" }).disabled).toBe(false));
    configured = false;
    await act(async () => statusChanged?.());
    expect(await screen.findByText("需要配置 Jira MCP")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "MCP 自然语言查询" }).disabled).toBe(true);
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("批量导入把勾选工单送到主进程并回显导入结果", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.searchNaturalLanguage") {
        return {
          ok: true,
          data: [
            { key: "MX-10", title: "登录失败", status: "Open", source: "jira" },
            { key: "MX-11", title: "登录超时", status: "Open", source: "jira" },
          ],
        };
      }
      if (channel === "ticket.import") {
        return { ok: true, data: { imported: ["MX-10", "MX-11"], failed: [] } };
      }
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);

    fireEvent.change(screen.getByLabelText("自然语言查询"), { target: { value: "登录问题" } });
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "MCP 自然语言查询" }).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "MCP 自然语言查询" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "选择 MX-10" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 MX-11" }));

    fireEvent.click(screen.getByRole("button", { name: "批量导入" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("ticket.import", { keys: ["MX-10", "MX-11"] }),
    );
    expect(await screen.findByRole("status")).toHaveProperty(
      "textContent",
      "已导入 2 条工单到本地库",
    );
    // MCP 查询区导入后按原文重查，回填本地状态。
    await waitFor(() =>
      expect(
        invoke.mock.calls.filter(([channel]) => channel === "ticket.searchNaturalLanguage"),
      ).toHaveLength(2),
    );
  });

  it("部分导入失败时列出失败单号", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.searchNaturalLanguage") {
        return {
          ok: true,
          data: [
            { key: "MX-10", title: "登录失败", status: "Open", source: "jira" },
            { key: "MX-11", title: "登录超时", status: "Open", source: "jira" },
          ],
        };
      }
      if (channel === "ticket.import") {
        return { ok: true, data: { imported: ["MX-10"], failed: ["MX-11"] } };
      }
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);

    fireEvent.change(screen.getByLabelText("自然语言查询"), { target: { value: "登录问题" } });
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "MCP 自然语言查询" }).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "MCP 自然语言查询" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "选择 MX-11" }));
    fireEvent.click(screen.getByRole("button", { name: "批量导入" }));

    expect(await screen.findByRole("status")).toHaveProperty(
      "textContent",
      "已导入 1 条，1 条失败：MX-11",
    );
  });

  it("导入失败时显示错误且不显示成功提示", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.searchNaturalLanguage") {
        return {
          ok: true,
          data: [{ key: "MX-10", title: "登录失败", status: "Open", source: "jira" }],
        };
      }
      if (channel === "ticket.import") {
        return { ok: false, error: { code: "E_VALIDATION", message: "导入通道不可用" } };
      }
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);

    fireEvent.change(screen.getByLabelText("自然语言查询"), { target: { value: "登录问题" } });
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "MCP 自然语言查询" }).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "MCP 自然语言查询" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "选择 MX-10" }));
    fireEvent.click(screen.getByRole("button", { name: "批量导入" }));

    expect(await screen.findByText("导入通道不可用")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });


  it("批量开始展示按输入顺序返回的部分失败", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.searchNaturalLanguage") {
        return {
          ok: true,
          data: [
            { key: "MX-10", title: "登录失败", status: "Open", source: "jira" },
            { key: "MX-11", title: "登录超时", status: "Open", source: "jira" },
          ],
        };
      }
      if (channel === "task.queue") {
        return {
          ok: true,
          data: {
            queued: ["task-10"],
            results: [
              { key: "MX-10", ok: true, taskId: "task-10" },
              { key: "MX-11", ok: false, error: { code: "E_CONFLICT", message: "已有任务" } },
            ],
          },
        };
      }
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);

    fireEvent.change(screen.getByLabelText("自然语言查询"), { target: { value: "登录问题" } });
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "MCP 自然语言查询" }).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "MCP 自然语言查询" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "选择 MX-10" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "选择 MX-11" }));
    fireEvent.click(screen.getByRole("button", { name: "批量开始" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("task.queue", { keys: ["MX-10", "MX-11"] }),
    );
    expect(await screen.findByRole("status")).toHaveProperty(
      "textContent",
      "已排队 1 条，1 条失败：MX-11：已有任务",
    );
    expect(screen.getByText("排队中")).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "选择 MX-10" }).checked).toBe(
      false,
    );
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "选择 MX-11" }).checked).toBe(
      true,
    );
  });

  it("展示 Jira 与本地双徽标，并按本地任务分组筛选", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.searchNaturalLanguage") {
        return {
          ok: true,
          data: [
            {
              key: "MX-20",
              title: "正在分析的工单",
              status: "Open",
              source: "jira",
              localStatus: "active",
              localPhase: "ANALYZING",
              localTaskStatus: "RUNNING",
            },
            {
              key: "MX-21",
              title: "失败的工单",
              status: "Open",
              source: "jira",
              localStatus: "failed",
              localPhase: "FAILED",
              localTaskStatus: "FAILED",
            },
          ],
        };
      }
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);

    fireEvent.change(screen.getByLabelText("自然语言查询"), { target: { value: "任务状态" } });
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "MCP 自然语言查询" }).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "MCP 自然语言查询" }));

    const activeRow = (await screen.findByRole("button", { name: "MX-20" })).closest("tr");
    expect(activeRow?.textContent).toContain("Open");
    expect(activeRow?.textContent).toContain("分析中");

    fireEvent.change(screen.getByLabelText("分组"), { target: { value: "failed" } });
    expect(screen.queryByRole("button", { name: "MX-20" })).toBeNull();
    const failedRow = screen.getByRole("button", { name: "MX-21" }).closest("tr");
    expect(failedRow?.textContent).toContain("Open");
    expect(failedRow?.textContent).toContain("失败");
  });

  it("默认显示 MCP 查询，并可切换至 Jira 条件查询", async () => {
    const bridge: IpcBridge = {
      invoke: async (channel) =>
        channel === "jiraMcp.getConfig"
          ? { ok: true, data: { configured: true } }
          : { ok: true, data: [] },
      on: () => () => undefined,
    };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);
    // 等 jiraMcp.getConfig 落地，避免断言期间发生游离的状态更新。
    await act(async () => {});

    expect(screen.getByRole("button", { name: "MCP 查询" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByLabelText("自然语言查询")).toBeTruthy();
    expect(screen.queryByLabelText("Jira 项目 Key")).toBeNull();
    expect(screen.queryByLabelText("模块名称")).toBeNull();
    expect(screen.queryByLabelText("工单关键字")).toBeNull();
    expect(screen.queryByRole("button", { name: "筛选" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重复查找" })).toBeNull();
    expect(screen.queryByRole("button", { name: "增量拉取" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Jira 条件查询" }));
    expect(screen.getByRole("button", { name: "Jira 条件查询" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getByLabelText("模块名称")).toBeTruthy();
    expect(screen.queryByLabelText("自然语言查询")).toBeNull();
    expect(screen.getByRole("button", { name: "筛选" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "重复查找" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "增量拉取" })).toBeTruthy();
  });

  it("通过 MCP 将自然语言查询原文发送给主进程", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.searchNaturalLanguage") {
        return {
          ok: true,
          data: [{ key: "MX-10", title: "本周登录问题", status: "Open", source: "jira" }],
        };
      }
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);

    fireEvent.change(screen.getByLabelText("自然语言查询"), {
      target: { value: "查询本周我负责的高优先级登录问题" },
    });
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "MCP 自然语言查询" }).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "MCP 自然语言查询" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("ticket.searchNaturalLanguage", {
        query: "查询本周我负责的高优先级登录问题",
      }),
    );
    expect(await screen.findByText("MX-10")).toBeTruthy();
  });

  it("提示弹窗选中模板后填入输入框且不自动查询", async () => {
    const invoke = vi.fn(async (channel: string) =>
      channel === "jiraMcp.getConfig"
        ? { ok: true, data: { configured: true } }
        : { ok: true, data: [] },
    );
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "查询提示" }));
    const dialog = screen.getByRole("dialog", { name: "查询提示" });
    expect(dialog).toBeTruthy();
    // 分组标题与模板都要出现，用户才能扫读挑选。
    expect(screen.getByRole("heading", { name: "我的工作" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "迭代" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "查询我的 Bug" }));

    expect(screen.getByLabelText<HTMLInputElement>("自然语言查询").value).toBe("查询我的 Bug");
    expect(screen.queryByRole("dialog", { name: "查询提示" })).toBeNull();
    // 只填入不执行：用户可以先改词再回车。
    expect(invoke.mock.calls.some(([channel]) => channel === "ticket.searchNaturalLanguage")).toBe(
      false,
    );
  });

  it("提示弹窗支持 Escape 关闭，且只在 MCP 查询区提供入口", async () => {
    const invoke = vi.fn(async (channel: string) =>
      channel === "jiraMcp.getConfig"
        ? { ok: true, data: { configured: true } }
        : { ok: true, data: [] },
    );
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: "查询提示" }));
    expect(screen.getByRole("dialog", { name: "查询提示" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "查询提示" })).toBeNull();

    // Jira 条件查询区没有自然语言输入，也就不该出现提示入口。
    fireEvent.click(screen.getByRole("button", { name: "Jira 条件查询" }));
    expect(screen.queryByRole("button", { name: "查询提示" })).toBeNull();
  });

  it("按关键字通过 Jira MCP 查询工单列表", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.searchJira") {
        return {
          ok: true,
          data: [{ key: "MX-9", title: "登录失败", status: "Open", source: "jira" }],
        };
      }
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Jira 条件查询" }));
    await waitFor(() => expect(screen.getByLabelText("工单关键字")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("模块名称"), { target: { value: "MX" } });
    fireEvent.change(screen.getByLabelText("工单关键字"), { target: { value: "登录失败" } });
    fireEvent.click(screen.getByRole("button", { name: "查询 Jira 条件" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("ticket.searchJira", {
        mode: "jql",
        projectName: "MX",
        jql: 'project = "MX" AND (text ~ "登录失败") ORDER BY updated DESC',
      }),
    );
    expect(await screen.findByText("MX-9")).toBeTruthy();
  });

  it("按筛选条件通过 Jira MCP 查询工单列表", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.searchJira") return { ok: true, data: [] };
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Jira 条件查询" }));
    fireEvent.change(screen.getByLabelText("模块名称"), { target: { value: "MX" } });
    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    fireEvent.click(screen.getByRole("button", { name: "＋ 添加条件" }));
    fireEvent.click(screen.getByRole("button", { name: "选择状态" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "ASSIGNED" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "READY TO TEST" }));
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "查询 Jira 条件" }).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "查询 Jira 条件" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("ticket.searchJira", {
        mode: "jql",
        projectName: "MX",
        jql: 'project = "MX" AND (status in ("ASSIGNED","READY TO TEST")) ORDER BY updated DESC',
      }),
    );
  });

  it("保存收藏筛选器后显示成功反馈并清空名称", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "filter.save") return { ok: true, data: { id: "filter-1" } };
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Jira 条件查询" }));

    fireEvent.click(screen.getByRole("button", { name: "筛选" }));
    fireEvent.change(screen.getByLabelText("筛选器名称"), {
      target: { value: "我的崩溃单" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("filter.save", {
        name: "我的崩溃单",
        conditions: [],
        logic: "AND",
      }),
    );
    expect(await screen.findByText("筛选器「我的崩溃单」已保存")).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("筛选器名称").value).toBe("");
  });

  it("未输入模块名称时仍可进行条件查询，增量拉取保持禁用", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.searchJira") return { ok: true, data: [] };
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Jira 条件查询" }));

    expect(await screen.findByText(/模块名称、关键字和筛选条件均为可选/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "查询 Jira 条件" }).disabled).toBe(
      false,
    );
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "增量拉取" }).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "查询 Jira 条件" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("ticket.searchJira", {
        mode: "jql",
        projectName: undefined,
        jql: "ORDER BY updated DESC",
      }),
    );
    expect(invoke).not.toHaveBeenCalledWith("ticket.pull", expect.anything());
  });

  it("增量拉取将必填模块名称传给主进程", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.pull") {
        return {
          ok: true,
          data: {
            issues: [],
            nextCursor: null,
            total: 0,
            stats: { fingerprint: "MX:all", totalFetched: 0, finished: true },
          },
        };
      }
      if (channel === "ticket.searchJira") return { ok: true, data: [] };
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Jira 条件查询" }));
    fireEvent.change(screen.getByLabelText("模块名称"), { target: { value: "MX" } });
    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "增量拉取" }).disabled).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "增量拉取" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "ticket.pull",
        expect.objectContaining({ projectName: "MX" }),
      ),
    );
  });

  it("增量拉取中途失败时保留已拉取结果并明确显示部分成功", async () => {
    let pullCalls = 0;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.pull") {
        pullCalls += 1;
        if (pullCalls === 1) {
          return {
            ok: true,
            data: {
              issues: [{ key: "MX-801", title: "第一页工单", status: "Open" }],
              nextCursor: 1,
              total: 2,
              stats: { fingerprint: "MX:all", totalFetched: 1, finished: false },
            },
          };
        }
        return { ok: false, error: { code: "E_SERVER", message: "远端分页断开" } };
      }
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Jira 条件查询" }));
    fireEvent.change(screen.getByLabelText("模块名称"), { target: { value: "MX" } });
    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "增量拉取" }).disabled).toBe(
        false,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "增量拉取" }));
    const error = await screen.findByRole("alert");
    expect(error.textContent).toContain("已拉取 1 条，后续拉取失败：远端分页断开");
    expect(error.textContent).toContain("已保留已拉取结果，可再次点击增量拉取继续");
    expect(screen.getByText("MX-801")).toBeTruthy();
  });

  it("停止拉取时保留当前页，后续从主进程保存的游标续拉", async () => {
    let resolveFirstPull:
      ((value: { ok: true; data: Record<string, unknown> }) => void) | undefined;
    const firstPull = new Promise<{ ok: true; data: Record<string, unknown> }>((resolve) => {
      resolveFirstPull = resolve;
    });
    let pullCalls = 0;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.pull") {
        pullCalls += 1;
        if (pullCalls === 1) return firstPull;
        return {
          ok: true,
          data: {
            issues: [],
            nextCursor: null,
            total: 2,
            stats: { fingerprint: "MX:all", totalFetched: 2, finished: true },
          },
        };
      }
      if (channel === "ticket.searchJira") return { ok: true, data: [] };
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Jira 条件查询" }));
    fireEvent.change(screen.getByLabelText("模块名称"), { target: { value: "MX" } });
    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "增量拉取" }).disabled).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "增量拉取" }));
    fireEvent.click(await screen.findByRole("button", { name: "停止拉取" }));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "正在停止拉取" }).disabled).toBe(
      true,
    );

    resolveFirstPull?.({
      ok: true,
      data: {
        issues: [
          {
            key: "MX-700",
            title: "已保存的分页工单",
            status: "Open",
            type: "Bug",
            priority: "High",
            assignee: "alice",
            updatedAt: "2026-08-24T00:00:00.000Z",
          },
        ],
        nextCursor: 1,
        total: 2,
        stats: { fingerprint: "MX:all", totalFetched: 1, finished: false },
      },
    });

    expect(await screen.findByText("已停止，已保存 1 条；下次将从当前进度继续")).toBeTruthy();
    expect(screen.getByText("MX-700")).toBeTruthy();
    expect(pullCalls).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "增量拉取" }));
    await waitFor(() => expect(pullCalls).toBe(2));
    const pullInvocations = invoke.mock.calls.filter(([channel]) => channel === "ticket.pull");
    expect(pullInvocations[1]).toEqual([
      "ticket.pull",
      expect.objectContaining({ projectName: "MX", cursor: undefined }),
    ]);
  });
});

describe("工单列表开始分析", () => {
  /** MCP 查询区返回一条远程工单（本地库里没有），点它的「开始」触发建任务。 */
  const mcpRows = (channel: string): BridgeInvokeResult | undefined => {
    if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
    if (channel === "ticket.searchNaturalLanguage") {
      return {
        ok: true,
        data: [{ key: "LAUNCHER-22976", title: "文件夹第二屏应用消失", status: "Open" }],
      };
    }
    return undefined;
  };

  async function queryThenClickStart(
    createResult: BridgeInvokeResult,
    onStartTask = vi.fn(),
    action = "开始",
  ): Promise<IpcBridge["invoke"]> {
    const invoke = vi.fn(async (channel: string): Promise<BridgeInvokeResult> => {
      if (channel === "task.create") return createResult;
      return mcpRows(channel) ?? { ok: true, data: [] };
    });
    render(
      <TicketListPage
        bridge={{ invoke, on: () => () => undefined }}
        onOpen={vi.fn()}
        onStartTask={onStartTask}
      />,
    );
    fireEvent.change(screen.getByLabelText("自然语言查询"), { target: { value: "最近的缺陷" } });
    const queryButton = screen.getByRole<HTMLButtonElement>("button", {
      name: "MCP 自然语言查询",
    });
    await waitFor(() => expect(queryButton.disabled).toBe(false));
    fireEvent.click(queryButton);
    fireEvent.click(await screen.findByRole("button", { name: action }));
    return invoke;
  }

  it("创建任务成功后跳转流程页", async () => {
    const onStartTask = vi.fn();
    const invoke = await queryThenClickStart({ ok: true, data: { taskId: "task-1" } }, onStartTask);

    await waitFor(() => expect(onStartTask).toHaveBeenCalledWith("task-1"));
    expect(invoke).toHaveBeenCalledWith("task.create", { key: "LAUNCHER-22976" });
  });

  it("只读入口显式创建分析任务，并使用新任务 ID 导航", async () => {
    const onStartTask = vi.fn();
    const invoke = await queryThenClickStart(
      { ok: true, data: { taskId: "analysis-task" } }, onStartTask, "Jira Agent 分析（只读）",
    );

    await waitFor(() => expect(onStartTask).toHaveBeenCalledWith("analysis-task"));
    expect(invoke).toHaveBeenCalledWith("task.create", {
      key: "LAUNCHER-22976", execution: { mode: "analysis-only", commandId: expect.any(String) },
    });
    expect(invoke).not.toHaveBeenCalledWith("fix.start", expect.anything());
  });

  it("启动中禁用按钮，避免重复建任务", async () => {
    let release: (r: BridgeInvokeResult) => void = () => undefined;
    const pending = new Promise<BridgeInvokeResult>((resolve) => {
      release = resolve;
    });
    const invoke = vi.fn(async (channel: string): Promise<BridgeInvokeResult> => {
      if (channel === "task.create") return pending;
      return mcpRows(channel) ?? { ok: true, data: [] };
    });
    render(
      <TicketListPage
        bridge={{ invoke, on: () => () => undefined }}
        onOpen={vi.fn()}
        onStartTask={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("自然语言查询"), { target: { value: "最近的缺陷" } });
    const queryButton = screen.getByRole<HTMLButtonElement>("button", {
      name: "MCP 自然语言查询",
    });
    await waitFor(() => expect(queryButton.disabled).toBe(false));
    fireEvent.click(queryButton);
    fireEvent.click(await screen.findByRole("button", { name: "开始" }));

    const busy = await screen.findByRole<HTMLButtonElement>("button", { name: "启动中…" });
    expect(busy.disabled).toBe(true);
    fireEvent.click(busy);
    expect(invoke.mock.calls.filter((c) => c[0] === "task.create")).toHaveLength(1);

    await act(async () => {
      release({ ok: true, data: { taskId: "task-2" } });
      await pending;
    });
  });

  it("创建任务失败时显示错误，而不是静默无反应", async () => {
    const onStartTask = vi.fn();
    await queryThenClickStart(
      {
        ok: false,
        error: { code: "E_NOT_FOUND", message: "本地无工单 LAUNCHER-22976，且未配置 Jira 实例" },
      },
      onStartTask,
    );

    expect((await screen.findByText(/未配置 Jira 实例/)).className).toBe("error-message");
    expect(onStartTask).not.toHaveBeenCalled();
  });
});
