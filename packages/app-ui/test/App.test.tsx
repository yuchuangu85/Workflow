import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskQueueSnapshot } from "@jira/shared-ipc";
import { App } from "../src/App";
import type { IpcBridge } from "../src/bridge";
import { MENU_LABELS_STORAGE_KEY } from "../src/navigation-preference";

const emptyQueueSnapshot: TaskQueueSnapshot = {
  paused: false,
  maxConcurrentTasks: 3,
  queued: [],
  waitingLock: [],
};

function openMainNavigation() {
  return within(screen.getByRole("navigation", { name: /^(主导航|Main navigation)$/ }));
}

describe("App 壳（S15/S16）", () => {
  beforeEach(() => localStorage.clear());
  it("渲染全局搜索、导航与工单列表主区域", async () => {
    render(<App />);
    await act(async () => {});
    expect(screen.getByRole("textbox", { name: "搜索框" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "工单列表" })).toBeTruthy();
    expect(openMainNavigation().getByRole("button", { name: "MCP 管理" })).toBeTruthy();
    expect(screen.getByLabelText("自然语言查询")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "增量拉取" })).toBeNull();
  });

  it("从Jira 日志导航进入附件页，不查询运行日志", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "logDownload.list") {
        return {
          ok: true,
          data: [{
            id: "MX-1/device.log",
            ticketKey: "MX-1",
            name: "device.log",
            relativePath: "MX-1/device.log",
            size: 12,
            modifiedAt: "2026-08-26T00:00:00.000Z",
          }],
        };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    render(<App bridge={{ invoke, on: () => () => undefined }} />);

    const nav = openMainNavigation();
    fireEvent.click(nav.getByRole("button", { name: "Jira 日志" }));
    expect(await screen.findByRole("heading", { name: "Jira 日志" })).toBeTruthy();
    expect(await screen.findByRole("button", { name: "文件夹 MX-1" })).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("logDownload.list", {});
    expect(invoke).not.toHaveBeenCalledWith("logs.query", expect.anything());
  });

  it("从左侧菜单进入设置，并在通用页面展示外观设置", async () => {
    render(<App />);
    await act(async () => {});
    fireEvent.click(openMainNavigation().getByRole("button", { name: /设置/ }));
    await act(async () => {});
    expect(screen.getByRole("heading", { name: "设置" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "通用" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /外观/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "外观" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /跟随系统/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /亮色模式/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /暗色模式/ })).toBeTruthy();
  });

  it("默认菜单仅显示图标，通用开关即时切换并跨启动保存菜单文字", async () => {
    const initial = render(<App />);
    await act(async () => {});
    const nav = openMainNavigation();
    const tickets = nav.getByRole("button", { name: "工单中心" });
    expect(tickets.getAttribute("title")).toBe("工单中心");
    expect(tickets.querySelector(".sidebar-item-label")).toBeNull();
    fireEvent.click(nav.getByRole("button", { name: "设置" }));
    const toggle = screen.getByRole<HTMLInputElement>("switch", { name: "显示左侧菜单文字" });
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    expect(localStorage.getItem(MENU_LABELS_STORAGE_KEY)).toBe("true");

    const labeledTickets = openMainNavigation().getByRole("button", { name: "工单中心" });
    expect(labeledTickets.querySelector(".sidebar-item-label")?.textContent).toBe("工单中心");
    expect(labeledTickets.hasAttribute("title")).toBe(false);
    initial.unmount();

    render(<App />);
    await act(async () => {});
    const restored = openMainNavigation();
    expect(restored.getByRole("button", { name: "工单中心" }).querySelector(".sidebar-item-label")?.textContent).toBe("工单中心");
    fireEvent.click(restored.getByRole("button", { name: "设置" }));
    const restoredToggle = screen.getByRole<HTMLInputElement>("switch", { name: "显示左侧菜单文字" });
    expect(restoredToggle.checked).toBe(true);
    fireEvent.click(restoredToggle);
    expect(localStorage.getItem(MENU_LABELS_STORAGE_KEY)).toBe("false");
    const iconOnly = openMainNavigation().getByRole("button", { name: "工单中心" });
    expect(iconOnly.querySelector(".sidebar-item-label")).toBeNull();
    expect(iconOnly.getAttribute("title")).toBe("工单中心");
  });

  it("首次未配置时进入 MCP 管理保存数据源，返回常驻工单页后更新门禁并保留查询", async () => {
    let configured = false;
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "jiraMcp.getConfig") {
        return {
          ok: true,
          data: { configured, config: configured ? { version: 1, serverId: "jira" } : null },
        };
      }
      if (channel === "jiraMcp.saveConfig") {
        configured = true;
        return { ok: true, data: { ok: true, config: payload } };
      }
      if (channel === "mcp.list")
        return { ok: true, data: [{ id: "jira", name: "Jira", state: "READY" }] };
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<App bridge={bridge} />);
    expect(await screen.findByText("需要配置 Jira MCP")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("自然语言查询"), { target: { value: "登录问题" } });
    fireEvent.click(openMainNavigation().getByRole("button", { name: /MCP 管理/ }));
    await act(async () => {});
    fireEvent.change(await screen.findByLabelText("Jira MCP 服务器"), {
      target: { value: "jira" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("jiraMcp.saveConfig", { version: 1, serverId: "jira" }),
    );
    fireEvent.click(openMainNavigation().getByRole("button", { name: /工单中心/ }));
    await act(async () => {});
    await waitFor(() => expect(screen.queryByText("需要配置 Jira MCP")).toBeNull());
    expect(screen.getByLabelText<HTMLInputElement>("自然语言查询").value).toBe("登录问题");
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "MCP 自然语言查询" }).disabled,
    ).toBe(false);
  });

  it("查询后查看工单传递真实 key，返回时保留列表与项目条件", async () => {
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "ticket.searchJira") {
        return {
          ok: true,
          data: [{ key: "MX-9", title: "登录失败", status: "Open", source: "jira" }],
        };
      }
      if (channel === "ticket.get") {
        const key = (payload as { key?: string }).key;
        if (!key) return { ok: false, error: { code: "E_VALIDATION", message: "缺少工单 key" } };
        return {
          ok: true,
          data: {
            key,
            title: "登录失败",
            type: "Bug",
            status: "Open",
            priority: "High",
            assignee: "alice",
            reporter: "bob",
            project: "MX",
            components: [],
            labels: [],
            fixVersions: [],
            affectsVersions: [],
            descriptionMd: "复现步骤",
            environment: null,
            url: "https://jira/MX-9",
            createdAt: "2026-08-24T00:00:00.000Z",
            updatedAt: "2026-08-24T00:00:00.000Z",
            attachments: [],
            comments: [],
          },
        };
      }
      if (channel === "task.list") return { ok: true, data: [] };
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<App bridge={bridge} />);

    fireEvent.click(screen.getByRole("button", { name: "Jira 条件查询" }));
    fireEvent.change(screen.getByLabelText("模块名称"), { target: { value: "MX" } });
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "查询 Jira 条件" }).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "查询 Jira 条件" }));
    expect(await screen.findByText("MX-9")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看" }));

    await waitFor(() => expect(invoke).toHaveBeenCalledWith("ticket.get", { key: "MX-9" }));
    expect(await screen.findByRole("heading", { name: "MX-9 登录失败" })).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "← 返回" }));
    });

    expect(screen.getByText("MX-9")).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("模块名称").value).toBe("MX");
  });

  it("切换到其他导航再回到工单中心时保留列表与查询条件", async () => {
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
    render(<App bridge={bridge} />);

    fireEvent.click(screen.getByRole("button", { name: "Jira 条件查询" }));
    fireEvent.change(screen.getByLabelText("模块名称"), { target: { value: "MX" } });
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "查询 Jira 条件" }).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "查询 Jira 条件" }));
    expect(await screen.findByText("MX-9")).toBeTruthy();

    // 离开工单中心：列表只隐藏不卸载，rows/模块名称等内部状态必须存活。
    fireEvent.click(openMainNavigation().getByRole("button", { name: /Skill 管理/ }));
    await act(async () => {});
    expect(screen.getByRole("heading", { name: "Skill 管理" })).toBeTruthy();
    fireEvent.click(openMainNavigation().getByRole("button", { name: /MCP 管理/ }));
    await act(async () => {});
    expect(screen.getByRole("heading", { name: "MCP 管理" })).toBeTruthy();

    fireEvent.click(openMainNavigation().getByRole("button", { name: /工单中心/ }));
    await act(async () => {});
    expect(screen.getByText("MX-9")).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("模块名称").value).toBe("MX");
    // 查询未被重新触发，说明数据来自保留的状态而非重新拉取。
    expect(invoke.mock.calls.filter(([channel]) => channel === "ticket.searchJira")).toHaveLength(
      1,
    );
  });

  it("在设置中切换中英文并持久化", async () => {
    render(<App />);
    // 工单列表常驻挂载，先等它的 jiraMcp.getConfig 落地，避免后续断言期间发生游离的状态更新。
    await act(async () => {});
    fireEvent.click(openMainNavigation().getByRole("button", { name: /设置/ }));
    await act(async () => {});
    fireEvent.change(screen.getByLabelText("应用语言"), { target: { value: "en" } });

    expect(screen.getByRole("heading", { name: "Settings" })).toBeTruthy();
    expect(openMainNavigation().getByRole("button", { name: /Tickets/ })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Appearance" })).toBeTruthy();
    expect(localStorage.getItem("mx.language")).toBe("en");
    expect(document.documentElement.lang).toBe("en");

    fireEvent.click(openMainNavigation().getByRole("button", { name: /Tickets/ }));
    expect(screen.getByRole("heading", { name: "Tickets" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Jira condition search" }));
    expect(screen.getByLabelText("Module name")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Incremental pull" })).toBeTruthy();

    fireEvent.click(openMainNavigation().getByRole("button", { name: /^MCP$/ }));
    expect(screen.getByRole("heading", { name: "MCP Management" })).toBeTruthy();

    fireEvent.click(openMainNavigation().getByRole("button", { name: /Settings/ }));
    await act(async () => {});

    fireEvent.change(screen.getByLabelText("Application language"), {
      target: { value: "zh-CN" },
    });
    expect(screen.getByRole("heading", { name: "设置" })).toBeTruthy();
    expect(localStorage.getItem("mx.language")).toBe("zh-CN");
  });

  it("侧边栏进入任务中心，点工单跳详情后返回任务中心", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "task.queueSnapshot") {
        return { ok: true, data: emptyQueueSnapshot };
      }
      if (channel === "task.list") {
        return {
          ok: true,
          data: [
            {
              taskId: "t1",
              ticketKey: "MX-7",
              phase: "ANALYZING",
              status: "RUNNING",
              nodeIndex: 3,
              updatedAt: "2026-08-25T02:00:00.000Z",
              output: {},
              pending: null,
              group: "active",
              live: true,
              ticketTitle: "崩溃",
              jiraStatus: "Open",
            },
          ],
        };
      }
      if (channel === "ticket.get") {
        return {
          ok: true,
          data: {
            key: "MX-7",
            title: "崩溃",
            type: "Bug",
            status: "Open",
            priority: "High",
            assignee: "alice",
            reporter: "bob",
            project: "MX",
            components: [],
            labels: [],
            fixVersions: [],
            affectsVersions: [],
            descriptionMd: "复现步骤",
            environment: null,
            url: "https://jira/MX-7",
            createdAt: "2026-08-24T00:00:00.000Z",
            updatedAt: "2026-08-24T00:00:00.000Z",
            attachments: [],
            comments: [],
          },
        };
      }
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<App bridge={bridge} />);

    fireEvent.click(openMainNavigation().getByRole("button", { name: /任务中心/ }));
    expect(screen.getByRole("heading", { name: "任务中心" })).toBeTruthy();

    fireEvent.click(await screen.findByRole("button", { name: "MX-7" }));
    expect(await screen.findByRole("heading", { name: "MX-7 崩溃" })).toBeTruthy();

    // 从任务中心进详情，返回必须回任务中心而不是工单中心。
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "← 返回" }));
    });
    expect(screen.getByRole("heading", { name: "任务中心" })).toBeTruthy();
    // 返回后任务中心重新挂载又发一次 task.list，等它落地再退出测试。
    await act(async () => {});
  });

  it("顶栏队列角标显示待人工任务数并可跳任务中心", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "jiraMcp.getConfig") return { ok: true, data: { configured: true } };
      if (channel === "task.queueCounts") {
        return { ok: true, data: { queued: 0, running: 1, waitingHuman: 2, paused: 0 } };
      }
      if (channel === "task.queueSnapshot") {
        return { ok: true, data: emptyQueueSnapshot };
      }
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<App bridge={bridge} />);

    const badge = await screen.findByRole("button", {
      name: "任务队列：2 个待人工，1 个进行中",
    });
    expect(badge.textContent).toContain("2");
    expect(badge.className).toContain("waiting");

    fireEvent.click(badge);
    expect(screen.getByRole("heading", { name: "任务中心" })).toBeTruthy();
    // 任务中心挂载后还有一次 task.list 落地，等它结束再收尾。
    await act(async () => {});
  });

  it("侧边栏进入运行日志，并从日志审计返回运行日志页", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "logs.query") {
        return {
          ok: true,
          data: {
            entries: [
              {
                id: "log-task-7",
                kind: "log",
                ts: "2026-09-15T01:00:00.000Z",
                level: "error",
                logger: "workflow.task",
                taskId: "task-7",
                message: "task failed",
                sourceFile: "workflow.log",
              },
            ],
            truncated: false,
            scannedFiles: 1,
            scannedBytes: 128,
            invalidLines: 0,
          },
        };
      }
      if (channel === "logs.stream.subscribe")
        return { ok: true, data: { streamId: "app-log-stream" } };
      if (channel === "logs.stream.unsubscribe") return { ok: true, data: { ok: true } };
      if (channel === "task.get") {
        return {
          ok: true,
          data: {
            taskId: "task-7",
            ticketKey: "MX-7",
            phase: "DONE",
            status: "COMPLETED",
            nodeIndex: 16,
            updatedAt: "2026-09-15T01:01:00.000Z",
            output: {},
            pending: null,
            group: "done",
            live: true,
          },
        };
      }
      if (channel === "task.timeline.get") {
        return { ok: true, data: { items: [], nextCursor: 0, highWatermark: 0 } };
      }
      if (channel === "task.queueSnapshot") return { ok: true, data: emptyQueueSnapshot };
      if (channel === "task.queueCounts") {
        return { ok: true, data: { queued: 0, running: 0, waitingHuman: 0, paused: 0 } };
      }
      if (channel === "mcp.list") return { ok: true, data: [] };
      return { ok: true, data: [] };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<App bridge={bridge} />);

    fireEvent.click(openMainNavigation().getByRole("button", { name: "运行日志" }));
    expect(await screen.findByRole("heading", { name: "运行日志" })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "查看任务审计" }));
    expect(invoke).toHaveBeenCalledWith("logs.query", expect.anything());
    expect(invoke).not.toHaveBeenCalledWith("logDownload.list", expect.anything());
    expect(await screen.findByRole("heading", { name: "MX-7 分析流程" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "← 回列表" }));
    expect(await screen.findByRole("heading", { name: "运行日志" })).toBeTruthy();
  });
});
