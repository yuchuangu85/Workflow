import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApplicationSkillToolRunDto } from "@jira/shared-ipc";
import {
  ApplicationSkillExecutionService,
  registerApplicationSkillExecutionHandlers,
  type ApplicationSkillExecutionOptions,
} from "../src/application-skill-execution";

const directories: string[] = [];
const services: ApplicationSkillExecutionService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const directory of directories.splice(0))
    fs.rmSync(directory, { recursive: true, force: true });
});

function setup(overrides: Partial<ApplicationSkillExecutionOptions> = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "application-skill-runs-"));
  directories.push(directory);
  const invoke = vi.fn(async () => ({ response: "done", activationId: "snapshot-1" }));
  const options: ApplicationSkillExecutionOptions = {
    directory,
    invoke,
    runtime: {
      preparedExecution: vi.fn(() => ({ grantedCapabilities: ["python"] })),
    } as unknown as ApplicationSkillExecutionOptions["runtime"],
    runner: {
      start: vi.fn(() => ({
        runId: "tool-1",
        cancel: vi.fn(),
        result: Promise.resolve({
          ok: true,
          runId: "tool-1",
          result: { count: 1 },
          artifacts: [],
        } as unknown as ApplicationSkillToolRunDto),
      })),
    },
    importer: {
      import: vi.fn(() => ({
        skillId: "imported/example",
        rootId: "imported",
        name: "example",
        files: 3,
        scripts: 1,
        tools: 1,
        warnings: [],
      })),
    },
    ...overrides,
  };
  const service = new ApplicationSkillExecutionService(options);
  services.push(service);
  return { service, options, invoke, directory };
}

const request = { skillId: "root/example", commandId: "command-1", input: { b: 2, a: 1 } };

