import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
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

  it("默认显示 MCP 查询，并可切换至 Jira 条件查询", () => {
    const bridge: IpcBridge = {
      invoke: async (channel) =>
        channel === "jiraMcp.getConfig"
          ? { ok: true, data: { configured: true } }
          : { ok: true, data: [] },
      on: () => () => undefined,
    };
    render(<TicketListPage bridge={bridge} onOpen={vi.fn()} onStartTask={vi.fn()} />);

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
