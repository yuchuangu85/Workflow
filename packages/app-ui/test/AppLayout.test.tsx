import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppLayout } from "../src/components/AppLayout";

describe("AppLayout（S15）", () => {
  it("渲染顶栏/导航/主区域", () => {
    render(
      <AppLayout
        bridge={{ invoke: vi.fn(async () => ({ ok: true })), on: vi.fn(() => () => undefined) }}
      >
        <div>主体内容</div>
      </AppLayout>,
    );
    expect(screen.getByText("Jira 故障自愈 Agent 客户端")).toBeTruthy();
    expect(screen.getByText("MCP 管理")).toBeTruthy();
    expect(screen.getByText("主体内容")).toBeTruthy();
    expect(screen.getByText("MCP")).toBeTruthy();
  });
});