describe("persistent application Skill execution", () => {
  it("returns a durable receipt and executes exactly once for reordered equivalent JSON", async () => {
    const { service, invoke, directory } = setup();
    const first = service.invoke(request);
    expect(first.status).toBe("queued");
    expect(fs.readdirSync(directory)).toContain(`${first.id}.json`);
    const second = service.invoke({ ...request, input: { a: 1, b: 2 } });
    expect(second.id).toBe(first.id);
    await vi.waitFor(() => expect(service.get(first.id).status).toBe("completed"));
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(service.events(first.id).map((event) => event.type)).toEqual([
      "queued",
      "running",
      "completed",
    ]);
    expect(service.events(first.id, 2)).toMatchObject([{ sequence: 3, type: "completed" }]);
    expect(service.list()[0]).not.toHaveProperty("result");
  });

  it("rejects a changed payload or execution kind under the same command identity", () => {
    const { service } = setup();
    service.invoke(request);
    expect(() => service.invoke({ ...request, input: 3 })).toThrow("commandId");
    expect(() => service.runTool({ ...request, toolName: "analyze" })).toThrow("commandId");
  });

  it("binds the host-selected Profile revision before queueing, without changing command replay semantics", async () => {
    let selected = { id: "sdk-one", revision: 2, configHash: "a".repeat(64) };
    const { service, invoke } = setup({ selectProvider: () => selected });
    const run = service.invoke(request);
    selected = { id: "sdk-two", revision: 5, configHash: "b".repeat(64) };
    await vi.waitFor(() => expect(service.get(run.id).status).toBe("completed"));
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "sdk-one",
        profileRevision: 2,
        profileConfigHash: "a".repeat(64),
      }),
    );
    expect(service.invoke(request).id).toBe(run.id);
    expect(() => service.invoke({ ...request, profileId: "sdk-two" })).toThrow("commandId");
  });

  it("never persists the original instruction input", async () => {
    const { service, directory } = setup();
    const run = service.invoke({ ...request, input: { sensitive: "private-user-prompt" } });
    await vi.waitFor(() => expect(service.get(run.id).status).toBe("completed"));
    expect(fs.readFileSync(path.join(directory, `${run.id}.json`), "utf8")).not.toContain(
      "private-user-prompt",
    );
  });

  it("retains completed command deduplication across restart", async () => {
    const { service, options, invoke } = setup();
    const first = service.invoke(request);
    await vi.waitFor(() => expect(service.get(first.id).status).toBe("completed"));
    await service.close();
    const restored = new ApplicationSkillExecutionService(options);
    services.push(restored);
    expect(restored.invoke(request).id).toBe(first.id);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("marks unfinished accepted work interrupted without replaying it on restart", async () => {
    const { service, options, invoke } = setup();
    const run = service.invoke(request);
    await service.close();
    const restored = new ApplicationSkillExecutionService(options);
    services.push(restored);
    expect(restored.get(run.id).status).toBe("interrupted");
    expect(restored.invoke(request).status).toBe("interrupted");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("runs declared tools with host-issued ownership and only current grant capabilities", async () => {
    const { service, options } = setup();
    const run = service.runTool({ ...request, toolName: "analyze" });
    await vi.waitFor(() => expect(service.get(run.id).status).toBe("completed"));
    expect(options.runner.start).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: run.id, skillId: request.skillId, toolName: "analyze" }),
      expect.objectContaining({
        taskId: run.id,
        runId: run.id,
        callId: "tool",
        token: expect.any(String),
      }),
      { agentAllowList: ["python"], taskGate: ["python"] },
    );
  });

  it("cancels a queued execution without invoking it", async () => {
    const { service, invoke } = setup();
    const run = service.invoke(request);
    expect((await service.cancel(run.id)).status).toBe("cancelled");
    await Promise.resolve();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("cancels a live owned tool and settles before returning cancellation", async () => {
    let reject!: (error: Error) => void;
    const cancel = vi.fn(() => reject(new Error("cancelled")));
    const { service } = setup({
      runner: {
        start: vi.fn(() => ({
          runId: "tool-live",
          cancel,
          result: new Promise((_resolve, failed) => {
            reject = failed;
          }),
        })),
      },
    });
    const run = service.runTool({ ...request, toolName: "analyze" });
    await vi.waitFor(() => expect(service.get(run.id).status).toBe("running"));
    expect((await service.cancel(run.id)).status).toBe("cancelled");
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("retains an interrupted receipt when cancellation cannot be confirmed", async () => {
    const failure = Object.assign(new Error("unknown termination"), { code: "E_SKILL_TOOL_TERMINATION_UNCONFIRMED" });
    let reject!: (error: Error) => void;
    const { service, directory, options } = setup({ runner: { start: () => ({ runId: "owned", cancel: () => reject(failure), result: new Promise((_resolve, failed) => { reject = failed; }) }) } });
    const run = service.runTool({ ...request, toolName: "analyze" });
    await vi.waitFor(() => expect(service.get(run.id).status).toBe("running"));
    expect(await service.cancel(run.id)).toMatchObject({ status: "interrupted", error: { code: failure.code } });
    expect(fs.readFileSync(path.join(directory, `${run.id}.json`), "utf8")).toContain(failure.code);
    const restored = new ApplicationSkillExecutionService(options);
    services.push(restored);
    expect(restored.runTool({ ...request, toolName: "analyze" })).toMatchObject({ id: run.id, status: "interrupted" });
  });

  it.each(["cancel", "close"] as const)("bounds host %s when a backend ignores abort, without claiming cancellation", async (operation) => {
    const { service } = setup({ settlementTimeoutMs: 20, invoke: async () => new Promise(() => undefined) });
    const run = service.invoke(request);
    await vi.waitFor(() => expect(service.get(run.id).status).toBe("running"));
    if (operation === "cancel") await service.cancel(run.id);
    else await service.close();
    expect(service.get(run.id)).toMatchObject({ status: "interrupted", error: { code: "E_SKILL_TOOL_TERMINATION_UNCONFIRMED" } });
  });

  it("records safe errors without leaking subprocess paths or stderr", async () => {
    const { service } = setup({
      invoke: async () => {
        throw new Error("secret /private/credential");
      },
    });
    const run = service.invoke(request);
    await vi.waitFor(() => expect(service.get(run.id).status).toBe("failed"));
    expect(JSON.stringify(service.get(run.id))).not.toContain("credential");
    expect(service.get(run.id).error?.code).toBe("E_SKILL_RUN_FAILED");
  });

  it("checkpoints real tool receipts even when the Agent fails afterwards", async () => {
    const receipt = {
      runId: randomUUID(),
      artifacts: [],
      ok: true,
    } as unknown as ApplicationSkillToolRunDto;
    const { service } = setup({
      invoke: async (input) => {
        await input.onToolResult?.(receipt);
        throw new Error("provider failed after tool completion");
      },
    });
    const run = service.invoke(request);
    await vi.waitFor(() => expect(service.get(run.id).status).toBe("failed"));
    expect(service.get(run.id).result).toMatchObject({ toolRuns: [{ runId: receipt.runId }] });
    expect(service.invoke(request).id).toBe(run.id);
  });

  it("fails an oversized result safely instead of retaining a running run or rejecting an unobserved promise", async () => {
    const { service } = setup({ invoke: async () => ({ response: "x".repeat(3 * 1024 * 1024) }) });
    const run = service.invoke(request);
    await vi.waitFor(() => expect(service.get(run.id).status).toBe("failed"));
    expect(service.get(run.id).result).toBeUndefined();
  });

  it("retains every compact tool receipt when cumulative Agent tool output exceeds the record limit", async () => {
    const receipts = Array.from(
      { length: 3 },
      () =>
        ({
          runId: randomUUID(),
          ok: true,
          result: "x".repeat(800 * 1024),
          artifacts: [],
          stderr: "",
          stderrTruncated: false,
        }) as unknown as ApplicationSkillToolRunDto,
    );
    const { service, directory } = setup({
      invoke: async (input) => {
        for (const receipt of receipts) await input.onToolResult?.(receipt);
        throw new Error("Agent failed after all tools");
      },
    });
    const run = service.invoke(request);
    await vi.waitFor(() => expect(service.get(run.id).status).toBe("failed"));
    expect(service.get(run.id).result).toMatchObject({
      toolRuns: receipts.map((receipt) => ({ runId: receipt.runId, result: { truncated: true } })),
    });
    expect(fs.statSync(path.join(directory, `${run.id}.json`)).size).toBeLessThan(10 * 1024);
  });

  it.each(["running", "failed"])(
    "contains disk errors while persisting %s and never starts or replays unacknowledged work",
    async (failedStatus) => {
      const { service, invoke, options } = setup({
        invoke: async () => {
          throw new Error("provider failure");
        },
      });
      const writer = service as unknown as { write(stored: { run: { status: string } }): void };
      const original = writer.write.bind(service);
      const spy = vi.spyOn(writer, "write").mockImplementation((stored) => {
        if (stored.run.status === failedStatus)
          throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        original(stored);
      });
      try {
        const run = service.invoke(request);
        await vi.waitFor(() => expect(service.get(run.id).status).toBe("interrupted"));
        expect(service.get(run.id).error?.code).toBe("E_SKILL_PERSISTENCE_FAILED");
        expect(() => service.invoke({ ...request, commandId: "new-command" })).toThrow();
        if (failedStatus === "running") expect(invoke).not.toHaveBeenCalled();
        await service.close();
        const restored = new ApplicationSkillExecutionService(options);
        services.push(restored);
        expect(restored.invoke(request).status).toBe("interrupted");
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("reads only host-confirmed, run-owned artifacts in bounded pages", async () => {
    const artifactsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "skill-run-artifacts-"));
    directories.push(artifactsRoot);
    const toolRunId = randomUUID();
    const handle = `application-skill-artifact://${toolRunId}/report.bin`;
    const { service } = setup({
      artifactsRoot,
      runner: {
        start: vi.fn((input) => {
          const directory = path.join(artifactsRoot, input.taskId, toolRunId, "artifacts");
          fs.mkdirSync(directory, { recursive: true });
          fs.writeFileSync(path.join(directory, "report.bin"), Buffer.from([0, 255, 42]));
          return {
            runId: toolRunId,
            cancel: vi.fn(),
            result: Promise.resolve({
              runId: toolRunId,
              ok: true,
              result: {},
              artifacts: [{ handle, path: "report.bin", bytes: 3 }],
            } as unknown as ApplicationSkillToolRunDto),
          };
        }),
      },
    });
    const run = service.runTool({ ...request, toolName: "report" });
    await vi.waitFor(() => expect(service.get(run.id).status).toBe("completed"));
    expect(service.readArtifact(run.id, handle, 0, 2)).toMatchObject({
      totalBytes: 3,
      bytes: 2,
      eof: false,
      content: Buffer.from([0, 255]).toString("base64"),
    });
    expect(service.readArtifact(run.id, handle, 2, 2)).toMatchObject({ bytes: 1, eof: true });
    expect(() => service.readArtifact(run.id, "unowned-handle")).toThrow("不属于");
    expect(() => service.readArtifact(run.id, handle, -1)).toThrow();
    expect(() => service.readArtifact(run.id, handle, 0, 2 * 1024 * 1024)).toThrow();
    const artifact = path.join(artifactsRoot, run.id, toolRunId, "artifacts", "report.bin");
    fs.unlinkSync(artifact);
    fs.symlinkSync(path.join(artifactsRoot, "outside"), artifact);
    expect(() => service.readArtifact(run.id, handle)).toThrow("符号链接");
  });

  it("rejects non-JSON, cyclic, oversized inputs and invalid run IDs", () => {
    const { service } = setup();
    for (const input of [undefined, NaN, { value: undefined }, "x".repeat(1024 * 1024 + 1)]) {
      expect(() => service.invoke({ ...request, input })).toThrow();
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => service.invoke({ ...request, input: cyclic })).toThrow();
    expect(() => service.get("../../outside")).toThrow();
    expect(() => service.events("../../outside", -1)).toThrow();
  });

  it("uses the same production IPC handlers with strict input fields", async () => {
    const { service, options } = setup();
    const handlers = new Map<string, (event: unknown, payload: unknown) => unknown>();
    registerApplicationSkillExecutionHandlers(
      {
        handle: (channel, handler) => {
          handlers.set(channel, handler);
        },
      },
      service,
    );
    expect(handlers.size).toBe(10);
    expect(
      handlers.get("applicationSkill.import")!(null, { path: "/explicit/source" }),
    ).toMatchObject({ skillId: "imported/example" });
    expect(options.importer.import).toHaveBeenCalledWith({ path: "/explicit/source" });
    expect(() =>
      handlers.get("applicationSkill.invoke")!(null, { ...request, capabilities: ["network"] }),
    ).toThrow("未知字段");
    const run = handlers.get("applicationSkill.invoke")!(null, request) as { id: string };
    expect(handlers.get("applicationSkill.getRun")!(null, { id: run.id })).toHaveProperty(
      "commandId",
      request.commandId,
    );
    expect(await handlers.get("applicationSkill.cancelRun")!(null, { id: run.id })).toHaveProperty(
      "status",
      "cancelled",
    );
  });
});
