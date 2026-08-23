import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { App } from "../src/App";

describe("App 空壳（S0）", () => {
  it("渲染标题与状态说明", () => {
    render(<App />);
    expect(screen.getByText("Jira 故障自愈 Agent 客户端")).toBeTruthy();
    expect(screen.getByText(/S0 空壳/)).toBeTruthy();
  });
});
