import { TypedError } from "@jira/shared-ipc";
import type { Scheduler, SchedulerJobStatus } from "./scheduler";
import { SCHEDULED_JOB_IDS } from "./scheduler-runtime";

export interface SchedulerIpcHandlers {
  status(): SchedulerJobStatus[];
  setEnabled(payload: unknown): SchedulerJobStatus;
}

function isScheduledJobId(value: unknown): value is (typeof SCHEDULED_JOB_IDS)[number] {
  return typeof value === "string" && (SCHEDULED_JOB_IDS as readonly string[]).includes(value);
}

export function createSchedulerIpcHandlers(scheduler: Scheduler): SchedulerIpcHandlers {
  return {
    status: () => scheduler.status(),
    setEnabled(payload: unknown): SchedulerJobStatus {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new TypedError("E_VALIDATION", "调度任务请求必须是对象");
      }
      const { jobId, enabled } = payload as Record<string, unknown>;
      if (!isScheduledJobId(jobId)) throw new TypedError("E_VALIDATION", "未知调度任务");
      if (typeof enabled !== "boolean") throw new TypedError("E_VALIDATION", "enabled 必须是布尔值");
      return scheduler.setEnabled(jobId, enabled);
    },
  };
}
