import * as fs from "node:fs";
import type { SchedulerConfig, SchedulerJobConfig } from "@jira/core-config";
import { TOPICS } from "@jira/shared-ipc";
import type { McpManager } from "@jira/mcp-client";
import type { SourceIndexHandlers } from "./source-index-handlers";
import type { TaskRegistry } from "./task-runner";
import {
  Scheduler,
  type SchedulerAlert,
  type SchedulerJobDefinition,
  type SchedulerJobResult,
  type SchedulerJobStatus,
} from "./scheduler";

export const SCHEDULED_JOB_IDS = [
  "mcp.health",
  "jira.statusRefresh",
  "ticket.pullIncremental",
  "repo.sync",
  "index.incremental",
  "logs.rotation",
  "disk.watermark",
  "queue.tick",
  "scheduler.watchdog",
] as const;

type ScheduledJobId = (typeof SCHEDULED_JOB_IDS)[number];

interface TicketPullPort {
  pull(payload: unknown): Promise<unknown>;
}

interface DownloadLogCleanupPort {
  cleanup(): { deleted: number; reclaimedBytes: number };
}

export interface SchedulerRuntimeDeps {
  configFile: string;
  workspaceRoot: string;
  mcpManager: Pick<McpManager, "runHealthCheck">;
  ticket: TicketPullPort;
  sourceIndex: Pick<SourceIndexHandlers, "scheduledSync" | "scheduledIndex">;
  logDownload: DownloadLogCleanupPort;
  registry: Pick<TaskRegistry, "queueCounts" | "queueSnapshot" | "tick">;
  broadcast(topic: string, payload: unknown): void;
}

