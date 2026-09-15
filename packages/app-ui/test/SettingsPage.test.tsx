import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { SettingsPage } from "../src/pages/SettingsPage";

describe("设置 > 源码路径", () => {
  it("加载、添加和移除本地源码路径", async () => {
    const repositories = [{ id: "app", name: "主应用", path: "/src/app", enabled: true }];
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "repo.list") return { ok: true, data: repositories };
      if (channel === "repo.add") {
        const p = payload as { path: string; name?: string };
        repositories.push({
          id: "library",
          name: p.name || "library",
          path: p.path,
          enabled: true,
        });
        return { ok: true, data: repositories[1] };
      }
      if (channel === "repo.remove") {
        const id = (payload as { id: string }).id;
        const index = repositories.findIndex((repository) => repository.id === id);
        if (index >= 0) repositories.splice(index, 1);
        return { ok: true, data: { ok: true } };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<SettingsPage bridge={bridge} initialModule="source" />);

    expect(await screen.findByRole("heading", { name: "源码路径" })).toBeTruthy();
    expect(await screen.findByText("/src/app")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("源码名称"), { target: { value: "基础库" } });
    fireEvent.change(screen.getByRole("textbox", { name: "源码路径" }), {
      target: { value: "/src/library" },
    });
    fireEvent.click(screen.getByRole("button", { name: "添加源码路径" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("repo.add", { path: "/src/library", name: "基础库" }),
    );
    expect(await screen.findByText("/src/library")).toBeTruthy();

    fireEvent.click(screen.getAllByRole("button", { name: "移除" })[0]!);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("repo.remove", { id: "app" }));
  });

  it("可调起系统目录选择器并回填源码路径", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "repo.list") return { ok: true, data: [] };
      if (channel === "repo.selectDirectory") return { ok: true, data: "/src/selected-by-system" };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<SettingsPage bridge={bridge} initialModule="source" />);

    fireEvent.click(await screen.findByRole("button", { name: "选择源码文件夹…" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("repo.selectDirectory", {}));
    expect((screen.getByRole("textbox", { name: "源码路径" }) as HTMLInputElement).value).toBe(
      "/src/selected-by-system",
    );
    expect(await screen.findByText("已选择源码目录：/src/selected-by-system")).toBeTruthy();
  });

  it("从流程跳转时显示返回分析流程按钮", () => {
    const onBackToFlow = vi.fn();
    render(<SettingsPage initialModule="source" onBackToFlow={onBackToFlow} />);
    fireEvent.click(screen.getByRole("button", { name: "← 返回分析流程" }));
    expect(onBackToFlow).toHaveBeenCalledTimes(1);
  });
});

