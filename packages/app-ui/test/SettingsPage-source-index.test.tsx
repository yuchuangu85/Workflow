import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { IpcBridge } from "../src/bridge";
import { SettingsPage } from "../src/pages/SettingsPage";

describe("设置 > 源码同步与索引", () => {
  it("展示远程 stale 原因/时间、索引状态，并提供逐仓库同步和构建动作", async () => {
    const repositories = [
      {
        id: "remote-app",
        name: "远程应用",
        kind: "remote",
        url: "https://example.test/app.git",
        branch: "develop",
        enabled: true,
        status: {
          head: "abcdef1234567890",
          lastFetchAt: "2026-09-11T01:00:00.000Z",
          stale: true,
          staleReason: "network unavailable",
          staleSince: "2026-09-11T02:00:00.000Z",
        },
        index: {
          builtAt: "2026-09-11T03:00:00.000Z",
          symbols: 42,
          vectors: 30,
          files: 200_001,
          symbolOnly: true,
          warnings: ["vector budget reached"],
        },
      },
    ];
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "repo.list") return { ok: true, data: repositories };
      if (channel === "repo.sync") return { ok: true, data: repositories[0]!.status };
      if (channel === "index.build") return { ok: true, data: { symbols: 42, vectors: 30 } };
      if (channel === "index.clear") return { ok: true, data: { repoId: "remote-app", cleared: true, symbols: 42, vectors: 30, files: 200_001 } };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    const bridge: IpcBridge = { invoke, on: () => () => undefined };
    render(<SettingsPage bridge={bridge} initialModule="source" />);

    expect(await screen.findByText("过期原因：network unavailable · 自 2026-09-11 02:00:00 UTC")).toBeTruthy();
    expect(screen.getByText(/42 symbols \/ 30 vectors · 200001 files/)).toBeTruthy();
    expect(screen.getByText(/仅符号索引/)).toBeTruthy();
    expect(screen.getByText("索引警告：vector budget reached")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "同步" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("repo.sync", { id: "remote-app" }));
    fireEvent.click(screen.getByRole("button", { name: "构建索引" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("index.build", { repoId: "remote-app" }));

    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(screen.getByRole("button", { name: "清理索引" }));
    expect(confirm).toHaveBeenCalledWith(
      "只删除该仓库的本地源码索引，不会删除源码仓库、仓库配置或克隆缓存。确认继续？",
    );
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("index.clear", { repoId: "remote-app" }));

    fireEvent.click(screen.getByRole("button", { name: "确认构建大型向量索引" }));
    expect(confirm).toHaveBeenCalledWith(
      "大型仓库向量索引会显著增加构建时间、内存和磁盘占用。确认继续？",
    );
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("index.build", {
        repoId: "remote-app",
        allowLargeVectors: true,
      }),
    );
    confirm.mockRestore();
  });

  it("将未执行的清理显示为仓库状态变化", async () => {
    const repository = {
      id: "local", name: "Local", kind: "local", path: "/safe/source", enabled: true,
      status: { head: "abc", lastFetchAt: null, stale: false },
      index: { symbols: 1, vectors: 1, files: 1 },
    };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "repo.list") return { ok: true, data: [repository] };
      if (channel === "index.clear") return { ok: true, data: { repoId: "local", cleared: false, symbols: 0, vectors: 0, files: 0 } };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<SettingsPage bridge={{ invoke, on: () => () => undefined }} initialModule="source" />);

    fireEvent.click(await screen.findByRole("button", { name: "清理索引" }));
    expect(await screen.findByText("Local 索引已不存在，未执行清理")).toBeTruthy();
    confirm.mockRestore();
  });

  it("取消确认时不会请求清理索引", async () => {
    const repository = {
      id: "local", name: "Local", kind: "local", path: "/safe/source", enabled: true,
      status: { head: "abc", lastFetchAt: null, stale: false },
      index: { symbols: 1, vectors: 1, files: 1 },
    };
    const invoke = vi.fn(async (channel: string) => channel === "repo.list"
      ? { ok: true, data: [repository] }
      : { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<SettingsPage bridge={{ invoke, on: () => () => undefined }} initialModule="source" />);

    fireEvent.click(await screen.findByRole("button", { name: "清理索引" }));
    expect(confirm).toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("index.clear", expect.anything());
    confirm.mockRestore();
  });

  it("把旧快照降级状态显示为同步未完成", async () => {
    const repository = { id: "remote", name: "Remote", kind: "remote", url: "https://example.test/r.git", enabled: true, status: { head: "abc", lastFetchAt: null, stale: false }, index: null };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "repo.list") return { ok: true, data: [repository] };
      if (channel === "repo.sync") return { ok: true, data: { ...repository.status, stale: true, staleReason: "offline" } };
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    render(<SettingsPage bridge={{ invoke, on: () => () => undefined }} initialModule="source" />);

    fireEvent.click(await screen.findByRole("button", { name: "同步" }));
    expect(await screen.findByText("Remote 同步未完成：offline")).toBeTruthy();
  });

  it("把同步失败直接显示在仓库设置页", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "repo.list") {
        return {
          ok: true,
          data: [{ id: "remote", name: "Remote", kind: "remote", url: "https://example.test/r.git", enabled: true, status: { head: null, lastFetchAt: null, stale: false }, index: null }],
        };
      }
      if (channel === "repo.sync") {
        return { ok: false, error: { code: "E_INTERNAL", message: "fetch failed" } };
      }
      return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
    });
    render(<SettingsPage bridge={{ invoke, on: () => () => undefined }} initialModule="source" />);

    fireEvent.click(await screen.findByRole("button", { name: "同步" }));
    expect(await screen.findByText("Remote 同步失败：fetch failed")).toBeTruthy();
  });
});
