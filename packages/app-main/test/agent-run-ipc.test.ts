import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentAuditActor } from "@jira/core-storage";
import { CHANNELS, type AgentRequest } from "@jira/shared-ipc";
import { AgentRunService, type AgentAdapter, type AgentActor } from "../src/agent-run-service";
import { registerAgentRunHandlers, type AgentRunHandlerOptions } from "../src/agent-run-ipc";
import { currentExternalOperationAuthority, ExternalOperationRegistry } from "../src/external-operations";

const directories: string[] = [];
const services: AgentRunService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});
const profile = { id: "fixture", revision: 1, configHash: "fixture-hash" };
function request(commandId = "command-1"): AgentRequest {
  return { schemaVersion: 1, commandId, goal: "Analyze evidence", definition: { id: "fixture", version: "1" }, profile,
    inputSchemaVersion: 1, outputSchemaVersion: 1, input: { evidence: "ANR" },
    budget: { maxCalls: 3, maxDepth: 2, maxParallel: 2, timeoutMs: 5000 } };
}
function fixture(execute: AgentAdapter["execute"] = async () => ({ summary: "done" }), handlerOptions: Pick<AgentRunHandlerOptions, "confirmPermission"> = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-run-ipc-"));
  directories.push(directory);
  const service = new AgentRunService({ file: path.join(directory, "runs.db"), adapters: [{ id: "fixture", version: "1", inputSchema: { type: "object" }, outputSchema: { type: "object" }, capabilities: { cancel: true, input: true, permission: true, resume: false, steer: false }, execute }], authorize: () => ({ profile, capabilities: ["read"] }) });
  services.push(service);
  const registry = new ExternalOperationRegistry();
  const gui = new Map<string, (event: unknown, payload: unknown) => unknown>();
  const actor = (): AgentActor => {
    const external = currentExternalOperationAuthority();
    return { id: "host-owner", capabilities: external?.grants ?? ["read", "control", "approve"], human: !external };
  };
  registerAgentRunHandlers(registry, service, { actor, ...handlerOptions });
  registerAgentRunHandlers({ handle: (channel, handler) => gui.set(channel, handler) }, service, { actor, ...handlerOptions });
  return { service, registry, gui };
}