describe("设置 > 日志下载与管理", () => {
  it("保存下载路径，并使用显式复选框多选删除日志文件", async () => {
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
      if (channel === "logDownload.saveConfig") {
        return { ok: true, data: { root: (payload as { root: string }).root, configured: true } };
      }
      if (channel === "logDownload.delete") {
        return { ok: true, data: { deleted: (payload as { paths: string[] }).paths } };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<SettingsPage bridge={bridge} initialModule="logs" />);

    expect(await screen.findByText("app.bin")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("日志下载路径"), { target: { value: "/logs/new" } });
    fireEvent.click(screen.getByRole("button", { name: "保存日志下载路径" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("logDownload.saveConfig", { root: "/logs/new" }),
    );

    fireEvent.click(screen.getByLabelText("选择日志文件 MX-1/app.bin"));
    fireEvent.click(screen.getByLabelText("选择日志文件 MX-2/crash.log"));
    fireEvent.click(screen.getByRole("button", { name: "删除选中（2）" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("logDownload.delete", {
        paths: ["MX-1/app.bin", "MX-2/crash.log"],
      }),
    );
  });
});

describe("设置 > 报告导出", () => {
  it("加载、选择并保存报告导出路径", async () => {
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "report.getConfig") {
        return { ok: true, data: { root: "/reports/current", configured: true } };
      }
      if (channel === "report.selectDirectory") return { ok: true, data: "/reports/selected" };
      if (channel === "report.saveConfig") {
        return {
          ok: true,
          data: { root: (payload as { root: string }).root, configured: true },
        };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<SettingsPage bridge={bridge} initialModule="reports" />);

    const input = await screen.findByLabelText("报告导出路径");
    expect((input as HTMLInputElement).value).toBe("/reports/current");
    fireEvent.click(screen.getByRole("button", { name: "选择报告目录…" }));
    await waitFor(() => expect((input as HTMLInputElement).value).toBe("/reports/selected"));
    expect(invoke).toHaveBeenCalledWith("report.selectDirectory", {});

    fireEvent.click(screen.getByRole("button", { name: "保存报告导出路径" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("report.saveConfig", { root: "/reports/selected" }),
    );
    expect(await screen.findByText("报告导出路径已保存")).toBeTruthy();
  });
});

describe("设置 > 完整数据备份", () => {
  it("导出完整应用数据，并默认使用保留本机额外数据的合并导入", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "logDownload.getConfig") {
        return { ok: true, data: { root: "/logs", configured: false } };
      }
      if (channel === "logDownload.list") return { ok: true, data: [] };
      if (channel === "dataBackup.export") {
        return { ok: true, data: { canceled: false, path: "/backups/backup-1", fileCount: 8 } };
      }
      if (channel === "dataBackup.import") {
        return { ok: true, data: { canceled: false, importedFiles: 8, mode: "merge", restartRequired: true } };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<SettingsPage bridge={bridge} initialModule="data" />);

    expect(screen.queryByLabelText("日志下载路径")).toBeNull();
    expect(screen.getByRole("button", { name: "导出完整数据备份" }).closest(".settings-backup-actions")).not.toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "导出完整数据备份" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("dataBackup.export", {}));
    expect(await screen.findByText(/已导出 8 个应用数据文件/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "导入备份并合并" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("dataBackup.import", {}));
    expect(await screen.findByText(/本机未包含在备份中的数据已保留/)).toBeTruthy();
  });
});

describe("设置 > 高级 > 统一调度器", () => {
  it("展示任务状态并临时停用单个任务", async () => {
    const jobs = [{
      id: "mcp.health", intervalMs: 30_000, enabled: true, running: false, catchUp: false,
      retryPolicy: "exponential", maxRetries: 3, lastRunAt: null, lastDurationMs: null,
      failures: 0, skipCount: 0, nextRunAt: 30_000, lastResult: "success", lastReason: null,
    }];
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "scheduler.status") return { ok: true, data: jobs };
      if (channel === "scheduler.setEnabled") {
        return { ok: true, data: { ...jobs[0], enabled: (payload as { enabled: boolean }).enabled } };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<SettingsPage bridge={bridge} initialModule="advanced" />);

    expect(await screen.findByText("mcp.health")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "临时停用" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("scheduler.setEnabled", { jobId: "mcp.health", enabled: false }));
    expect(await screen.findByRole("button", { name: "恢复" })).toBeTruthy();
  });
  it("导出脱敏 ZIP、展示缺项并在文件夹中定位", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "scheduler.status") return { ok: true, data: [] };
      if (channel === "diag.export") {
        return {
          ok: true,
          data: {
            path: "/tmp/diag-test.zip",
            format: "zip",
            manifestEntry: "manifest.json",
            missing: [{ component: "crashDumps", reason: "crash_dumps_not_found" }],
          },
        };
      }
      if (channel === "app.openPath") return { ok: true, data: { ok: true } };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<SettingsPage bridge={bridge} initialModule="advanced" />);

    fireEvent.click(screen.getByRole("button", { name: "导出诊断包" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("diag.export", {}));
    expect(await screen.findByText(/crashDumps\(crash_dumps_not_found\)/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "在文件夹中显示" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("app.openPath", {
        path: "/tmp/diag-test.zip",
        reveal: true,
      }),
    );
  });

});
