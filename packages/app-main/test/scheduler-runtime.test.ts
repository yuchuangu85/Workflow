import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SCHEDULED_JOB_IDS,
  createApplicationScheduler,
  readSchedulerConfig,
} from "../src/scheduler-runtime";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture(config: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-scheduler-runtime-"));
  roots.push(root);
  const configFile = path.join(root, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, ...config }));
  const mcpManager = { runHealthCheck: vi.fn(async () => undefined) };
  const ticket = { pull: vi.fn(async () => undefined) };
  const sourceIndex = {
    scheduledSync: vi.fn(async () => ({ performed: true, repositoryIds: ["repo"] })),
    scheduledIndex: vi.fn(async () => ({ performed: true, repositoryIds: ["repo"] })),
  };
  const registry = {
    queueCounts: vi.fn(() => ({ queued: 0, running: 0, waitingHuman: 0, paused: 0 })),
    queueSnapshot: vi.fn(() => ({ paused: false, maxConcurrentTasks: 3, queued: [], waitingLock: [] })),
    tick: vi.fn(),
  };
  const logDownload = { cleanup: vi.fn(() => ({ deleted: 0, reclaimedBytes: 0 })) };
  const broadcast = vi.fn();
  return {
    root,
    configFile,
    mcpManager,
    ticket,
    sourceIndex,
    registry,
    logDownload,
    broadcast,
    scheduler: createApplicationScheduler({
      configFile,
      workspaceRoot: root,
      mcpManager,
      ticket,
      sourceIndex,
      logDownload,
      registry,
      broadcast,
    }),
  };
}

describe("application Scheduler runtime", () => {
  it("registers all design jobs and honors config defaults without persisting session toggles", async () => {
    const f = fixture({
      jira: { defaultProject: "MX" },
      scheduler: {
        jobs: {
          "ticket.pullIncremental": { enabled: true, intervalMs: 600_000 },
          "mcp.health": { intervalMs: 1_000 },
        },
      },
    });

    expect(f.scheduler.status().map((job) => job.id)).toEqual(SCHEDULED_JOB_IDS);
    expect(f.scheduler.status("ticket.pullIncremental")).toMatchObject({ enabled: true, intervalMs: 600_000 });
    expect(f.scheduler.status("mcp.health")).toMatchObject({ intervalMs: 1_000 });

    await f.scheduler.runNow("mcp.health");
    await f.scheduler.runNow("ticket.pullIncremental");
    await f.scheduler.runNow("queue.tick");
    await f.scheduler.runNow("logs.rotation");
    expect(f.mcpManager.runHealthCheck).toHaveBeenCalledTimes(1);
    expect(f.ticket.pull).toHaveBeenCalledWith({ projectName: "MX", pageSize: 100 });
    expect(f.registry.tick).toHaveBeenCalledTimes(1);
    expect(f.logDownload.cleanup).toHaveBeenCalledTimes(1);

    f.scheduler.setEnabled("mcp.health", false);
    expect(f.scheduler.status("mcp.health")).toMatchObject({ enabled: false });
    expect(readSchedulerConfig(f.configFile)?.jobs?.["mcp.health"]).toEqual({ intervalMs: 1_000 });
  });

  it("defers repository work when user tasks are busy and doubles its cadence only at saturation", async () => {
    const f = fixture();
    vi.mocked(f.registry.queueCounts).mockReturnValue({ queued: 0, running: 1, waitingHuman: 0, paused: 0 });
    vi.mocked(f.registry.queueSnapshot).mockReturnValue({ paused: false, maxConcurrentTasks: 3, queued: [], waitingLock: [] });

    await f.scheduler.runNow("repo.sync");
    await f.scheduler.runNow("index.incremental");
    expect(f.sourceIndex.scheduledSync).not.toHaveBeenCalled();
    expect(f.sourceIndex.scheduledIndex).not.toHaveBeenCalled();
    expect(f.scheduler.status("repo.sync")).toMatchObject({ lastResult: "skipped", lastReason: "user_task_running" });
    expect(f.scheduler.status("index.incremental")).toMatchObject({ lastResult: "skipped", lastReason: "user_task_running" });

    vi.mocked(f.registry.queueCounts).mockReturnValue({ queued: 0, running: 3, waitingHuman: 0, paused: 0 });
    await f.scheduler.runNow("repo.sync");
    expect(f.scheduler.status("repo.sync")).toMatchObject({ lastReason: "task_queue_saturated" });
  });

  it("rejects malformed scheduler configuration instead of accepting unsafe intervals", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-scheduler-config-"));
    roots.push(root);
    const configFile = path.join(root, "config.json");
    fs.writeFileSync(configFile, JSON.stringify({
      version: 1,
      scheduler: { jobs: { "mcp.health": { enabled: true, intervalMs: 0 }, unknown: { enabled: true } } },
    }));
    expect(readSchedulerConfig(configFile)).toEqual({ jobs: { "mcp.health": { enabled: true } } });
  });
});
