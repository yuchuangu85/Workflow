import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { McpPage } from "../src/pages/McpPage";

// 地址一律是用户手填值（这里用占位地址）；应用不内置任何服务地址。
const MCP_URL = "https://mcp.example.invalid/jira/mcp";
const SITE_URL = "https://jira.example.invalid";

const JIRA_DETAIL = {
  server: {
    id: "mcp-jira",
    name: "Jira MCP",
    enabled: true,
    transport: "http",
    url: MCP_URL,
    headers: {
      "X-JIRA-URL": SITE_URL,
      "X-JIRA-TOKEN": "vault://mcp-jira-token",
    },
    status: "inspect",
  },
  builtin: true,
  description: "Jira 工单查询（地址与 Token 均需自行填写）",
  secrets: [
    {
      header: "X-JIRA-TOKEN",
      entry: "mcp-jira-token",
      label: "Jira Token",
      hint: "Jira 个人访问令牌，只保存在本机 vault",
      configured: false,
    },
  ],
  endpoints: [
    { kind: "url" as const, label: "MCP 服务端地址", key: "url", value: MCP_URL },
    {
      kind: "header" as const,
      header: "X-JIRA-URL",
      label: "Jira 站点地址",
      key: "X-JIRA-URL",
      value: SITE_URL,
    },
  ],
};

/** 未添加的模板：地址位为空，等用户在页面上手填。 */
const JIRA_TEMPLATE = {
  ...JIRA_DETAIL,
  server: {
    ...JIRA_DETAIL.server,
    url: undefined,
    headers: { "X-JIRA-TOKEN": "vault://mcp-jira-token" },
  },
  endpoints: JIRA_DETAIL.endpoints.map((f) => ({ ...f, value: "" })),
  present: false,
};

function bridge(handlers: Record<string, unknown>): IpcBridge {
  return {
    invoke: vi.fn(async (channel: string, payload: unknown) => {
      const h = handlers[channel];
      if (typeof h === "function")
        return { ok: true, data: await (h as (p: unknown) => Promise<unknown>)(payload) };
      if (h !== undefined) return h as { ok: boolean };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    }),
    on: vi.fn(() => () => undefined),
  };
}

function baseHandlers(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    "mcp.list": async () => [{ id: "mcp-jira", name: "Jira MCP", state: "READY", toolsCount: 4 }],
    "mcp.tools": async () => [],
    "mcp.messages": async () => [],
    "mcp.builtins": async () => [{ ...JIRA_DETAIL, present: true }],
    "mcp.get": async () => JIRA_DETAIL,
    ...extra,
  };
}

async function openEditor(b: IpcBridge): Promise<void> {
  render(<McpPage bridge={b} />);
  await waitFor(() => expect(screen.getByText("mcp-jira")).toBeTruthy());
  fireEvent.click(screen.getByRole("button", { name: "编辑 mcp-jira" }));
  await waitFor(() => expect(screen.getByRole("dialog", { name: "编辑 MCP 服务器" })).toBeTruthy());
}

