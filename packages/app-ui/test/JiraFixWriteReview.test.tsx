import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FixWritePlan, FixWriteStage, FixWriteStatus } from "@jira/shared-ipc";
import { JiraFixWriteReview } from "../src/components/JiraFixWriteReview";

const hash = "f".repeat(64);
const taskId = "fix-one";
const base: FixWriteStatus = {
  schemaVersion: 1,
  taskId,
  revision: 5,
  phase: "analyzed",
  receipts: [],
  blockers: [],
};
function fixture(stage: FixWriteStage = "repair", changes: Partial<FixWritePlan> = {}) {
  const plan: FixWritePlan = {
    schemaVersion: 1,
    taskId,
    ticketKey: "MX-1",
    stage,
    revision: 5,
    canExecute: true,
    blockers: [],
    actions:
      stage === "deliver"
        ? ["local commit: exact SHA", "host record: MX-1", "Jira comment: Verified locally"]
        : ["apply scoped patch", "validate changed behavior"],
    scope: ["repo-a"],
    intentHash: hash,
    expiresAt: "2099-01-01T00:00:00.000Z",
    patch: {
      sha256: hash,
      files: ["src/foo.ts"],
      diff: "diff --git a/src/foo.ts b/src/foo.ts\n-script\n+<script>fixed</script>",
    },
    ...changes,
  };
  return {
    plan,
    api: {
      writePlan: vi.fn(async () => plan),
      writeStatus: vi.fn(async () => base),
      writeExecute: vi.fn(async () => base),
    },
  };
}
afterEach(() => vi.useRealTimers());
describe("opt-in write plan and effect receipts", () => {
  it("does not dispatch on mount, open or preview; shows exact patch and sends only revision and binding on explicit request", async () => {
    const { api, plan } = fixture();
    render(<JiraFixWriteReview api={api} taskId={taskId} />);
    expect(api.writeStatus).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("fix-write-open"));
    expect((await screen.findByTestId("fix-write-status")).textContent).toContain("analyzed");
    expect(api.writePlan).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("fix-write-plan-repair"));
    const diff = await screen.findByTestId("fix-write-diff");
    expect(diff.textContent).toBe(plan.patch!.diff);
    expect(diff.querySelector("script")).toBeNull();
    expect(screen.getByTestId("fix-write-plan").textContent).toContain("src/foo.ts");
    expect(api.writeExecute).not.toHaveBeenCalled();
    api.writeExecute.mockRejectedValueOnce(new Error("Native confirmation declined"));
    fireEvent.click(screen.getByTestId("fix-write-execute"));
    expect(api.writeExecute).toHaveBeenCalledExactlyOnceWith({
      taskId,
      stage: "repair",
      commandId: expect.any(String),
      expectedRevision: 5,
      intentHash: hash,
    });
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Native confirmation declined",
    );
    expect(screen.queryByTestId("fix-write-plan")).toBeNull();
    expect(api.writeExecute).toHaveBeenCalledTimes(1);
  });

  it.each<[FixWriteStage, Partial<FixWritePlan>]>([
    ["repair", { patch: undefined }],
    ["repair", { expiresAt: "2000-01-01T00:00:00Z" }],
    ["repair", { blockers: ["No owner-native confirmation"] }],
    ["repair", { revision: 3 }],
    ["repair", { canExecute: false }],
    ["deliver", { actions: ["local commit only"] }],
  ])(
    "refuses missing patch/scope actions, expiry, blocked or outdated %s plans",
    async (stage, changes) => {
      const { api } = fixture(stage, changes);
      render(<JiraFixWriteReview api={api} taskId={taskId} />);
      fireEvent.click(screen.getByTestId("fix-write-open"));
      fireEvent.click(screen.getByTestId("fix-write-plan-" + stage));
      const button = (await screen.findByTestId("fix-write-execute")) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
      expect(api.writeExecute).not.toHaveBeenCalled();
    },
  );

  it("shows the ordered delivery combination and partial results; unknown holds and only explicit refresh probes again", async () => {
    vi.useFakeTimers();
    const { api } = fixture("deliver");
    const partial: FixWriteStatus = {
      ...base,
      revision: 6,
      phase: "outcome_unknown",
      blockers: ["pending reconciliation"],
      receipts: [
        {
          id: "commit-1",
          effect: "commit",
          stage: "deliver",
          status: "completed",
          summary: "local SHA",
          at: "now",
        },
        {
          id: "record-1",
          effect: "record",
          stage: "deliver",
          status: "completed",
          summary: "record written",
          at: "now",
        },
        {
          id: "comment-1",
          effect: "comment",
          stage: "deliver",
          status: "outcome_unknown",
          summary: "comment response lost",
          at: "now",
        },
      ],
    };
    render(<JiraFixWriteReview api={api} taskId={taskId} />);
    fireEvent.click(screen.getByTestId("fix-write-open"));
    fireEvent.click(screen.getByTestId("fix-write-plan-deliver"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const actions = screen.getByTestId("fix-write-plan").querySelectorAll("ol li");
    expect([...actions].map((li) => li.textContent)).toEqual([
      "local commit: exact SHA",
      "host record: MX-1",
      "Jira comment: Verified locally",
    ]);
    expect(screen.getByTestId("fix-write-plan").textContent).toContain("不会推送");
    api.writeStatus.mockResolvedValue(partial);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(screen.getByTestId("fix-write-status").querySelectorAll("li")).toHaveLength(3);
    expect(screen.getByTestId("fix-write-unknown").textContent).toContain("禁止自动重发");
    const n = api.writeStatus.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(api.writeStatus).toHaveBeenCalledTimes(n);
    fireEvent.click(screen.getByRole("button", { name: "刷新写入回执" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(api.writeStatus).toHaveBeenCalledTimes(n + 1);
    expect((screen.getByTestId("fix-write-execute") as HTMLButtonElement).disabled).toBe(true);
    expect(api.writeExecute).not.toHaveBeenCalled();
  });
  it("reveals host blockers for transition with no fallback path to legacy Jira actions", async () => {
    const { api } = fixture("transition", { blockers: ["No deployment proof"], canExecute: false });
    render(<JiraFixWriteReview api={api} taskId={taskId} />);
    fireEvent.click(screen.getByTestId("fix-write-open"));
    fireEvent.click(screen.getByTestId("fix-write-plan-transition"));
    await waitFor(() =>
      expect(screen.getByTestId("fix-write-blockers").textContent).toContain("No deployment proof"),
    );
    expect(api.writeExecute).not.toHaveBeenCalled();
  });
});
