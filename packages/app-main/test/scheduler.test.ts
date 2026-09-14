import { describe, expect, it, vi } from "vitest";
import {
  JobRegistry,
  Scheduler,
  SCHEDULER_CATCH_UP_INTERVAL_MS,
} from "../src/scheduler";

describe("Scheduler", () => {
  it("rejects invalid and duplicate job definitions", () => {
    const registry = new JobRegistry();
    expect(() => registry.register({ id: "bad id", intervalMs: 500, run() {} })).toThrow("invalid");
    registry.register({ id: "valid.job", intervalMs: 500, run() {} });
    expect(() => registry.register({ id: "valid.job", intervalMs: 500, run() {} })).toThrow("already registered");
  });

  it("keeps every job single-flight and records scheduled skips", async () => {
    let now = 0;
    let resolve!: () => void;
    const active = new Promise<void>((done) => { resolve = done; });
    const run = vi.fn(() => active);
    const scheduler = new Scheduler({ clock: () => now, random: () => 0.5, sleep: async () => {} });
    scheduler.register({ id: "queue.tick", intervalMs: 500, jitterMs: 0, run });
    scheduler.start();

    now = 500;
    await scheduler.tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.status("queue.tick")).toMatchObject({ running: true, skipCount: 0 });

    now = 1_000;
    await scheduler.tick();
    expect(run).toHaveBeenCalledTimes(1);
    expect(scheduler.status("queue.tick")).toMatchObject({ running: true, skipCount: 1, lastResult: "skipped" });

    resolve();
    await scheduler.waitForIdle("queue.tick");
    expect(scheduler.status("queue.tick")).toMatchObject({ running: false, lastResult: "success" });
    await scheduler.stop();
  });

  it("retries with bounded exponential backoff and does not retry jobs opted out of retries", async () => {
    const now = 0;
    const sleeps: number[] = [];
    const retryingRun = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("one"))
      .mockRejectedValueOnce(new Error("two"))
      .mockResolvedValueOnce();
    const neverRetryRun = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("mutation failed"));
    const scheduler = new Scheduler({
      clock: () => now,
      random: () => 0.5,
      sleep: async (duration) => { sleeps.push(duration); },
    });
    scheduler.register({ id: "retrying", intervalMs: 500, jitterMs: 0, run: retryingRun });
    scheduler.register({ id: "never.retry", intervalMs: 500, jitterMs: 0, retryPolicy: "never", run: neverRetryRun });

    await expect(scheduler.runNow("retrying")).resolves.toBe(true);
    expect(retryingRun).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([500, 1_000]);
    expect(scheduler.status("retrying")).toMatchObject({ failures: 0, lastResult: "success" });

    await expect(scheduler.runNow("never.retry")).resolves.toBe(true);
    expect(neverRetryRun).toHaveBeenCalledTimes(1);
    expect(scheduler.status("never.retry")).toMatchObject({ failures: 1, lastResult: "failed" });
  });

  it("alerts only when a job reaches three consecutive failed rounds", async () => {
    const alerts: unknown[] = [];
    const scheduler = new Scheduler({
      random: () => 0.5,
      sleep: async () => {},
      onAlert: (alert) => alerts.push(alert),
    });
    scheduler.register({ id: "failing.job", intervalMs: 500, jitterMs: 0, retryPolicy: "never", run: () => { throw new Error("offline"); } });
    await scheduler.runNow("failing.job");
    await scheduler.runNow("failing.job");
    expect(alerts).toHaveLength(0);
    await scheduler.runNow("failing.job");
    expect(alerts).toEqual([expect.objectContaining({ type: "consecutive_failures", jobId: "failing.job", failures: 3 })]);
  });

  it("catchs up low-frequency work once after resume and skips high-frequency work", async () => {
    let now = 0;
    const low = vi.fn();
    const high = vi.fn();
    const scheduler = new Scheduler({ clock: () => now, random: () => 0.5, sleep: async () => {} });
    scheduler.register({ id: "low.frequency", intervalMs: SCHEDULER_CATCH_UP_INTERVAL_MS, jitterMs: 0, run: low });
    scheduler.register({ id: "high.frequency", intervalMs: 500, jitterMs: 0, run: high });
    scheduler.start();
    scheduler.suspend();
    now = SCHEDULER_CATCH_UP_INTERVAL_MS + 1;
    scheduler.resume();
    await scheduler.waitForIdle("low.frequency");

    expect(low).toHaveBeenCalledTimes(1);
    expect(high).not.toHaveBeenCalled();
    expect(scheduler.status("high.frequency")).toMatchObject({ skipCount: 1, lastResult: "skipped", lastReason: "missed_during_sleep" });
    await scheduler.stop();
  });

  it("recalculates schedules on a large clock jump and keeps temporary enablement in memory", async () => {
    let now = 0;
    const scheduler = new Scheduler({ clock: () => now, random: () => 0.5, sleep: async () => {} });
    scheduler.register({ id: "toggle.job", intervalMs: 1_000, jitterMs: 0, run() {} });
    scheduler.start();
    const before = scheduler.status("toggle.job")!;
    now = 10 * 60_000;
    await scheduler.tick();
    const after = scheduler.status("toggle.job")!;
    expect(after.nextRunAt).toBe(now + 1_000);
    expect(after.nextRunAt).not.toBe(before.nextRunAt);

    expect(scheduler.setEnabled("toggle.job", false)).toMatchObject({ enabled: false, nextRunAt: null });
    expect(scheduler.setEnabled("toggle.job", true)).toMatchObject({ enabled: true, nextRunAt: now + 1_000 });
    await scheduler.stop();
  });

  it("reports an over-budget running job through the watchdog", async () => {
    let now = 0;
    let resolve!: () => void;
    const alerts: unknown[] = [];
    const pending = new Promise<void>((done) => { resolve = done; });
    const scheduler = new Scheduler({ clock: () => now, random: () => 0.5, sleep: async () => {}, onAlert: (alert) => alerts.push(alert) });
    scheduler.register({ id: "long.job", intervalMs: 500, jitterMs: 0, budgetMs: 100, run: () => pending });
    void scheduler.runNow("long.job");
    now = 301;
    expect(scheduler.runWatchdog()).toEqual([expect.objectContaining({ type: "watchdog", jobId: "long.job", durationMs: 301, budgetMs: 100 })]);
    expect(alerts).toHaveLength(1);
    resolve();
    await scheduler.waitForIdle("long.job");
  });
});
