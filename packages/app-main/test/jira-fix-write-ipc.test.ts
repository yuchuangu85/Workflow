import { describe, it, expect, vi } from "vitest";
import { IPC_CHANNEL_ALLOWLIST, type FixWriteStatus } from "@jira/shared-ipc";
import { registerJiraFixWriteHandlers } from "../src/jira-fix-ipc";
import type { IpcMainHandlePort } from "../src/ipc-security";
import type { AgentActor } from "../src/agent-run-service";
import { ExternalOperationRegistry } from "../src/external-operations";

describe("M3 write entry authority", () => {
  const payload = {
    taskId: "fix-one",
    stage: "deliver" as const,
    expectedRevision: 3,
    commandId: "stable",
    intentHash: "a".repeat(64),
  };
  it("publishes previews/status to read, reserves execution for approve, and rejects scope injection", async () => {
    const registry = new ExternalOperationRegistry();
    for (const name of ["fix.writePlan", "fix.writeStatus", "fix.writeExecute"]) {
      registry.handle(name, () => ({}));
      expect(IPC_CHANNEL_ALLOWLIST.has(name)).toBe(true);
    }
    expect(
      registry
        .list(["read"])
        .map((x) => x.name)
        .sort(),
    ).toEqual(["fix.writePlan", "fix.writeStatus"]);
    await expect(
      registry.call("fix.writeExecute", payload, "cli", ["control"]),
    ).rejects.toMatchObject({ code: "E_PERMISSION" });
    for (const forged of [
      { ...payload, confirm: true },
      { ...payload, approvalId: "old-g2" },
      { ...payload, stage: "push" },
      { ...payload, patch: "evil" },
      { ...payload, human: true },
      { ...payload, worktree: "/tmp/injected" },
      { ...payload, intentHash: "raw" },
    ]) {
      await expect(
        registry.call("fix.writeExecute", forged, "cli", ["read", "approve"]),
      ).rejects.toMatchObject({ code: "E_VALIDATION" });
    }
  });
  it("trusted GUI actors can request but not impersonate native authority; checks run before service admission", async () => {
    const map = new Map<string, Parameters<IpcMainHandlePort["handle"]>[1]>();
    const status: FixWriteStatus = {
      schemaVersion: 1,
      taskId: payload.taskId,
      revision: 3,
      phase: "analyzed",
      receipts: [],
      blockers: [],
    };
    const ops = {
      plan: vi.fn(),
      execute: vi.fn(async () => status),
      status: vi.fn(async () => status),
    };
    const actor: AgentActor = { id: "desktop-user", capabilities: ["read"], human: true };
    registerJiraFixWriteHandlers(
      {
        handle: (name, fn) => {
          map.set(name, fn);
        },
      },
      ops,
      () => actor,
    );
    const call = (op: string, p: unknown) => map.get("fix." + op)!(undefined, p);
    await expect(call("writeExecute", payload)).rejects.toMatchObject({ code: "E_PERMISSION" });
    actor.capabilities = ["read", "approve"];
    await expect(call("writeExecute", { ...payload, human: true })).rejects.toMatchObject({
      code: "E_VALIDATION",
    });
    await expect(
      call("writePlan", { taskId: "fix-one", stage: "repair", argv: ["git", "push"] }),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(ops.execute).not.toHaveBeenCalled();
    await expect(call("writeExecute", payload)).resolves.toEqual(status);
    expect(ops.execute).toHaveBeenCalledExactlyOnceWith(payload, { ...actor, human: false });
  });
});
