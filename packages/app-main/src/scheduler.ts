/**
 * 主进程内的轻量周期任务调度器。
 *
 * 设计目标：每个 job 独立 single-flight、非重叠、可观测，并在系统唤醒后仅
 * 对低频任务补跑一次。它不持久化运行状态：远端/本地业务状态由具体 job 自己
 * 的持久化游标或事务保证。
 */

export const SCHEDULER_SCAN_INTERVAL_MS = 500;
export const SCHEDULER_MIN_INTERVAL_MS = 500;
export const SCHEDULER_CATCH_UP_INTERVAL_MS = 5 * 60_000;
export const SCHEDULER_CLOCK_JUMP_MS = 5 * 60_000;
export const SCHEDULER_DEFAULT_MAX_RETRIES = 3;

export type SchedulerResultKind = "success" | "skipped" | "failed" | "aborted";
export type SchedulerRetryPolicy = "exponential" | "never";

export interface SchedulerJobResult {
  /** A job may deliberately defer work without being treated as a failure. */
  kind?: "success" | "skipped";
  reason?: string;
  /**
   * Optional explicit delay for a deliberate defer. This is used for backpressure
   * (for example a full user task queue) rather than treating it as a failed retry.
   */
  nextRunAfterMs?: number;
}

export interface SchedulerJobContext {
  jobId: string;
  /** One-based attempt number in the current scheduled round. */
  attempt: number;
  scheduledAt: number;
  signal: AbortSignal;
}

export interface SchedulerJobDefinition {
  id: string;
  intervalMs: number;
  /** Maximum random offset applied to every next schedule. Defaults to 10% of the interval. */
  jitterMs?: number;
  enabled?: boolean;
  /** Defaults to true for jobs with a period of at least five minutes. */
  catchUp?: boolean;
  retryPolicy?: SchedulerRetryPolicy;
  /** Retry count after the initial attempt. Ignored when retryPolicy is "never". */
  maxRetries?: number;
  /** Used by the watchdog job for observability only. */
  budgetMs?: number;
  run(context: SchedulerJobContext): Promise<SchedulerJobResult | void> | SchedulerJobResult | void;
}

export interface SchedulerJobStatus {
  id: string;
  intervalMs: number;
  enabled: boolean;
  running: boolean;
  catchUp: boolean;
  retryPolicy: SchedulerRetryPolicy;
  maxRetries: number;
  budgetMs?: number;
  lastRunAt: number | null;
  lastDurationMs: number | null;
  failures: number;
  skipCount: number;
  nextRunAt: number | null;
  lastResult: SchedulerResultKind | null;
  lastReason: string | null;
}

export interface SchedulerAlert {
  type: "consecutive_failures" | "watchdog" | "watermark";
  jobId: string;
  failures?: number;
  durationMs?: number;
  budgetMs?: number;
  reason?: string;
  mainLevel?: "ok" | "soft" | "hard";
  rendererLevel?: "ok" | "soft" | "hard" | "unknown";
}

interface JobEntry {
  definition: Required<Pick<SchedulerJobDefinition, "id" | "intervalMs" | "run">> &
    Omit<SchedulerJobDefinition, "id" | "intervalMs" | "run">;
  enabled: boolean;
  running: boolean;
  lastRunAt: number | null;
  lastDurationMs: number | null;
  failures: number;
  skipCount: number;
  nextRunAt: number | null;
  lastResult: SchedulerResultKind | null;
  lastReason: string | null;
  flight: Promise<void> | null;
  abortController: AbortController | null;
}

function assertJobDefinition(definition: SchedulerJobDefinition): void {
  if (!/^[a-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)*$/.test(definition.id)) {
    throw new TypeError(`Scheduler job id is invalid: ${definition.id}`);
  }
  if (!Number.isSafeInteger(definition.intervalMs) || definition.intervalMs < SCHEDULER_MIN_INTERVAL_MS) {
    throw new TypeError(`Scheduler job ${definition.id} intervalMs must be an integer >= ${SCHEDULER_MIN_INTERVAL_MS}`);
  }
  if (
    definition.jitterMs !== undefined &&
    (!Number.isSafeInteger(definition.jitterMs) || definition.jitterMs < 0 || definition.jitterMs > definition.intervalMs)
  ) {
    throw new TypeError(`Scheduler job ${definition.id} jitterMs must be between 0 and intervalMs`);
  }
  if (definition.maxRetries !== undefined && (!Number.isSafeInteger(definition.maxRetries) || definition.maxRetries < 0 || definition.maxRetries > 3)) {
    throw new TypeError(`Scheduler job ${definition.id} maxRetries must be an integer between 0 and 3`);
  }
  if (definition.budgetMs !== undefined && (!Number.isSafeInteger(definition.budgetMs) || definition.budgetMs <= 0)) {
    throw new TypeError(`Scheduler job ${definition.id} budgetMs must be a positive integer`);
  }
}

function toErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function abortError(signal: AbortSignal): boolean {
  return signal.aborted;
}

export class JobRegistry {
  private readonly entries = new Map<string, JobEntry>();

  register(definition: SchedulerJobDefinition): void {
    assertJobDefinition(definition);
    if (this.entries.has(definition.id)) throw new Error(`Scheduler job already registered: ${definition.id}`);
    const entry: JobEntry = {
      definition: { ...definition },
      enabled: definition.enabled ?? true,
      running: false,
      lastRunAt: null,
      lastDurationMs: null,
      failures: 0,
      skipCount: 0,
      nextRunAt: null,
      lastResult: null,
      lastReason: null,
      flight: null,
      abortController: null,
    };
    this.entries.set(definition.id, entry);
  }

  has(jobId: string): boolean {
    return this.entries.has(jobId);
  }

  entry(jobId: string): JobEntry | undefined {
    return this.entries.get(jobId);
  }

  all(): IterableIterator<JobEntry> {
    return this.entries.values();
  }

  statuses(): SchedulerJobStatus[] {
    return [...this.entries.values()].map((entry) => this.statusOf(entry));
  }

  status(jobId: string): SchedulerJobStatus | undefined {
    const entry = this.entries.get(jobId);
    return entry ? this.statusOf(entry) : undefined;
  }

  private statusOf(entry: JobEntry): SchedulerJobStatus {
    const definition = entry.definition;
    return {
      id: definition.id,
      intervalMs: definition.intervalMs,
      enabled: entry.enabled,
      running: entry.running,
      catchUp: definition.catchUp ?? definition.intervalMs >= SCHEDULER_CATCH_UP_INTERVAL_MS,
      retryPolicy: definition.retryPolicy ?? "exponential",
      maxRetries: definition.maxRetries ?? SCHEDULER_DEFAULT_MAX_RETRIES,
      ...(definition.budgetMs === undefined ? {} : { budgetMs: definition.budgetMs }),
      lastRunAt: entry.lastRunAt,
      lastDurationMs: entry.lastDurationMs,
      failures: entry.failures,
      skipCount: entry.skipCount,
      nextRunAt: entry.nextRunAt,
      lastResult: entry.lastResult,
      lastReason: entry.lastReason,
    };
  }
}

