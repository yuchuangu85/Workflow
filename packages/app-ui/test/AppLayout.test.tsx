import { render, screen, waitFor } from "@testing-library/react";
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
    expect(screen.getByText("Jira 故障自愈 Agent 客户端")).toBeTruthy();
    expect(screen.getByText("MCP 管理")).toBeTruthy();
    expect(screen.getByText("Agent 管理")).toBeTruthy();
    expect(screen.getByText("主体内容")).toBeTruthy();
    expect(await screen.findByText("MCP 未配置")).toBeTruthy();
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

});
