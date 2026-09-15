import { describe, expect, it } from "vitest";
import { createTask, TaskFSM, canTransition } from "../src/fsm";
import type { TaskPhase } from "../src/fsm";
import { TypedError } from "@jira/shared-ipc";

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

  it("未知相位不会被误判为可迁移", () => {
    const unknownPhase = "UNKNOWN" as TaskPhase;

    expect(canTransition(unknownPhase, "QUERYING")).toBe(false);
  });

  it("回退路径：REVIEWING 驳回回 ROUTING；预检失败回 ANALYZING", () => {
    expect(canTransition("REVIEWING", "ROUTING")).toBe(true);
    expect(canTransition("FIXING", "ANALYZING")).toBe(true);
    expect(canTransition("VERIFYING", "ANALYZING")).toBe(true);
    expect(canTransition("TRANSITIONING", "VERIFIED")).toBe(true);
  });

  it("运行态不能直接恢复", () => {
    const fsm = new TaskFSM(createTask("MX-RUNNING"));

    expect(() => fsm.resume()).toThrowError("仅暂停态可恢复");
    expect(fsm.state.status).toBe("RUNNING");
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

  it.each(["DONE", "FAILED"] as const)("%s 终态拒绝 pause/resume/abort", (phase) => {
    const fsm = new TaskFSM({ ...createTask("MX-TERMINAL"), phase });
    expect(() => fsm.pause()).toThrow(TypedError);
    expect(() => fsm.resume()).toThrow(TypedError);
    expect(() => fsm.abort("late abort")).toThrow(TypedError);
    expect(fsm.state.phase).toBe(phase);
    expect(fsm.state.status).toBe("RUNNING");
  });

  it("ABORTED 终态拒绝 pause/resume，重复 abort 与迟到 fail 均 no-op", () => {
    const fsm = new TaskFSM(createTask("MX-ABORTED"));
    fsm.abort("用户中止");
    const snapshot = { ...fsm.state };

    expect(() => fsm.pause()).toThrow(TypedError);
    expect(() => fsm.resume()).toThrow(TypedError);
    expect(() => fsm.abort("迟到中止")).not.toThrow();
    fsm.fail("迟到失败");

    expect(fsm.state).toEqual(snapshot);
  });

  it("外部显式重试重置状态后仍可合法迁移", () => {
    const fsm = new TaskFSM(createTask("MX-RETRY-RESET"));
    fsm.abort("用户中止");

    fsm.state.phase = "QUERYING";
    fsm.state.status = "RUNNING";
    fsm.state.lastError = undefined;
    fsm.transition("FETCHED");

    expect(fsm.state.phase).toBe("FETCHED");
    expect(fsm.state.status).toBe("RUNNING");
  });
});
