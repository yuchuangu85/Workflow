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
    queueSnapshot: vi.fn(() => ({
      paused: false,
      maxConcurrentTasks: 3,
      queued: [],
      waitingLock: [],
    })),
    tick: vi.fn(),
  };
  const logDownload = { cleanup: vi.fn(() => ({ deleted: 0, reclaimedBytes: 0 })) };
  const cases = {
    govern: vi.fn(() => ({
      downgraded: ["case-stale", "case-conflict"],
      excluded: ["case-polluted"],
      reviewRequired: ["case-stale", "case-conflict"],
      contradictions: ["case-conflict"],
    })),
  };
  const audit = { append: vi.fn() };
  const memoryUsage = vi.fn(async () => ({
    mainRssBytes: 128 * 1024 ** 2,
    rendererRssBytes: 128 * 1024 ** 2,
  }));
  const captureMemoryReport = vi.fn();
  const dataLifecycle = {
    evaluateBudget: vi.fn((key: string, observed: number) => {
      if (key === "freeDiskBytes") return { level: "ok" as const };
      const hard = key === "mainProcessRssBytes" && observed > 1536 * 1024 ** 2;
      const soft = observed > 512 * 1024 ** 2;
      return hard
        ? { level: "hard" as const, action: "stop-analysis" }
        : soft
          ? { level: "soft" as const, action: "degrade" }
          : { level: "ok" as const };
    }),
  };
  const broadcast = vi.fn();
  return {
    root,
    configFile,
    mcpManager,
    ticket,
    sourceIndex,
    registry,
    logDownload,
    cases,
    audit,
    memoryUsage,
    captureMemoryReport,
    dataLifecycle,
    broadcast,
    scheduler: createApplicationScheduler({
      configFile,
      workspaceRoot: root,
      mcpManager,
      ticket,
      sourceIndex,
      logDownload,
      dataLifecycle,
      memoryUsage,
      captureMemoryReport,
      cases,
      audit,
      registry,
      broadcast,
    }),
  };
}

