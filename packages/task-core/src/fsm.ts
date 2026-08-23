// TaskFSM（主设计 §6 + P1-7 PAUSED/ABORTED）：相位迁移表 + 状态旗标 + 序列化断点。
import { TypedError } from "@mx/shared-ipc";

export type TaskPhase =
  | "QUERYING"
  | "FETCHED"
  | "LOGS_DOWNLOADED"
  | "ANALYZING"
  | "ROUTING"
  | "LOCATING"
  | "PLAN_READY"
  | "REVIEWING"
  | "FIXING"
  | "FIXED"
  | "COMMITTED"
  | "PUSHED"
  | "RESOLVED_LOCAL"
  | "VERIFYING"
  | "VERIFIED"
  | "TRANSITIONING"
  | "DONE"
  | "FAILED";

export type TaskStatus = "RUNNING" | "PAUSED" | "ABORTED";

export interface TaskState {
  id: string;
  ticketKey: string;
  phase: TaskPhase;
  status: TaskStatus;
  nodeIndex: number;
  updatedAt: string;
  lastError?: string;
}

// 相位迁移表（主设计 §6）：含回退路径（驳回/预检失败/验证不通过回 N6）。
const PHASE_TRANSITIONS: Record<TaskPhase, TaskPhase[]> = {
  QUERYING: ["FETCHED", "FAILED"],
  FETCHED: ["LOGS_DOWNLOADED", "ANALYZING", "FAILED"],
  LOGS_DOWNLOADED: ["ANALYZING", "FAILED"],
  ANALYZING: ["ROUTING", "FAILED"],
  ROUTING: ["LOCATING", "FAILED"],
  LOCATING: ["PLAN_READY", "FAILED"],
  PLAN_READY: ["REVIEWING", "FAILED"],
  REVIEWING: ["FIXING", "ROUTING", "FAILED"],
  FIXING: ["FIXED", "ANALYZING", "FAILED"],
  FIXED: ["COMMITTED", "FAILED"],
  COMMITTED: ["PUSHED", "FAILED"],
  PUSHED: ["RESOLVED_LOCAL", "FAILED"],
  RESOLVED_LOCAL: ["VERIFYING", "FAILED"],
  VERIFYING: ["VERIFIED", "ANALYZING", "FAILED"],
  VERIFIED: ["TRANSITIONING", "FAILED"],
  TRANSITIONING: ["DONE", "VERIFIED", "FAILED"],
  DONE: [],
  FAILED: ["QUERYING"],
};

export function canTransition(from: TaskPhase, to: TaskPhase): boolean {
  return (PHASE_TRANSITIONS[from] ?? []).includes(to);
}

export class TaskFSM {
  constructor(public state: TaskState) {}

  transition(to: TaskPhase, reason?: string): void {
    if (!canTransition(this.state.phase, to)) {
      throw new TypedError("E_TASK_STATE", "非法相位迁移: " + this.state.phase + " → " + to);
    }
    this.state.phase = to;
    this.state.updatedAt = new Date().toISOString();
    if (reason) this.state.lastError = undefined;
  }

  pause(): void {
    if (this.state.status === "ABORTED") throw new TypedError("E_TASK_STATE", "已中止不可暂停");
    this.state.status = "PAUSED";
    this.state.updatedAt = new Date().toISOString();
  }

  resume(): void {
    if (this.state.status !== "PAUSED") throw new TypedError("E_TASK_STATE", "仅暂停态可恢复");
    this.state.status = "RUNNING";
    this.state.updatedAt = new Date().toISOString();
  }

  abort(reason: string): void {
    this.state.status = "ABORTED";
    this.state.lastError = reason;
    this.state.updatedAt = new Date().toISOString();
  }

  fail(reason: string): void {
    this.state.phase = "FAILED";
    this.state.lastError = reason;
    this.state.updatedAt = new Date().toISOString();
  }

  // 序列化断点：JSON 往返后从原状态继续（断点续跑）。
  serialize(): string {
    return JSON.stringify(this.state);
  }

  static deserialize(json: string): TaskFSM {
    return new TaskFSM(JSON.parse(json) as TaskState);
  }
}

export function createTask(ticketKey: string): TaskState {
  return {
    id: "task_" + ticketKey + "_" + Date.now(),
    ticketKey,
    phase: "QUERYING",
    status: "RUNNING",
    nodeIndex: 0,
    updatedAt: new Date().toISOString(),
  };
}
