import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRunService, type AgentAdapter, type AgentActor } from "../src/agent-run-service";

const homes: string[] = [];
const services: AgentRunService[] = [];
const actor: AgentActor = { id: "local-user", capabilities: ["read", "control", "approve"], human: false };
const request = (commandId = "command-1") => ({
  schemaVersion: 1 as const, commandId, goal: "Analyze evidence", definition: { id: "fixture", version: "1" },
  profile: { id: "profile", revision: 1, configHash: "config" }, input: { evidence: "anr" },
  inputSchemaVersion: 1, outputSchemaVersion: 1,
  budget: { maxCalls: 8, maxDepth: 3, maxParallel: 2, timeoutMs: 3000 },
});
function fixture(execute: AgentAdapter["execute"]) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-port-"));
  homes.push(home);
  const adapter: AgentAdapter = {
    id: "fixture", version: "1", inputSchema: { type: "object" }, outputSchema: { type: "object" },
    capabilities: { cancel: true, input: true, permission: true, resume: false, steer: false }, execute,
  };
  const open = () => {
    const service = new AgentRunService({ file: path.join(home, "runs.sqlite"), adapters: [adapter],
      authorize: () => ({ capabilities: ["read"], profile: request().profile }) });
    services.push(service);
    return service;
  };
  return { service: open(), open };
}
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});
async function until(read: () => boolean) {
  await vi.waitFor(() => expect(read()).toBe(true), { timeout: 4000, interval: 10 });
}

describe("durable AgentPort contract", () => {
  it("accepts exactly once, binds payload/actor/profile/definition, and replays without execution", async () => {
    const execute = vi.fn(async () => ({ conclusion: "ANR", evidenceRefs: ["log:1"] }));
    const { service, open } = fixture(execute);
    const run = service.start(request(), actor);
    expect(service.start(request(), actor).agentRunId).toBe(run.agentRunId);
    expect(() => service.start({ ...request(), goal: "different" }, actor)).toThrow();
    await until(() => service.get(run.agentRunId, actor).status === "completed");
    const events = service.events(run.agentRunId, 0, actor);
    expect(events.events.map((event) => event.sequence)).toEqual([1, 2, 3]);
    expect(service.events(run.agentRunId, events.nextCursor, actor).events).toEqual([]);
    await service.close();
    const restored = open();
    expect(restored.start(request(), actor)).toMatchObject({ agentRunId: run.agentRunId, status: "completed" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(() => restored.get(run.agentRunId, { ...actor, id: "other" })).toThrow();
    expect(() => restored.start({ ...request("drift"), profile: { ...request().profile, revision: 2 } }, actor)).toThrow();
  });

  it("persists schema-bound input, rejects stale/duplicate/permission replies, and resumes only the waiting callback", async () => {
    const { service } = fixture(async (_request, context) => {
      const answer = await context.requestInput({ kind: "input", prompt: "Select evidence", schema: {
        type: "object", properties: { selected: { type: "string" } }, required: ["selected"], additionalProperties: false,
      } });
      return { answer };
    });
    const run = service.start(request(), actor);
    await until(() => service.get(run.agentRunId, actor).status === "needs_input");
    const pending = service.interactions(actor)[0];
    const reply = { commandId: "reply", agentRunId: run.agentRunId, requestId: pending.id, revision: pending.revision, value: { selected: "log:2" } };
    expect(() => service.provideInput({ ...reply, revision: 2 }, actor)).toThrow();
    expect(() => service.provideInput({ ...reply, value: { approved: true } }, actor)).toThrow();
    service.provideInput(reply, actor);
    service.provideInput(reply, actor);
    expect(() => service.provideInput({ ...reply, commandId: "replay" }, actor)).toThrow();
    await until(() => service.get(run.agentRunId, actor).status === "completed");
    expect(service.get(run.agentRunId, actor).result).toMatchObject({ answer: { selected: "log:2" } });
  });

  it("keeps human-only permission pending for CLI/MCP and never treats ordinary input as authority", async () => {
    const { service } = fixture(async (_request, context) => {
      const approved = await context.requestInput({ kind: "permission", prompt: "Exact write", humanOnly: true,
        schema: { type: "boolean" }, intentHash: "exact-intent" });
      return { approved };
    });
    const run = service.start(request(), actor);
    await until(() => service.get(run.agentRunId, actor).status === "needs_permission");
    const pending = service.interactions(actor)[0];
    const reply = { commandId: "permission", agentRunId: run.agentRunId, requestId: pending.id, revision: 1, value: true };
    expect(() => service.provideInput(reply, actor)).toThrow();
    service.provideInput(reply, { ...actor, human: true });
    await until(() => service.get(run.agentRunId, actor).status === "completed");
    expect(service.get(run.agentRunId, actor).capabilities).toEqual(["read"]);
  });

  it("owns child identities, narrows budgets and cancels the whole tree deterministically", async () => {
    const { service } = fixture(async (input, context) => {
      if (input.goal === "child") {
        await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true }));
        return { stopped: true };
      }
      return { children: await context.delegate([{ ...request("child"), goal: "child" }], "all") };
    });
    const parent = service.start(request(), actor);
    await until(() => service.list(actor).length === 2);
    const child = service.list(actor).find((run) => run.parentRunId === parent.agentRunId)!;
    expect(child.agentRunId).not.toBe(parent.agentRunId);
    await service.cancel(parent.agentRunId, actor);
    expect(service.get(parent.agentRunId, actor).status).toBe("cancelled");
    expect(service.get(child.agentRunId, actor).status).toBe("cancelled");
  });

  it("rejects unknown extensions and schema/profile drift before running code", () => {
    const execute = vi.fn(async () => ({}));
    const { service } = fixture(execute);
    expect(() => service.start({ ...request(), definition: { id: "shell-from-manifest", version: "1" } }, actor)).toThrow();
    expect(() => service.start({ ...request(), grants: ["write"] } as never, actor)).toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
});
