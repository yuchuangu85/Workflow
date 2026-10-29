import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { CaseLibraryMetrics } from "@jira/shared-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { SettingsPage } from "../src/pages/SettingsPage";

const metrics: CaseLibraryMetrics = {
  generatedAt: "2026-09-17T00:00:00.000Z",
  recentHitWindowDays: 30,
  recentHitSince: "2026-08-18T00:00:00.000Z",
  totalCount: 6,
  builtinCount: 2,
  nonBuiltinCount: 4,
  bySource: { builtin: 2, auto: 3, manual: 1 },
  byStatus: { active: 4, needsReview: 1, excluded: 1 },
  byOutcome: { verified: 3, rejected: 1, aborted: 1, other: 1 },
  quality: { negative: 1, neutral: 2, positive: 3 },
  reviewRequiredCount: 2,
  totalHitCount: 17,
  recentlyHitCount: 3,
  timestamps: {
    oldestCreatedAt: "2026-01-01T00:00:00.000Z",
    newestCreatedAt: "2026-09-01T00:00:00.000Z",
    oldestUpdatedAt: "2026-02-01T00:00:00.000Z",
    newestUpdatedAt: "2026-09-16T00:00:00.000Z",
    oldestHitAt: "2026-07-01T00:00:00.000Z",
    newestHitAt: "2026-09-16T00:00:00.000Z",
  },
};

