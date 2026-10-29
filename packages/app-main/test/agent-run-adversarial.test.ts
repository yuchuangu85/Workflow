import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRequest } from "@jira/shared-ipc";
import { AgentRunService, type AgentAdapter, type AgentActor, type AgentRunServiceOptions } from "../src/agent-run-service";

const actor: AgentActor = { id: "adversarial-user", capabilities: ["read", "control", "approve"], human: false };
const homes: string[] = [];
const services: AgentRunService[] = [];
const releases: Array<() => void> = [];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  releases.push(resolve);
  return { promise, resolve };
}
function request(commandId: string, overrides: Partial<AgentRequest> = {}): AgentRequest {
  return {
    schemaVersion: 1, commandId, goal: "Inspect evidence", definition: { id: "fixture", version: "1" },
    profile: { id: "local-profile", revision: 1, configHash: "fixture-profile" },
    input: { evidence: commandId }, inputSchemaVersion: 1, outputSchemaVersion: 1,
    budget: { maxCalls: 12, maxDepth: 3, maxParallel: 2, timeoutMs: 5000 }, ...overrides,
  };
}
function fixture(execute: AgentAdapter["execute"], options: Partial<AgentRunServiceOptions> = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agent-adversarial-"));
  homes.push(home);
  const file = path.join(home, "runs.sqlite");
  const adapter: AgentAdapter = {
    id: "fixture", version: "1", inputSchema: { type: "object" }, outputSchema: { type: "object" },
    capabilities: { cancel: true, input: true, permission: true, resume: false, steer: false }, execute,
  };
  const open = () => {
    const service = new AgentRunService({ file, adapters: [adapter], cancelGraceMs: 30,
      authorize: () => ({ profile: request("binding").profile, capabilities: ["read"] }), ...options });
    services.push(service);
    return service;
  };
  return { service: open(), open, file };
}
async function until(check: () => boolean) {
  await vi.waitFor(() => expect(check()).toBe(true), { timeout: 2000, interval: 5 });
}
const pause = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));
afterEach(async () => {
  vi.restoreAllMocks();
  for (const resolve of releases.splice(0)) resolve();
  await pause(5);
  for (const service of services.splice(0)) await service.close();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

describe("AgentPort hostile lifecycle and authority contracts", () => {
  it("keeps one owned flight per queued run when multiple starts pump in the same microtask turn", async () => {
    const shutdown = deferred();
    const aborted: string[] = [];
    const calls: string[] = [];
    const { service } = fixture(async (input, context) => {
      calls.push(input.commandId);
      await Promise.race([shutdown.promise, new Promise<void>((resolve) => context.signal.addEventListener("abort", () => {
        aborted.push(input.commandId); resolve();
      }, { once: true }))]);
      return { stopped: true };
    }, { maxConcurrent: 4 });
    const a = service.start(request("simultaneous-a"), actor);
    const b = service.start(request("simultaneous-b"), actor);
    await until(() => calls.length === 2);
    await pause();
    await Promise.all([service.cancel(a.agentRunId, actor), service.cancel(b.agentRunId, actor)]);
    expect(aborted.sort()).toEqual(["simultaneous-a", "simultaneous-b"]);
    expect(service.get(a.agentRunId, actor).status).toBe("cancelled");
    expect(service.get(b.agentRunId, actor).status).toBe("cancelled");
    expect(calls).toHaveLength(2);
  });

  it("never overwrites interrupted cancellation with a late completion or publishes late artifacts", async () => {
    const gate = deferred();
    let artifactAfterCancel: (() => unknown) | undefined;
    const { service } = fixture(async (_input, context) => {
      artifactAfterCancel = () => context.artifact("late", { unexpected: true });
      await gate.promise;
      return { late: true };
    });
    const run = service.start(request("ignores-cancel"), actor);
    await until(() => artifactAfterCancel !== undefined);
    expect((await service.cancel(run.agentRunId, actor)).status).toBe("interrupted");
    const before = service.get(run.agentRunId, actor);
    expect(() => artifactAfterCancel!()).toThrow();
    gate.resolve();
    await pause();
    expect(service.get(run.agentRunId, actor)).toEqual(before);
    expect(before.error?.code).toBe("E_AGENT_TERMINATION_UNCONFIRMED");
  });

  it("deduplicates unknown-side-effect cancellation across retries and does not execute a second write", async () => {
    const gate = deferred();
    let writes = 0;
    const execute = vi.fn(async () => { writes++; await gate.promise; return { remoteWrite: "unknown" }; });
    const { service, open } = fixture(execute);
    const input = request("unknown-write");
    const run = service.start(input, actor);
    await until(() => writes === 1);
    expect((await service.cancel(run.agentRunId, actor)).status).toBe("interrupted");
    expect(service.start(input, actor)).toMatchObject({ agentRunId: run.agentRunId, status: "interrupted" });
    await service.close();
    const restored = open();
    expect(restored.start(input, actor)).toMatchObject({ agentRunId: run.agentRunId, status: "interrupted" });
    gate.resolve();
    await pause();
    expect(writes).toBe(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(restored.get(run.agentRunId, actor).status).toBe("interrupted");
  });

  it("settles timeout cancellation as interrupted when its adapter cannot confirm termination", async () => {
    const gate = deferred();
    const { service } = fixture(async () => { await gate.promise; return { tooLate: true }; });
    const run = service.start(request("timeout-unconfirmed", { budget: {
      maxCalls: 1, maxDepth: 0, maxParallel: 1, timeoutMs: 40,
    } }), actor);
    await until(() => service.get(run.agentRunId, actor).status === "interrupted");
    expect(service.get(run.agentRunId, actor).error?.code).toBe("E_AGENT_TERMINATION_UNCONFIRMED");
    gate.resolve();
    await pause();
    expect(service.get(run.agentRunId, actor).status).toBe("interrupted");
  });

  it("closes idempotently under concurrent callers even while a run ignores abort", async () => {
    const gate = deferred();
    let started = false;
    const { service, open } = fixture(async () => { started = true; await gate.promise; return {}; });
    const run = service.start(request("concurrent-close"), actor);
    await until(() => started);
    await Promise.all([service.close(), service.close(), service.close()]);
    const restored = open();
    expect(restored.get(run.agentRunId, actor).status).toBe("interrupted");
  });

  it("disarms timeout callbacks before closing the store when adapter termination is unconfirmed", async () => {
    const gate = deferred();
    let started = false;
    const { service } = fixture(async () => { started = true; await gate.promise; return {}; });
    const run = service.start(request("close-timeout", { budget: {
      maxCalls: 1, maxDepth: 0, maxParallel: 1, timeoutMs: 100,
    } }), actor);
    await until(() => started);
    await service.close();
    // Catch an illegal late callback at the public boundary without creating an unhandled DB-closed rejection.
    const lateCancel = vi.spyOn(service, "cancel").mockResolvedValue({ ...run, status: "interrupted" });
    await pause(110);
    expect(lateCancel).not.toHaveBeenCalled();
  });

  it("rechecks queued authority and refuses execution after the profile or capabilities are revoked", async () => {
    const gate = deferred();
    let allowed = true;
    const execute = vi.fn(async (input) => {
      if (input.commandId === "authority-blocker") await gate.promise;
      return {};
    });
    const { service } = fixture(execute, { maxConcurrent: 1, authorize: (input) => ({
      profile: allowed ? input.profile : { ...input.profile, revision: 2 }, capabilities: allowed ? ["read"] : [],
    }) });
    const blocker = service.start(request("authority-blocker"), actor);
    await until(() => execute.mock.calls.length === 1);
    const queued = service.start(request("authority-queued"), actor);
    allowed = false;
    gate.resolve();
    await service.wait(blocker.agentRunId, actor);
    expect((await service.wait(queued.agentRunId, actor)).status).toBe("failed");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("rechecks pending permission authority/profile before releasing the waiting runtime", async () => {
    let allowed = true;
    let resumed = false;
    const { service } = fixture(async (_input, context) => {
      const permission = await context.requestInput({ kind: "permission", humanOnly: true,
        prompt: "exact operation", schema: { type: "boolean" } });
      resumed = true;
      return { permission };
    }, { authorize: (input) => ({ profile: allowed ? input.profile : { ...input.profile, revision: 2 },
      capabilities: allowed ? ["read"] : [] }) });
    const run = service.start(request("permission-revocation"), actor);
    await until(() => service.interactions(actor).length === 1);
    const pending = service.interactions(actor)[0]!;
    allowed = false;
    expect(() => service.provideInput({ commandId: "stale-permission", agentRunId: run.agentRunId,
      requestId: pending.id, revision: 1, value: true }, { ...actor, human: true })).toThrow();
    await pause();
    expect(resumed).toBe(false);
  });

  it("parks a manager once rather than once per parallel child and honors the global active ceiling", async () => {
    const gate = deferred();
    let live = 0;
    let peak = 0;
    const started: string[] = [];
    const { service } = fixture(async (input, context) => {
      if (input.goal === "manager") return { children: await context.delegate([
        request("child-a"), request("child-b"),
      ], "all") };
      live++; peak = Math.max(peak, live); started.push(input.commandId);
      await gate.promise;
      live--;
      return { identity: input.commandId };
    }, { maxConcurrent: 3 });
    const manager = service.start(request("manager", { goal: "manager" }), actor);
    await until(() => started.length === 2);
    const a = service.start(request("independent-a"), actor);
    const b = service.start(request("independent-b"), actor);
    await pause(40);
    expect(peak).toBeLessThanOrEqual(3);
    gate.resolve();
    await Promise.all([service.wait(manager.agentRunId, actor), service.wait(a.agentRunId, actor), service.wait(b.agentRunId, actor)]);
    expect(new Set(started).size).toBe(4);
  });

  it("reacquires the manager worker slot before resuming post-delegation adapter code", async () => {
    const childGate = deferred();
    const backgroundGate = deferred();
    const parentGate = deferred();
    let live = 0;
    let peak = 0;
    let childrenStarted = 0;
    let backgroundStarted = 0;
    let parentResumed = false;
    const enter = () => { live++; peak = Math.max(peak, live); };
    const { service } = fixture(async (input, context) => {
      if (input.goal === "manager") {
        const children = await context.delegate([request("resume-child-a"), request("resume-child-b")], "all");
        enter(); parentResumed = true;
        await parentGate.promise;
        live--; return { children };
      }
      enter();
      if (input.commandId.startsWith("resume-child")) { childrenStarted++; await childGate.promise; }
      else { backgroundStarted++; await backgroundGate.promise; }
      live--; return { finished: true };
    }, { maxConcurrent: 3 });
    const parent = service.start(request("resume-manager", { goal: "manager" }), actor);
    await until(() => childrenStarted === 2);
    const others = ["background-a", "background-b", "background-c"].map((id) => service.start(request(id), actor));
    await until(() => backgroundStarted === 1);
    childGate.resolve();
    await until(() => parentResumed || backgroundStarted === 3);
    await pause(30);
    expect(peak).toBeLessThanOrEqual(3);
    if (backgroundStarted === 3) expect(parentResumed).toBe(false);
    backgroundGate.resolve();
    await until(() => parentResumed);
    parentGate.resolve();
    await Promise.all([service.wait(parent.agentRunId, actor), ...others.map((run) => service.wait(run.agentRunId, actor))]);
  });

  it("honors nonparallel experts in both scheduling directions while unspecified and true experts can overlap", async () => {
    const serialGate = deferred();
    const parallelGate = deferred();
    const calls: string[] = [];
    let live = 0;
    let serialPeak = 0;
    const makeAdapter = (id: string, parallelizable?: boolean): AgentAdapter => ({
      id, version: "1", parallelizable, inputSchema: { type: "object" }, outputSchema: { type: "object" },
      capabilities: { cancel: true, input: false, permission: false, resume: false, steer: false },
      async execute(input) {
        calls.push(input.commandId); live++;
        if (id === "exclusive") serialPeak = Math.max(serialPeak, live);
        await (id === "exclusive" ? serialGate.promise : parallelGate.promise);
        live--; return { finished: input.commandId };
      },
    });
    const { service } = fixture(async () => ({}), { maxConcurrent: 3,
      adapters: [makeAdapter("exclusive", false), makeAdapter("unspecified"), makeAdapter("parallel", true)] });
    const exclusive = service.start(request("exclusive-first", { definition: { id: "exclusive", version: "1" } }), actor);
    await until(() => calls.length === 1);
    const ordinary = service.start(request("unspecified-second", { definition: { id: "unspecified", version: "1" } }), actor);
    const parallel = service.start(request("parallel-third", { definition: { id: "parallel", version: "1" } }), actor);
    await pause(30);
    expect(calls).toEqual(["exclusive-first"]);
    serialGate.resolve();
    await until(() => calls.length === 3);
    expect(live).toBe(2);
    const exclusiveLast = service.start(request("exclusive-last", { definition: { id: "exclusive", version: "1" } }), actor);
    await pause(30);
    expect(calls).not.toContain("exclusive-last");
    parallelGate.resolve();
    await Promise.all([exclusive, ordinary, parallel, exclusiveLast].map(run => service.wait(run.agentRunId, actor)));
    expect(serialPeak).toBe(1);
    expect(calls).toEqual(["exclusive-first", "unspecified-second", "parallel-third", "exclusive-last"]);
  });

  it("manager maxParallel two cannot overlap a nonparallel child with its parallel sibling", async () => {
    const exclusiveGate = deferred();
    const parallelGate = deferred();
    const calls: string[] = [];
    let live = 0;
    let peak = 0;
    const capabilities = { cancel: true, input: false, permission: false, resume: false, steer: false };
    const adapters: AgentAdapter[] = [
      { id: "manager", version: "1", inputSchema: { type: "object" }, outputSchema: { type: "object" }, capabilities,
        execute: async (_input, context) => ({ children: await context.delegate([
          request("exclusive-child", { definition: { id: "exclusive", version: "1" } }),
          request("parallel-child", { definition: { id: "parallel", version: "1" } }),
        ], "all") }) },
      ...[false, true].map(parallelizable => ({ id: parallelizable ? "parallel" : "exclusive", version: "1",
        parallelizable, inputSchema: { type: "object" }, outputSchema: { type: "object" }, capabilities,
        execute: async (input: AgentRequest) => {
          calls.push(input.commandId); live++; peak = Math.max(peak, live);
          await (parallelizable ? parallelGate.promise : exclusiveGate.promise);
          live--; return { finished: input.commandId };
        },
      })),
    ];
    const { service } = fixture(async () => ({}), { adapters, maxConcurrent: 3 });
    const manager = service.start(request("serial-policy-manager", { definition: { id: "manager", version: "1" } }), actor);
    await until(() => calls.length === 1);
    await pause(30);
    expect(calls).toEqual(["exclusive-child"]);
    exclusiveGate.resolve();
    await until(() => calls.length === 2);
    expect(calls).toEqual(["exclusive-child", "parallel-child"]);
    parallelGate.resolve();
    expect((await service.wait(manager.agentRunId, actor)).status).toBe("completed");
    expect(peak).toBe(1);
  });

  it("a parked manager cannot reacquire its slot while an exclusive unrelated expert is running", async () => {
    const childGate = deferred();
    const exclusiveGate = deferred();
    let childStarted = false;
    let exclusiveStarted = false;
    let parentResumed = false;
    const capabilities = { cancel: true, input: false, permission: false, resume: false, steer: false };
    const adapters: AgentAdapter[] = [
      { id: "manager", version: "1", inputSchema: { type: "object" }, outputSchema: { type: "object" }, capabilities,
        execute: async (_input, context) => {
          const children = await context.delegate([request("parked-child", { definition: { id: "child", version: "1" } })], "all");
          parentResumed = true;
          return { children };
        } },
      { id: "child", version: "1", inputSchema: { type: "object" }, outputSchema: { type: "object" }, capabilities,
        execute: async () => { childStarted = true; await childGate.promise; return {}; } },
      { id: "exclusive", version: "1", parallelizable: false, inputSchema: { type: "object" }, outputSchema: { type: "object" }, capabilities,
        execute: async () => { exclusiveStarted = true; await exclusiveGate.promise; return {}; } },
    ];
    const { service } = fixture(async () => ({}), { adapters, maxConcurrent: 3 });
    const manager = service.start(request("parked-manager", { definition: { id: "manager", version: "1" } }), actor);
    await until(() => childStarted);
    const exclusive = service.start(request("exclusive-background", { definition: { id: "exclusive", version: "1" } }), actor);
    childGate.resolve();
    await until(() => exclusiveStarted);
    await pause(30);
    expect(parentResumed).toBe(false);
    exclusiveGate.resolve();
    await Promise.all([manager, exclusive].map(run => service.wait(run.agentRunId, actor)));
    expect(parentResumed).toBe(true);
  });

  it("cancels already-running siblings on all-policy failure, not just the parent's signal", async () => {
    const gate = deferred();
    const shutdown = deferred();
    let siblingStarted = false;
    let siblingAborted = false;
    let extraChildStarted = false;
    const { service } = fixture(async (input, context) => {
      if (input.goal === "manager") return { children: await context.delegate([
        request("failing-child"), request("waiting-child"), request("must-not-start-after-failure"),
      ], "all") };
      if (input.commandId === "failing-child") { await gate.promise; throw new Error("fixture failure"); }
      if (input.commandId === "must-not-start-after-failure") { extraChildStarted = true; return {}; }
      siblingStarted = true;
      await Promise.race([shutdown.promise, new Promise<void>((resolve) => context.signal.addEventListener("abort", () => {
        siblingAborted = true; resolve();
      }, { once: true }))]);
      return { stopped: true };
    }, { maxConcurrent: 3 });
    const parent = service.start(request("all-manager", { goal: "manager" }), actor);
    await until(() => siblingStarted);
    gate.resolve();
    await service.wait(parent.agentRunId, actor);
    await until(() => siblingAborted);
    const sibling = service.list(actor).find((run) => run.commandId === "waiting-child")!;
    expect(service.get(sibling.agentRunId, actor).status).toBe("cancelled");
    expect(extraChildStarted).toBe(false);
    expect(service.list(actor)).toHaveLength(3);
  });

  it("applies narrowed child capabilities and per-tree call/depth budgets without caching distinct inputs", async () => {
    const calls: string[] = [];
    const { service } = fixture(async (input, context) => {
      calls.push(input.commandId);
      if (input.goal === "manager") return { children: await context.delegate([
        request("same-agent-input-a", { budget: { ...input.budget, maxDepth: 1 } }),
        request("same-agent-input-b", { budget: { ...input.budget, maxDepth: 1 } }),
      ], "settled") };
      expect(context.capabilities).toEqual(["read"]);
      const deeper = await context.delegate([request(`grandchild-${input.commandId}`, {
        budget: input.budget, goal: "grandchild",
      })], "settled");
      expect(deeper).toEqual([expect.objectContaining({ status: "rejected" })]);
      return { evidence: input.input };
    }, { maxConcurrent: 3, authorize: (input) => ({ profile: input.profile,
      capabilities: input.goal === "manager" ? ["read"] : ["read", "write"] }) });
    const parent = service.start(request("depth-manager", { goal: "manager" }), actor);
    expect((await service.wait(parent.agentRunId, actor)).status).toBe("completed");
    expect(calls).toEqual(["depth-manager", "same-agent-input-a", "same-agent-input-b"]);
    expect(service.list(actor)).toHaveLength(3);
  });

  it("returns settled partial failures but does not upgrade the root call budget", async () => {
    const { service } = fixture(async (input, context) => {
      if (input.goal !== "manager") return { input: input.input };
      return { children: await context.delegate([
        request("budget-child-a", { budget: input.budget }),
        request("budget-child-b", { budget: input.budget }),
      ], "settled") };
    });
    const parent = service.start(request("budget-manager", { goal: "manager", budget: {
      maxCalls: 2, maxDepth: 1, maxParallel: 1, timeoutMs: 3000,
    } }), actor);
    const result = await service.wait(parent.agentRunId, actor);
    expect(result.status).toBe("completed");
    expect(result.result).toMatchObject({ children: [
      { status: "fulfilled" }, { status: "rejected" },
    ] });
    expect(service.list(actor)).toHaveLength(2);
  });

  it("honors a child's narrower subtree call budget rather than only the root budget", async () => {
    const { service } = fixture(async (input, context) => {
      if (input.goal === "root") return { child: await context.delegate([request("narrow-child", {
        goal: "submanager", budget: { ...input.budget, maxCalls: 2 },
      })], "all") };
      if (input.goal === "submanager") return { children: await context.delegate([
        request("narrow-leaf-a", { budget: input.budget }),
        request("narrow-leaf-b", { budget: input.budget }),
      ], "settled") };
      return { leaf: input.commandId };
    }, { maxConcurrent: 3 });
    const run = service.start(request("wide-root", { goal: "root" }), actor);
    expect((await service.wait(run.agentRunId, actor)).status).toBe("completed");
    const submanager = service.list(actor).find((entry) => entry.commandId === "narrow-child")!;
    expect(submanager.result).toMatchObject({ children: [{ status: "fulfilled" }, { status: "rejected" }] });
    expect(service.list(actor)).toHaveLength(3);
  });

  it("runs nested managers with a single scheduler slot without deadlock or identity reuse", async () => {
    const executed: string[] = [];
    const { service } = fixture(async (input, context) => {
      executed.push(input.commandId);
      if (input.goal === "root") return { children: await context.delegate([request("single-child", { goal: "manager" })], "all") };
      if (input.goal === "manager") return { children: await context.delegate([request("single-leaf")], "all") };
      return { leaf: true };
    }, { maxConcurrent: 1 });
    const run = service.start(request("single-root", { goal: "root" }), actor);
    await until(() => service.get(run.agentRunId, actor).status === "completed");
    expect(executed).toEqual(["single-root", "single-child", "single-leaf"]);
  });

  it("propagates parent cancellation to every parallel descendant and schedules no remaining child", async () => {
    const shutdown = deferred();
    const aborted: string[] = [];
    const { service } = fixture(async (input, context) => {
      if (input.goal === "manager") return { children: await context.delegate([
        request("cancel-child-a"), request("cancel-child-b"), request("never-started"),
      ], "settled") };
      await Promise.race([shutdown.promise, new Promise<void>((resolve) => context.signal.addEventListener("abort", () => {
        aborted.push(input.commandId); resolve();
      }, { once: true }))]);
      return { stopped: true };
    }, { maxConcurrent: 3 });
    const parent = service.start(request("cancel-manager", { goal: "manager" }), actor);
    await until(() => service.list(actor).filter((run) => run.status === "running").length === 3);
    await service.cancel(parent.agentRunId, actor);
    expect(aborted.sort()).toEqual(["cancel-child-a", "cancel-child-b"]);
    expect(service.list(actor)).toHaveLength(3);
    expect(service.list(actor).every((run) => run.status === "cancelled")).toBe(true);
  });

  it("expires interactions without accepting late replies or retaining a pending callback", async () => {
    const { service } = fixture(async (_input, context) => ({ answer: await context.requestInput({
      kind: "input", prompt: "select", schema: { type: "string" }, ttlMs: 40,
    }) }));
    const run = service.start(request("expired-input"), actor);
    await until(() => service.interactions(actor).length === 1);
    const pending = service.interactions(actor)[0]!;
    await service.wait(run.agentRunId, actor);
    expect(service.interactions(actor)).toEqual([]);
    expect(() => service.provideInput({ commandId: "late-reply", agentRunId: run.agentRunId,
      requestId: pending.id, revision: pending.revision, value: "late" }, actor)).toThrow();
    expect(service.get(run.agentRunId, actor).status).toBe("failed");
  });

  it("rejects unknown reply fields before consuming input and consumes matching replies only once", async () => {
    let resumes = 0;
    const { service } = fixture(async (_input, context) => {
      const answer = await context.requestInput({ kind: "input", prompt: "select", schema: { type: "string" } });
      resumes++;
      return { answer };
    });
    const run = service.start(request("strict-reply"), actor);
    await until(() => service.interactions(actor).length === 1);
    const pending = service.interactions(actor)[0]!;
    const reply = { commandId: "one-response", agentRunId: run.agentRunId,
      requestId: pending.id, revision: 1, value: "answer" };
    expect(() => service.provideInput({ ...reply, grant: ["write"] } as never, actor)).toThrow();
    expect(service.interactions(actor)).toHaveLength(1);
    service.provideInput(reply, actor);
    service.provideInput(reply, actor);
    expect(() => service.provideInput({ ...reply, commandId: "second-response" }, actor)).toThrow();
    await service.wait(run.agentRunId, actor);
    expect(resumes).toBe(1);
    expect(service.get(run.agentRunId, actor).capabilities).toEqual(["read"]);
  });

  it.each(["definition", "profile", "budget", "correlation"])("rejects unknown nested %s fields before model execution", (field) => {
    const execute = vi.fn(async () => ({}));
    const { service } = fixture(execute);
    const value = request(`unknown-${field}`, { correlation: { businessRunId: "business", stepId: "step" } });
    const nested = value[field as "definition" | "profile" | "budget" | "correlation"];
    expect(() => service.start({ ...value, [field]: { ...nested, grant: "write" } } as AgentRequest, actor)).toThrow();
    expect(execute).not.toHaveBeenCalled();
  });

  it("loads an interrupted crash snapshot without replay and invalidates pending input", async () => {
    const execute = vi.fn(async (_input, context) => ({ answer: await context.requestInput({
      kind: "permission", prompt: "pending", schema: { type: "boolean" }, humanOnly: true,
    }) }));
    const { service, file, open } = fixture(execute);
    const run = service.start(request("crash-waiter"), actor);
    await until(() => service.interactions(actor).length === 1);
    const pending = service.interactions(actor)[0]!;
    const crashSnapshot = service.get(run.agentRunId, actor);
    await service.close();
    // Restore the last durable pre-shutdown snapshot to emulate a hard process death, not graceful close.
    const db = new DatabaseSync(file);
    db.prepare("UPDATE agent_run SET snapshot=? WHERE id=?").run(JSON.stringify(crashSnapshot), run.agentRunId);
    db.prepare("UPDATE agent_interaction SET snapshot=? WHERE id=?").run(JSON.stringify(pending), pending.id);
    db.close();
    const restored = open();
    expect(restored.get(run.agentRunId, actor)).toMatchObject({ status: "interrupted", error: { code: "E_AGENT_HOST_RESTARTED" } });
    expect(restored.start(request("crash-waiter"), actor).status).toBe("interrupted");
    expect(restored.interactions(actor)).toEqual([]);
    expect(() => restored.provideInput({ commandId: "after-crash", agentRunId: run.agentRunId,
      requestId: pending.id, revision: 1, value: true }, { ...actor, human: true })).toThrow();
    await pause();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("binds artifacts to their owner/run, redacts secrets and refuses expired artifacts", async () => {
    const { service, file } = fixture(async (_input, context) => {
      const artifact = context.artifact("evidence", {
        summary: "ANR", password: "secret-password", apiKey: "secret-api-key", reasoning: "private-chain",
        nested: { accessToken: "secret-token", host: "/Users/example/private/log.txt",
          temporary: "/private/var/folders/private/log.txt", systemFile: "/etc/private-config" },
      });
      return { artifact, reasoning: "not-public", host: "/home/example/private/trace" };
    });
    const a = service.start(request("artifact-owner"), actor);
    const first = await service.wait(a.agentRunId, actor);
    const b = service.start(request("other-run"), actor);
    await service.wait(b.agentRunId, actor);
    const ref = first.artifacts[0]!;
    expect(() => service.artifact(a.agentRunId, ref.id, { ...actor, id: "other-owner" })).toThrow();
    expect(() => service.artifact(b.agentRunId, ref.id, actor)).toThrow();
    expect(() => service.artifact(a.agentRunId, ref.id, { ...actor, capabilities: ["control"] })).toThrow();
    const rendered = JSON.stringify({ run: first, artifact: service.artifact(a.agentRunId, ref.id, actor) });
    for (const forbidden of ["secret-password", "secret-api-key", "private-chain", "secret-token", "/Users/example", "/home/example", "/private/var/folders", "/etc/private-config", "not-public"])
      expect(rendered).not.toContain(forbidden);
    const db = new DatabaseSync(file);
    db.prepare("UPDATE agent_artifact SET ref=? WHERE id=?").run(JSON.stringify({ ...ref, expiresAt: "2000-01-01T00:00:00.000Z" }), ref.id);
    db.close();
    expect(() => service.artifact(a.agentRunId, ref.id, actor)).toThrow();
  });
});
