import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppLayout } from "../src/components/AppLayout";

describe("AppLayout（S15）", () => {
  it("渲染顶栏/导航/主区域并支持导航切换", async () => {
    const onNavigate = vi.fn();
    render(
      <AppLayout
        bridge={{
          invoke: vi.fn(async (channel: string) =>
            channel === "mcp.list" ? { ok: true, data: [] } : { ok: true, data: {} },
          ),
          on: vi.fn(() => () => undefined),
        }}
        active="工单中心"
        onNavigate={onNavigate}
      >
        <div>主体内容</div>
      </AppLayout>,
    );
    const toolbar = screen.getByRole("banner");
    expect(within(toolbar).getByRole("textbox", { name: "搜索框" })).toBeTruthy();
    expect(within(toolbar).queryByText("Jira 故障自愈 Agent 客户端")).toBeNull();
    const navigation = screen.getByRole("navigation", { name: "主导航" });
    const nav = within(navigation);
    expect(screen.queryByRole("button", { name: "菜单" })).toBeNull();
    expect(navigation.closest(".app-sidebar")?.nextElementSibling).toBe(toolbar.closest(".app-main"));
    expect(nav.getByRole("button", { name: "MCP 管理" }).getAttribute("title")).toBe("MCP 管理");
    expect(
      nav.getByRole("button", { name: "Agent 管理" }).querySelector(".sidebar-item-label"),
    ).toBeNull();
    fireEvent.click(nav.getByRole("button", { name: "Agent 管理" }));
    expect(onNavigate).toHaveBeenCalledWith("Agent 管理");
    expect(screen.getByRole("navigation", { name: "主导航" })).toBe(navigation);
    expect(screen.getByText("主体内容")).toBeTruthy();
    expect(await screen.findByText("MCP 未配置")).toBeTruthy();
  });

  it("在左侧导航分割线下方依次显示运行日志和设置，并保留导航行为", async () => {
    const onNavigate = vi.fn();
    render(
      <AppLayout
        bridge={{
          invoke: vi.fn(async () => ({ ok: true, data: [] })),
          on: vi.fn(() => () => undefined),
        }}
        active="设置"
        onNavigate={onNavigate}
      >
        <div>主体内容</div>
      </AppLayout>,
    );

    await screen.findByText("MCP 未配置");
    const sidebar = screen.getByRole("navigation", { name: "主导航" });
    const nav = within(sidebar);
    const separator = nav.getByRole("separator");
    const runtimeLogs = nav.getByRole("button", { name: "运行日志" });
    const settings = nav.getByRole("button", { name: "设置", pressed: true });
    expect(separator.nextElementSibling).toBe(sidebar.lastElementChild);
    expect(Array.from(separator.nextElementSibling!.children)).toEqual([runtimeLogs, settings]);
    expect(
      separator.previousElementSibling?.contains(nav.getByRole("button", { name: "Jira 日志" })),
    ).toBe(true);
    fireEvent.click(runtimeLogs);
    fireEvent.click(settings);
    expect(onNavigate.mock.calls).toEqual([["日志查看"], ["设置"]]);
  });

  it("聚合 MCP 服务状态，并在状态广播后刷新顶栏状态灯", async () => {
    let state = "READY";
    let onMcpStatusChanged: ((payload: unknown) => void) | undefined;
    const bridge = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === "mcp.list") {
          return { ok: true, data: [{ id: "jira", state }] };
        }
        if (channel === "task.queueCounts") {
          return { ok: true, data: { queued: 0, running: 0, waitingHuman: 0, paused: 0 } };
        }
        return { ok: true, data: {} };
      }),
      on: vi.fn((topic: string, handler: (payload: unknown) => void) => {
        if (topic === "mcp.status_changed") onMcpStatusChanged = handler;
        return () => undefined;
      }),
    };

    render(
      <AppLayout bridge={bridge} active="工单中心" onNavigate={vi.fn()}>
        <div>主体内容</div>
      </AppLayout>,
    );

    expect(await screen.findByText("MCP 就绪 1/1")).toBeTruthy();
    state = "FAILED";
    onMcpStatusChanged?.({ serverId: "jira", state });
    await waitFor(() => expect(screen.getByText("MCP 异常 1/1")).toBeTruthy());
  });

  it("切换导航时刷新 MCP 快照，不依赖附着宿主尚未转发的状态广播", async () => {
    let configured = false;
    const bridge = {
      invoke: vi.fn(async (channel: string) => ({
        ok: true,
        data: channel === "mcp.list" && configured ? [{ id: "jira", state: "READY" }] : [],
      })),
      on: () => () => undefined,
    };
    const { rerender } = render(
      <AppLayout bridge={bridge} active="MCP 管理" onNavigate={vi.fn()}>
        <div>主体</div>
      </AppLayout>,
    );
    expect(await screen.findByText("MCP 未配置")).toBeTruthy();
    configured = true;
    rerender(
      <AppLayout bridge={bridge} active="工单中心" onNavigate={vi.fn()}>
        <div>主体</div>
      </AppLayout>,
    );
    expect(await screen.findByText("MCP 就绪 1/1")).toBeTruthy();
  });

  it("旧导航请求晚返回时不能覆盖新的 MCP 就绪状态", async () => {
    let resolveOld: ((value: { ok: true; data: unknown[] }) => void) | undefined;
    let first = true;
    const bridge = {
      invoke: vi.fn(async (channel: string) => {
        if (channel !== "mcp.list") return { ok: true, data: [] };
        if (first) {
          first = false;
          return new Promise<{ ok: true; data: unknown[] }>((resolve) => {
            resolveOld = resolve;
          });
        }
        return { ok: true, data: [{ id: "jira", state: "READY" }] };
      }),
      on: () => () => undefined,
    };
    const { rerender } = render(
      <AppLayout bridge={bridge} active="MCP 管理" onNavigate={vi.fn()}>
        <div>主体</div>
      </AppLayout>,
    );
    rerender(
      <AppLayout bridge={bridge} active="工单中心" onNavigate={vi.fn()}>
        <div>主体</div>
      </AppLayout>,
    );
    expect(await screen.findByText("MCP 就绪 1/1")).toBeTruthy();
    await act(async () => resolveOld?.({ ok: true, data: [] }));
    expect(screen.getByText("MCP 就绪 1/1")).toBeTruthy();
    expect(screen.queryByText("MCP 未配置")).toBeNull();
  });
  it("收集页面异常并在通知弹窗中按模块聚合、支持单条复制", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const { rerender } = render(
      <AppLayout
        bridge={{
          invoke: vi.fn(async () => ({ ok: true, data: [] })),
          on: vi.fn(() => () => undefined),
        }}
        active="MCP 管理"
        onNavigate={vi.fn()}
      >
        <div>
          <p className="error-message">连接异常：服务不可用</p>
          <p className="error-message">连接异常：服务不可用</p>
        </div>
      </AppLayout>,
    );

    const notifications = await screen.findByRole("button", { name: /打开异常通知/ });
    await waitFor(() => expect(notifications.textContent).toContain("2"));
    fireEvent.click(notifications);
    const dialog = screen.getByRole("dialog", { name: "异常通知" });
    expect(within(dialog).getByText("MCP 管理")).toBeTruthy();
    expect(within(dialog).getByText("发生 2 次")).toBeTruthy();
    expect(within(dialog).getByText("连接异常：服务不可用")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "复制异常信息" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("MCP 管理\n连接异常：服务不可用"));
    expect(within(dialog).getByRole("button", { name: "已复制" })).toBeTruthy();

    rerender(
      <AppLayout
        bridge={{
          invoke: vi.fn(async () => ({ ok: true, data: [] })),
          on: vi.fn(() => () => undefined),
        }}
        active="Agent 管理"
        onNavigate={vi.fn()}
      >
        <p className="error-message">Agent 执行失败</p>
      </AppLayout>,
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /打开异常通知/ }).textContent).toContain("3"),
    );
  });
});
