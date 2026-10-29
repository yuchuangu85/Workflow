import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentRuntimeProvider } from "@jira/agent-runtime";
import type { ProviderProfile, ProviderProfileSnapshot } from "@jira/core-config";
import type { AgentRequest } from "@jira/shared-ipc";
import type { AgentEntryView } from "../src/agent-service";
import type { AgentAdapterContext } from "../src/agent-run-service";
import { AgentRunService } from "../src/agent-run-service";
import { ExternalOperationRegistry, currentExternalOperationAuthority } from "../src/external-operations";
import { registerAgentRunHandlers } from "../src/agent-run-ipc";
import { createProductionAgentAdapters, type ProductionAgentAdapterOptions } from "../src/production-agent-adapters";

const dirs: string[] = [];
const services: AgentRunService[] = [];
afterEach(async () => { await Promise.all(services.splice(0).map((service) => service.close())); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const entry: AgentEntryView = { id: "anr", name: "ANR", version: "1", category: ["anr"], description: "Analyze staged evidence", level: "builtin", status: "enabled", binding: { mode: "automatic" }, manifest: { agentManifest: 1, id: "anr", name: "ANR", version: "1", description: "Analyze", category: ["anr"], prompt: "Analyze evidence", tools: { allow: ["jira.getIssue", "source.locate", "source.readFile", "python.run"] } } };
  const profile: ProviderProfile = { id: "explicit-not-default", name: "Selected", runtime: "claude-agent-sdk", transport: "none", source: "native-config", providerName: "fixture", revision: 2, configHash: "profile-hash", enabled: true };
  const snapshot: ProviderProfileSnapshot = { snapshotId: "snapshot", capturedAt: new Date().toISOString(), profileId: profile.id, profileRevision: profile.revision, configHash: profile.configHash, runtime: profile.runtime, transport: profile.transport, source: profile.source, providerName: profile.providerName, permissions: ["read"], mcpTools: ["jira.getIssue", "source.read"], skillIds: [], externalDataBoundary: { jira: true, source: false, logs: true, network: false }, fallback: { enabled: false, providerIds: [], requireExplicitApproval: true } };
  const provider: AgentRuntimeProvider = { id: "fixture", capabilities: { toolIsolation: "gateway-only", streamGranularity: "none", resume: "none", steer: false, permissionInteraction: "none", plan: false, usage: false }, execute: vi.fn(async (input) => ({ status: "completed", runId: input.runId, finalResponse: JSON.stringify({ conclusion: "ANR evidence analyzed", evidenceRefs: ["staged:main"], limitations: [] }) })), cancel: vi.fn(async () => undefined) };
  const close = vi.fn(async () => undefined);
  const gateway = { id: "workflow", command: "/host/gateway", args: [], allowedTools: ["jira.getIssue"] };
  const open = vi.fn(async () => ({ gateway, close }));
  const options: ProductionAgentAdapterOptions = { agents: () => [entry], resolveProfile: vi.fn(() => ({ profile, snapshot })), createProvider: vi.fn(async () => provider), workflowGatewayRuntime: { tools: ["jira.getIssue", "source.read"], open, close: vi.fn(async () => undefined) } };
  const adapter = createProductionAgentAdapters(options)[0]!;
  const request: AgentRequest = { schemaVersion: 1, commandId: "command", goal: "Analyze ANR", definition: { id: adapter.id, version: adapter.version }, profile: { id: profile.id, revision: profile.revision, configHash: profile.configHash }, inputSchemaVersion: 1, outputSchemaVersion: 1, input: { evidence: { summary: "staged-main-thread" } }, budget: { maxCalls: 1, maxDepth: 0, maxParallel: 1, timeoutMs: 5000 } };
  const ctx = { agentRunId: "agent-run-production", signal: new AbortController().signal, capabilities: ["read"], artifact: vi.fn(), requestInput: vi.fn(), delegate: vi.fn() } as unknown as AgentAdapterContext;
  return { entry, profile, snapshot, provider, open, close, options, adapter, request, ctx };
}

describe("production generic SDK registrations", () => {
  it("registers enabled frozen manifest versions and starts the explicit Profile with exact run-scoped read Gateway authority", async () => {
    const f = fixture();
    expect(f.adapter.id).toBe("generic-anr"); expect(f.adapter.version).toMatch(/^[a-f0-9]{64}$/);
    const result = await f.adapter.execute(f.request, f.ctx) as { conclusion: string; limitations: string[] };
    expect(result.conclusion).toContain("ANR");
    expect(result.limitations.join("\n")).toContain("source.locate");
    expect(result.limitations.join("\n")).toContain("python.run");
    expect(f.options.resolveProfile).toHaveBeenCalledWith("explicit-not-default");
    expect(f.open).toHaveBeenCalledWith(expect.objectContaining({ taskId: f.ctx.agentRunId, runId: f.ctx.agentRunId, allowedTools: ["jira.getIssue"], applicationSkills: { mode: "none", allowedSkillIds: [] } }));
    expect(f.provider.execute).toHaveBeenCalledWith(expect.objectContaining({ sandboxMode: "read-only", purpose: "conversation", runId: f.ctx.agentRunId }));
    expect(vi.mocked(f.provider.execute).mock.calls[0]![0]).not.toHaveProperty("workingDirectory");
    expect(f.close).toHaveBeenCalledOnce();
  });

  it.each(["profile", "definition", "disabled"] as const)("rejects %s drift during async Provider preparation without starting the SDK", async (drift) => {
    const f = fixture();
    f.options.createProvider = async () => {
      if (drift === "profile") f.profile.configHash = "replaced";
      if (drift === "definition") f.entry.manifest.prompt = "new instructions";
      if (drift === "disabled") f.entry.status = "disabled";
      return f.provider;
    };
    const adapter = createProductionAgentAdapters(f.options)[0]!;
    await expect(adapter.execute(f.request, f.ctx)).rejects.toMatchObject({ code: "E_CONFLICT" });
    expect(f.provider.execute).not.toHaveBeenCalled(); expect(f.open).not.toHaveBeenCalled();
  });

  it("rechecks narrowed host authority after opening Gateway and always closes its lease", async () => {
    const f = fixture();
    f.options.workflowGatewayRuntime.open = async () => { f.snapshot.mcpTools = []; return { gateway: { id: "workflow", command: "/host/gateway", args: [], allowedTools: ["jira.getIssue"] }, close: f.close }; };
    await expect(createProductionAgentAdapters(f.options)[0]!.execute(f.request, f.ctx)).rejects.toMatchObject({ code: "E_CONFLICT" });
    expect(f.close).toHaveBeenCalledOnce(); expect(f.provider.execute).not.toHaveBeenCalled();
  });

  it("runs staged-input-only when no declared tool has a supported scoped mapping, and rejects unsupported native-only providers", async () => {
    const f = fixture(); f.entry.manifest.tools = { allow: ["source.readFile"] };
    const adapter = createProductionAgentAdapters(f.options)[0]!;
    const request = { ...f.request, definition: { id: adapter.id, version: adapter.version } };
    await adapter.execute(request, f.ctx);
    expect(f.open).not.toHaveBeenCalled();
    expect(vi.mocked(f.provider.execute).mock.calls[0]![0]).not.toHaveProperty("workflowGateway");
    f.provider.capabilities = { ...f.provider.capabilities!, toolIsolation: "runtime-native" };
    await expect(adapter.execute(request, f.ctx)).rejects.toMatchObject({ code: "E_PERMISSION" });
  });

  it("does not launch the SDK when cancelled while preparing its Provider", async () => {
    const f = fixture();
    const controller = new AbortController();
    f.ctx.signal = controller.signal;
    f.options.createProvider = async () => { controller.abort(); return f.provider; };
    await expect(createProductionAgentAdapters(f.options)[0]!.execute(f.request, f.ctx)).rejects.toThrow("E_AGENT_CANCELLED");
    expect(f.provider.execute).not.toHaveBeenCalled(); expect(f.open).not.toHaveBeenCalled();
  });

  it("keeps Gateway shutdown failure an unknown outcome rather than a completed run", async () => {
    const f = fixture(); f.close.mockRejectedValueOnce(new Error("cannot settle native workload"));
    await expect(f.adapter.execute(f.request, f.ctx)).rejects.toThrow("E_AGENT_TERMINATION_UNCONFIRMED");
  });

  it("does not silently discard pinned Skills or import executable authority from a definition", async () => {
    const f = fixture(); f.entry.binding = { mode: "pinned", pinnedSkillId: "root/sensitive" };
    const adapter = createProductionAgentAdapters(f.options)[0]!;
    await expect(adapter.execute({ ...f.request, definition: { id: adapter.id, version: adapter.version } }, f.ctx)).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(f.options.createProvider).not.toHaveBeenCalled();
    f.entry.status = "disabled"; expect(createProductionAgentAdapters(f.options)).toEqual([]);
  });

  it("accepts external AgentPort commands through the registered production adapter instead of requiring a legacy live host binding", async () => {
    const f = fixture();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "production-agent-runs-")); dirs.push(directory);
    const service = new AgentRunService({ file: path.join(directory, "runs.sqlite"), adapters: [f.adapter], authorize: () => ({ profile: f.request.profile, capabilities: ["read"] }) }); services.push(service);
    const registry = new ExternalOperationRegistry();
    registerAgentRunHandlers(registry, service, { actor: () => ({ id: "local-owner", capabilities: currentExternalOperationAuthority()?.grants ?? [], human: false }) });
    const run = await registry.call("agentRun.start", f.request as unknown as Record<string, unknown>, "cli", ["read", "control"]) as { agentRunId: string };
    await vi.waitFor(async () => expect(await registry.call("agentRun.get", { agentRunId: run.agentRunId }, "mcp", ["read"])).toMatchObject({ status: "completed", result: { conclusion: "ANR evidence analyzed" } }));
    expect(f.provider.execute).toHaveBeenCalledOnce();
    expect(await registry.call("agentRun.start", f.request as unknown as Record<string, unknown>, "mcp", ["read", "control"])).toMatchObject({ agentRunId: run.agentRunId });
    expect(f.provider.execute).toHaveBeenCalledOnce();
  });
});