function renderCaseLibrary(invoke: IpcBridge["invoke"]): void {
  render(<SettingsPage bridge={{ invoke, on: () => () => undefined }} initialModule="case-library" />);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("设置 > 案例库", () => {
  it("只展示聚合治理与使用指标，并明确链接既有清理边界", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "case.library.metrics") return { ok: true, data: metrics };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    renderCaseLibrary(invoke);

    const view = await screen.findByRole("region", { name: "案例库" });
    const operations = within(view).getByRole("list", { name: "案例库运营指标" });
    expect(within(operations).getByText("内置 2 · 非内置 4")).toBeTruthy();
    expect(within(operations).getByText("活跃 4 · 待复核 1 · 已排除 1")).toBeTruthy();
    expect(within(operations).getByText("累计命中 17 次 · 最近 30 天命中过 3 个案例")).toBeTruthy();
    expect(within(view).getByText(/本模块始终只读/)).toBeTruthy();
    expect(within(view).getByRole("button", { name: "前往数据与隐私中的案例清理" })).toBeTruthy();
    expect(screen.queryByText(/customer root cause|\/Users\/private|case-secret-id/i)).toBeNull();
    expect(invoke).toHaveBeenCalledWith("case.library.metrics", {});
  });

  it("显式投影聚合字段并丢弃额外隐私数据", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "case.library.metrics") {
        return {
          ok: true,
          data: {
            ...metrics,
            id: "case-secret-id",
            summary: "customer root cause",
            path: "/Users/private/cases.db",
            bySource: { ...metrics.bySource, secret: "hidden" },
          },
        };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    renderCaseLibrary(invoke);

    expect(await screen.findByText("内置 2 · 非内置 4")).toBeTruthy();
    expect(screen.queryByText(/case-secret-id|customer root cause|\/Users\/private|hidden/i)).toBeNull();
  });

  it("离开并重新进入模块后忽略旧请求的迟到响应", async () => {
    let resolveOld: ((value: { ok: true; data: CaseLibraryMetrics }) => void) | undefined;
    const metricsInvoke = vi
      .fn()
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveOld = resolve; }),
      )
      .mockResolvedValueOnce({ ok: true, data: { ...metrics, totalHitCount: 99 } });
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "case.library.metrics") return metricsInvoke();
      if (channel === "config.get") return { ok: false, error: { code: "E_NOT_FOUND", message: "尚未配置" } };
      throw new Error(`Unexpected IPC channel: ${channel}`);
    });
    renderCaseLibrary(invoke);

    fireEvent.click(screen.getByRole("button", { name: /通用/ }));
    fireEvent.click(screen.getByRole("button", { name: /案例库/ }));
    expect(await screen.findByText("累计命中 99 次 · 最近 30 天命中过 3 个案例")).toBeTruthy();

    await act(async () => { resolveOld?.({ ok: true, data: { ...metrics, totalHitCount: 1 } }); });
    expect(screen.queryByText("累计命中 1 次 · 最近 30 天命中过 3 个案例")).toBeNull();
    expect(screen.getByText("累计命中 99 次 · 最近 30 天命中过 3 个案例")).toBeTruthy();
    expect(metricsInvoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls.filter(([channel]) => channel === "config.get")).toHaveLength(2);
  });

  it("支持手动刷新并展示刷新状态", async () => {
    let resolveRefresh: ((value: { ok: true; data: CaseLibraryMetrics }) => void) | undefined;
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, data: metrics })
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveRefresh = resolve; }),
      );
    renderCaseLibrary(invoke);
    await screen.findByText("累计命中 17 次 · 最近 30 天命中过 3 个案例");

    fireEvent.click(screen.getByRole("button", { name: "刷新指标" }));
    expect((screen.getByRole("button", { name: "刷新中…" }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { resolveRefresh?.({ ok: true, data: { ...metrics, totalHitCount: 18 } }); });
    expect(await screen.findByText("累计命中 18 次 · 最近 30 天命中过 3 个案例")).toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("展示 typed error 且允许重试", async () => {
    const invoke = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, error: { code: "E_STORAGE", message: "指标读取失败" } })
      .mockResolvedValueOnce({ ok: true, data: metrics });
    renderCaseLibrary(invoke);

    expect((await screen.findByRole("alert")).textContent).toContain("指标读取失败");
    fireEvent.click(screen.getByRole("button", { name: "刷新指标" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(await screen.findByText("内置 2 · 非内置 4")).toBeTruthy();
  });

  it("传输 Promise 拒绝后结束加载并允许重试", async () => {
    const invoke = vi.fn()
      .mockRejectedValueOnce(new Error("IPC disconnected"))
      .mockResolvedValueOnce({ ok: true, data: metrics });
    renderCaseLibrary(invoke);
    expect((await screen.findByRole("alert")).textContent).toContain("IPC disconnected");
    expect((screen.getByRole("button", { name: "刷新指标" }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "刷新指标" }));
    expect(await screen.findByText("内置 2 · 非内置 4")).toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("离开并重新进入模块后忽略旧请求的迟到传输错误", async () => {
    let rejectOld!: (error: Error) => void;
    const metricsInvoke = vi.fn()
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectOld = reject; }))
      .mockResolvedValueOnce({ ok: true, data: { ...metrics, totalHitCount: 99 } });
    const invoke: IpcBridge["invoke"] = async channel => channel === "case.library.metrics" ? metricsInvoke()
      : { ok: false, error: { code: "E_NOT_FOUND", message: "尚未配置" } };
    renderCaseLibrary(invoke);
    fireEvent.click(screen.getByRole("button", { name: /通用/ }));
    fireEvent.click(screen.getByRole("button", { name: /案例库/ }));
    expect(await screen.findByText("累计命中 99 次 · 最近 30 天命中过 3 个案例")).toBeTruthy();
    await act(async () => { rejectOld(new Error("obsolete transport failure")); });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("累计命中 99 次 · 最近 30 天命中过 3 个案例")).toBeTruthy();
  });

  it("桥切换后旧身份的响应不能覆盖新桥的指标", async () => {
    let resolveOld!: (value: { ok: true; data: CaseLibraryMetrics }) => void;
    const oldBridge: IpcBridge = { invoke: vi.fn(() => new Promise<{ ok: true; data: CaseLibraryMetrics }>(resolve => { resolveOld = resolve; })), on: () => () => {} };
    const newBridge: IpcBridge = { invoke: vi.fn(async () => ({ ok: true, data: { ...metrics, totalHitCount: 88 } })), on: () => () => {} };
    const { rerender } = render(<SettingsPage bridge={oldBridge} initialModule="case-library" />);
    rerender(<SettingsPage bridge={newBridge} initialModule="case-library" />);
    expect(await screen.findByText("累计命中 88 次 · 最近 30 天命中过 3 个案例")).toBeTruthy();
    await act(async () => { resolveOld({ ok: true, data: metrics }); });
    expect(screen.queryByText("累计命中 17 次 · 最近 30 天命中过 3 个案例")).toBeNull();
    expect(oldBridge.invoke).toHaveBeenCalledTimes(1);
    expect(newBridge.invoke).toHaveBeenCalledTimes(1);
  });
});
