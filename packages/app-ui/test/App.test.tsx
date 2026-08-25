import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import type { IpcBridge } from "../src/bridge";

describe("App 壳（S15/S16）", () => {
  beforeEach(() => localStorage.clear());
  it("渲染标题、导航与工单列表主区域", () => {
    render(<App />);
    expect(screen.getByText("Jira 故障自愈 Agent 客户端")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "工单列表" })).toBeTruthy();
    expect(screen.getByText("MCP 管理")).toBeTruthy();
    expect(screen.getByLabelText("自然语言查询")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "增量拉取" })).toBeNull();
  });

  it("从侧边栏进入设置并打开外观子模块", () => {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /设置/ }));
    expect(screen.getByRole("heading", { name: "设置" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "通用" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /外观/ }));
    expect(screen.getByRole("radio", { name: /跟随系统/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /亮色模式/ })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /暗色模式/ })).toBeTruthy();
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
    fireEvent.click(screen.getByRole("button", { name: "← 返回" }));

    expect(screen.getByText("MX-9")).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("模块名称").value).toBe("MX");
  });

  it("在设置中切换中英文并持久化", () => {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /设置/ }));
    fireEvent.change(screen.getByLabelText("应用语言"), { target: { value: "en" } });

    expect(screen.getByRole("heading", { name: "Settings" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Tickets/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Appearance/ })).toBeTruthy();
    expect(localStorage.getItem("mx.language")).toBe("en");
    expect(document.documentElement.lang).toBe("en");

    fireEvent.click(screen.getByRole("button", { name: /Tickets/ }));
    expect(screen.getByRole("heading", { name: "Tickets" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Jira condition search" }));
    expect(screen.getByLabelText("Module name")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Incremental pull" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^MCP$/ }));
    expect(screen.getByRole("heading", { name: "MCP Management" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Settings/ }));

    fireEvent.change(screen.getByLabelText("Application language"), {
      target: { value: "zh-CN" },
    });
    expect(screen.getByRole("heading", { name: "设置" })).toBeTruthy();
    expect(localStorage.getItem("mx.language")).toBe("zh-CN");
  });
});
