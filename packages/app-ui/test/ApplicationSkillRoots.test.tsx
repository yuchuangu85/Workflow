import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ApplicationSkillRootViewDto } from "@jira/shared-ipc";
import type { IpcBridge } from "../src/bridge";
import { ApplicationSkillRoots } from "../src/components/ApplicationSkillRoots";

const configuredRoot: ApplicationSkillRootViewDto = {
  id: "workspace-skills",
  path: "/workspace/skills",
  scope: "workspace",
  enabled: true,
  priority: 100,
  trustLevel: "read-only",
  runtime: { backend: "trusted-local", python: "/usr/bin/python3" },
  status: "unavailable",
};

function makeBridge(initial: ApplicationSkillRootViewDto[] = [configuredRoot]): {
  bridge: IpcBridge;
  calls: Array<{ channel: string; payload: unknown }>;
} {
  const calls: Array<{ channel: string; payload: unknown }> = [];
  let roots = initial;
  const bridge: IpcBridge = {
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "skillRoot.list" || channel === "skillRoot.rescan") {
        return { ok: true, data: roots };
      }
      if (channel === "skillRoot.save") {
        const root = (payload as { root: ApplicationSkillRootViewDto }).root;
        const view = { ...root, status: "unavailable" as const };
        roots = roots.some((item) => item.id === root.id)
          ? roots.map((item) => (item.id === root.id ? view : item))
          : [...roots, view];
        return { ok: true, data: view };
      }
      if (channel === "skillRoot.delete") {
        roots = roots.filter((item) => item.id !== (payload as { id: string }).id);
        return { ok: true, data: { ok: true } };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    },
    on: () => () => undefined,
  };
  return { bridge, calls };
}

