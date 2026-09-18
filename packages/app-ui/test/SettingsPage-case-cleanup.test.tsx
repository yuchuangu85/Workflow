import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type {
  CaseCleanupPlanView,
  CaseCleanupPreviewResponse,
  DataLifecycleManualCleanupPreview,
  DataLifecycleStorageSummary,
} from "@jira/shared-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { SettingsPage } from "../src/pages/SettingsPage";

const digest = "a".repeat(64);
const preview: CaseCleanupPreviewResponse = {
  staleDays: 180,
  cutoffAt: "2026-03-20T00:00:00.000Z",
  inventory: [
    { id: "case-auto", source: "auto", status: "excluded", updatedAt: "2025-01-01T00:00:00.000Z" },
    { id: "case-review", source: "manual", status: "needs_review", updatedAt: "2025-02-01T00:00:00.000Z" },
  ],
  inventoryDigest: digest,
  eligibleCount: 2,
};
const storageSummary: DataLifecycleStorageSummary = {
  generatedAt: "2026-09-16T00:00:00.000Z",
  categories: [
    { kind: "logs", itemCount: 2, totalBytes: 1536, retainedBytes: 512, protectedBytes: 0, automaticDeletableBytes: 1024 },
    { kind: "audit", itemCount: 1, totalBytes: 256, retainedBytes: 256, protectedBytes: 0, automaticDeletableBytes: 0 },
    { kind: "tickets", itemCount: 0, totalBytes: 0, retainedBytes: 0, protectedBytes: 0, automaticDeletableBytes: 0 },
    { kind: "attachments", itemCount: 0, totalBytes: 0, retainedBytes: 0, protectedBytes: 0, automaticDeletableBytes: 0 },
    { kind: "workspaces", itemCount: 1, totalBytes: 512, retainedBytes: 0, protectedBytes: 512, automaticDeletableBytes: 0 },
    { kind: "repository-clones", itemCount: 0, totalBytes: 0, retainedBytes: 0, protectedBytes: 0, automaticDeletableBytes: 0 },
    { kind: "source-index", itemCount: 0, totalBytes: 0, retainedBytes: 0, protectedBytes: 0, automaticDeletableBytes: 0 },
    { kind: "reports", itemCount: 0, totalBytes: 0, retainedBytes: 0, protectedBytes: 0, automaticDeletableBytes: 0 },
    { kind: "cases", itemCount: 0, totalBytes: 0, retainedBytes: 0, protectedBytes: 0, automaticDeletableBytes: 0 },
    { kind: "backups", itemCount: 0, totalBytes: 0, retainedBytes: 0, protectedBytes: 0, automaticDeletableBytes: 0 },
    { kind: "diagnostics", itemCount: 0, totalBytes: 0, retainedBytes: 0, protectedBytes: 0, automaticDeletableBytes: 0 },
    { kind: "preferences", itemCount: 0, totalBytes: 0, retainedBytes: 0, protectedBytes: 0, automaticDeletableBytes: 0 },
  ],
  totals: { itemCount: 4, totalBytes: 2304, retainedBytes: 768, protectedBytes: 512, automaticDeletableBytes: 1024 },
};

const manualCleanupPreview: DataLifecycleManualCleanupPreview = {
  generatedAt: "2026-09-16T00:00:00.000Z",
  inventoryDigest: "c".repeat(64),
  candidateCount: 4,
  totalBytes: 3584,
  inventory: [
    { handle: "d".repeat(64), kind: "repository-clones", bytes: 2048, byteEstimateBasis: "filesystem-bytes", recovery: "backup", createdAt: "2026-09-01T00:00:00.000Z" },
    { handle: "e".repeat(64), kind: "diagnostics", bytes: 512, byteEstimateBasis: "filesystem-bytes", recovery: "backup", createdAt: "2026-09-02T00:00:00.000Z" },
    { handle: "f".repeat(64), kind: "reports", bytes: 1024, byteEstimateBasis: "filesystem-bytes", recovery: "backup", createdAt: "2026-09-03T00:00:00.000Z", lastAccessedAt: "2026-09-16T12:34:56.000Z" },
    { handle: "a".repeat(64), kind: "source-index", bytes: 0, byteEstimateBasis: "unknown", recovery: "rebuildable", createdAt: "2026-09-04T00:00:00.000Z" },
  ],
};