describe("application Scheduler runtime", () => {
  it("registers all design jobs and honors config defaults without persisting session toggles", async () => {
    const f = fixture({
      jira: { instanceUrl: "https://jira.example", defaultProject: "MX" },
      scheduler: {
        jobs: {
          "ticket.pullIncremental": { enabled: true, intervalMs: 600_000 },
          "mcp.health": { intervalMs: 1_000 },
        },
      },
    });

    expect(f.scheduler.status().map((job) => job.id)).toEqual(SCHEDULED_JOB_IDS);
    expect(f.scheduler.status("ticket.pullIncremental")).toMatchObject({
      enabled: true,
      intervalMs: 600_000,
    });
    expect(f.scheduler.status("mcp.health")).toMatchObject({ intervalMs: 1_000 });

    await f.scheduler.runNow("mcp.health");
    await f.scheduler.runNow("ticket.pullIncremental");
    await f.scheduler.runNow("queue.tick");
    await f.scheduler.runNow("logs.rotation");
    await f.scheduler.runNow("case.governance");
    expect(f.mcpManager.runHealthCheck).toHaveBeenCalledTimes(1);
    expect(f.ticket.pull).toHaveBeenCalledWith({ projectName: "MX", pageSize: 100 });
    expect(f.registry.tick).toHaveBeenCalledTimes(1);
    expect(f.logDownload.cleanup).toHaveBeenCalledTimes(1);
    expect(f.cases.govern).toHaveBeenCalledTimes(1);
    expect(f.audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "case.downgraded",
        payload: expect.objectContaining({ caseId: "case-conflict", reason: "contradiction" }),
      }),
    );
    expect(f.audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "case.excluded",
        payload: expect.objectContaining({ caseId: "case-polluted" }),
      }),
    );
    expect(f.audit.append).toHaveBeenCalledWith(
      expect.objectContaining({ action: "case.governance" }),
    );

    f.scheduler.setEnabled("mcp.health", false);
    expect(f.scheduler.status("mcp.health")).toMatchObject({ enabled: false });
    expect(readSchedulerConfig(f.configFile)?.jobs?.["mcp.health"]).toEqual({ intervalMs: 1_000 });
  });

  it("defers repository work when user tasks are busy and doubles its cadence only at saturation", async () => {
    const f = fixture();
    vi.mocked(f.registry.queueCounts).mockReturnValue({
      queued: 0,
      running: 1,
      waitingHuman: 0,
      paused: 0,
    });
    vi.mocked(f.registry.queueSnapshot).mockReturnValue({
      paused: false,
      maxConcurrentTasks: 3,
      queued: [],
      waitingLock: [],
    });

    await f.scheduler.runNow("repo.sync");
    await f.scheduler.runNow("index.incremental");
    expect(f.sourceIndex.scheduledSync).not.toHaveBeenCalled();
    expect(f.sourceIndex.scheduledIndex).not.toHaveBeenCalled();
    expect(f.scheduler.status("repo.sync")).toMatchObject({
      lastResult: "skipped",
      lastReason: "user_task_running",
    });
    expect(f.scheduler.status("index.incremental")).toMatchObject({
      lastResult: "skipped",
      lastReason: "user_task_running",
    });

    vi.mocked(f.registry.queueCounts).mockReturnValue({
      queued: 0,
      running: 3,
      waitingHuman: 0,
      paused: 0,
    });
    await f.scheduler.runNow("repo.sync");
    expect(f.scheduler.status("repo.sync")).toMatchObject({ lastReason: "task_queue_saturated" });
  });

  it("reports memory pressure, captures once per level, and blocks queue admission at hard main RSS", async () => {
    const f = fixture();
    vi.mocked(f.memoryUsage).mockResolvedValue({
      mainRssBytes: 600 * 1024 ** 2,
      rendererRssBytes: 700 * 1024 ** 2,
    });
    await f.scheduler.runNow("memory.watermark");
    await f.scheduler.runNow("memory.watermark");
    expect(f.captureMemoryReport).toHaveBeenCalledTimes(1);
    expect(f.captureMemoryReport).toHaveBeenCalledWith(expect.objectContaining({ level: "soft" }));
    expect(f.broadcast).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ jobId: "memory.watermark", type: "watermark" }),
    );

    vi.mocked(f.memoryUsage).mockResolvedValue({
      mainRssBytes: 2 * 1024 ** 3,
      rendererRssBytes: 128 * 1024 ** 2,
    });
    await f.scheduler.runNow("memory.watermark");
    await f.scheduler.runNow("queue.tick");
    expect(f.captureMemoryReport).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: "hard" }),
    );
    expect(f.registry.tick).not.toHaveBeenCalled();
    expect(f.scheduler.status("queue.tick")).toMatchObject({ lastReason: "memory_watermark" });

    vi.mocked(f.memoryUsage).mockResolvedValue({
      mainRssBytes: 128 * 1024 ** 2,
      rendererRssBytes: 128 * 1024 ** 2,
    });
    await f.scheduler.runNow("memory.watermark");
    expect(f.broadcast).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        jobId: "memory.watermark",
        mainLevel: "ok",
        rendererLevel: "ok",
      }),
    );
    await f.scheduler.runNow("queue.tick");
    expect(f.registry.tick).toHaveBeenCalledTimes(1);
  });

  it("stops queue admission when the disk watermark is hard and resumes after recovery", async () => {
    const f = fixture();
    vi.mocked(f.dataLifecycle.evaluateBudget).mockImplementation((key: string) =>
      key === "freeDiskBytes"
        ? { level: "hard", action: "reject-new-task" }
        : { level: "ok" },
    );

    await f.scheduler.runNow("disk.watermark");
    await f.scheduler.runNow("queue.tick");
    expect(f.registry.tick).not.toHaveBeenCalled();
    expect(f.scheduler.status("queue.tick")).toMatchObject({
      lastResult: "skipped",
      lastReason: "disk_watermark",
    });

    vi.mocked(f.dataLifecycle.evaluateBudget).mockImplementation((key: string) =>
      key === "freeDiskBytes" ? { level: "ok" } : { level: "ok" },
    );
    await f.scheduler.runNow("disk.watermark");
    await f.scheduler.runNow("queue.tick");
    expect(f.registry.tick).toHaveBeenCalledTimes(1);
  });

  it("rejects malformed scheduler configuration instead of accepting unsafe intervals", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mx-scheduler-config-"));
    roots.push(root);
    const configFile = path.join(root, "config.json");
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        scheduler: { jobs: { "mcp.health": { enabled: true, intervalMs: 1_000 } } },
      }),
    );
    const lastGood = { jobs: { "mcp.health": { enabled: true, intervalMs: 1_000 } } };
    expect(readSchedulerConfig(configFile)).toEqual(lastGood);
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        version: 1,
        scheduler: {
          jobs: { "mcp.health": { enabled: true, intervalMs: 0 }, unknown: { enabled: true } },
        },
      }),
    );
    expect(readSchedulerConfig(configFile)).toEqual(lastGood);
  });
});
