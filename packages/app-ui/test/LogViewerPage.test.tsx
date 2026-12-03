import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BridgeInvokeResult, IpcBridge } from "../src/bridge";
import { buildLogDisplayRows, LogViewerPage, type LogEntry } from "../src/pages/LogViewerPage";

const baseEntry: LogEntry = {
  id: "log-1",
  kind: "log",
  ts: "2026-09-15T01:00:00.000Z",
  level: "info",
  logger: "workflow.task",
  message: "task started",
  taskId: "task-7",
  sourceFile: "workflow.log",
};

function createBridge(queryEntries: LogEntry[] = [baseEntry]): {
  bridge: IpcBridge;
  invoke: ReturnType<typeof vi.fn>;
  emit: (topic: string, payload: unknown) => void;
} {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  const invoke = vi.fn(async (channel: string) => {
    if (channel === "protocol.version") return { ok: true, data: { eventMode: "push" } };
    if (channel === "logs.query") {
      return {
        ok: true,
        data: {
          entries: queryEntries,
          truncated: false,
          scannedFiles: 2,
          scannedBytes: 2048,
          invalidLines: 1,
        },
      };
    }
    if (channel === "logs.stream.subscribe") return { ok: true, data: { streamId: "stream-1" } };
    if (channel === "logs.stream.unsubscribe") return { ok: true, data: { ok: true } };
    return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
  });
  return {
    bridge: {
      invoke,
      on: (topic, handler) => {
        const topicHandlers = handlers.get(topic) ?? new Set();
        topicHandlers.add(handler);
        handlers.set(topic, topicHandlers);
        return () => topicHandlers.delete(handler);
      },
    },
    invoke,
    emit: (topic, payload) => handlers.get(topic)?.forEach((handler) => handler(payload)),
  };
}