const DEFAULTS: Readonly<Record<ScheduledJobId, { intervalMs: number; enabled: boolean; budgetMs?: number; retryPolicy?: "exponential" | "never" }>> = {
  "mcp.health": { intervalMs: 30_000, enabled: true, budgetMs: 10_000 },
  "jira.statusRefresh": { intervalMs: 5 * 60_000, enabled: true, budgetMs: 30_000 },
  "ticket.pullIncremental": { intervalMs: 30 * 60_000, enabled: false, budgetMs: 5 * 60_000 },
  "repo.sync": { intervalMs: 30 * 60_000, enabled: true, budgetMs: 10 * 60_000 },
  "index.incremental": { intervalMs: 10 * 60_000, enabled: true, budgetMs: 15 * 60_000 },
  "logs.rotation": { intervalMs: 24 * 60 * 60_000, enabled: true, retryPolicy: "never" },
  "disk.watermark": { intervalMs: 5 * 60_000, enabled: true, retryPolicy: "never" },
  "queue.tick": { intervalMs: 500, enabled: true, budgetMs: 1_000 },
  "scheduler.watchdog": { intervalMs: 30_000, enabled: true, retryPolicy: "never" },
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Invalid/incomplete startup config must never start an unbounded background schedule. */
export function readSchedulerConfig(configFile: string): SchedulerConfig | undefined {
  try {
    const root = asRecord(JSON.parse(fs.readFileSync(configFile, "utf8")));
    const scheduler = asRecord(root?.scheduler);
    if (!scheduler) return undefined;
    const enabled = scheduler.enabled;
    const jobsValue = asRecord(scheduler.jobs);
    const jobs: Partial<Record<ScheduledJobId, SchedulerJobConfig>> = {};
    for (const id of SCHEDULED_JOB_IDS) {
      const job = asRecord(jobsValue?.[id]);
      if (!job) continue;
      const next: SchedulerJobConfig = {};
      if (typeof job.enabled === "boolean") next.enabled = job.enabled;
      if (
        typeof job.intervalMs === "number" &&
        Number.isSafeInteger(job.intervalMs) &&
        job.intervalMs >= 500 &&
        job.intervalMs <= 7 * 24 * 60 * 60_000
      ) next.intervalMs = job.intervalMs;
      jobs[id] = next;
    }
    return {
      ...(typeof enabled === "boolean" ? { enabled } : {}),
      ...(Object.keys(jobs).length > 0 ? { jobs } : {}),
    };
  } catch {
    return undefined;
  }
}

function defaultProject(configFile: string): string | undefined {
  try {
    const root = asRecord(JSON.parse(fs.readFileSync(configFile, "utf8")));
    const jira = asRecord(root?.jira);
    const project = jira?.defaultProject;
    return typeof project === "string" && project.trim() ? project.trim() : undefined;
  } catch {
    return undefined;
  }
}

function overrideOf(config: SchedulerConfig | undefined, id: ScheduledJobId): SchedulerJobConfig | undefined {
  return config?.jobs?.[id];
}

function definition(
  config: SchedulerConfig | undefined,
  id: ScheduledJobId,
  run: SchedulerJobDefinition["run"],
): SchedulerJobDefinition {
  const defaults = DEFAULTS[id];
  const override = overrideOf(config, id);
  return {
    id,
    intervalMs: override?.intervalMs ?? defaults.intervalMs,
    jitterMs: 0,
    enabled: (config?.enabled ?? true) && (override?.enabled ?? defaults.enabled),
    ...(defaults.budgetMs === undefined ? {} : { budgetMs: defaults.budgetMs }),
    ...(defaults.retryPolicy === undefined ? {} : { retryPolicy: defaults.retryPolicy }),
    run,
  };
}

function defer(reason: string, intervalMs: number, multiplier = 1): SchedulerJobResult {
  return { kind: "skipped", reason, nextRunAfterMs: intervalMs * multiplier };
}

function queueIsBusy(registry: SchedulerRuntimeDeps["registry"]): boolean {
  const counts = registry.queueCounts();
  return counts.running > 0;
}

function queueIsSaturated(registry: SchedulerRuntimeDeps["registry"]): boolean {
  const counts = registry.queueCounts();
  return counts.running >= registry.queueSnapshot().maxConcurrentTasks;
}

function freeBytes(root: string): number | null {
  try {
    const stat = fs.statfsSync(root);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

/**
 * Registers the design's nine periodic jobs around existing service owners.
 * It never calls IPC handlers recursively and leaves task concurrency/locks inside TaskRegistry.
 */
export function createApplicationScheduler(deps: SchedulerRuntimeDeps): Scheduler {
  const config = readSchedulerConfig(deps.configFile);
  let diskLow = false;
  const scheduler = new Scheduler({
    onStatusChanged: (status: SchedulerJobStatus) => deps.broadcast(TOPICS.schedulerStatusChanged, status),
    onAlert: (alert: SchedulerAlert) => deps.broadcast(TOPICS.schedulerAlert, alert),
  });

  scheduler
    .register(definition(config, "mcp.health", async () => {
      await deps.mcpManager.runHealthCheck();
    }))
    .register(definition(config, "jira.statusRefresh", () =>
      ({ kind: "skipped", reason: "no_open_ticket_keys" }),
    ))
    .register(definition(config, "ticket.pullIncremental", async () => {
      const intervalMs = scheduler.status("ticket.pullIncremental")!.intervalMs;
      if (diskLow) return defer("disk_watermark", intervalMs);
      if (queueIsSaturated(deps.registry)) return defer("task_queue_saturated", intervalMs, 2);
      const projectName = defaultProject(deps.configFile);
      if (!projectName) return defer("jira_default_project_not_configured", intervalMs);
      await deps.ticket.pull({ projectName, pageSize: 100 });
    }))
    .register(definition(config, "repo.sync", async () => {
      const intervalMs = scheduler.status("repo.sync")!.intervalMs;
      if (queueIsSaturated(deps.registry)) return defer("task_queue_saturated", intervalMs, 2);
      if (queueIsBusy(deps.registry)) return defer("user_task_running", intervalMs);
      const result = await deps.sourceIndex.scheduledSync();
      return result.performed ? undefined : defer("no_schedule_repositories", intervalMs);
    }))
    .register(definition(config, "index.incremental", async () => {
      const intervalMs = scheduler.status("index.incremental")!.intervalMs;
      if (queueIsBusy(deps.registry)) return defer("user_task_running", intervalMs);
      const result = await deps.sourceIndex.scheduledIndex();
      return result.performed ? undefined : defer("no_schedule_repositories", intervalMs);
    }))
    .register(definition(config, "logs.rotation", () => {
      const result = deps.logDownload.cleanup();
      return { reason: `deleted=${result.deleted};reclaimedBytes=${result.reclaimedBytes}` };
    }))
    .register(definition(config, "disk.watermark", () => {
      const bytes = freeBytes(deps.workspaceRoot);
      diskLow = bytes !== null && bytes < 1024 * 1024 * 1024;
      if (diskLow) {
        scheduler.reportAlert({ type: "watermark", jobId: "disk.watermark", reason: `freeBytes=${bytes}` });
        return { reason: "below_1gb" };
      }
      return { reason: bytes === null ? "statfs_unavailable" : "healthy" };
    }))
    .register(definition(config, "queue.tick", () => {
      deps.registry.tick();
    }))
    .register(definition(config, "scheduler.watchdog", () => {
      scheduler.runWatchdog();
    }));

  return scheduler;
}