describe("ApplicationSkillRoots", () => {
  it("显示用户显式配置的 Root 及 available/unavailable 状态", async () => {
    const { bridge } = makeBridge();
    render(<ApplicationSkillRoots bridge={bridge} />);

    expect(await screen.findByText("workspace-skills")).toBeTruthy();
    expect(screen.getByText("unavailable")).toBeTruthy();
    expect(screen.getByText("workspace")).toBeTruthy();
    expect(screen.getByText("read-only")).toBeTruthy();
    expect(screen.getByText("trusted-local")).toBeTruthy();
  });

  it("可新增 Root，并通过 skillRoot.save 保存作用域、优先级、Trust 和 Runtime", async () => {
    const { bridge, calls } = makeBridge([]);
    render(<ApplicationSkillRoots bridge={bridge} />);
    await screen.findByText("尚未配置 Application Skill Root");

    fireEvent.click(screen.getByRole("button", { name: "新增 Root" }));
    fireEvent.change(screen.getByLabelText("Root ID"), { target: { value: "team-skills" } });
    fireEvent.change(screen.getByLabelText("Root 路径"), { target: { value: "/team/skills" } });
    fireEvent.change(screen.getByLabelText("作用域"), { target: { value: "workspace" } });
    fireEvent.change(screen.getByLabelText("优先级"), { target: { value: "80" } });
    fireEvent.change(screen.getByLabelText("默认 Trust Level"), {
      target: { value: "sandboxed" },
    });
    fireEvent.change(screen.getByLabelText("默认 Runtime"), { target: { value: "container" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 Root" }));

    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "skillRoot.save",
        payload: {
          root: {
            id: "team-skills",
            path: "/team/skills",
            scope: "workspace",
            enabled: true,
            priority: 80,
            trustLevel: "sandboxed",
            runtime: { backend: "container" },
          },
        },
      });
    });
    expect(await screen.findByText("team-skills")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "保存 Root" })).toBeNull();
  });

  it("支持启用/禁用、编辑和删除已配置 Root", async () => {
    const { bridge, calls } = makeBridge();
    render(<ApplicationSkillRoots bridge={bridge} />);
    await screen.findByText("workspace-skills");

    fireEvent.click(screen.getByRole("button", { name: "禁用 workspace-skills" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "skillRoot.save",
        payload: {
          root: {
            id: configuredRoot.id,
            path: configuredRoot.path,
            scope: configuredRoot.scope,
            enabled: false,
            priority: configuredRoot.priority,
            trustLevel: configuredRoot.trustLevel,
            runtime: configuredRoot.runtime,
          },
        },
      });
    });
    expect(await screen.findByRole("button", { name: "启用 workspace-skills" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "编辑 workspace-skills" }));
    expect(screen.getByLabelText("Root ID")).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "取消编辑" }));

    fireEvent.click(screen.getByRole("button", { name: "删除 workspace-skills" }));
    await vi.waitFor(() => {
      expect(calls).toContainEqual({
        channel: "skillRoot.delete",
        payload: { id: "workspace-skills" },
      });
    });
    expect(await screen.findByText("尚未配置 Application Skill Root")).toBeTruthy();
  });

  it("保存校验失败时展示 IPC 错误并保留编辑内容", async () => {
    const bridge: IpcBridge = {
      invoke: async (channel) =>
        channel === "skillRoot.list"
          ? { ok: true, data: [] }
          : { ok: false, error: { code: "E_VALIDATION", message: "Root 路径必须是绝对路径" } },
      on: () => () => undefined,
    };
    render(<ApplicationSkillRoots bridge={bridge} />);
    await screen.findByText("尚未配置 Application Skill Root");

    fireEvent.click(screen.getByRole("button", { name: "新增 Root" }));
    fireEvent.change(screen.getByLabelText("Root ID"), { target: { value: "bad-root" } });
    fireEvent.change(screen.getByLabelText("Root 路径"), { target: { value: "relative/path" } });
    fireEvent.click(screen.getByRole("button", { name: "保存 Root" }));

    expect(await screen.findByText("Root 路径必须是绝对路径")).toBeTruthy();
    expect(screen.getByDisplayValue("relative/path")).toBeTruthy();
  });

  it("编辑及启停时保留 Node/Shell 配置，清空时移除可选解释器字段", async () => {
    const root = {
      ...configuredRoot,
      runtime: {
        ...configuredRoot.runtime,
        node: "/usr/local/bin/node",
        shell: "/bin/bash",
      },
    };
    const { bridge, calls } = makeBridge([root]);
    render(<ApplicationSkillRoots bridge={bridge} />);
    expect(await screen.findByText("node: /usr/local/bin/node")).toBeTruthy();
    expect(screen.getByText("shell: /bin/bash")).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "禁用 workspace-skills" }));
    });
    await screen.findByRole("button", { name: "启用 workspace-skills" });
    expect(calls).toContainEqual({
      channel: "skillRoot.save",
      payload: {
        root: {
          id: root.id,
          path: root.path,
          scope: root.scope,
          enabled: false,
          priority: root.priority,
          trustLevel: root.trustLevel,
          runtime: root.runtime,
        },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "编辑 workspace-skills" }));
    expect(screen.getByLabelText("Node.js Interpreter")).toHaveProperty("value", root.runtime.node);
    expect(screen.getByLabelText("Shell Interpreter")).toHaveProperty("value", root.runtime.shell);
    fireEvent.change(screen.getByLabelText("Node.js Interpreter"), {
      target: { value: "/opt/node" },
    });
    fireEvent.change(screen.getByLabelText("Shell Interpreter"), { target: { value: "" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存 Root" }));
    });
    await vi.waitFor(() =>
      expect(calls).toContainEqual({
        channel: "skillRoot.save",
        payload: {
          root: {
            id: root.id,
            path: root.path,
            scope: root.scope,
            enabled: false,
            priority: root.priority,
            trustLevel: root.trustLevel,
            runtime: { backend: "trusted-local", python: root.runtime.python, node: "/opt/node" },
          },
        },
      }),
    );
  });
});