const pendingPlan: CaseCleanupPlanView = {
  ...preview,
  id: "cleanup-plan-1",
  status: "pending",
  createdAt: "2026-09-16T00:00:00.000Z",
  cancelledAt: null,
  confirmedAt: null,
  deletedIds: [],
  deletedCount: 0,
  lastCheckedAt: null,
  lastObservedDigest: null,
};

function renderCleanup(
  invoke: IpcBridge["invoke"],
): void {
  render(<SettingsPage bridge={{ invoke, on: () => () => undefined }} initialModule="data" />);
}

function baseInvoke(options: { pending?: CaseCleanupPlanView | null; preview?: CaseCleanupPreviewResponse } = {}) {
  return vi.fn(async (channel: string) => {
    if (channel === "case.cleanup.pending") return { ok: true, data: options.pending ?? null };
    if (channel === "case.cleanup.preview") return { ok: true, data: options.preview ?? preview };
    if (channel === "dataLifecycle.storageSummary") return { ok: true, data: storageSummary };
    if (channel === "dataLifecycle.manualCleanup.preview") return { ok: true, data: manualCleanupPreview };
    if (channel === "dataLifecycle.workspaceCleanup.pending") return { ok: true, data: null };
    return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("设置 > 数据与隐私 > 存储用量", () => {
  it("展示聚合存储用量且不显示资源身份或本机路径", async () => {
    const invoke = baseInvoke();
    renderCleanup(invoke);

    const table = await screen.findByRole("table", { name: "本地存储用量" });
    expect(within(table).getByRole("row", { name: /日志 2 1\.5 KB 1\.0 KB 512 B/ })).toBeTruthy();
    expect(within(table).getByRole("row", { name: /任务工作区 1 512 B 0 B 512 B/ })).toBeTruthy();
    expect(screen.getByRole("status", { name: "共 4 项，2.3 KB；自动可回收 1.0 KB。" })).toBeTruthy();
    expect(screen.queryByText(/private\/|secret-log-file|customer-report/i)).toBeNull();
    expect(invoke).toHaveBeenCalledWith("dataLifecycle.storageSummary", {});
  });

  it("按字节估算口径展示文件、案例逻辑大小和未知项，并抑制 mixed 汇总", async () => {
    const mixedSummary: DataLifecycleStorageSummary = {
      generatedAt: storageSummary.generatedAt,
      categories: [
        { kind: "logs", itemCount: 1, totalBytes: 1536, retainedBytes: 1536, protectedBytes: 0, automaticDeletableBytes: 0, byteEstimateBasis: "filesystem-bytes", automaticDeletableByteEstimateBasis: "filesystem-bytes", retainedOrProtectedByteEstimateBasis: "filesystem-bytes", unknownByteItemCount: 0 },
        { kind: "cases", itemCount: 2, totalBytes: 4096, retainedBytes: 1024, protectedBytes: 3072, automaticDeletableBytes: 0, byteEstimateBasis: "logical-bytes", automaticDeletableByteEstimateBasis: "filesystem-bytes", retainedOrProtectedByteEstimateBasis: "logical-bytes", unknownByteItemCount: 0 },
        { kind: "source-index", itemCount: 1, totalBytes: 0, retainedBytes: 0, protectedBytes: 0, automaticDeletableBytes: 0, byteEstimateBasis: "unknown", automaticDeletableByteEstimateBasis: "filesystem-bytes", retainedOrProtectedByteEstimateBasis: "unknown", unknownByteItemCount: 1 },
        { kind: "tickets", itemCount: 0, totalBytes: 0, retainedBytes: 0, protectedBytes: 0, automaticDeletableBytes: 0, byteEstimateBasis: "filesystem-bytes", automaticDeletableByteEstimateBasis: "filesystem-bytes", retainedOrProtectedByteEstimateBasis: "filesystem-bytes", unknownByteItemCount: 0 },
      ],
      totals: { itemCount: 4, totalBytes: 5632, retainedBytes: 2560, protectedBytes: 3072, automaticDeletableBytes: 0, byteEstimateBasis: "mixed", automaticDeletableByteEstimateBasis: "filesystem-bytes", retainedOrProtectedByteEstimateBasis: "mixed", unknownByteItemCount: 1 },
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "dataLifecycle.storageSummary") return { ok: true, data: mixedSummary };
      if (channel === "dataLifecycle.manualCleanup.preview") return { ok: true, data: manualCleanupPreview };
      if (channel === "dataLifecycle.workspaceCleanup.pending") return { ok: true, data: null };
      if (channel === "case.cleanup.pending") return { ok: true, data: null };
      if (channel === "case.cleanup.preview") return { ok: true, data: preview };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    renderCleanup(invoke);

    const table = await screen.findByRole("table", { name: "本地存储用量" });
    expect(within(table).getByRole("row", { name: /日志 1 1\.5 KB 0 B 1\.5 KB/ })).toBeTruthy();
    expect(within(table).getByRole("row", { name: /案例库 2 4\.0 KB（序列化逻辑大小） 0 B 4\.0 KB（序列化逻辑大小）/ })).toBeTruthy();
    expect(within(table).getByRole("row", { name: /源码索引 1 大小未知 0 B 大小未知/ })).toBeTruthy();
    expect(within(table).getByRole("row", { name: /工单数据 0 0 B 0 B 0 B/ })).toBeTruthy();
    const aggregate = screen.getByRole("status", { name: "共 4 项；总量为混合口径，无法汇总；自动可回收 0 B。" });
    expect(aggregate.textContent).not.toContain("5.5 KB");
  });
});

describe("设置 > 数据与隐私 > 应用托管数据清理", () => {
  it("只展示不透明候选并以精确 digest 和选择项确认", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    let manual = manualCleanupPreview;
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "dataLifecycle.storageSummary") return { ok: true, data: storageSummary };
      if (channel === "dataLifecycle.manualCleanup.preview") return { ok: true, data: manual };
      if (channel === "dataLifecycle.manualCleanup.confirm") {
        expect(payload).toEqual({
          inventoryDigest: manualCleanupPreview.inventoryDigest,
          handles: [manualCleanupPreview.inventory[0]!.handle],
          confirmed: true,
        });
        manual = { ...manualCleanupPreview, inventory: [manualCleanupPreview.inventory[1]!], candidateCount: 1, totalBytes: 512, inventoryDigest: "f".repeat(64) };
        return { ok: true, data: { status: "completed", erasedCount: 1, totalBytes: 2048 } };
      }
      if (channel === "case.cleanup.pending") return { ok: true, data: null };
      if (channel === "case.cleanup.preview") return { ok: true, data: preview };
      if (channel === "dataLifecycle.workspaceCleanup.pending") return { ok: true, data: null };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    renderCleanup(invoke);

    const candidates = await screen.findByRole("list", { name: "应用托管数据清理候选项" });
    expect(within(candidates).getByLabelText("仓库副本 — 2.0 KB（创建恢复备份）")).toBeTruthy();
    expect(within(candidates).getByLabelText("诊断包 — 512 B（创建恢复备份）")).toBeTruthy();
    expect(within(candidates).getByLabelText("报告 — 1.0 KB（创建恢复备份）（最近更新 2026-09-16）")).toBeTruthy();
    expect(within(candidates).getByLabelText("源码索引 — 大小未知（可重建，免备份）")).toBeTruthy();
    expect(screen.queryByText(/private|\/Users|clone-cache/i)).toBeNull();
    fireEvent.click(within(candidates).getByLabelText("仓库副本 — 2.0 KB（创建恢复备份）"));
    fireEvent.click(screen.getByRole("button", { name: "确认清理已选 1 项" }));
    expect(await screen.findByText("已清理 1 项；已知文件体积估计为 2.0 KB，不代表实际释放的磁盘空间。")).toBeTruthy();
    await waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === "dataLifecycle.manualCleanup.preview")).toHaveLength(2));
  });

  it("支持按资源类别一次选择全部候选项", async () => {
    renderCleanup(baseInvoke());

    const candidates = await screen.findByRole("list", { name: "应用托管数据清理候选项" });
    fireEvent.click(screen.getByRole("button", { name: "选择全部仓库副本" }));

    expect(
      (within(candidates).getByLabelText("仓库副本 — 2.0 KB（创建恢复备份）") as HTMLInputElement).checked,
    ).toBe(true);
    expect((screen.getByRole("button", { name: "确认清理已选 1 项" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("选中报告时提示其不是可重建缓存", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "dataLifecycle.storageSummary") return { ok: true, data: storageSummary };
      if (channel === "dataLifecycle.manualCleanup.preview") return { ok: true, data: manualCleanupPreview };
      if (channel === "dataLifecycle.manualCleanup.confirm") {
        expect(payload).toEqual({
          inventoryDigest: manualCleanupPreview.inventoryDigest,
          handles: [manualCleanupPreview.inventory[2]!.handle],
          confirmed: true,
        });
        return { ok: true, data: { status: "completed", erasedCount: 1, totalBytes: 1024 } };
      }
      if (channel === "case.cleanup.pending") return { ok: true, data: null };
      if (channel === "case.cleanup.preview") return { ok: true, data: preview };
      if (channel === "dataLifecycle.workspaceCleanup.pending") return { ok: true, data: null };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    renderCleanup(invoke);

    expect(await screen.findByText("报告、审计、工单和偏好等文件或数据库资源清理前会创建恢复备份；源码索引和自动下载附件可重建且免备份。体积仅为清单估计，不承诺释放等量磁盘空间。")).toBeTruthy();
    const candidates = screen.getByRole("list", { name: "应用托管数据清理候选项" });
    fireEvent.click(within(candidates).getByLabelText("报告 — 1.0 KB（创建恢复备份）（最近更新 2026-09-16）"));
    fireEvent.click(screen.getByRole("button", { name: "确认清理已选 1 项" }));

    expect(confirm).toHaveBeenCalledWith(
      "确认清理 1 份默认应用报告？报告输出不是缓存，可能无法重新生成。清理前会创建恢复备份。",
    );
    expect(await screen.findByText("已清理 1 项；已知文件体积估计为 1.0 KB，不代表实际释放的磁盘空间。")).toBeTruthy();
  });


  it("源码索引单独清理时明确不备份且不删除源码、配置或副本", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "dataLifecycle.storageSummary") return { ok: true, data: storageSummary };
      if (channel === "dataLifecycle.manualCleanup.preview") return { ok: true, data: manualCleanupPreview };
      if (channel === "dataLifecycle.manualCleanup.confirm") {
        expect(payload).toEqual({
          inventoryDigest: manualCleanupPreview.inventoryDigest,
          handles: [manualCleanupPreview.inventory[3]!.handle],
          confirmed: true,
        });
        return { ok: true, data: { status: "completed", erasedCount: 1, totalBytes: 0 } };
      }
      if (channel === "case.cleanup.pending") return { ok: true, data: null };
      if (channel === "case.cleanup.preview") return { ok: true, data: preview };
      if (channel === "dataLifecycle.workspaceCleanup.pending") return { ok: true, data: null };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    renderCleanup(invoke);

    const candidates = await screen.findByRole("list", { name: "应用托管数据清理候选项" });
    fireEvent.click(within(candidates).getByLabelText("源码索引 — 大小未知（可重建，免备份）"));
    fireEvent.click(screen.getByRole("button", { name: "确认清理已选 1 项" }));

    expect(confirm).toHaveBeenCalledWith(
      "确认清理 1 个源码索引？索引可按需重建，不会创建恢复备份，也不会删除源码、仓库配置或仓库副本。",
    );
    expect(await screen.findByText("已清理 1 项；已知文件体积估计为 0 B，不代表实际释放的磁盘空间。")).toBeTruthy();
  });
});

