import { describe, expect, it } from "vitest";
import { createTask, TaskFSM, canTransition } from "../src/fsm";
import { TypedError } from "@mx/shared-ipc";

describe("TaskFSM（S12）", () => {
  it("主路径 QUERYING→DONE 全迁移合法", () => {
    const path = [
      "QUERYING",
      "FETCHED",
      "LOGS_DOWNLOADED",
      "ANALYZING",
      "ROUTING",
      "LOCATING",
      "PLAN_READY",
      "REVIEWING",
      "FIXING",
      "FIXED",
      "COMMITTED",
      "PUSHED",
      "RESOLVED_LOCAL",
      "VERIFYING",
      "VERIFIED",
      "TRANSITIONING",
      "DONE",
    ] as const;
    const fsm = new TaskFSM(createTask("MX-1"));
    for (const p of path.slice(1)) {
      fsm.transition(p);
    }
    expect(fsm.state.phase).toBe("DONE");
  });

  it("非法迁移拒绝（PUSHED→FIXED）", () => {
    const fsm = new TaskFSM(createTask("MX-1"));
    expect(() => fsm.transition("PUSHED")).toThrow(TypedError);
    expect(canTransition("PUSHED", "FIXED")).toBe(false);
  });

  it("回退路径：REVIEWING 驳回回 ROUTING；预检失败回 ANALYZING", () => {
    expect(canTransition("REVIEWING", "ROUTING")).toBe(true);
    expect(canTransition("FIXING", "ANALYZING")).toBe(true);
    expect(canTransition("VERIFYING", "ANALYZING")).toBe(true);
    expect(canTransition("TRANSITIONING", "VERIFIED")).toBe(true);
  });

  it("暂停/恢复/中止 + 序列化断点续跑", () => {
    const fsm = new TaskFSM(createTask("MX-1"));
    fsm.transition("FETCHED");
    fsm.pause();
    expect(fsm.state.status).toBe("PAUSED");
    const restored = TaskFSM.deserialize(fsm.serialize());
    restored.resume();
    expect(restored.state.status).toBe("RUNNING");
    expect(restored.state.phase).toBe("FETCHED");
    restored.abort("x");
    expect(restored.state.status).toBe("ABORTED");
    expect(() => restored.pause()).toThrow(TypedError);
  });
});
