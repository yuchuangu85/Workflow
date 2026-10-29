import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SkillRootStore } from "@jira/core-config";
import { CHANNELS, type AgentRequest, type AgentRun, type AgentInteraction } from "@jira/shared-ipc";
import { AgentRunService, type AgentActor, type AgentAdapter } from "../src/agent-run-service";
import { registerAgentRunHandlers } from "../src/agent-run-ipc";
import { ExternalOperationRegistry, currentExternalOperationAuthority } from "../src/external-operations";
import { createApplicationSkillServices } from "../src/application-skill-services";
import { createManagerAgentAdapter, createProductionToolAgent } from "../src/production-tool-agent";

const cleanups: Array<() => void | Promise<void>> = [];
const actor: AgentActor = { id: "production-test-owner", capabilities: ["read", "control", "approve"], human: false };
const profile = { id: "host-skill-policy", revision: 1, configHash: "declared-skill-v1" };
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean) {
  await vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 4000, interval: 10 });
}
function request(commandId: string, input: unknown, definition = { id: "workflow-skill-tool", version: "1" }): AgentRequest {
  return { schemaVersion: 1, commandId, goal: "Run declared local tool", definition, profile,
    inputSchemaVersion: 1, outputSchemaVersion: 1, input,
    budget: { maxCalls: 8, maxDepth: 3, maxParallel: 2, timeoutMs: 5000 } };
}
const worker = (id: string, execute: AgentAdapter["execute"]): AgentAdapter => ({ id, version: "1", inputSchema: { type: "object" }, outputSchema: { type: "object" },
  capabilities: { cancel: true, input: false, permission: false, resume: false, steer: false }, execute });
function skillFixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "production-tool-agent-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, "skills");
  const skill = path.join(root, "echo"); fs.mkdirSync(path.join(skill, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: echo\ndescription: Echo one bounded input.\n---\n");
  fs.writeFileSync(path.join(skill, "scripts", "echo.cjs"),
    'const fs=require("node:fs"); const input=JSON.parse(fs.readFileSync(0,"utf8")); console.log(JSON.stringify({echo:input.text,pid:process.pid}));\n');
  fs.writeFileSync(path.join(skill, "skill.json"), JSON.stringify({ schemaVersion: 1, tools: [{
    name: "echo", description: "echo", runtime: "node", entry: "scripts/echo.cjs", inputMode: "json", outputMode: "json",
    inputSchema: { type: "object", required: ["text"], properties: { text: { type: "string" } }, additionalProperties: false },
    outputSchema: { type: "object", required: ["echo", "pid"], properties: { echo: { type: "string" }, pid: { type: "integer" } }, additionalProperties: false },
  }] }));
  const config = path.join(home, "config.json");
  const roots = new SkillRootStore(config);
  roots.save({ id: "local", path: root, scope: "user", enabled: true, priority: 0, trustLevel: "trusted-local",
    runtime: { backend: "trusted-local", node: fs.realpathSync(process.execPath) } });
  const services = createApplicationSkillServices(config, path.join(home, "snapshots"));
  const grant = services.runtime.grant({ skillId: "local/echo", capabilities: ["externalProcess"] });
  services.runtime.prepareEnvironment({ skillId: "local/echo", toolName: "echo" });
  return { home, services, skill, bundleHash: grant.bundleHash };
}
function runFixture() {
  const f = skillFixture();
  const production = createProductionToolAgent(f.services);
  const processCalls = vi.spyOn(f.services.runner, "start");
  const file = path.join(f.home, "agent.sqlite");
  const open = () => {
    const service = new AgentRunService({ file, adapters: [production.adapter, createManagerAgentAdapter(),
      worker("expert-a", async (input) => ({ expert: "a", value: (input.input as { value: string }).value })),
      worker("expert-b", async (input) => ({ expert: "b", value: (input.input as { value: string }).value }))],
      authorize: (request) => request.definition.id === "workflow-manager" || request.profile.id === profile.id
        ? { profile, capabilities: ["read", "skill.runTool"] } : { profile, capabilities: ["read"] },
      capabilityHandlers: production.handlers, authorizeCapability: production.authorize });
    cleanups.push(() => service.close());
    const registry = new ExternalOperationRegistry(); const gui = new Map<string, (event: unknown, input: unknown) => unknown>();
    const currentActor = (): AgentActor => ({ ...actor, capabilities: currentExternalOperationAuthority()?.grants ?? actor.capabilities, human: false });
    registerAgentRunHandlers(registry, service, { actor: currentActor, confirmPermission: async () => true });
    registerAgentRunHandlers({ handle: (name, callback) => gui.set(name, callback) }, service, { actor: currentActor, confirmPermission: async () => true });
    return { service, registry, gui };
  };
  return { ...f, production, processCalls, open, ...open() };
}

describe("production host tool and manager Agent adapters", () => {
  it("executes a prepared real Node Skill only after persisted permission, and exposes its receipt through all entries", async () => {
    const f = runFixture();
    const runInput = request("production-skill-1", { skillId: "local/echo", toolName: "echo", bundleHash: f.bundleHash, input: { text: "hello" } });
    const run = await f.registry.call(CHANNELS.agentRun.start, runInput as unknown as Record<string, unknown>, "cli", ["read", "control"]) as AgentRun;
    let pending!: AgentInteraction;
    await until(() => { pending = f.service.interactions(actor)[0]!; return pending?.kind === "permission"; });
    expect(f.processCalls).not.toHaveBeenCalled();
    const reply = { commandId: "human-approval", agentRunId: run.agentRunId, requestId: pending.id, revision: pending.revision, value: true };
    await f.gui.get(CHANNELS.agentRun.respondPermission)!(undefined, reply);
    const complete = await f.service.wait(run.agentRunId, actor);
    expect(complete).toMatchObject({ status: "completed", result: { receiptId: expect.any(String), result: { result: { echo: "hello", pid: expect.any(Number) } } }, receipts: [{ status: "completed", intent: { capability: "skill.runTool", approvalRef: expect.any(String) } }] });
    expect((complete.result as { result: { result: { pid: number } } }).result.result.pid).not.toBe(process.pid);
    expect(f.processCalls).toHaveBeenCalledTimes(1);
    expect(await f.registry.call(CHANNELS.agentRun.get, { agentRunId: run.agentRunId }, "mcp", ["read"])).toEqual(complete);
    expect(await f.gui.get(CHANNELS.agentRun.get)!(undefined, { agentRunId: run.agentRunId })).toEqual(complete);
    expect((await f.registry.call(CHANNELS.agentRun.events, { agentRunId: run.agentRunId }, "cli", ["read"]) as { events: unknown[] }).events.length).toBeGreaterThan(0);
    expect((await f.registry.call(CHANNELS.agentRun.start, runInput as unknown as Record<string, unknown>, "mcp", ["read", "control"]) as AgentRun).agentRunId).toBe(run.agentRunId);
    expect(f.processCalls).toHaveBeenCalledTimes(1);
  });

  it("fails closed if the prepared bundle drifts before permission approval", async () => {
    const f = runFixture();
    const runInput = request("production-skill-drift", { skillId: "local/echo", toolName: "echo", bundleHash: f.bundleHash, input: { text: "drift" } });
    const run = f.service.start(runInput, actor);
    let pending!: AgentInteraction;
    await until(() => { pending = f.service.interactions(actor)[0]!; return pending?.kind === "permission"; });
    fs.appendFileSync(path.join(f.skill, "SKILL.md"), "drift\n");
    await f.gui.get(CHANNELS.agentRun.respondPermission)!(undefined, { commandId: "drift-approval", agentRunId: run.agentRunId,
      requestId: pending.id, revision: pending.revision, value: true });
    expect((await f.service.wait(run.agentRunId, actor)).status).toBe("failed");
    expect(f.processCalls).not.toHaveBeenCalled();
  });

  it("runs two manager children with distinct inputs and cancels a second manager without reusing the first result", async () => {
    const f = runFixture();
    const child = (id: string, value: string): AgentRequest => request(`${id}-${value}`, { value }, { id, version: "1" });
    const manager = request("manager-1", { calls: [child("expert-a", "alpha"), child("expert-b", "beta"), child("expert-a", "delta")], failurePolicy: "all" }, { id: "workflow-manager", version: "1" });
    const first = f.service.start(manager, actor);
    const completed = await f.service.wait(first.agentRunId, actor);
    expect(completed).toMatchObject({ status: "completed", result: { children: [{ expert: "a", value: "alpha" }, { expert: "b", value: "beta" }, { expert: "a", value: "delta" }] } });
    const blocked = vi.fn(async (_input: AgentRequest, context: { signal: AbortSignal }) => {
      await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true })); return { cancelled: true };
    });
    const cancelService = new AgentRunService({ file: path.join(f.home, "cancel.sqlite"), adapters: [createManagerAgentAdapter(), worker("expert-a", blocked)],
      authorize: () => ({ profile, capabilities: ["read"] }), cancelGraceMs: 25 });
    cleanups.push(() => cancelService.close());
    const second = cancelService.start(request("manager-cancel", { calls: [child("expert-a", "gamma")], failurePolicy: "all" }, { id: "workflow-manager", version: "1" }), actor);
    await until(() => blocked.mock.calls.length === 1);
    expect((await cancelService.cancel(second.agentRunId, actor)).status).toBe("cancelled");
    expect(cancelService.list(actor).every((entry) => entry.status === "cancelled")).toBe(true);
  });

  it("executes both declared experts in parallel through the production manager without mixing their inputs", async () => {
    const f = runFixture();
    const started: string[] = [];
    const releases: Array<() => void> = [];
    for (const id of ["parallel-a", "parallel-b"]) f.service.registerAdapter(worker(id, async (input) => {
      started.push(id);
      await new Promise<void>((resolve) => releases.push(resolve));
      return { expert: id, input: input.input };
    }));
    cleanups.push(() => { for (const resolve of releases) resolve(); });
    const calls = ["parallel-a", "parallel-b"].map((id, index) => request(`call-${id}`, { value: index }, { id, version: "1" }));
    const manager = f.service.start(request("parallel-manager", { calls, failurePolicy: "all" }, { id: "workflow-manager", version: "1" }), actor);
    await until(() => started.length === 2);
    expect(f.service.list(actor).filter((run) => run.parentRunId === manager.agentRunId).every((run) => run.status === "running")).toBe(true);
    for (const resolve of releases) resolve();
    expect((await f.service.wait(manager.agentRunId, actor)).result).toMatchObject({ children: [
      { expert: "parallel-a", input: { value: 0 } }, { expert: "parallel-b", input: { value: 1 } },
    ] });
  });

  it("validates tool and manager payloads instead of accepting manifest authority or commands", async () => {
    const f = runFixture();
    const valid = { skillId: "local/echo", toolName: "echo", bundleHash: f.bundleHash, input: { text: "schema" } };
    expect(() => f.service.start(request("extra-authority", { ...valid, grants: ["externalProcess"] }), actor)).toThrow();
    expect(() => f.service.start(request("missing-bundle", { skillId: valid.skillId, toolName: valid.toolName, input: valid.input }), actor)).toThrow();
    expect(() => f.service.start(request("manager-shell", { calls: [], failurePolicy: "all", command: "shell" }, { id: "workflow-manager", version: "1" }), actor)).toThrow();
    expect(f.processCalls).not.toHaveBeenCalled();
  });

  it("retains an unknown cancelled production write in authorized get across every entry and restart, without replay", async () => {
    const f = runFixture();
    let release!: () => void;
    f.processCalls.mockImplementationOnce(() => ({
      runId: "unconfirmed-write",
      result: new Promise((resolve) => { release = () => resolve({ runId: "late", skillId: "local/echo", toolName: "echo", ok: true,
        result: { late: true }, artifacts: [], stderr: "", stderrTruncated: false, durationMs: 1, backend: "trusted-local" }); }),
      cancel: vi.fn(),
    }));
    cleanups.push(() => release?.());
    const input = request("unknown-production-write", { skillId: "local/echo", toolName: "echo", bundleHash: f.bundleHash, input: { text: "unknown" } });
    const run = f.service.start(input, actor);
    let pending!: AgentInteraction;
    await until(() => { pending = f.service.interactions(actor)[0]!; return pending?.kind === "permission"; });
    await f.gui.get(CHANNELS.agentRun.respondPermission)!(undefined, { commandId: "unknown-approval", agentRunId: run.agentRunId,
      requestId: pending.id, revision: pending.revision, value: true });
    await until(() => f.processCalls.mock.calls.length === 1);
    const interrupted = await f.registry.call(CHANNELS.agentRun.cancel, { agentRunId: run.agentRunId }, "cli", ["read", "control"]) as AgentRun;
    expect(interrupted).toMatchObject({ status: "interrupted", receipts: [{ status: "outcome_unknown" }] });
    for (const origin of ["cli", "mcp"] as const) expect(await f.registry.call(CHANNELS.agentRun.get, { agentRunId: run.agentRunId }, origin, ["read"]))
      .toMatchObject({ status: "interrupted", receipts: [{ status: "outcome_unknown" }] });
    expect(await f.gui.get(CHANNELS.agentRun.get)!(undefined, { agentRunId: run.agentRunId }))
      .toMatchObject({ receipts: [{ status: "outcome_unknown" }] });
    await f.service.close();
    const restored = f.open();
    expect(await restored.registry.call(CHANNELS.agentRun.start, input as unknown as Record<string, unknown>, "mcp", ["read", "control"]))
      .toMatchObject({ agentRunId: run.agentRunId, status: "interrupted" });
    expect(restored.service.get(run.agentRunId, actor)).toMatchObject({ receipts: [{ status: "outcome_unknown" }] });
    release(); await wait(10);
    expect(f.processCalls).toHaveBeenCalledTimes(1);
  });
});
