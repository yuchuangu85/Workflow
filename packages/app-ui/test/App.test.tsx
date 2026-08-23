import { render, screen } from "@testing-library/react";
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
});
