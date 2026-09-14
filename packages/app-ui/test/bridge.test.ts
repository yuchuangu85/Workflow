import { describe, expect, it } from "vitest";
import { createBridge } from "../src/bridge";

describe("createBridge", () => {
  it("明确拒绝浏览器独立运行，而不伪装为可用的 Web transport", async () => {
    const result = await createBridge().invoke("task.get", { taskId: "task-1" });

    expect(result).toEqual({
      ok: false,
      error: {
        code: "E_CHANNEL_UNKNOWN",
        message: "当前版本仅支持 Electron 传输；浏览器独立运行不是发布目标。",
      },
    });
  });
});
