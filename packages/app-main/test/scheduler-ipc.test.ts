import { describe, expect, it } from "vitest";
import { TypedError } from "@jira/shared-ipc";
import { Scheduler } from "../src/scheduler";
import { createSchedulerIpcHandlers } from "../src/scheduler-ipc";

describe("Scheduler IPC", () => {
  it("exposes status and validates session-only enablement payloads", () => {
    const scheduler = new Scheduler({ random: () => 0.5, sleep: async () => {} });
    scheduler.register({ id: "mcp.health", intervalMs: 500, jitterMs: 0, run() {} });
    const handlers = createSchedulerIpcHandlers(scheduler);
    expect(handlers.status()).toEqual([
      expect.objectContaining({ id: "mcp.health", enabled: true }),
    ]);
    expect(handlers.setEnabled({ jobId: "mcp.health", enabled: false })).toEqual(
      expect.objectContaining({ enabled: false, nextRunAt: null }),
    );
    expect(() => handlers.setEnabled({ jobId: "commit.push", enabled: true })).toThrow(TypedError);
    expect(() => handlers.setEnabled({ jobId: "mcp.health", enabled: "yes" })).toThrow("布尔值");
  });
});
