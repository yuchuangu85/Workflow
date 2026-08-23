import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { McpPage } from "../src/pages/McpPage";

function bridge(handlers: Record<string, unknown>): IpcBridge {
  return {
    invoke: vi.fn(async (channel: string, payload: unknown) => {
      const h = handlers[channel];
      if (typeof h === "function")
        return { ok: true, data: await (h as (p: unknown) => Promise<unknown>)(payload) };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    }),
    on: vi.fn(() => () => undefined),
  };
}

describe("McpPage（S6）", () => {
  it("列表渲染服务器状态与工具数；添加调用 add", async () => {
    const b = bridge({
      "mcp.list": async () => [{ id: "jira", name: "Jira", state: "READY", toolsCount: 3 }],
      "mcp.tools": async () => [],
      "mcp.add": async () => ({ id: "new" }),
    });
    render(<McpPage bridge={b} />);
    await waitFor(() => expect(screen.getByText("jira")).toBeTruthy());
    expect(screen.getByText("READY")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("服务器 id"), { target: { value: "new" } });
    fireEvent.change(screen.getByLabelText("command"), { target: { value: "npx" } });
    fireEvent.click(screen.getByText("添加"));
    await waitFor(() =>
      expect(b.invoke).toHaveBeenCalledWith("mcp.add", expect.objectContaining({ id: "new" })),
    );
  });

  it("测试连接展示结果", async () => {
    const b = bridge({
      "mcp.list": async () => [],
      "mcp.tools": async () => [],
      "mcp.test": async () => ({
        protocolVersion: "2024-11-05",
        tools: [{ name: "t" }],
        latencyMs: 12,
      }),
    });
    render(<McpPage bridge={b} />);
    await waitFor(() => expect(b.invoke).toHaveBeenCalledWith("mcp.list", {}));
    fireEvent.change(screen.getByLabelText("服务器 id"), { target: { value: "draft" } });
    fireEvent.change(screen.getByLabelText("command"), { target: { value: "npx" } });
    fireEvent.click(screen.getByText("测试连接"));
    await waitFor(() => expect(screen.getByText(/协议 2024-11-05/)).toBeTruthy());
  });
});
