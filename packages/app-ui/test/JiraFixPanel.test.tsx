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

describe("version-bound fix controls", () => {
  const pending = {
    requestId: "req-9",
    revision: 2,
    kind: "input" as const,
    prompt: "Read this ticket?",
    intentHash: "a".repeat(64),
    humanOnly: false,
    canRespond: true,
    confirmation: "not-required" as const,
    expiresAt: "2099-01-01T00:00:00Z",
  };
  it("opts into review, binds exact displayed intent, refreshes a race without replaying, and cancels only on click", async () => {
    let stage = 0;
    const snapshots = [
      snap({ phase: "needs_input", revision: 4, highWatermark: 0, canCancel: true, pending }),
      snap({ phase: "analyzing", revision: 6, highWatermark: 0, canCancel: true }),
      snap({ phase: "cancelling", revision: 7, highWatermark: 0 }),
    ];
    const invoke = vi.fn<IpcBridge["invoke"]>(async (name) => {
      if (name === "fix.list") return { ok: true, data: [row] };
      if (name === "fix.start") return { ok: true, data: row };
      if (name === "fix.snapshot") return { ok: true, data: snapshots[stage] };
      if (name === "fix.answer") {
        stage = 1;
        return { ok: false, error: { code: "E_CONFLICT", message: "stale" } };
      }
      if (name === "fix.cancel") {
        stage = 2;
        return { ok: true, data: { acceptedRevision: 7 } };
      }
      throw new Error("Unspecified channel");
    });
    render(<JiraFixPanel bridge={{ invoke, on: () => () => {} }} ticketKey={row.ticketKey} />);
    fireEvent.click(screen.getByTestId("fix-review"));
    fireEvent.click(screen.getByTestId("fix-start"));
    expect((await screen.findByTestId("fix-pending")).textContent).toContain(pending.prompt);
    expect(invoke).toHaveBeenCalledWith("fix.start", {
      ticketKey: row.ticketKey,
      commandId: expect.any(String),
      reviewBeforeFetch: true,
    });
    expect(screen.getByTestId("fix-revision").textContent).toBe("4");
    fireEvent.click(screen.getByTestId("fix-answer-yes"));
    expect((await screen.findByTestId("fix-control-error")).textContent).toContain("未自动重试");
    expect(invoke).toHaveBeenCalledWith("fix.answer", {
      taskId: row.taskId,
      expectedRevision: 4,
      requestId: pending.requestId,
      requestRevision: pending.revision,
      intentHash: pending.intentHash,
      decision: true,
      commandId: expect.any(String),
    });
    const cancel = await screen.findByTestId("fix-cancel");
    expect(screen.queryByTestId("fix-pending")).toBeNull();
    expect(screen.getByTestId("fix-revision").textContent).toBe("6");
    expect(invoke.mock.calls.filter(([n]) => n === "fix.answer")).toHaveLength(1);
    fireEvent.click(cancel);
    expect(await screen.findByText("正在取消")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("fix.cancel", {
      taskId: row.taskId,
      expectedRevision: 6,
      commandId: expect.any(String),
    });
    expect(screen.queryByTestId("fix-cancel")).toBeNull();
  });

  it.each([
    ["unavailable", false],
    ["owner-native", true],
  ] as const)(
    "permission with %s confirmation has no inferred authority",
    async (confirmation, canRespond) => {
      const invoke = vi.fn<IpcBridge["invoke"]>(async (name) => {
        if (name === "fix.list") return { ok: true, data: [row] };
        if (name === "fix.snapshot")
          return {
            ok: true,
            data: snap({
              phase: "needs_permission",
              highWatermark: 0,
              pending: {
                ...pending,
                kind: "permission",
                confirmation,
                canRespond,
                humanOnly: true,
              },
            }),
          };
        if (name === "fix.permit")
          return {
            ok: false,
            error: { code: "E_PERMISSION", message: "Native owner declined; pending" },
          };
        throw new Error("Unexpected control");
      });
      render(<JiraFixPanel bridge={{ invoke, on: () => () => {} }} />);
      fireEvent.click(await screen.findByTestId("fix-open-" + row.taskId));
      const button = (await screen.findByTestId("fix-permit-yes")) as HTMLButtonElement;
      expect(button.disabled).toBe(!canRespond);
      fireEvent.click(button);
      const perms = invoke.mock.calls.filter(([n]) => n === "fix.permit");
      if (!canRespond) {
        expect(perms).toHaveLength(0);
        return;
      }
      expect((await screen.findByTestId("fix-control-error")).textContent).toContain(
        "Native owner declined",
      );
      expect(perms[0][1]).toEqual({
        taskId: row.taskId,
        expectedRevision: 1,
        requestId: pending.requestId,
        requestRevision: pending.revision,
        intentHash: pending.intentHash,
        decision: true,
        commandId: expect.any(String),
      });
      expect((await screen.findByTestId("fix-pending")).textContent).toContain(pending.prompt);
    },
  );
});

it("recovers only a temporary read outage and retains consumed GUI history across a partial page drain", async () => {
  vi.useFakeTimers();
  let drop = true;
  const invoke = vi.fn<IpcBridge["invoke"]>(async (name, payload) => {
    if (name === "fix.list") return { ok: true, data: [row] };
    if (name === "fix.snapshot")
      return { ok: true, data: snap({ highWatermark: 2, phase: "interrupted" }) };
    if (name === "fix.events") {
      const { after } = payload as { after: number };
      if (after === 1 && drop) {
        drop = false;
        return {
          ok: false,
          error: { code: "E_SERVER", detail: "host_unavailable", message: "offline" },
        };
      }
      return {
        ok: true,
        data: { events: [event(after + 1)], nextCursor: after + 1, highWatermark: 2 },
      };
    }
    throw new Error("No write on reconnect");
  });
  render(<JiraFixPanel bridge={{ invoke, on: () => () => {} }} />);
  await tick(0);
  fireEvent.click(screen.getByTestId("fix-open-" + row.taskId));
  await tick(0);
  expect(screen.getByRole("alert").textContent).toBe("offline");
  await tick(2000);
  expect(screen.getByTestId("fix-watermark").textContent).toBe("2");
  expect(
    invoke.mock.calls
      .filter(([n]) => n === "fix.events")
      .map(([, p]) => (p as { after: number }).after),
  ).toEqual([0, 1, 1]);
  expect(screen.getByTestId("fix-events").querySelectorAll("li")).toHaveLength(2);
});
