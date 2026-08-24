import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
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
});
