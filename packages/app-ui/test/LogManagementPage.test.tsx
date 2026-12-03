import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { LogManagementPage } from "../src/pages/LogManagementPage";

describe("日志管理", () => {
  it.each([false, true])("引擎状态失败单独提示而不阻止文件管理: reject=%s", async (reject) => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "download.engineStatus") {
        if (reject) throw new Error("engine unavailable");
        return { ok: false, error: { code: "E_SERVER", message: "engine unavailable" } };
      }
      if (channel === "logDownload.list") return { ok: true, data: [{ id: "MX-1/a.log", ticketKey: "MX-1", name: "a.log", relativePath: "MX-1/a.log", size: 10, modifiedAt: "2026-08-26T00:00:00.000Z" }] };
      if (channel === "logDownload.delete") return { ok: true, data: { deleted: ["MX-1/a.log"] } };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    render(<LogManagementPage bridge={{ invoke, on: () => () => undefined }} />);
    expect((await screen.findByLabelText("下载引擎状态错误")).textContent).toBe("engine unavailable");
    fireEvent.click(await screen.findByLabelText("选择文件夹 MX-1 中的日志文件"));
    fireEvent.click(screen.getByRole("button", { name: "删除选中（1）" }));
    expect(await screen.findByText("已删除 1 个日志文件")).toBeTruthy();
    expect(screen.getByLabelText("下载引擎状态错误").textContent).toBe("engine unavailable");
  });

  it("下载引擎和旧清单晚返回时不覆盖较新清单和用户勾选", async () => {
    const current = [{ id: "MX-2/new.log", ticketKey: "MX-2", name: "new.log", relativePath: "MX-2/new.log", size: 10, modifiedAt: "2026-08-26T00:00:00.000Z" }];
    type Response = { ok: boolean; data: unknown };
    let resolveInitial: (result: Response) => void = () => undefined;
    let resolveEngine: (result: Response) => void = () => undefined;
    let calls = 0;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "download.engineStatus") return new Promise<Response>((resolve) => { resolveEngine = resolve; });
      if (channel === "logDownload.list") {
        calls += 1;
        if (calls === 1) return new Promise<Response>((resolve) => { resolveInitial = resolve; });
        return { ok: true, data: current };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    render(<LogManagementPage bridge={{ invoke, on: () => () => undefined }} />);
    fireEvent.click(screen.getByRole("button", { name: "刷新日志列表" }));
    await screen.findByRole("button", { name: "文件夹 MX-2" });
    fireEvent.click(screen.getByLabelText("选择文件夹 MX-2 中的日志文件"));
    await act(async () => { resolveEngine({ ok: true, data: { engine: "builtin", description: "engine ready" } }); });
    expect(screen.getByRole("button", { name: "删除选中（1）" })).toBeTruthy();
    await act(async () => { resolveInitial({ ok: true, data: [{ ...current[0]!, id: "MX-1/old.log", ticketKey: "MX-1", relativePath: "MX-1/old.log" }] }); });
    expect(screen.queryByRole("button", { name: "文件夹 MX-1" })).toBeNull();
    expect((screen.getByLabelText("选择文件夹 MX-2 中的日志文件") as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("button", { name: "删除选中（1）" })).toBeTruthy();
  });

  it("独立页面只管理文件，保留树形列表和右侧复选框多选删除", async () => {
    const files = [
      {
        id: "MX-1/app.bin",
        ticketKey: "MX-1",
        name: "app.bin",
        relativePath: "MX-1/app.bin",
        size: 12,
        modifiedAt: "2026-08-26T00:00:00.000Z",
      },
      {
        id: "MX-2/crash.log",
        ticketKey: "MX-2",
        name: "crash.log",
        relativePath: "MX-2/crash.log",
        size: 24,
        modifiedAt: "2026-08-26T00:01:00.000Z",
      },
    ];
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "logDownload.getConfig") {
        return { ok: true, data: { root: "/logs/current", configured: true } };
      }
      if (channel === "logDownload.list") return { ok: true, data: files };
      if (channel === "logDownload.delete") {
        return { ok: true, data: { deleted: (payload as { paths: string[] }).paths } };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<LogManagementPage bridge={bridge} />);

    expect(await screen.findByRole("button", { name: "文件夹 MX-1" })).toBeTruthy();
    expect(screen.queryByText("app.bin")).toBeNull();
    expect(screen.queryByText("crash.log")).toBeNull();
    expect(screen.queryByLabelText("日志下载路径")).toBeNull();
    expect(screen.queryByRole("button", { name: "保存日志下载路径" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "文件夹 MX-1" }));
    const fileCheckbox = screen.getByLabelText("选择日志文件 MX-1/app.bin");
    expect(fileCheckbox.parentElement?.lastElementChild).toBe(fileCheckbox);
    fireEvent.click(fileCheckbox);
    expect(screen.queryByText("crash.log")).toBeNull();
    const folderCheckbox = screen.getByLabelText("选择文件夹 MX-2 中的日志文件");
    expect(folderCheckbox.parentElement?.lastElementChild).toBe(folderCheckbox);
    fireEvent.click(folderCheckbox);
    fireEvent.click(screen.getByRole("button", { name: "删除选中（2）" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("logDownload.delete", {
        paths: ["MX-1/app.bin", "MX-2/crash.log"],
      }),
    );
  });

  it("树形原地展开和折叠 Windows 路径，保持父级、兄弟目录及键盘焦点", async () => {
    const paths = ["MX-1\\nested\\first.log", "MX-1\\nested\\second.log", "MX-1\\direct.log", "MX-2\\other.log"];
    const files = paths.map((relativePath) => ({
      id: relativePath,
      ticketKey: relativePath.split("\\")[0],
      name: relativePath.split("\\").at(-1),
      relativePath,
      size: 10,
      modifiedAt: "2026-08-26T00:00:00.000Z",
    }));
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "logDownload.getConfig") return { ok: true, data: { root: "C:\\logs", configured: true } };
      if (channel === "logDownload.list") return { ok: true, data: files };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    render(<LogManagementPage bridge={{ invoke, on: () => () => undefined }} />);
    const topFolder = await screen.findByRole("button", { name: "文件夹 MX-1" });
    const sibling = screen.getByRole("button", { name: "文件夹 MX-2" });
    expect(topFolder.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(screen.getByLabelText("选择文件夹 MX-2 中的日志文件"));
    expect(sibling.getAttribute("aria-expanded")).toBe("false");
    topFolder.focus();
    fireEvent.click(topFolder);
    expect(document.activeElement).toBe(topFolder);
    expect(topFolder.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "文件夹 MX-2" })).toBe(sibling);
    expect(screen.getByText("direct.log")).toBeTruthy();
    expect(screen.queryByText("first.log")).toBeNull();
    fireEvent.click(sibling);
    expect(screen.getByText("other.log")).toBeTruthy();
    expect(screen.getByText("direct.log")).toBeTruthy();
    expect(topFolder.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(sibling);
    expect(screen.queryByText("other.log")).toBeNull();
    const nestedFolder = screen.getByRole("button", { name: "文件夹 MX-1/nested" });
    nestedFolder.focus();
    fireEvent.click(nestedFolder);
    expect(document.activeElement).toBe(nestedFolder);
    expect(screen.getByText("direct.log")).toBeTruthy();
    fireEvent.click(screen.getByLabelText(`选择日志文件 ${paths[0]}`));
    fireEvent.click(nestedFolder);
    expect(nestedFolder.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("first.log")).toBeNull();
    expect(screen.getByRole("button", { name: "删除选中（2）" })).toBeTruthy();
    const nestedCheckbox = screen.getByLabelText("选择文件夹 MX-1/nested 中的日志文件") as HTMLInputElement;
    expect(nestedCheckbox.indeterminate).toBe(true);
    fireEvent.click(nestedCheckbox);
    expect(screen.getByRole("button", { name: "删除选中（3）" })).toBeTruthy();
    expect(nestedFolder.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(nestedCheckbox);
    expect(screen.getByRole("button", { name: "删除选中（1）" })).toBeTruthy();
    const selectAll = screen.getByLabelText("全选日志文件");
    expect(selectAll.parentElement?.lastElementChild).toBe(selectAll);
    fireEvent.click(selectAll);
    expect(screen.getByRole("button", { name: "删除选中（4）" })).toBeTruthy();
    fireEvent.click(selectAll);
    expect(screen.getByRole("button", { name: "删除选中（0）" })).toBeTruthy();
    topFolder.focus();
    fireEvent.click(topFolder);
    expect(document.activeElement).toBe(topFolder);
    expect(screen.queryByText("direct.log")).toBeNull();
    expect(screen.getByRole("button", { name: "文件夹 MX-2" })).toBe(sibling);
    expect(screen.queryByRole("button", { name: "返回上一级" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "日志目录导航" })).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith("logDownload.delete", expect.anything());
  });

  it("刷新或重新进入时移除失效选择，保留其他目录仍存在的原始文件路径", async () => {
    let files = ["MX-1/a.log", "MX-1/b.log", "MX-2/c.log"].map((relativePath) => ({
      id: relativePath, ticketKey: relativePath.split("/")[0], name: relativePath.split("/").at(-1),
      relativePath, size: 10, modifiedAt: "2026-08-26T00:00:00.000Z",
    }));
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "logDownload.getConfig") return { ok: true, data: { root: "/logs", configured: true } };
      if (channel === "logDownload.list") return { ok: true, data: files };
      if (channel === "logDownload.delete") return { ok: true, data: { deleted: (payload as { paths: string[] }).paths } };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    const { unmount } = render(<LogManagementPage bridge={bridge} />);
    await screen.findByRole("button", { name: "文件夹 MX-1" });
    fireEvent.click(screen.getByLabelText("选择文件夹 MX-1 中的日志文件"));
    fireEvent.click(screen.getByLabelText("选择文件夹 MX-2 中的日志文件"));
    expect(screen.getByRole("button", { name: "删除选中（3）" })).toBeTruthy();
    files = [files[1]!];
    fireEvent.click(screen.getByRole("button", { name: "刷新日志列表" }));
    const deleteButton = await screen.findByRole("button", { name: "删除选中（1）" });
    expect((screen.getByLabelText("选择文件夹 MX-1 中的日志文件") as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByLabelText("选择文件夹 MX-2 中的日志文件")).toBeNull();
    fireEvent.click(deleteButton);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("logDownload.delete", { paths: ["MX-1/b.log"] }));
    await screen.findByRole("button", { name: "删除选中（0）" });
    fireEvent.click(screen.getByLabelText("选择文件夹 MX-1 中的日志文件"));
    unmount();
    files = [];
    render(<LogManagementPage bridge={bridge} />);
    await screen.findByText("当前下载路径下没有可管理的工单日志文件。");
    expect((screen.getByRole("button", { name: "删除选中（0）" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
