import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { GlobalSearch } from "../src/components/GlobalSearch";
import type { SearchResult } from "../src/types";

function bridge(impl: Partial<IpcBridge>): IpcBridge {
  return {
    invoke: vi.fn(async () => ({ ok: true, data: [] })),
    on: vi.fn(() => () => undefined),
    ...impl,
  };
}

describe("GlobalSearch（S15）", () => {
  it("本地即时搜（防抖）出结果", async () => {
    const local: SearchResult[] = [
      { key: "MX-1", title: "启动崩溃", status: "Open", source: "local" },
    ];
    const b = bridge({ invoke: vi.fn(async () => ({ ok: true, data: local })) });
    render(<GlobalSearch bridge={b} onSelect={() => undefined} />);
    fireEvent.change(screen.getByLabelText("搜索框"), { target: { value: "启动" } });
    await waitFor(() => expect(screen.getByText("MX-1")).toBeTruthy(), { timeout: 2000 });
    expect(screen.getAllByText("本地").length).toBeGreaterThanOrEqual(2); // 域选项 + 结果徽标
  });

  it("Jira 回车搜索与本地结果同 key 合并去重", async () => {
    const jira: SearchResult[] = [
      { key: "MX-1", title: "启动崩溃(更新)", status: "Open", source: "jira" },
      { key: "MX-2", title: "网络超时", status: "In Progress", source: "jira" },
    ];
    const local: SearchResult[] = [
      { key: "MX-1", title: "启动崩溃", status: "Open", source: "local" },
    ];
    let mode = "jira";
    const b = bridge({
      invoke: vi.fn(async (_c: string, payload: unknown) => {
        const p = payload as { query?: string; mode?: string };
        if (p.mode === "simple") return { ok: true, data: jira };
        return { ok: true, data: local };
      }),
    });
    void mode;
    render(<GlobalSearch bridge={b} onSelect={() => undefined} />);
    fireEvent.change(screen.getByLabelText("搜索域"), { target: { value: "jira" } });
    fireEvent.change(screen.getByLabelText("搜索框"), { target: { value: "崩溃" } });
    fireEvent.keyDown(screen.getByLabelText("搜索框"), { key: "Enter" });
    await waitFor(() => {
      expect(screen.getAllByText(/MX-[12]/).length).toBe(2);
    });
    expect(screen.getAllByText("服务器").length).toBe(2); // 两条 Jira 结果徽标
  });
});
