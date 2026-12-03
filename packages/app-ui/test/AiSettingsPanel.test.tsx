import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import type { AiSettingsView } from "@jira/shared-ipc";
import { AiSettingsPanel } from "../src/components/AiSettingsPanel";

const profile = {
  id: "workflow-ai-1",
  name: "Local Codex",
  agent: "codex" as const,
  protocol: "openai-responses" as const,
  baseUrl: "http://localhost:8080/v1",
  model: "gpt-test",
  hasApiKey: true,
};

function bridgeFor(invoke: IpcBridge["invoke"]): IpcBridge {
  return { invoke, on: () => () => undefined };
}

describe("AI settings panel", () => {
  it("explains when a shared host cannot serve owner-only AI settings, without exposing IPC details", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "aiSettings.get")
        return {
          ok: false,
          error: { code: "E_CHANNEL_UNKNOWN", message: "private host diagnostic" },
        };
      if (channel === "protocol.version")
        return {
          ok: true,
          data: { transport: "electron", eventMode: "snapshot" },
        };
      throw new Error(channel);
    });
    render(<AiSettingsPanel bridge={bridgeFor(invoke)} />);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "AI 连接只能在桌面主宿主中设置。请退出占用此工作区的宿主后重新启动 Workflow。",
    );
    expect(screen.queryByText("private host diagnostic")).toBeNull();
    expect(screen.queryByRole("button", { name: "保存连接" })).toBeNull();
    expect(invoke.mock.calls.map(([channel]) => channel)).toEqual([
      "aiSettings.get",
      "protocol.version",
    ]);
  });

  it("does not mistake a local AI settings permission denial for a shared host", async () => {
    const invoke = vi.fn(async () => ({
      ok: false,
      error: { code: "E_PERMISSION", message: "private" },
    }));
    render(<AiSettingsPanel bridge={bridgeFor(invoke)} />);
    expect((await screen.findByRole("alert")).textContent).toBe("无法读取 AI 连接。");
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("detects a local connection, preserves the opaque import token, and saves without activating", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "aiSettings.get")
        return { ok: true, data: { selectedId: null, profiles: [] } };
      if (channel === "aiSettings.detect")
        return {
          ok: true,
          data: {
            agent: "codex",
            protocol: "openai-responses",
            baseUrl: "http://localhost:8080/v1",
            model: "gpt-test",
            hasApiKey: true,
            importToken: "opaque",
            warnings: [],
          },
        };
      if (channel === "aiSettings.save")
        return { ok: true, data: { selectedId: null, profiles: [profile] } };
      throw new Error(channel);
    });
    render(<AiSettingsPanel bridge={bridgeFor(invoke)} />);
    await screen.findByText("当前使用 Workflow 默认配置。");
    fireEvent.click(screen.getByRole("button", { name: "自动检测本地配置" }));
    await screen.findByText(/检测到可导入的 API Key/);
    expect((screen.getByLabelText("连接名称") as HTMLInputElement).value).toBe("Codex");
    expect((screen.getByRole("button", { name: "保存连接" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "保存连接" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        "aiSettings.save",
        expect.objectContaining({
          importToken: "opaque",
          baseUrl: "http://localhost:8080/v1",
        }),
      ),
    );
    expect(invoke).not.toHaveBeenCalledWith("aiSettings.select", expect.anything());
  });

  it("keeps a custom name and explains when detection lacks a model", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "aiSettings.get") return { ok: true, data: { selectedId: null, profiles: [] } };
      if (channel === "aiSettings.detect") return { ok: true, data: {
        agent: "codex", protocol: "openai-responses", baseUrl: profile.baseUrl,
        hasApiKey: true, importToken: "opaque", warnings: [],
      } };
      throw new Error(channel);
    });
    render(<AiSettingsPanel bridge={bridgeFor(invoke)} />);
    fireEvent.change(await screen.findByLabelText("连接名称"), { target: { value: "我的连接" } });
    fireEvent.click(screen.getByRole("button", { name: "自动检测本地配置" }));
    await screen.findByText("请输入模型 ID。");
    expect((screen.getByLabelText("连接名称") as HTMLInputElement).value).toBe("我的连接");
    expect((screen.getByRole("button", { name: "保存连接" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("tests saved profiles, activates separately, and supports null fallback", async () => {
    let view: AiSettingsView = { selectedId: "workflow-ai-1", profiles: [profile] };
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "aiSettings.get") return { ok: true, data: view };
      if (channel === "aiSettings.select") {
        view = { ...view, selectedId: (payload as { id: string | null }).id };
        return { ok: true, data: view };
      }
      if (channel === "aiSettings.test") return { ok: true, data: { ok: true } };
      throw new Error(channel);
    });
    render(<AiSettingsPanel bridge={bridgeFor(invoke)} />);
    await screen.findByText("使用中的连接：Local Codex");
    fireEvent.click(screen.getByRole("button", { name: "使用 Workflow 默认配置" }));
    await screen.findByText("已恢复使用 Workflow 默认配置。");
    expect(invoke).toHaveBeenCalledWith("aiSettings.select", { id: null });
    fireEvent.click(screen.getByRole("button", { name: "启用所选连接" }));
    await screen.findByText("已启用所选连接。");
    expect(invoke).toHaveBeenCalledWith("aiSettings.select", { id: profile.id });
    fireEvent.click(screen.getByRole("button", { name: "测试已保存连接" }));
    await screen.findByText("连接测试成功：模型已响应。");
  });

  it("requires fresh external consent and excludes the import token when a manual key is supplied", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "aiSettings.get")
        return { ok: true, data: { selectedId: null, profiles: [] } };
      if (channel === "aiSettings.detect")
        return {
          ok: true,
          data: {
            agent: "pi",
            protocol: "openai-compatible",
            baseUrl: "https://api.example.com/v1",
            model: "pi-test",
            hasApiKey: true,
            importToken: "opaque",
            warnings: [],
          },
        };
      if (channel === "aiSettings.save")
        return { ok: true, data: { selectedId: null, profiles: [profile] } };
      throw new Error(channel);
    });
    render(<AiSettingsPanel bridge={bridgeFor(invoke)} />);
    await screen.findByText("当前使用 Workflow 默认配置。");
    fireEvent.change(screen.getByLabelText("AI 助手"), { target: { value: "pi" } });
    fireEvent.click(screen.getByRole("button", { name: "自动检测本地配置" }));
    await screen.findByText(/检测到可导入的 API Key/);
    expect(invoke).toHaveBeenCalledWith("aiSettings.detect", { agent: "pi" });
    fireEvent.change(screen.getByLabelText("连接名称"), { target: { value: "External Pi" } });
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "保存连接" });
    const consent = screen.getByRole<HTMLInputElement>("checkbox", { name: /允许数据外发/ });
    expect(save.disabled).toBe(true);
    fireEvent.click(consent);
    expect(save.disabled).toBe(false);
    const key = screen.getByLabelText<HTMLInputElement>("API Key");
    expect(key.value).toBe("");
    fireEvent.change(key, { target: { value: "manual" } });
    fireEvent.change(key, { target: { value: "" } });
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("API 地址"), {
      target: { value: "https://other.example.com/v1" },
    });
    expect(consent.checked).toBe(false);
    fireEvent.change(key, { target: { value: "manual" } });
    fireEvent.click(consent);
    fireEvent.click(save);
    await screen.findByText("连接已保存，可在 AI 聊天中选择。Workflow 默认连接未更改。");
    expect(invoke).toHaveBeenCalledWith("aiSettings.save", {
      agent: "pi",
      protocol: "openai-compatible",
      baseUrl: "https://other.example.com/v1",
      model: "pi-test",
      name: "External Pi",
      apiKey: "manual",
      allowExternal: true,
    });
    expect(key.value).toBe("");
  });

  it("shows hints for an empty detection and removes a saved profile only after confirmation", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "aiSettings.get")
        return { ok: true, data: { selectedId: profile.id, profiles: [profile] } };
      if (channel === "aiSettings.detect")
        return {
          ok: true,
          data: {
            agent: "codex",
            protocol: "openai-responses",
            baseUrl: "",
            hasApiKey: false,
            warnings: ["Codex profile overrides are not imported."],
          },
        };
      if (channel === "aiSettings.remove")
        return { ok: true, data: { selectedId: null, profiles: [] } };
      throw new Error(channel);
    });
    render(<AiSettingsPanel bridge={bridgeFor(invoke)} />);
    await screen.findByText("使用中的连接：Local Codex");
    fireEvent.click(screen.getByRole("button", { name: "自动检测本地配置" }));
    await screen.findByText("未检测到可用的 API 地址，请手动输入。");
    expect(screen.getByText("Codex profile overrides are not imported.")).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>("API 地址").value).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "删除连接" }));
    expect(invoke).not.toHaveBeenCalledWith("aiSettings.remove", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "确认删除连接" }));
    await screen.findByText("连接已删除。");
    expect(invoke).toHaveBeenCalledWith("aiSettings.remove", { id: profile.id });
    expect(screen.queryByRole("option", { name: profile.name })).toBeNull();
  });
});
