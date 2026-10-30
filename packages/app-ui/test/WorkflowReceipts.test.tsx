import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BusinessCapabilityIntent, ExecutionReceipt, WorkflowReceiptPage } from "@jira/shared-ipc";
import type { IpcBridge } from "../src/bridge";
import { WorkflowReceipts } from "../src/components/WorkflowReceipts";

function receipt(id: string, status: "outcome_unknown" | "completed" = "outcome_unknown"): ExecutionReceipt<BusinessCapabilityIntent> {
  return { schemaVersion: 1, id, status, revision: status === "completed" ? 2 : 1,
    owner: "workflow", businessRunId: "task-1", createdAt: "2026-10-30T00:00:00.000Z", updatedAt: "2026-10-30T00:00:00.000Z",
    intent: { schemaVersion: 1, businessRunId: "task-1", commandId: `command-${id}`, toolInvocationId: id,
      capability: "git.commit", effect: "write", scope: {}, scopeHash: "scope-hash", requestHash: "request-hash" },
    provenance: { source: "workflow-task-effects", operationKeyHash: "operation-hash", attempt: 0, kind: "commit",
      approvalAuthority: "workflow-gate", timestamps: "recorded", approvalStatus: "legacy_unavailable" } };
}
function fixture(pages: WorkflowReceiptPage[]) {
  const invoke = vi.fn<IpcBridge["invoke"]>(async () => ({ ok: true, data: pages.shift() }));
  const bridge: IpcBridge = { invoke, on: () => () => undefined };
  return { bridge, invoke };
}

describe("workflow execution receipt projection", () => {
  it("reads only on demand, preserves unknown outcome and historical proof gaps without actions", async () => {
    const f = fixture([{ receipts: [receipt("effect-1")], nextCursor: 1, hasMore: false }]);
    render(<WorkflowReceipts bridge={f.bridge} taskId="task-1" />);
    expect(f.invoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "查询执行回执" }));
    const panel = screen.getByRole("region", { name: "业务执行回执" });
    expect(await within(panel).findByText("结果未知，禁止自动重发")).toBeTruthy();
    expect(within(panel).getByText("历史审批证明不可用")).toBeTruthy();
    expect(within(panel).getByText("git.commit")).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: /批准|重试|重发|执行$/ })).toBeNull();
    expect(f.invoke.mock.calls).toEqual([["task.receipts", { taskId: "task-1", cursor: 0, limit: 50 }]]);
  });

  it("paginates by durable cursor and refreshes projections without changing business status", async () => {
    const verified = { ...receipt("effect-1", "completed"), approval: { schemaVersion: 1 as const, approvalRef: "gate-1", businessRunId: "task-1",
      attempt: 0, gate: "G2" as const, payloadHash: "payload-hash", effectRequestHash: "request-hash", consumedAt: "2026-10-30T00:00:00.000Z" },
      provenance: { ...receipt("effect-1").provenance!, approvalStatus: "verified" as const } };
    const f = fixture([
      { receipts: [receipt("effect-1")], nextCursor: 3, hasMore: true },
      { receipts: [receipt("effect-2")], nextCursor: 8, hasMore: false },
      { receipts: [verified], nextCursor: 3, hasMore: false },
    ]);
    render(<WorkflowReceipts bridge={f.bridge} taskId="task-1" />);
    fireEvent.click(screen.getByRole("button", { name: "查询执行回执" }));
    fireEvent.click(await screen.findByRole("button", { name: "更多回执" }));
    await waitFor(() => expect(screen.getAllByText("git.commit")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "刷新回执" }));
    expect(await screen.findByText("已核对原 Gate 审批")).toBeTruthy();
    expect(screen.getByText("gate-1")).toBeTruthy();
    expect(screen.getAllByText("git.commit")).toHaveLength(1);
    expect(screen.queryByText("结果未知，禁止自动重发")).toBeNull();
    expect(f.invoke.mock.calls.map(call => call[1])).toEqual([
      { taskId: "task-1", cursor: 0, limit: 50 }, { taskId: "task-1", cursor: 3, limit: 50 }, { taskId: "task-1", cursor: 0, limit: 50 },
    ]);
  });

  it("does not publish a late response for a different task and exposes read failures without write fallback", async () => {
    let release!: (value: { ok: boolean; data: WorkflowReceiptPage }) => void;
    const invoke = vi.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockResolvedValueOnce({ ok: false, error: { code: "E_PERMISSION", message: "Read denied" } });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    const ui = render(<WorkflowReceipts bridge={bridge} taskId="task-1" />);
    fireEvent.click(screen.getByRole("button", { name: "查询执行回执" }));
    ui.rerender(<WorkflowReceipts bridge={bridge} taskId="task-2" />);
    await act(async () => release({ ok: true, data: { receipts: [receipt("effect-1")], nextCursor: 1, hasMore: false } }));
    expect(screen.queryByText("git.commit")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "查询执行回执" }));
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Read denied");
    expect(invoke.mock.calls.every(call => call[0] === "task.receipts")).toBe(true);
  });
});
