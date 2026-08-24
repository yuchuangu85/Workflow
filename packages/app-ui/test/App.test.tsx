import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "../src/App";

describe("App 壳（S15/S16）", () => {
  it("渲染标题、导航与工单列表主区域", () => {
    render(<App />);
    expect(screen.getByText("Jira 故障自愈 Agent 客户端")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "工单列表" })).toBeTruthy();
    expect(screen.getByText("MCP 管理")).toBeTruthy();
    expect(screen.getByText("增量拉取")).toBeTruthy();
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
});