describe("设置 > 数据与隐私 > 案例清理", () => {
  it("展示空安全预览并禁用计划创建", async () => {
    const emptyPreview = { ...preview, inventory: [], eligibleCount: 0 };
    renderCleanup(baseInvoke({ preview: emptyPreview }));

    expect(await screen.findByText("安全预览：0 个候选案例。")).toBeTruthy();
    expect(screen.getByText("当前没有符合清理条件的案例。")).toBeTruthy();
    expect((screen.getByRole("button", { name: "备份并创建清理计划" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("只展示安全预览的候选 ID 与状态，不展示案例文本", async () => {
    renderCleanup(baseInvoke());

    const list = await screen.findByRole("list", { name: "案例清理安全预览候选项" });
    expect(within(list).getByText("case-auto — excluded")).toBeTruthy();
    expect(within(list).getByText("case-review — needs_review")).toBeTruthy();
    expect(screen.queryByText(/secret case text/i)).toBeNull();
  });

  it("加载待确认计划并展示候选 ID 与状态", async () => {
    renderCleanup(baseInvoke({ pending: pendingPlan }));

    expect(await screen.findByText("待确认计划：2 个候选案例；状态：pending。")).toBeTruthy();
    const list = screen.getByRole("list", { name: "待确认案例清理候选项" });
    expect(within(list).getByText("case-auto — excluded")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "备份并创建清理计划" })).toBeNull();
  });

  it("先备份再创建计划并切换到待确认状态", async () => {
    let pending: CaseCleanupPlanView | null = null;
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "case.cleanup.pending") return { ok: true, data: pending };
      if (channel === "case.cleanup.preview") return { ok: true, data: preview };
      if (channel === "case.cleanup.create") {
        expect(payload).toEqual({ staleDays: 180 });
        pending = pendingPlan;
        return { ok: true, data: { status: "created", plan: pendingPlan } };
      }
      if (channel === "dataLifecycle.storageSummary") return { ok: true, data: storageSummary };
      if (channel === "dataLifecycle.manualCleanup.preview") return { ok: true, data: manualCleanupPreview };
      if (channel === "dataLifecycle.workspaceCleanup.pending") return { ok: true, data: null };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    renderCleanup(invoke);

    fireEvent.click(await screen.findByRole("button", { name: "备份并创建清理计划" }));
    expect(await screen.findByText(/完整数据备份已完成，案例清理计划已创建/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "确认清理精确清单" })).toBeTruthy();
  });

  it("使用 planId、inventoryDigest 与 confirmed 精确确认", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    let pending: CaseCleanupPlanView | null = pendingPlan;
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "case.cleanup.pending") return { ok: true, data: pending };
      if (channel === "case.cleanup.preview") return { ok: true, data: preview };
      if (channel === "case.cleanup.confirm") {
        expect(payload).toEqual({ planId: pendingPlan.id, inventoryDigest: digest, confirmed: true });
        pending = null;
        return {
          ok: true,
          data: {
            planId: pendingPlan.id,
            status: "completed",
            confirmedAt: "2026-09-16T01:00:00.000Z",
            deletedIds: ["case-auto", "case-review"],
            deletedCount: 2,
            inventoryDigest: digest,
          },
        };
      }
      if (channel === "dataLifecycle.storageSummary") return { ok: true, data: storageSummary };
      if (channel === "dataLifecycle.manualCleanup.preview") return { ok: true, data: manualCleanupPreview };
      if (channel === "dataLifecycle.workspaceCleanup.pending") return { ok: true, data: null };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    renderCleanup(invoke);

    fireEvent.click(await screen.findByRole("button", { name: "确认清理精确清单" }));
    expect(await screen.findByText("案例清理已完成，共删除 2 个案例。")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("case.cleanup.confirm", {
      planId: pendingPlan.id,
      inventoryDigest: digest,
      confirmed: true,
    });
  });

  it("取消待确认计划并重新加载", async () => {
    let pending: CaseCleanupPlanView | null = pendingPlan;
    const invoke = vi.fn(async (channel: string, payload: unknown) => {
      if (channel === "case.cleanup.pending") return { ok: true, data: pending };
      if (channel === "case.cleanup.preview") return { ok: true, data: preview };
      if (channel === "case.cleanup.cancel") {
        expect(payload).toEqual({ planId: pendingPlan.id });
        pending = null;
        return { ok: true, data: { planId: pendingPlan.id, status: "cancelled", cancelledAt: "2026-09-16T01:00:00.000Z" } };
      }
      if (channel === "dataLifecycle.storageSummary") return { ok: true, data: storageSummary };
      if (channel === "dataLifecycle.manualCleanup.preview") return { ok: true, data: manualCleanupPreview };
      if (channel === "dataLifecycle.workspaceCleanup.pending") return { ok: true, data: null };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    renderCleanup(invoke);

    fireEvent.click(await screen.findByRole("button", { name: "取消案例清理计划" }));
    expect(await screen.findByText("案例清理计划已取消，未删除案例。")).toBeTruthy();
    await waitFor(() => expect(invoke.mock.calls.filter(([channel]) => channel === "case.cleanup.pending")).toHaveLength(2));
  });

  it("展示非冲突 typed error 且保留当前安全预览", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "case.cleanup.pending") return { ok: true, data: null };
      if (channel === "case.cleanup.preview") return { ok: true, data: preview };
      if (channel === "case.cleanup.create") {
        return { ok: false, error: { code: "E_BACKUP_FAILED", message: "完整数据备份失败" } };
      }
      if (channel === "dataLifecycle.storageSummary") return { ok: true, data: storageSummary };
      if (channel === "dataLifecycle.manualCleanup.preview") return { ok: true, data: manualCleanupPreview };
      if (channel === "dataLifecycle.workspaceCleanup.pending") return { ok: true, data: null };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    renderCleanup(invoke);

    fireEvent.click(await screen.findByRole("button", { name: "备份并创建清理计划" }));
    expect((await screen.findByRole("alert")).textContent).toContain("[E_BACKUP_FAILED] 完整数据备份失败");
    expect(screen.getByText("安全预览：2 个候选案例。")).toBeTruthy();
  });

  it("展示 typed conflict 并重新加载最新计划与安全预览", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const latestPlan = { ...pendingPlan, inventory: [pendingPlan.inventory[1]!], eligibleCount: 1, inventoryDigest: "b".repeat(64) };
    let loadCount = 0;
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "case.cleanup.pending") {
        loadCount += 1;
        return { ok: true, data: loadCount === 1 ? pendingPlan : latestPlan };
      }
      if (channel === "case.cleanup.preview") return { ok: true, data: loadCount <= 1 ? preview : latestPlan };
      if (channel === "case.cleanup.confirm") {
        return { ok: false, error: { code: "E_CONFLICT", message: "案例清理确认与待处理计划不匹配" } };
      }
      if (channel === "dataLifecycle.storageSummary") return { ok: true, data: storageSummary };
      if (channel === "dataLifecycle.manualCleanup.preview") return { ok: true, data: manualCleanupPreview };
      if (channel === "dataLifecycle.workspaceCleanup.pending") return { ok: true, data: null };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    renderCleanup(invoke);

    fireEvent.click(await screen.findByRole("button", { name: "确认清理精确清单" }));
    expect((await screen.findByRole("alert")).textContent).toContain("[E_CONFLICT] 案例清理确认与待处理计划不匹配");
    await waitFor(() => expect(screen.getByText("待确认计划：1 个候选案例；状态：pending。")).toBeTruthy());
    expect(invoke.mock.calls.filter(([channel]) => channel === "case.cleanup.preview")).toHaveLength(2);
  });
});
