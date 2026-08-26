import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPage } from "../src/pages/SettingsPage";
import { applyThemePreference, readThemePreference, THEME_STORAGE_KEY } from "../src/theme";
import type { IpcBridge } from "../src/bridge";

describe("主题设置", () => {
  beforeEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.theme;
    document.documentElement.style.colorScheme = "";
  });

  it("默认跟随系统，并允许切换及持久化亮色/暗色模式", () => {
    render(<SettingsPage />);

    expect(screen.queryByRole("button", { name: /外观/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "外观" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /跟随系统/ })).toHaveProperty("checked", true);

    fireEvent.click(screen.getByRole("radio", { name: /暗色模式/ }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");

    fireEvent.click(screen.getByRole("radio", { name: /亮色模式/ }));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(readThemePreference()).toBe("light");

    fireEvent.click(screen.getByRole("radio", { name: /跟随系统/ }));
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
  });

  it("显式主题覆盖 document 根节点外观", () => {
    applyThemePreference("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("点击设置子模块时切换对应视图", () => {
    const onNavigate = vi.fn();
    render(<SettingsPage onNavigate={onNavigate} />);

    expect(screen.getByRole("heading", { name: "通用" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /数据与隐私/ }));
    expect(screen.getByRole("heading", { name: "数据与隐私" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "通用" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /集成/ }));
    expect(screen.getByRole("heading", { name: "集成" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "打开 MCP 管理" }));
    expect(onNavigate).toHaveBeenCalledWith("MCP 管理");
  });

  it("Jira MCP 子模块保存必填的独立数据源配置", async () => {
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "jiraMcp.getConfig")
        return { ok: true, data: { configured: false, config: null } };
      if (channel === "mcp.list")
        return { ok: true, data: [{ id: "jira-prod", name: "Jira", state: "READY" }] };
      if (channel === "jiraMcp.saveConfig")
        return { ok: true, data: { ok: true, config: payload } };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<SettingsPage bridge={bridge} />);
    fireEvent.click(screen.getByRole("button", { name: /Jira MCP/ }));
    expect(await screen.findByText("必须配置")).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByLabelText("Jira MCP 服务器")).toHaveProperty("value", ""),
    );
    fireEvent.change(screen.getByLabelText("Jira MCP 服务器"), { target: { value: "jira-prod" } });
    expect(screen.queryByLabelText("Jira 搜索工具")).toBeNull();
    expect(screen.queryByLabelText("Jira 单条工单工具")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("jiraMcp.saveConfig", {
        version: 1,
        serverId: "jira-prod",
      }),
    );
    expect(await screen.findByText("Jira MCP 配置已保存")).toBeTruthy();
  });
});
