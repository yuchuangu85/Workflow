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
      "mcp.list": async () => [
        {
          id: "jira",
          name: "Jira",
          state: "FAILED",
          toolsCount: 0,
          lastError: "TLS 连接被远端重置",
        },
      ],
      "mcp.tools": async () => [],
      "mcp.add": async () => ({ id: "new" }),
    });
    render(<McpPage bridge={b} />);
    await waitFor(() => expect(screen.getByText("jira")).toBeTruthy());
    expect(screen.getByText("FAILED")).toBeTruthy();
    expect(screen.getByText("TLS 连接被远端重置")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("服务器 id"), { target: { value: "new" } });
    fireEvent.change(screen.getByLabelText("command"), { target: { value: "npx" } });
    fireEvent.click(screen.getByText("保存并添加"));
    await waitFor(() =>
      expect(b.invoke).toHaveBeenCalledWith("mcp.add", expect.objectContaining({ id: "new" })),
    );
    expect(screen.getByText("服务器 new 已保存并添加")).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("服务器 id").value).toBe("");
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

  it("FAILED 服务器提供重连操作并刷新状态", async () => {
    let state = "FAILED";
    let resolveReconnect: (() => void) | undefined;
    const reconnecting = new Promise<void>((resolve) => {
      resolveReconnect = resolve;
    });
    const b = bridge({
      "mcp.list": async () => [
        {
          id: "jira",
          name: "Jira",
          state,
          toolsCount: state === "READY" ? 3 : 0,
          lastError: state === "FAILED" ? "连接超时" : undefined,
        },
      ],
      "mcp.tools": async () => [],
      "mcp.reconnect": async () => {
        await reconnecting;
        state = "READY";
        return { id: "jira", state: "READY", toolsCount: 3 };
      },
    });
    render(<McpPage bridge={b} />);

    fireEvent.click(await screen.findByRole("button", { name: "重连 jira" }));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "正在重连 jira" }).disabled).toBe(
      true,
    );
    resolveReconnect?.();

    expect(await screen.findByText("服务器 jira 重连成功")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("READY")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "重连 jira" })).toBeNull();
    expect(b.invoke).toHaveBeenCalledWith("mcp.reconnect", { id: "jira" });
  });

  it("支持使用常见 mcpServers JSON 导入配置", async () => {
    const b = bridge({
      "mcp.list": async () => [],
      "mcp.tools": async () => [],
      "mcp.importConfig": async () => ({ imported: 1, updated: 0, total: 1 }),
    });
    render(<McpPage bridge={b} />);
    await waitFor(() => expect(b.invoke).toHaveBeenCalledWith("mcp.list", {}));

    fireEvent.click(screen.getByRole("button", { name: "JSON 配置" }));
    const file = new File(
      [`{"mcpServers":{"filesystem":{"command":"npx","args":["server"]}}}`],
      "mcp-local.json",
      { type: "application/json" },
    );
    fireEvent.change(screen.getByLabelText("选择本地 MCP JSON 文件"), {
      target: { files: [file] },
    });
    expect(await screen.findByText("已选择本地文件：mcp-local.json")).toBeTruthy();
    expect(screen.getByLabelText<HTMLTextAreaElement>("MCP JSON 配置预览").readOnly).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "导入并添加" }));

    await waitFor(() =>
      expect(b.invoke).toHaveBeenCalledWith("mcp.importConfig", {
        version: 1,
        servers: [
          expect.objectContaining({
            id: "filesystem",
            enabled: true,
            transport: "stdio",
            command: "npx",
          }),
        ],
      }),
    );
    expect(await screen.findByText("已导入 1 个服务器，更新 0 个，当前共 1 个。")).toBeTruthy();
  });

  it("在 MCP 管理中选择并保存 Jira MCP 数据源", async () => {
    const b = bridge({
      "mcp.list": async () => [{ id: "jira-prod", name: "Jira", state: "READY", toolsCount: 2 }],
      "mcp.tools": async () => [],
      "jiraMcp.getConfig": async () => ({ configured: false, config: null }),
      "jiraMcp.saveConfig": async (payload: unknown) => ({ ok: true, config: payload }),
    });
    render(<McpPage bridge={b} />);

    expect(await screen.findByText("必须配置")).toBeTruthy();
    fireEvent.change(await screen.findByLabelText("Jira MCP 服务器"), {
      target: { value: "jira-prod" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));
    await waitFor(() =>
      expect(b.invoke).toHaveBeenCalledWith("jiraMcp.saveConfig", {
        version: 1,
        serverId: "jira-prod",
      }),
    );
    expect(await screen.findByText("Jira MCP 配置已保存")).toBeTruthy();
  });

  it("导出当前 MCP 配置并将 JSON 载入编辑器", async () => {
    const content = JSON.stringify({
      version: 1,
      servers: [{ id: "filesystem", enabled: true, transport: "stdio", command: "npx" }],
    });
    const b = bridge({
      "mcp.list": async () => [],
      "mcp.tools": async () => [],
      "mcp.exportConfig": async () => ({
        content,
        path: "/tmp/backups/mcp-servers.json",
        fileName: "mcp-servers.json",
        count: 1,
      }),
    });
    render(<McpPage bridge={b} />);
    await waitFor(() => expect(b.invoke).toHaveBeenCalledWith("mcp.list", {}));

    fireEvent.click(screen.getByRole("button", { name: "导出配置" }));

    await waitFor(() => expect(b.invoke).toHaveBeenCalledWith("mcp.exportConfig", {}));
    expect((screen.getByLabelText("MCP JSON 配置预览") as HTMLTextAreaElement).value).toBe(content);
    expect(
      screen.getAllByText("已导出 1 个服务器到 /tmp/backups/mcp-servers.json，JSON 已载入预览。"),
    ).toHaveLength(2);
    expect(screen.getByRole("status").textContent).toContain("已导出 1 个服务器");
  });

  it("导出进行中立即反馈并防止重复点击", async () => {
    let resolveExport: ((value: unknown) => void) | undefined;
    const pending = new Promise((resolve) => {
      resolveExport = resolve;
    });
    const b = bridge({
      "mcp.list": async () => [],
      "mcp.tools": async () => [],
      "mcp.exportConfig": async () => pending,
    });
    render(<McpPage bridge={b} />);
    await waitFor(() => expect(b.invoke).toHaveBeenCalledWith("mcp.list", {}));

    fireEvent.click(screen.getByRole("button", { name: "导出配置" }));

    const exportingButton = screen.getByRole("button", { name: "正在导出…" });
    expect((exportingButton as HTMLButtonElement).disabled).toBe(true);
    resolveExport?.({ content: "{}", path: "/tmp/mcp.json", fileName: "mcp.json", count: 0 });
    await waitFor(() => expect(screen.getByRole("button", { name: "导出配置" })).toBeTruthy());
  });
});