describe("LogViewerPage", () => {
  it.each([
    { ok: false, error: { code: "E_PERMISSION", message: "capability negotiation denied" } },
    { ok: true, data: { eventMode: "unknown" } },
  ])("能力协商失败或模式无效时不尝试订阅: %j", async (protocol) => {
    const { bridge, invoke } = createBridge();
    const on = vi.fn(bridge.on);
    const originalInvoke = bridge.invoke;
    bridge.invoke = async (channel, payload) => channel === "protocol.version" ? protocol : originalInvoke(channel, payload);
    bridge.on = on;
    render(<LogViewerPage bridge={bridge} onOpenTask={vi.fn()} />);
    await act(async () => {});
    expect(invoke).not.toHaveBeenCalledWith("logs.stream.subscribe", expect.anything());
    expect(on).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain(protocol.ok ? "日志刷新模式不可用" : "capability negotiation denied");
  });

  it("共享宿主使用有界串行查询而不订阅实时流，卸载后停止刷新", async () => {
    vi.useFakeTimers();
    try {
      let resolvePoll: (result: BridgeInvokeResult) => void = () => undefined;
      const response = (message: string): BridgeInvokeResult => ({
        ok: true,
        data: { entries: [{ ...baseEntry, message }], truncated: false, scannedFiles: 1, scannedBytes: 64, invalidLines: 0 },
      });
      let queryCount = 0;
      const invoke = vi.fn(async (channel: string): Promise<BridgeInvokeResult> => {
        if (channel === "protocol.version") return { ok: true, data: { eventMode: "snapshot" } };
        if (channel === "logs.query") {
          queryCount += 1;
          if (queryCount === 2) return new Promise((resolve) => { resolvePoll = resolve; });
          return response("initial snapshot");
        }
        return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: `共享宿主未公开此 GUI 操作: ${channel}` } };
      });
      const { unmount } = render(<LogViewerPage bridge={{ invoke, on: vi.fn(() => () => undefined) }} onOpenTask={vi.fn()} />);
      await act(async () => {});
      expect(screen.getByText("initial snapshot")).toBeTruthy();
      expect(invoke).not.toHaveBeenCalledWith("logs.stream.subscribe", expect.anything());
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(queryCount).toBe(2);
      expect(invoke).toHaveBeenLastCalledWith("logs.query", { filters: {}, limit: 500 });
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      expect(queryCount).toBe(2);
      // Keep current content while a background query is pending, then replace the snapshot.
      expect(screen.getByText("initial snapshot")).toBeTruthy();
      await act(async () => { resolvePoll(response("updated snapshot")); });
      expect(screen.queryByText("initial snapshot")).toBeNull();
      expect(screen.getByText("updated snapshot")).toBeTruthy();
      unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      expect(queryCount).toBe(2);
      expect(invoke).not.toHaveBeenCalledWith("logs.stream.unsubscribe", expect.anything());
    } finally {
      vi.useRealTimers();
    }
  });

  it("共享宿主刷新沿用当前过滤条件并忽略切换过滤器前的查询结果", async () => {
    vi.useFakeTimers();
    try {
      let resolveOld: (result: BridgeInvokeResult) => void = () => undefined;
      let queryCount = 0;
      const invoke = vi.fn(async (channel: string, payload: unknown): Promise<BridgeInvokeResult> => {
        if (channel === "protocol.version") return { ok: true, data: { eventMode: "snapshot" } };
        if (channel === "logs.query") {
          queryCount += 1;
          if (queryCount === 2) return new Promise((resolve) => { resolveOld = resolve; });
          const text = (payload as { filters: { text?: string } }).filters.text;
          return { ok: true, data: { entries: [{ ...baseEntry, message: text ?? "initial" }] } };
        }
        return { ok: false, error: { code: "E_CHANNEL_UNKNOWN", message: channel } };
      });
      const { unmount } = render(<LogViewerPage bridge={{ invoke, on: () => () => undefined }} onOpenTask={vi.fn()} />);
      await act(async () => {});
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      fireEvent.change(screen.getByLabelText("文本"), { target: { value: "current filter" } });
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      await act(async () => {});
      await act(async () => { resolveOld({ ok: true, data: { entries: [{ ...baseEntry, message: "stale snapshot" }] } }); });
      expect(screen.queryByText("stale snapshot")).toBeNull();
      expect(screen.getByText("current filter")).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(invoke).toHaveBeenLastCalledWith("logs.query", { filters: { text: "current filter" }, limit: 500 });
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("提交级别、logger、trace、task、文本和类型过滤", async () => {
    const { bridge, invoke } = createBridge();
    render(<LogViewerPage bridge={bridge} onOpenTask={vi.fn()} />);
    await screen.findByText("task started");

    fireEvent.click(screen.getByLabelText("ERROR"));
    fireEvent.change(screen.getByLabelText("Logger"), { target: { value: " api " } });
    fireEvent.change(screen.getByLabelText("Trace ID"), { target: { value: "trace-1" } });
    fireEvent.change(screen.getByLabelText("Task ID"), { target: { value: "task-7" } });
    fireEvent.change(screen.getByLabelText("文本"), { target: { value: " timeout " } });
    fireEvent.click(screen.getByLabelText("span"));
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("logs.query", {
        filters: {
          levels: ["error"],
          logger: "api",
          traceId: "trace-1",
          taskId: "task-7",
          text: "timeout",
          kinds: ["log"],
        },
        limit: 500,
      }),
    );
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("logs.stream.subscribe", {
        filters: {
          levels: ["error"],
          logger: "api",
          traceId: "trace-1",
          taskId: "task-7",
          text: "timeout",
          kinds: ["log"],
        },
      }),
    );
  });

  it("按 parentSpanId 构建 span 父子树并展开 attributes", async () => {
    const child: LogEntry = {
      id: "child",
      kind: "span",
      ts: "2026-09-15T01:00:01.000Z",
      name: "db.query",
      traceId: "trace-1",
      spanId: "span-child",
      parentSpanId: "span-root",
      durationMs: 12,
      status: "OK",
      attributes: { table: "tasks" },
      sourceFile: "trace.log",
    };
    const root: LogEntry = {
      id: "root",
      kind: "span",
      ts: "2026-09-15T01:00:00.000Z",
      name: "task.run",
      traceId: "trace-1",
      spanId: "span-root",
      durationMs: 40,
      status: "OK",
      sourceFile: "trace.log",
    };
    expect(buildLogDisplayRows([child, root])).toEqual([
      { entry: root, depth: 0 },
      { entry: child, depth: 1 },
    ]);

    const { bridge } = createBridge([child, root]);
    render(<LogViewerPage bridge={bridge} onOpenTask={vi.fn()} />);
    const childRow = (await screen.findByText("db.query")).closest("tr");
    expect(childRow).toBeTruthy();
    expect(within(childRow!).getByText("12 ms · OK")).toBeTruthy();
    expect(within(childRow!).getByText("↳", { exact: false })).toBeTruthy();

    fireEvent.click(within(childRow!).getByRole("button", { name: "展开属性 child" }));
    expect(screen.getByLabelText("记录 child 的属性").textContent).toContain('"table": "tasks"');
  });

  it("接收属于当前 stream 的 logs.entry 实时事件", async () => {
    const { bridge, emit } = createBridge([]);
    render(<LogViewerPage bridge={bridge} onOpenTask={vi.fn()} />);
    await waitFor(() => expect(screen.getByText("暂无日志记录")).toBeTruthy());
    await act(async () => {});

    act(() => {
      emit("logs.entry", {
        streamIds: ["stream-1"],
        entry: { ...baseEntry, id: "live-1", message: "live event" },
      });
    });
    expect(screen.getByText("live event")).toBeTruthy();

    act(() => {
      emit("logs.entry", {
        streamIds: ["another-stream"],
        entry: { ...baseEntry, id: "ignored", message: "ignored event" },
      });
    });
    expect(screen.queryByText("ignored event")).toBeNull();
  });

  it("taskId 记录可跳转任务审计", async () => {
    const onOpenTask = vi.fn();
    const { bridge } = createBridge();
    render(<LogViewerPage bridge={bridge} onOpenTask={onOpenTask} />);
    fireEvent.click(await screen.findByRole("button", { name: "查看任务审计" }));
    expect(onOpenTask).toHaveBeenCalledWith("task-7");
  });
});