describe("transport-neutral Agent run handlers", () => {
  it("shares command receipts, results and event cursors across GUI/CLI/MCP without re-execution", async () => {
    const execute = vi.fn(async () => ({ summary: "done" }));
    const { service, registry, gui } = fixture(execute);
    const first = await registry.call(CHANNELS.agentRun.start, request() as unknown as Record<string, unknown>, "cli", ["read", "control"]) as { agentRunId: string };
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    await vi.waitFor(async () => expect(await registry.call(CHANNELS.agentRun.get, { agentRunId: first.agentRunId }, "mcp", ["read"])).toMatchObject({ status: "completed" }));
    expect(await gui.get(CHANNELS.agentRun.start)!(undefined, request())).toMatchObject({ agentRunId: first.agentRunId });
    expect(await gui.get(CHANNELS.agentRun.get)!(undefined, { agentRunId: first.agentRunId })).toMatchObject({ agentRunId: first.agentRunId, status: "completed" });
    const page = await registry.call(CHANNELS.agentRun.events, { agentRunId: first.agentRunId }, "mcp", ["read"]) as { events: unknown[]; nextCursor: number };
    expect(page.events.length).toBeGreaterThan(0);
    expect(await registry.call(CHANNELS.agentRun.events, { agentRunId: first.agentRunId, cursor: page.nextCursor }, "cli", ["read"])).toEqual({ events: [], nextCursor: page.nextCursor });
    expect(service.list({ id: "other-owner", capabilities: ["read"], human: false })).toEqual([]);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("allows headless ordinary input but never treats CLI/MCP as human permission attestation", async () => {
    const { registry, gui } = fixture(async (_request, context) => {
      await context.requestInput({ kind: "input", prompt: "Which evidence?", schema: { type: "string" } });
      await context.requestInput({ kind: "permission", prompt: "Approve exact intent", intentHash: "intent-1", humanOnly: true, schema: { type: "boolean" } });
      return { approved: true };
    });
    const grants = ["read", "control", "approve"];
    const started = await registry.call(CHANNELS.agentRun.start, request() as unknown as Record<string, unknown>, "cli", grants) as { agentRunId: string };
    let interaction!: { id: string; revision: number; kind: string };
    await vi.waitFor(async () => {
      const pending = await registry.call(CHANNELS.agentRun.interactions, {}, "mcp", ["read"]) as Array<typeof interaction>;
      expect(pending[0]?.kind).toBe("input"); interaction = pending[0]!;
    });
    await registry.call(CHANNELS.agentRun.provideInput, { agentRunId: started.agentRunId, commandId: "input-1", requestId: interaction.id, revision: interaction.revision, value: "evidence" }, "mcp", ["read", "control"]);
    await vi.waitFor(async () => {
      const pending = await registry.call(CHANNELS.agentRun.interactions, {}, "cli", ["read"]) as Array<typeof interaction>;
      expect(pending[0]?.kind).toBe("permission"); interaction = pending[0]!;
    });
    const reply = { agentRunId: started.agentRunId, commandId: "permission-1", requestId: interaction.id, revision: interaction.revision, value: true };
    await expect(registry.call(CHANNELS.agentRun.provideInput, reply, "mcp", grants)).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(registry.call(CHANNELS.agentRun.respondPermission, reply, "cli", ["read", "control"])).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(registry.call(CHANNELS.agentRun.respondPermission, reply, "cli", grants)).rejects.toMatchObject({ code: "E_PERMISSION" });
    await expect(gui.get(CHANNELS.agentRun.provideInput)!(undefined, reply)).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(await gui.get(CHANNELS.agentRun.respondPermission)!(undefined, reply)).toMatchObject({ state: "resolved" });
  });

  it("attests human-only permission only after a host-owned native confirmation, leaving denials pending", async () => {
    let allowed = false;
    const confirmPermission = vi.fn(async () => allowed);
    const { registry } = fixture(async (_request, context) => {
      await context.requestInput({ kind: "permission", prompt: "Approve tool intent", intentHash: "tool-intent", humanOnly: true, schema: { type: "boolean" } });
      return { approved: true };
    }, { confirmPermission });
    const started = await registry.call("agentRun.start", request() as unknown as Record<string, unknown>, "cli", ["read", "control"]) as { agentRunId: string };
    let interaction!: { id: string; revision: number };
    await vi.waitFor(async () => { const pending = await registry.call("agentRun.interactions", {}, "mcp", ["read"]) as Array<typeof interaction>; expect(pending).toHaveLength(1); interaction = pending[0]!; });
    const reply = { agentRunId: started.agentRunId, commandId: "confirm-1", requestId: interaction.id, revision: interaction.revision, value: true };
    await expect(registry.call("agentRun.respondPermission", reply, "cli", ["read", "control"])).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(confirmPermission).not.toHaveBeenCalled();
    await expect(registry.call("agentRun.respondPermission", reply, "mcp", ["read", "approve"])).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(await registry.call("agentRun.interactions", {}, "cli", ["read"])).toHaveLength(1);
    expect(confirmPermission).toHaveBeenCalledWith(expect.objectContaining({ id: interaction.id, agentRunId: started.agentRunId, prompt: "Approve tool intent" }), reply);
    allowed = true;
    expect(await registry.call("agentRun.respondPermission", reply, "cli", ["read", "approve"])).toMatchObject({ state: "resolved" });
    expect(confirmPermission).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["agentRun.start", { ...request(), actor: "human" }],
    ["agentRun.start", { ...request(), grants: ["approve"] }],
    ["agentRun.start", { ...request(), profile: { ...profile, human: true } }],
    ["agentRun.get", { agentRunId: "run", human: true }],
    ["agentRun.events", { agentRunId: "run", cursor: -1 }],
    ["agentRun.events", { agentRunId: "run", cursor: 0.1 }],
    ["agentRun.readArtifact", { agentRunId: "run", artifactId: "../../etc/passwd" }],
    ["agentRun.provideInput", { agentRunId: "run", commandId: "x", requestId: "input", revision: 1, value: true, human: true }],
  ] as Array<[string, Record<string, unknown>]>)('rejects injected authority or malformed %s payloads at both transports', async (name, payload) => {
    const { registry, gui } = fixture();
    await expect(registry.call(name, payload, "mcp", ["read", "control", "approve"])).rejects.toMatchObject({ code: "E_VALIDATION" });
    await expect(gui.get(name)!(undefined, payload)).rejects.toMatchObject({ code: "E_VALIDATION" });
  });

  it("reads run-bound redacted artifacts without model execution", async () => {
    const { registry } = fixture(async (_request, context) => {
      context.artifact("evidence", { summary: "parsed", apiKey: "never-public", path: "/Users/example/private/input" });
      return { summary: "done" };
    });
    const run = await registry.call(CHANNELS.agentRun.start, request() as unknown as Record<string, unknown>, "mcp", ["read", "control"]) as { agentRunId: string };
    let complete!: { artifacts: Array<{ id: string }> };
    await vi.waitFor(async () => { complete = await registry.call(CHANNELS.agentRun.get, { agentRunId: run.agentRunId }, "cli", ["read"]) as typeof complete; expect(complete.artifacts).toHaveLength(1); });
    const artifact = await registry.call(CHANNELS.agentRun.readArtifact, { agentRunId: run.agentRunId, artifactId: complete.artifacts[0]!.id }, "mcp", ["read"]);
    expect(JSON.stringify(artifact)).toContain("parsed");
    expect(JSON.stringify(artifact)).not.toContain("never-public");
    expect(JSON.stringify(artifact)).not.toContain("/Users/example");
  });

  it("contains trusted external authority within async dispatch and isolates concurrent callers", async () => {
    const registry = new ExternalOperationRegistry();
    registry.handle("agentRun.catalog", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { authority: currentExternalOperationAuthority(), auditActor: currentAuditActor() };
    });
    expect(currentExternalOperationAuthority()).toBeUndefined();
    const results = await Promise.all([registry.call("agentRun.catalog", {}, "cli", ["read", "control"]), registry.call("agentRun.catalog", {}, "mcp", ["read"])]);
    expect(results).toEqual([{ authority: { actor: "cli", grants: ["read", "control"] }, auditActor: "cli" }, { authority: { actor: "mcp", grants: ["read"] }, auditActor: "mcp" }]);
    expect(currentExternalOperationAuthority()).toBeUndefined();
  });
});
