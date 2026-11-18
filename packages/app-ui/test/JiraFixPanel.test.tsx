import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FixSnapshot, FixTaskSummary } from "@jira/shared-ipc";
import type { IpcBridge } from "../src/bridge";
import { JiraFixPanel } from "../src/components/JiraFixPanel";

const row: FixTaskSummary = {
  schemaVersion: 1,
  taskId: "fix-one",
  agentRunId: "run-1",
  ticketKey: "MX-1",
  phase: "analyzing",
  revision: 1,
  updatedAt: "2026-11-19T00:00:00Z",
};
const event = (seq: number) => ({
  schemaVersion: 1,
  taskId: row.taskId,
  seq,
  at: row.updatedAt,
  type: `stage-${seq}`,
});
const snap = (overrides: Partial<FixSnapshot>): FixSnapshot => ({
  ...row,
  highWatermark: 1,
  evidence: [],
  ...overrides,
});
const tick = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

afterEach(() => vi.useRealTimers());

describe("two-client Jira fix panel", () => {
  it("discovers a CLI task and follows only events at the snapshot watermark; unmount only detaches", async () => {
    vi.useFakeTimers();
    let visible = false;
    let terminal = false;
    const invoke = vi.fn<IpcBridge["invoke"]>(async (name, params) => {
      if (name === "fix.list") return { ok: true, data: visible ? [row] : [] };
      if (name === "fix.snapshot")
        return {
          ok: true,
          data: terminal
            ? snap({
                phase: "analyzed",
                highWatermark: 2,
                report: "<script>public report</script>",
                evidence: [{ id: "log-1", sha256: "a".repeat(64) }],
              })
            : snap({}),
        };
      if (name === "fix.events") {
        const cursor = (params as { after: number }).after;
        return {
          ok: true,
          data: {
            events: [event(1), event(2)].filter((e) => e.seq > cursor),
            nextCursor: 2,
            highWatermark: 2,
          },
        };
      }
      throw new Error("No mutations permitted for observers");
    });
    const { unmount } = render(<JiraFixPanel bridge={{ invoke, on: () => () => {} }} />);
    await tick(0);
    expect(screen.queryByTestId("fix-start")).toBeNull();
    visible = true;
    await tick(1000);
    fireEvent.click(screen.getByTestId("fix-open-fix-one"));
    await tick(0);
    expect(screen.getByTestId("fix-watermark").textContent).toBe("1");
    expect(screen.getByTestId("fix-events").textContent).not.toContain("stage-2");
    terminal = true;
    await tick(1000);
    expect(invoke).toHaveBeenCalledWith("fix.events", { taskId: row.taskId, after: 1, limit: 100 });
    expect(screen.getByTestId("fix-phase").dataset.phase).toBe("analyzed");
    expect(screen.getByTestId("fix-watermark").textContent).toBe("2");
    expect(screen.getByTestId("fix-report").textContent).toContain("public report");
    expect(screen.getByTestId("fix-report").querySelector("script")).toBeNull();
    expect(screen.getByTestId("fix-evidence").textContent).toContain("a".repeat(64));
    expect(screen.getByTestId("fix-events").textContent).toContain("stage-2");
    const before = invoke.mock.calls.length;
    unmount();
    await tick(5000);
    expect(invoke).toHaveBeenCalledTimes(before);
    expect(
      invoke.mock.calls.every(([name]) =>
        ["fix.list", "fix.snapshot", "fix.events"].includes(name),
      ),
    ).toBe(true);
  });

  it("does not start on mount, reuses command ID after ambiguous acceptance, and displays the host failure", async () => {
    let attempts = 0;
    const invoke = vi.fn<IpcBridge["invoke"]>(async (name) => {
      if (name === "fix.list") return { ok: true, data: attempts ? [row] : [] };
      if (name === "fix.start")
        return ++attempts === 1
          ? { ok: false, error: { code: "E_CONNECTION", message: "response lost" } }
          : { ok: true, data: row };
      if (name === "fix.snapshot")
        return {
          ok: true,
          data: snap({
            highWatermark: 0,
            phase: "blocked",
            error: { code: "NO_LOG", message: "No readable log attachment" },
          }),
        };
      throw new Error("Unexpected channel");
    });
    render(<JiraFixPanel bridge={{ invoke, on: () => () => {} }} ticketKey="MX-1" />);
    expect(invoke).toHaveBeenCalledWith("fix.list", { ticketKey: "MX-1" });
    expect(attempts).toBe(0);
    fireEvent.click(screen.getByTestId("fix-start"));
    expect(await screen.findByText("response lost")).toBeTruthy();
    fireEvent.click(screen.getByTestId("fix-start"));
    expect((await screen.findByTestId("fix-error")).textContent).toContain(
      "No readable log attachment",
    );
    const commands = invoke.mock.calls
      .filter(([name]) => name === "fix.start")
      .map(([, args]) => args);
    expect(commands).toHaveLength(2);
    expect(commands[0]).toEqual({ ticketKey: "MX-1", commandId: expect.any(String) });
    expect(commands[0]).toEqual(commands[1]);
    expect(screen.queryByTestId("fix-report")).toBeNull();
  });
});
