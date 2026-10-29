import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BridgeInvokeResult, IpcBridge } from "../src/bridge";
import { TaskExecutionDialog } from "../src/components/TaskExecutionDialog";

function makeBridge(overrides?: (channel: string, payload: unknown) => BridgeInvokeResult | undefined) {
  const invoke = vi.fn(async (channel: string, payload: unknown): Promise<BridgeInvokeResult> => {
    const override = overrides?.(channel, payload);
    if (override) return override;
    if (channel === "repo.list") {
      return { ok: true, data: [{ id: "repo-1", name: "Workflow", path: "/tmp/workflow", enabled: true, branch: "main" }] };
    }
    if (channel === "task.create") return { ok: true, data: { taskId: "task-automatic" } };
    return { ok: true, data: {} };
  });
  return { bridge: { invoke, on: () => () => undefined } satisfies IpcBridge, invoke };
}

function renderDialog(onClose = vi.fn(), onStarted = vi.fn(), overrides?: (channel: string, payload: unknown) => BridgeInvokeResult | undefined) {
  const result = makeBridge(overrides);
  render(
    <TaskExecutionDialog
      bridge={result.bridge}
      ticketKey="MX-1"
      onClose={onClose}
      onStarted={onStarted}
    />,
  );
  return result;
}

async function selectRequiredDefaults(): Promise<void> {
  await screen.findByRole("option", { name: /Workflow/ });
  fireEvent.change(screen.getByLabelText("代码仓库"), { target: { value: "repo-1" } });
  fireEvent.change(screen.getByLabelText(/允许修改的路径/), { target: { value: "src/main.ts\nsrc/components/" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /仅授权本任务/ }));
}