describe("MCP 服务器可视化编辑", () => {
  it("编辑按钮打开弹窗并展示内置地址与凭证位", async () => {
    const b = bridge(baseHandlers());
    await openEditor(b);

    expect(b.invoke).toHaveBeenCalledWith("mcp.get", { id: "mcp-jira" });
    // 地址位在「地址」分区手填，不再由通用 url 输入框和请求头表格承载。
    expect(screen.getByLabelText<HTMLInputElement>("MCP 服务端地址").value).toBe(MCP_URL);
    expect(screen.getByLabelText<HTMLInputElement>("Jira 站点地址").value).toBe(SITE_URL);
    expect(screen.queryByLabelText("url")).toBeNull();
    // Token 位以引用展示且不可编辑，避免把明文写进配置。
    expect(screen.getByText("vault://mcp-jira-token")).toBeTruthy();
    expect(screen.queryByLabelText("请求头值 2")).toBeNull();
    const tokenInput = screen.getByLabelText<HTMLInputElement>("Jira Token");
    expect(tokenInput.type).toBe("password");
    expect(tokenInput.value).toBe("");
    expect(screen.getByText(/未配置/)).toBeTruthy();
  });

  it("填 Token 后保存：先写 vault 再存配置，配置里不带明文", async () => {
    const setSecret = vi.fn(async () => ({ entry: "mcp-jira-token", configured: true }));
    const update = vi.fn(async () => ({ id: "mcp-jira" }));
    const b = bridge(baseHandlers({ "mcp.setSecret": setSecret, "mcp.update": update }));
    await openEditor(b);

    fireEvent.change(screen.getByLabelText("Jira Token"), { target: { value: " my-token " } });
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "内网 Jira" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() =>
      expect(b.invoke).toHaveBeenCalledWith("mcp.setSecret", {
        entry: "mcp-jira-token",
        value: "my-token",
      }),
    );
    const updateCall = (b.invoke as ReturnType<typeof vi.fn>).mock.calls.find(
      ([channel]) => channel === "mcp.update",
    );
    expect(updateCall?.[1]).toMatchObject({ id: "mcp-jira", name: "内网 Jira" });
    expect(JSON.stringify(updateCall?.[1])).not.toContain("my-token");
    expect(await screen.findByText(/已写入本机凭证库/)).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "编辑 MCP 服务器" })).toBeNull();
  });

  it("Token 留空时只存配置，不调用 setSecret", async () => {
    const setSecret = vi.fn(async () => ({ entry: "mcp-jira-token", configured: true }));
    const b = bridge(
      baseHandlers({ "mcp.setSecret": setSecret, "mcp.update": async () => ({ id: "mcp-jira" }) }),
    );
    await openEditor(b);

    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "只改名字" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(b.invoke).toHaveBeenCalledWith("mcp.update", expect.anything()));
    expect(setSecret).not.toHaveBeenCalled();
  });

  it("凭证写入失败时不落配置并展示错误", async () => {
    const update = vi.fn(async () => ({ id: "mcp-jira" }));
    const b = bridge(
      baseHandlers({
        "mcp.setSecret": { ok: false, error: { code: "E_VALIDATION", message: "凭证库不可写" } },
        "mcp.update": update,
      }),
    );
    await openEditor(b);

    fireEvent.change(screen.getByLabelText("Jira Token"), { target: { value: "tok" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    expect(await screen.findByText("凭证库不可写")).toBeTruthy();
    expect(update).not.toHaveBeenCalled();
    // 保存失败弹窗保持打开，用户不丢输入。
    expect(screen.getByRole("dialog", { name: "编辑 MCP 服务器" })).toBeTruthy();
  });

  it("可增删自定义请求头，Escape 关闭弹窗", async () => {
    const update = vi.fn(async () => ({ id: "mcp-jira" }));
    const b = bridge(baseHandlers({ "mcp.update": update }));
    await openEditor(b);

    fireEvent.click(screen.getByRole("button", { name: "＋ 添加请求头" }));
    fireEvent.change(screen.getByLabelText("请求头名称 3"), { target: { value: "X-Extra" } });
    fireEvent.change(screen.getByLabelText("请求头值 3"), { target: { value: "v" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(update).toHaveBeenCalled());
    const call = (b.invoke as ReturnType<typeof vi.fn>).mock.calls.find(
      ([channel]) => channel === "mcp.update",
    );
    expect((call?.[1] as { headers: Record<string, string> }).headers).toMatchObject({
      // 站点地址来自「地址」分区，自定义头与凭证引用位照旧。
      "X-JIRA-URL": SITE_URL,
      "X-JIRA-TOKEN": "vault://mcp-jira-token",
      "X-Extra": "v",
    });

    fireEvent.click(screen.getByRole("button", { name: "编辑 mcp-jira" }));
    await waitFor(() =>
      expect(screen.getByRole("dialog", { name: "编辑 MCP 服务器" })).toBeTruthy(),
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "编辑 MCP 服务器" })).toBeNull();
  });

  it("未添加的模板要求先手填地址，填齐后按模板添加", async () => {
    const add = vi.fn(async () => ({ id: "mcp-jira" }));
    const b = bridge({
      "mcp.list": async () => [],
      "mcp.tools": async () => [],
      "mcp.messages": async () => [],
      "mcp.builtins": async () => [JIRA_TEMPLATE],
      "mcp.add": add,
    });
    render(<McpPage bridge={b} />);

    // 地址没填就点添加：前端先拦下并点名缺哪几项，不发请求。
    fireEvent.click(await screen.findByRole("button", { name: "按模板添加 mcp-jira" }));
    expect(await screen.findByText(/请先填写/)).toBeTruthy();
    expect(add).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("MCP 服务端地址（mcp-jira）"), {
      target: { value: MCP_URL },
    });
    fireEvent.change(screen.getByLabelText("Jira 站点地址（mcp-jira）"), {
      target: { value: SITE_URL },
    });
    fireEvent.click(screen.getByRole("button", { name: "按模板添加 mcp-jira" }));

    await waitFor(() => expect(add).toHaveBeenCalled());
    const payload = (b.invoke as ReturnType<typeof vi.fn>).mock.calls.find(
      ([channel]) => channel === "mcp.add",
    )?.[1] as { url?: string; headers?: Record<string, string> };
    expect(payload.url).toBe(MCP_URL);
    expect(payload.headers?.["X-JIRA-URL"]).toBe(SITE_URL);
    // Token 仍是引用位，添加阶段不碰明文。
    expect(payload.headers?.["X-JIRA-TOKEN"]).toBe("vault://mcp-jira-token");
    expect(await screen.findByText(/已按模板添加 mcp-jira/)).toBeTruthy();
  });

  it("地址位清空后不允许保存，改回去即可保存", async () => {
    const update = vi.fn(async () => ({ id: "mcp-jira" }));
    const b = bridge(baseHandlers({ "mcp.update": update }));
    await openEditor(b);

    fireEvent.change(screen.getByLabelText("Jira 站点地址"), { target: { value: "  " } });
    const saveButton = screen.getByRole<HTMLButtonElement>("button", { name: "保存" });
    await waitFor(() => expect(saveButton.disabled).toBe(true));
    fireEvent.click(saveButton);
    expect(update).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Jira 站点地址"), { target: { value: SITE_URL } });
    await waitFor(() => expect(saveButton.disabled).toBe(false));
  });

  it("改地址后保存：新地址进 url 与请求头", async () => {
    const update = vi.fn(async () => ({ id: "mcp-jira" }));
    const b = bridge(baseHandlers({ "mcp.update": update }));
    await openEditor(b);

    fireEvent.change(screen.getByLabelText("MCP 服务端地址"), {
      target: { value: "https://mcp2.example.invalid/jira/mcp" },
    });
    fireEvent.change(screen.getByLabelText("Jira 站点地址"), {
      target: { value: "https://jira2.example.invalid" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(update).toHaveBeenCalled());
    const payload = (b.invoke as ReturnType<typeof vi.fn>).mock.calls.find(
      ([channel]) => channel === "mcp.update",
    )?.[1] as { url?: string; headers?: Record<string, string> };
    expect(payload.url).toBe("https://mcp2.example.invalid/jira/mcp");
    expect(payload.headers?.["X-JIRA-URL"]).toBe("https://jira2.example.invalid");
  });

  it("已填过 Token 时显示已配置与尾部掩码，输入框仍留空可替换", async () => {
    const configured = {
      ...JIRA_DETAIL,
      secrets: [{ ...JIRA_DETAIL.secrets[0], configured: true, preview: "****wxyz" }],
    };
    const b = bridge(baseHandlers({ "mcp.get": async () => configured }));
    await openEditor(b);

    expect(screen.getByText(/已配置\s*\*\*\*\*wxyz/)).toBeTruthy();
    expect(screen.queryByText(/未配置/)).toBeNull();
    // 掩码只是标签；输入框仍为空，留空即保持不变。
    const tokenInput = screen.getByLabelText<HTMLInputElement>("Jira Token");
    expect(tokenInput.value).toBe("");
    expect(tokenInput.placeholder).toBe("留空保持不变");
  });
});