describe("McpPage 工具试用（ADR-015）", () => {
  it("渲染试用面板并调用工具、展示结果与消息流", async () => {
    const b = bridge({
      "mcp.list": async () => [{ id: "mock", name: "Mock", state: "READY", toolsCount: 2 }],
      "mcp.tools": async () => [
        {
          qualifiedName: "jira.get_issue",
          serverId: "mock",
          description: "查单",
          enabled: true,
          source: "mcp",
        },
      ],
      "mcp.messages": async () => [
        {
          ts: "t1",
          serverId: "mock",
          tool: "jira.get_issue",
          request: { key: "MX-1" },
          response: { ok: true },
          latencyMs: 12,
        },
      ],
      "mcp.callTool": async () => ({
        ok: true,
        data: { key: "MX-1", title: "启动崩溃" },
        latencyMs: 12,
      }),
    });
    render(<McpPage bridge={b} />);
    await waitFor(() => expect(screen.getByText("Mock（READY）")).toBeTruthy());
    // 选择服务器与工具
    fireEvent.change(screen.getByLabelText("试用服务器"), { target: { value: "mock" } });
    const toolSel = await screen.findByLabelText("试用工具");
    fireEvent.change(toolSel, { target: { value: "jira.get_issue" } });
    // 参数框默认 {}，调用
    fireEvent.click(screen.getByText("调用工具"));
    // 结果显示
    await waitFor(() => expect(screen.getByLabelText("调用结果")).toBeTruthy());
    expect(screen.getByLabelText("调用结果").textContent).toContain("✓ 成功");
    expect(screen.getByLabelText("调用结果").textContent).toContain("MX-1");
    // 消息流展示
    expect(screen.getAllByText(/最近调用/).length).toBeGreaterThanOrEqual(1);
  });
});
