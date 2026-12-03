import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPage } from "../src/pages/SettingsPage";
import { applyThemePreference, readThemePreference, THEME_STORAGE_KEY } from "../src/theme";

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
    expect(screen.getByRole("heading", { name: "通知" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Jira MCP/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /数据与隐私/ }));
    expect(screen.getByRole("heading", { name: "数据与隐私" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "通用" })).toBeNull();

    expect(screen.queryByRole("button", { name: /集成/ })).toBeNull();
    expect(onNavigate).not.toHaveBeenCalled();
  });

});