describe("TaskExecutionDialog", () => {
  it("does not pre-authorize write grants and can be cancelled without creating a task", async () => {
    const onClose = vi.fn();
    const { invoke } = renderDialog(onClose);

    await selectRequiredDefaults();
    expect((screen.getByRole("checkbox", { name: "允许自动提交" }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("checkbox", { name: "允许自动推送" }) as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole("checkbox", { name: "允许指定的 Jira 状态流转" }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));

    expect(onClose).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalledWith("task.create", expect.anything());
  });

  it("requires task-specific confirmation even when the form is submitted directly", async () => {
    const { invoke } = renderDialog();
    await screen.findByRole("option", { name: /Workflow/ });
    fireEvent.change(screen.getByLabelText("代码仓库"), { target: { value: "repo-1" } });
    fireEvent.change(screen.getByLabelText(/允许修改的路径/), { target: { value: "src/main.ts" } });

    expect((screen.getByRole("button", { name: "授权并开始" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(screen.getByRole("dialog"));
    expect((await screen.findByRole("alert")).textContent).toContain("确认本任务的执行授权");
    expect(invoke).not.toHaveBeenCalledWith("task.create", expect.anything());
  });

  it("closes with Escape without creating a task", async () => {
    const onClose = vi.fn();
    const { invoke } = renderDialog(onClose);
    await screen.findByRole("option", { name: /Workflow/ });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    expect(onClose).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalledWith("task.create", expect.anything());
  });

  it.each(["commit", "push"])("revokes dependent grants when %s is unchecked without restoring them", async (parent) => {
    const onStarted = vi.fn();
    const { invoke } = renderDialog(vi.fn(), onStarted);
    await selectRequiredDefaults();
    const commit = screen.getByRole("checkbox", { name: "允许自动提交" }) as HTMLInputElement;
    const push = screen.getByRole("checkbox", { name: "允许自动推送" }) as HTMLInputElement;
    const jira = screen.getByRole("checkbox", { name: "允许指定的 Jira 状态流转" }) as HTMLInputElement;

    expect(push.disabled).toBe(true);
    expect(jira.disabled).toBe(true);
    fireEvent.click(commit);
    expect(push.disabled).toBe(false);
    expect(jira.disabled).toBe(true);
    fireEvent.click(push);
    fireEvent.change(screen.getByLabelText("推送目标 origin 的完整 URL"), {
      target: { value: "/tmp/local-only-origin.git" },
    });
    expect(jira.disabled).toBe(false);
    fireEvent.click(jira);
    fireEvent.change(screen.getByLabelText("Jira 流转 ID"), { target: { value: "31" } });

    fireEvent.click(parent === "commit" ? commit : push);
    expect(push.checked).toBe(false);
    expect(jira.checked).toBe(false);
    expect(jira.disabled).toBe(true);
    expect(screen.queryByLabelText("推送目标 origin 的完整 URL")).toBeNull();
    expect(screen.queryByLabelText("Jira 流转 ID")).toBeNull();
    if (parent === "commit") {
      expect(push.disabled).toBe(true);
      fireEvent.click(commit);
      expect(push.checked).toBe(false);
      expect(jira.checked).toBe(false);
    } else {
      fireEvent.click(push);
      expect(jira.checked).toBe(false);
      fireEvent.click(push);
    }
    fireEvent.click(screen.getByRole("button", { name: "授权并开始" }));

    await waitFor(() => expect(onStarted).toHaveBeenCalledWith("task-automatic"));
    expect(invoke).toHaveBeenCalledWith("task.create", {
      key: "MX-1",
      execution: expect.objectContaining({ allowCommit: true, allowPush: false }),
    });
    const payload = invoke.mock.calls.find(([channel]) => channel === "task.create")?.[1] as {
      execution: Record<string, unknown>;
    };
    expect(payload.execution).not.toHaveProperty("jira");
    expect(payload.execution).not.toHaveProperty("remoteUrl");
  });

  it("validates new branch and exact scopes before sending the automatic payload", async () => {
    const { invoke } = renderDialog();
    await selectRequiredDefaults();
    fireEvent.change(screen.getByLabelText(/新建隔离分支/), { target: { value: "main" } });
    fireEvent.click(screen.getByRole("button", { name: "授权并开始" }));
    expect((await screen.findByRole("alert")).textContent).toContain("新的 fix/");
    expect(invoke).not.toHaveBeenCalledWith("task.create", expect.anything());

    fireEvent.change(screen.getByLabelText(/新建隔离分支/), { target: { value: "fix/MX-1-auto" } });
    fireEvent.change(screen.getByLabelText(/允许修改的路径/), { target: { value: "src/*.ts" } });
    fireEvent.click(screen.getByRole("button", { name: "授权并开始" }));
    expect((await screen.findByRole("alert")).textContent).toContain("精确的仓库相对文件");
  });

  it("validates the exact push URL and Jira transition before granting either action", async () => {
    const { invoke } = renderDialog();
    await selectRequiredDefaults();
    fireEvent.click(screen.getByRole("checkbox", { name: "允许自动提交" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "允许自动推送" }));
    fireEvent.click(screen.getByRole("button", { name: "授权并开始" }));
    expect((await screen.findByRole("alert")).textContent).toContain("origin 完整 URL");
    expect(invoke).not.toHaveBeenCalledWith("task.create", expect.anything());

    fireEvent.change(screen.getByLabelText("推送目标 origin 的完整 URL"), {
      target: { value: "/tmp/local-only-origin.git" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "允许指定的 Jira 状态流转" }));
    fireEvent.click(screen.getByRole("button", { name: "授权并开始" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Jira 流转 ID");
    expect(invoke).not.toHaveBeenCalledWith("task.create", expect.anything());
  });

  it("sends only the explicitly selected automatic policy", async () => {
    const onStarted = vi.fn();
    const { invoke } = renderDialog(vi.fn(), onStarted);
    await selectRequiredDefaults();
    fireEvent.change(screen.getByLabelText(/最低置信度/), { target: { value: "0.95" } });
    fireEvent.change(screen.getByLabelText(/授权时限/), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "允许自动提交" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "允许自动推送" }));
    fireEvent.change(screen.getByLabelText("推送目标 origin 的完整 URL"), {
      target: { value: "https://git.example.test/workflow.git" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "允许指定的 Jira 状态流转" }));
    fireEvent.change(screen.getByLabelText("Jira 流转 ID"), { target: { value: "31" } });
    fireEvent.change(screen.getByLabelText("解决结果（可选）"), { target: { value: "Fixed" } });
    fireEvent.change(screen.getByLabelText(/修复版本/), { target: { value: "1.2.0\n2.0.0" } });
    fireEvent.click(screen.getByRole("button", { name: "授权并开始" }));

    await waitFor(() => expect(onStarted).toHaveBeenCalledWith("task-automatic"));
    expect(invoke).toHaveBeenCalledWith("task.create", {
      key: "MX-1",
      execution: {
        mode: "automatic",
        repositoryId: "repo-1",
        branch: "fix/MX-1",
        allowedPaths: ["src/main.ts", "src/components/"],
        logMode: "download",
        minConfidence: 0.95,
        maxDurationMinutes: 30,
        allowCommit: true,
        allowPush: true,
        remoteUrl: "https://git.example.test/workflow.git",
        jira: { transitionId: "31", resolution: "Fixed", fixVersions: ["1.2.0", "2.0.0"] },
      },
    });
  });
});
