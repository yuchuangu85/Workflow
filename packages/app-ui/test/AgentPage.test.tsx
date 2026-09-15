import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { AgentPage } from "../src/pages/AgentPage";

const entries = [
  {
    id: "general",
    name: "通用兜底 Agent",
    version: "1.0.0",
    category: ["general"],
    description: "兜底排障",
    level: "builtin",
    status: "enabled",
    manifest: { agentManifest: 1, id: "general" },
  },
];

type IpcCall = { channel: string; payload: unknown };

function expectLoadCalls(calls: IpcCall[], count: number): void {
  expect(calls.filter((call) => call.channel === "agent.list")).toEqual(
    Array.from({ length: count }, () => ({ channel: "agent.list", payload: {} })),
  );
  expect(calls.filter((call) => call.channel === "applicationSkill.list")).toEqual(
    Array.from({ length: count }, () => ({ channel: "applicationSkill.list", payload: {} })),
  );
}

function bridge(): { bridge: IpcBridge; calls: IpcCall[] } {
  const calls: IpcCall[] = [];
  return {
    calls,
    bridge: {
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        if (channel === "agent.list") return { ok: true, data: entries };
        if (channel === "agent.importDirectory") {
          return { ok: true, data: { canceled: false, imported: 1, conflicts: [], sourcePath: "/agents/custom", id: "custom" } };
        }
        if (channel === "agent.save" || channel === "agent.setEnabled" || channel === "agent.delete") {
          return { ok: true, data: { ok: true } };
        }
        return { ok: true, data: {} };
      },
      on: () => () => undefined,
    },
  };
}

describe("AgentPage", () => {
  it("展示 Agent，并支持从文件夹导入", async () => {
    const { bridge: ipc, calls } = bridge();
    render(<AgentPage bridge={ipc} />);
    expect(await screen.findByText("通用兜底 Agent")).toBeTruthy();
    expectLoadCalls(calls, 1);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "选择 Agent 文件夹导入" }));
      await vi.waitFor(() => {
        expect(calls).toContainEqual({ channel: "agent.importDirectory", payload: {} });
        expectLoadCalls(calls, 2);
      });
    });
    expect(screen.getByText(/已从 \/agents\/custom 导入 custom/)).toBeTruthy();
    expectLoadCalls(calls, 2);

    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(screen.getByText("确认删除（二次确认）")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
      await vi.waitFor(() => {
        expect(calls).toContainEqual({ channel: "agent.delete", payload: { id: "general" } });
        expectLoadCalls(calls, 3);
      });
    });
    expect(screen.queryByText("确认删除（二次确认）")).toBeNull();
    expectLoadCalls(calls, 3);
  });

  it("新建 Agent 后保存清单", async () => {
    const { bridge: ipc, calls } = bridge();
    render(<AgentPage bridge={ipc} />);
    await screen.findByText("通用兜底 Agent");
    expectLoadCalls(calls, 1);
    fireEvent.click(screen.getByRole("button", { name: "＋ 新建 Agent" }));
    fireEvent.change(screen.getByLabelText("Agent id"), { target: { value: "payment" } });
    fireEvent.change(screen.getByLabelText("Agent 名称"), { target: { value: "支付 Agent" } });
    fireEvent.change(screen.getByLabelText("Agent 描述"), { target: { value: "分析支付问题" } });
    fireEvent.change(screen.getByLabelText("Agent prompt"), { target: { value: "分析支付。" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存 Agent" }));
      await vi.waitFor(() => {
        expect(calls.some((call) => call.channel === "agent.save" && (call.payload as { manifest: { id: string } }).manifest.id === "payment")).toBe(true);
        expectLoadCalls(calls, 2);
      });
    });
    expect(screen.queryByRole("button", { name: "保存 Agent" })).toBeNull();
    expectLoadCalls(calls, 2);
  });
});

it("allows pinning an advertised Application Skill for an Agent", async () => {
  const calls: Array<{ channel: string; payload: unknown }> = [];
  const ipc: IpcBridge = {
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "agent.list") return { ok: true, data: [{ ...entries[0], binding: { mode: "automatic" } }] };
      if (channel === "applicationSkill.list") {
        return {
          ok: true,
          data: [{
            id: "workspace/log-analysis",
            name: "log-analysis",
            description: "Analyze logs",
            status: "ready",
          }],
        };
      }
      if (channel === "agent.setSkillBinding") return { ok: true, data: { ok: true } };
      return { ok: true, data: {} };
    },
    on: () => () => undefined,
  };
  render(<AgentPage bridge={ipc} />);
  await screen.findByText("通用兜底 Agent");
  expectLoadCalls(calls, 1);

  await act(async () => {
    fireEvent.change(screen.getByLabelText("通用兜底 Agent Application Skill 模式"), { target: { value: "pinned" } });
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "agent.setSkillBinding",
        payload: { id: "general", binding: { mode: "pinned", pinnedSkillId: "workspace/log-analysis" } },
      });
      expectLoadCalls(calls, 2);
    });
  });
  expectLoadCalls(calls, 2);
});
