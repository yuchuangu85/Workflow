import * as fs from "node:fs";
import type { SchedulerConfig, SchedulerJobConfig } from "@jira/core-config";
import type { AuditWriter } from "@jira/core-storage";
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
import { readAppConfig } from "./app-config-store";

export const SCHEDULED_JOB_IDS = [
  "mcp.health",
  "jira.statusRefresh",
  "ticket.pullIncremental",
  "repo.sync",
  "index.incremental",
  "logs.rotation",
  "workspace.cleanup",
  "case.governance",
  "disk.watermark",
  "memory.watermark",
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

interface DataLifecycleSchedulerPort {
  runScheduledRetention(): Promise<{
    preview: { deletableBytes: number; protectedBytes: number; items: readonly unknown[] };
    journal?: { status: string };
    configError?: string;
  }>;
  evaluateBudget(
    key: "freeDiskBytes" | "mainProcessRssBytes" | "rendererRssBytes",
    observed: number,
  ): { level: "ok" | "soft" | "hard"; action?: string };
}

interface CaseGovernancePort {
  govern(
    now?: string,
    staleDays?: number,
  ): {
    downgraded: string[];
    excluded: string[];
    reviewRequired: string[];
    contradictions: string[];
  };
}

export interface SchedulerRuntimeDeps {
  configFile: string;
  workspaceRoot: string;
  mcpManager: Pick<McpManager, "runHealthCheck">;
  ticket: TicketPullPort;
  sourceIndex: Pick<SourceIndexHandlers, "scheduledSync" | "scheduledIndex">;
  logDownload: DownloadLogCleanupPort;
  dataLifecycle?: DataLifecycleSchedulerPort;
  memoryUsage?: () =>
    | Promise<{ mainRssBytes: number; rendererRssBytes: number | null }>
    | { mainRssBytes: number; rendererRssBytes: number | null };
  captureMemoryReport?: (snapshot: {
    mainRssBytes: number;
    rendererRssBytes: number | null;
    level: "soft" | "hard";
  }) => void;
  cases: CaseGovernancePort;
  audit?: Pick<AuditWriter, "append">;
  registry: Pick<TaskRegistry, "queueCounts" | "queueSnapshot" | "tick"> &
    Partial<Pick<TaskRegistry, "pauseForResourcePressure">>;
  broadcast(topic: string, payload: unknown): void;
}

const DEFAULTS: Readonly<
  Record<
    ScheduledJobId,
    {
      intervalMs: number;
      enabled: boolean;
      budgetMs?: number;
      retryPolicy?: "exponential" | "never";
    }
  >
> = {
  "mcp.health": { intervalMs: 30_000, enabled: true, budgetMs: 10_000 },
  "jira.statusRefresh": { intervalMs: 5 * 60_000, enabled: true, budgetMs: 30_000 },
  "ticket.pullIncremental": { intervalMs: 30 * 60_000, enabled: false, budgetMs: 5 * 60_000 },
  "repo.sync": { intervalMs: 30 * 60_000, enabled: true, budgetMs: 10 * 60_000 },
  "index.incremental": { intervalMs: 10 * 60_000, enabled: true, budgetMs: 15 * 60_000 },
  "logs.rotation": { intervalMs: 24 * 60 * 60_000, enabled: true, retryPolicy: "never" },
  "workspace.cleanup": { intervalMs: 24 * 60 * 60_000, enabled: true, retryPolicy: "never" },
  "case.governance": { intervalMs: 7 * 24 * 60 * 60_000, enabled: true, retryPolicy: "never" },
  "disk.watermark": { intervalMs: 5 * 60_000, enabled: true, retryPolicy: "never" },
  "memory.watermark": { intervalMs: 30_000, enabled: true, retryPolicy: "never" },
  "queue.tick": { intervalMs: 500, enabled: true, budgetMs: 1_000 },
  "scheduler.watchdog": { intervalMs: 30_000, enabled: true, retryPolicy: "never" },
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Invalid/incomplete startup config must never start an unbounded background schedule. */
export function readSchedulerConfig(configFile: string): SchedulerConfig | undefined {
  try {
    const scheduler = asRecord(readAppConfig(configFile).scheduler);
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
      )
        next.intervalMs = job.intervalMs;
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
    const jira = asRecord(readAppConfig(configFile).jira);
    const project = jira?.defaultProject;
    return typeof project === "string" && project.trim() ? project.trim() : undefined;
  } catch {
    return undefined;
  }
}

function overrideOf(
  config: SchedulerConfig | undefined,
  id: ScheduledJobId,
): SchedulerJobConfig | undefined {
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
  let memoryHard = false;
  let lastMainMemoryLevel: "ok" | "soft" | "hard" = "ok";
  let lastRendererMemoryLevel: "ok" | "soft" | "hard" | "unknown" = "unknown";
  const scheduler = new Scheduler({
    onStatusChanged: (status: SchedulerJobStatus) =>
      deps.broadcast(TOPICS.schedulerStatusChanged, status),
    onAlert: (alert: SchedulerAlert) => deps.broadcast(TOPICS.schedulerAlert, alert),
  });

  scheduler
    .register(
      definition(config, "mcp.health", async () => {
        await deps.mcpManager.runHealthCheck();
      }),
    )
    .register(
      definition(config, "jira.statusRefresh", () => ({
        kind: "skipped",
        reason: "no_open_ticket_keys",
      })),
    )
    .register(
      definition(config, "ticket.pullIncremental", async () => {
        const intervalMs = scheduler.status("ticket.pullIncremental")!.intervalMs;
        if (diskLow) return defer("disk_watermark", intervalMs);
        if (memoryHard) return defer("memory_watermark", intervalMs);
        if (queueIsSaturated(deps.registry)) return defer("task_queue_saturated", intervalMs, 2);
        const projectName = defaultProject(deps.configFile);
        if (!projectName) return defer("jira_default_project_not_configured", intervalMs);
        await deps.ticket.pull({ projectName, pageSize: 100 });
      }),
    )
    .register(
      definition(config, "repo.sync", async () => {
        const intervalMs = scheduler.status("repo.sync")!.intervalMs;
        if (queueIsSaturated(deps.registry)) return defer("task_queue_saturated", intervalMs, 2);
        if (queueIsBusy(deps.registry)) return defer("user_task_running", intervalMs);
        const result = await deps.sourceIndex.scheduledSync();
        return result.performed ? undefined : defer("no_schedule_repositories", intervalMs);
      }),
    )
    .register(
      definition(config, "index.incremental", async () => {
        const intervalMs = scheduler.status("index.incremental")!.intervalMs;
        if (queueIsBusy(deps.registry)) return defer("user_task_running", intervalMs);
        const result = await deps.sourceIndex.scheduledIndex();
        return result.performed ? undefined : defer("no_schedule_repositories", intervalMs);
      }),
    )
    .register(
      definition(config, "logs.rotation", () => {
        const result = deps.logDownload.cleanup();
        return { reason: `deleted=${result.deleted};reclaimedBytes=${result.reclaimedBytes}` };
      }),
    )
    .register(
      definition(config, "workspace.cleanup", async () => {
        if (!deps.dataLifecycle)
          return { kind: "skipped", reason: "data_lifecycle_not_configured" };
        const result = await deps.dataLifecycle.runScheduledRetention();
        return {
          reason: [
            `candidates=${result.preview.items.length}`,
            `deletableBytes=${result.preview.deletableBytes}`,
            `protectedBytes=${result.preview.protectedBytes}`,
            `journal=${result.journal?.status ?? "none"}`,
            ...(result.configError ? [`configError=${result.configError}`] : []),
          ].join(";"),
        };
      }),
    )
    .register(
      definition(config, "case.governance", () => {
        const result = deps.cases.govern();
        for (const caseId of result.downgraded) {
          deps.audit?.append({
            actor: "system",
            action: "case.downgraded",
            payload: {
              caseId,
              reason: result.contradictions.includes(caseId) ? "contradiction" : "stale",
            },
          });
        }
        for (const caseId of result.excluded) {
          deps.audit?.append({
            actor: "system",
            action: "case.excluded",
            payload: { caseId, reason: "negative-quality-or-pollution" },
          });
        }
        deps.audit?.append({
          actor: "system",
          action: "case.governance",
          payload: result,
        });
        return {
          reason: `downgraded=${result.downgraded.length};excluded=${result.excluded.length};reviewRequired=${result.reviewRequired.length};contradictions=${result.contradictions.length}`,
        };
      }),
    )
    .register(
      definition(config, "disk.watermark", () => {
        const bytes = freeBytes(deps.workspaceRoot);
        if (bytes === null) {
          diskLow = false;
          return { reason: "statfs_unavailable" };
        }
        const budget = deps.dataLifecycle?.evaluateBudget("freeDiskBytes", bytes);
        diskLow = budget?.level === "hard" || (!budget && bytes < 1024 * 1024 * 1024);
        if (budget?.level === "soft" || budget?.level === "hard" || diskLow) {
          scheduler.reportAlert({
            type: "watermark",
            jobId: "disk.watermark",
            reason: `freeBytes=${bytes};level=${budget?.level ?? "hard"};action=${budget?.action ?? "reject-new-task"}`,
          });
        }
        return {
          reason: budget
            ? `${budget.level}:${budget.action ?? "none"}`
            : diskLow
              ? "below_1gb"
              : "healthy",
        };
      }),
    )
    .register(
      definition(config, "memory.watermark", async () => {
        if (!deps.memoryUsage || !deps.dataLifecycle) {
          memoryHard = false;
          return { kind: "skipped", reason: "memory_metrics_not_configured" };
        }
        const snapshot = await deps.memoryUsage();
        const main = deps.dataLifecycle.evaluateBudget(
          "mainProcessRssBytes",
          snapshot.mainRssBytes,
        );
        const renderer =
          snapshot.rendererRssBytes === null
            ? null
            : deps.dataLifecycle.evaluateBudget("rendererRssBytes", snapshot.rendererRssBytes);
        memoryHard = main.level === "hard";
        const pausedTaskIds =
          main.level === "hard" && lastMainMemoryLevel !== "hard"
            ? (deps.registry.pauseForResourcePressure?.("main_process_memory_hard") ?? [])
            : [];
        const rendererLevel = renderer?.level ?? "unknown";
        const memoryLevelChanged =
          main.level !== lastMainMemoryLevel || rendererLevel !== lastRendererMemoryLevel;
        if (main.level !== "ok" || rendererLevel === "soft" || rendererLevel === "hard") {
          deps.audit?.append({
            actor: "system",
            action: "resource.memory.watermark",
            payload: {
              mainRssBytes: snapshot.mainRssBytes,
              mainLevel: main.level,
              mainAction: main.action,
              rendererRssBytes: snapshot.rendererRssBytes,
              rendererLevel: renderer?.level ?? "unknown",
              rendererAction: renderer?.action,
              pausedTaskCount: pausedTaskIds.length,
            },
          });
        }
        if (memoryLevelChanged) {
          scheduler.reportAlert({
            type: "watermark",
            jobId: "memory.watermark",
            mainLevel: main.level,
            rendererLevel,
            reason: `mainRssBytes=${snapshot.mainRssBytes};mainLevel=${main.level};mainAction=${main.action ?? "none"};rendererRssBytes=${snapshot.rendererRssBytes ?? "unknown"};rendererLevel=${rendererLevel};rendererAction=${renderer?.action ?? "none"}`,
          });
        }
        if (main.level !== "ok" && main.level !== lastMainMemoryLevel) {
          deps.captureMemoryReport?.({ ...snapshot, level: main.level });
        }
        lastMainMemoryLevel = main.level;
        lastRendererMemoryLevel = rendererLevel;
        return { reason: `main=${main.level};renderer=${renderer?.level ?? "unknown"}` };
      }),
    )
    .register(
      definition(config, "queue.tick", () => {
        if (diskLow) return defer("disk_watermark", 500);
        if (memoryHard) return defer("memory_watermark", 500);
        deps.registry.tick();
      }),
    )
    .register(
      definition(config, "scheduler.watchdog", () => {
        scheduler.runWatchdog();
      }),
    );

  return scheduler;
}