export interface SchedulerTimerApi {
  setInterval(handler: () => void, intervalMs: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface SchedulerOptions {
  registry?: JobRegistry;
  scanIntervalMs?: number;
  clock?: () => number;
  random?: () => number;
  timer?: SchedulerTimerApi;
  sleep?: (durationMs: number, signal: AbortSignal) => Promise<void>;
  onStatusChanged?: (status: SchedulerJobStatus) => void;
  onAlert?: (alert: SchedulerAlert) => void;
}

function nativeTimer(): SchedulerTimerApi {
  return {
    setInterval(handler, intervalMs) {
      const timer = setInterval(handler, intervalMs);
      timer.unref();
      return timer;
    },
    clearInterval(handle) {
      clearInterval(handle as NodeJS.Timeout);
    },
  };
}

function abortableSleep(durationMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error("Scheduler job aborted"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, durationMs);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(new Error("Scheduler job aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Single-instance main-process scheduler. */
export class Scheduler {
  readonly registry: JobRegistry;
  private readonly scanIntervalMs: number;
  private readonly clock: () => number;
  private readonly random: () => number;
  private readonly timer: SchedulerTimerApi;
  private readonly sleep: (durationMs: number, signal: AbortSignal) => Promise<void>;
  private readonly onStatusChanged?: (status: SchedulerJobStatus) => void;
  private readonly onAlert?: (alert: SchedulerAlert) => void;
  private timerHandle: unknown;
  private started = false;
  private suspendedAt: number | null = null;
  private lastObservedAt: number | null = null;

  constructor(options: SchedulerOptions = {}) {
    this.registry = options.registry ?? new JobRegistry();
    this.scanIntervalMs = options.scanIntervalMs ?? SCHEDULER_SCAN_INTERVAL_MS;
    if (!Number.isSafeInteger(this.scanIntervalMs) || this.scanIntervalMs < SCHEDULER_MIN_INTERVAL_MS) {
      throw new TypeError(`Scheduler scanIntervalMs must be an integer >= ${SCHEDULER_MIN_INTERVAL_MS}`);
    }
    this.clock = options.clock ?? Date.now;
    this.random = options.random ?? Math.random;
    this.timer = options.timer ?? nativeTimer();
    this.sleep = options.sleep ?? abortableSleep;
    this.onStatusChanged = options.onStatusChanged;
    this.onAlert = options.onAlert;
  }

  register(definition: SchedulerJobDefinition): this {
    this.registry.register(definition);
    if (this.started && this.suspendedAt === null) {
      const entry = this.registry.entry(definition.id)!;
      entry.nextRunAt = this.nextRunAt(entry, this.clock());
      this.emit(entry);
    }
    return this;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const now = this.clock();
    this.lastObservedAt = now;
    for (const entry of this.registry.all()) {
      if (entry.nextRunAt === null) entry.nextRunAt = this.nextRunAt(entry, now);
      this.emit(entry);
    }
    this.timerHandle = this.timer.setInterval(() => {
      void this.tick();
    }, this.scanIntervalMs);
  }

  async stop(): Promise<void> {
    if (!this.started && !this.timerHandle) return;
    this.started = false;
    this.suspendedAt = null;
    this.lastObservedAt = null;
    if (this.timerHandle !== undefined) {
      this.timer.clearInterval(this.timerHandle);
      this.timerHandle = undefined;
    }
    const flights: Promise<void>[] = [];
    for (const entry of this.registry.all()) {
      entry.abortController?.abort();
      if (entry.flight) flights.push(entry.flight);
    }
    await Promise.allSettled(flights);
  }

  suspend(): void {
    if (!this.started || this.suspendedAt !== null) return;
    this.suspendedAt = this.clock();
    if (this.timerHandle !== undefined) {
      this.timer.clearInterval(this.timerHandle);
      this.timerHandle = undefined;
    }
  }

  resume(): void {
    if (!this.started || this.suspendedAt === null) return;
    const now = this.clock();
    this.suspendedAt = null;
    this.lastObservedAt = now;
    for (const entry of this.registry.all()) {
      if (!entry.enabled || entry.nextRunAt === null || entry.nextRunAt > now) continue;
      if (this.catchUp(entry)) {
        void this.startRun(entry, entry.nextRunAt, now);
      } else {
        this.skip(entry, "missed_during_sleep", now);
      }
    }
    this.timerHandle = this.timer.setInterval(() => {
      void this.tick();
    }, this.scanIntervalMs);
  }

  /** Exposed for deterministic tests and an optional diagnostics action. */
  async tick(): Promise<void> {
    if (!this.started || this.suspendedAt !== null) return;
    const now = this.clock();
    if (this.lastObservedAt !== null && Math.abs(now - this.lastObservedAt) > SCHEDULER_CLOCK_JUMP_MS) {
      this.recalculateSchedules(now);
    }
    this.lastObservedAt = now;
    for (const entry of this.registry.all()) {
      if (!entry.enabled || entry.nextRunAt === null || entry.nextRunAt > now) continue;
      if (entry.running) {
        this.skip(entry, "previous_run_still_active", now);
        continue;
      }
      void this.startRun(entry, entry.nextRunAt, now);
    }
  }

  /** Runs an enabled job immediately, retaining the normal single-flight guard. */
  async runNow(jobId: string): Promise<boolean> {
    const entry = this.requiredEntry(jobId);
    if (!entry.enabled || entry.running) {
      if (entry.running) this.skip(entry, "manual_run_while_active", this.clock());
      return false;
    }
    await this.startRun(entry, this.clock(), this.clock());
    return true;
  }

  setEnabled(jobId: string, enabled: boolean): SchedulerJobStatus {
    const entry = this.requiredEntry(jobId);
    entry.enabled = enabled;
    if (enabled) entry.nextRunAt = this.nextRunAt(entry, this.clock());
    else entry.nextRunAt = null;
    this.emit(entry);
    return this.registry.status(jobId)!;
  }

  status(): SchedulerJobStatus[];
  status(jobId: string): SchedulerJobStatus | undefined;
  status(jobId?: string): SchedulerJobStatus | SchedulerJobStatus[] | undefined {
    return jobId === undefined ? this.registry.statuses() : this.registry.status(jobId);
  }

  async waitForIdle(jobId?: string): Promise<void> {
    const entries = jobId === undefined ? [...this.registry.all()] : [this.requiredEntry(jobId)];
    await Promise.all(entries.flatMap((entry) => (entry.flight ? [entry.flight] : [])));
  }

  /** Emit an application-level Scheduler alert (for example a disk watermark). */
  reportAlert(alert: SchedulerAlert): void {
    this.onAlert?.(alert);
  }

  /** Check duration budgets without scheduling business work. */
  runWatchdog(): SchedulerAlert[] {
    const alerts: SchedulerAlert[] = [];
    for (const entry of this.registry.all()) {
      const budgetMs = entry.definition.budgetMs;
      if (!entry.running || budgetMs === undefined || entry.lastRunAt === null) continue;
      const durationMs = Math.max(0, this.clock() - entry.lastRunAt);
      if (durationMs <= budgetMs * 3) continue;
      const alert: SchedulerAlert = { type: "watchdog", jobId: entry.definition.id, durationMs, budgetMs };
      alerts.push(alert);
      this.onAlert?.(alert);
    }
    return alerts;
  }

  private requiredEntry(jobId: string): JobEntry {
    const entry = this.registry.entry(jobId);
    if (!entry) throw new Error(`Unknown Scheduler job: ${jobId}`);
    return entry;
  }

  private jitter(entry: JobEntry): number {
    const max = entry.definition.jitterMs ?? Math.floor(entry.definition.intervalMs * 0.1);
    if (max === 0) return 0;
    return Math.round((this.random() * 2 - 1) * max);
  }

  private nextRunAt(entry: JobEntry, now: number): number {
    return Math.max(now, now + entry.definition.intervalMs + this.jitter(entry));
  }

  private catchUp(entry: JobEntry): boolean {
    return entry.definition.catchUp ?? entry.definition.intervalMs >= SCHEDULER_CATCH_UP_INTERVAL_MS;
  }

  private skip(entry: JobEntry, reason: string, now: number): void {
    entry.skipCount += 1;
    entry.lastResult = "skipped";
    entry.lastReason = reason;
    entry.nextRunAt = this.nextRunAt(entry, now);
    this.emit(entry);
  }

  private recalculateSchedules(now: number): void {
    for (const entry of this.registry.all()) {
      if (!entry.enabled) continue;
      entry.nextRunAt = this.nextRunAt(entry, now);
      this.emit(entry);
    }
  }

  private async startRun(entry: JobEntry, scheduledAt: number, now: number): Promise<void> {
    if (entry.running) {
      this.skip(entry, "previous_run_still_active", now);
      return;
    }
    entry.running = true;
    entry.lastRunAt = now;
    entry.nextRunAt = this.nextRunAt(entry, now);
    entry.lastReason = null;
    const controller = new AbortController();
    entry.abortController = controller;
    this.emit(entry);
    const flight = this.execute(entry, scheduledAt, controller.signal);
    entry.flight = flight;
    try {
      await flight;
    } finally {
      if (entry.flight === flight) entry.flight = null;
      if (entry.abortController === controller) entry.abortController = null;
      entry.running = false;
      this.emit(entry);
    }
  }

  private async execute(entry: JobEntry, scheduledAt: number, signal: AbortSignal): Promise<void> {
    const startedAt = this.clock();
    const retryPolicy = entry.definition.retryPolicy ?? "exponential";
    const maxRetries = retryPolicy === "never" ? 0 : entry.definition.maxRetries ?? SCHEDULER_DEFAULT_MAX_RETRIES;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      try {
        const result = await entry.definition.run({ jobId: entry.definition.id, attempt, scheduledAt, signal });
        entry.lastDurationMs = Math.max(0, this.clock() - startedAt);
        if (result?.kind === "skipped") {
          entry.lastResult = "skipped";
          entry.lastReason = result.reason ?? "job_deferred";
          if (
            result.nextRunAfterMs !== undefined &&
            Number.isSafeInteger(result.nextRunAfterMs) &&
            result.nextRunAfterMs >= SCHEDULER_MIN_INTERVAL_MS
          ) {
            entry.nextRunAt = this.clock() + result.nextRunAfterMs;
          }
        } else {
          entry.lastResult = "success";
          entry.lastReason = result?.reason ?? null;
        }
        entry.failures = 0;
        return;
      } catch (error) {
        lastError = error;
        if (abortError(signal)) {
          entry.lastDurationMs = Math.max(0, this.clock() - startedAt);
          entry.lastResult = "aborted";
          entry.lastReason = "scheduler_stopped";
          return;
        }
        if (attempt <= maxRetries) {
          await this.sleep(500 * 2 ** (attempt - 1), signal);
          continue;
        }
      }
    }
    entry.lastDurationMs = Math.max(0, this.clock() - startedAt);
    entry.lastResult = "failed";
    entry.lastReason = toErrorMessage(lastError);
    entry.failures += 1;
    if (entry.failures === 3) {
      this.onAlert?.({
        type: "consecutive_failures",
        jobId: entry.definition.id,
        failures: entry.failures,
        reason: entry.lastReason,
      });
    }
  }

  private emit(entry: JobEntry): void {
    this.onStatusChanged?.(this.registry.status(entry.definition.id)!);
  }
}
