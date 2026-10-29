import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRuntimeRegistry, type AgentRuntimeInput, type AgentRuntimeProvider } from "@jira/agent-runtime";
import type { ProviderProfileSnapshot } from "@jira/core-config";
import { FileVault } from "@jira/core-config";
import type { ApplicationSkillInvocationInput } from "@jira/shared-ipc";
import { AgentService } from "../src/agent-service";
import { createApplicationSkillServices } from "../src/application-skill-services";
import type { AgentWorkflowGatewayRuntime } from "../src/workflow-gateway-runtime";
import { createConfiguredAgentToolLoop } from "../src/configured-agent-tool-loop";
import { LocalSkillRootProvider } from "../src/agent-skill-catalog";

const pythonProbe = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" });
const python = pythonProbe.status === 0 ? fs.realpathSync(pythonProbe.stdout.trim()) : undefined;

const directories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "skill-invocation-"));
  directories.push(directory);
  const root = path.join(directory, "skills");
  const skill = path.join(root, "example");
  fs.mkdirSync(path.join(skill, "references"), { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: example\ndescription: Example Skill\n---\nRead references/input.txt and answer in full.");
  fs.writeFileSync(path.join(skill, "references/input.txt"), "immutable reference");
  const configFile = path.join(directory, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, skills: { roots: [
    { id: "workspace", path: root, scope: "workspace", priority: 10, enabled: true,
      trustLevel: "read-only", runtime: { backend: "trusted-local" } },
  ] } }));
  return { directory, skill, configFile,
    services: createApplicationSkillServices(configFile, path.join(directory, "snapshots")) };
}

function invocation(overrides: Partial<ApplicationSkillInvocationInput> = {}): ApplicationSkillInvocationInput {
  return { taskId: "skill-task", runId: "skill-run", skillId: "workspace/example",
    input: { question: "Explain the reference" }, signal: new AbortController().signal,
    capabilities: [], ...overrides };
}

function profile(runtime: "codex-sdk" | "claude-agent-sdk" = "codex-sdk"): ProviderProfileSnapshot {
  return { snapshotId: "snapshot", capturedAt: new Date().toISOString(), profileId: "selected",
    profileRevision: 1, source: "native-config", transport: "none", runtime,
    providerName: "selected", configHash: "a".repeat(64), permissions: ["read"],
    mcpTools: ["skill.catalog", "skill.load", "skill.read", "python.run"], skillIds: ["workspace/example"],
    externalDataBoundary: { jira: false, logs: false, source: false, network: false },
    fallback: { enabled: false, providerIds: [], requireExplicitApproval: true } };
}

function gateway() {
  const close = vi.fn(async () => undefined);
  const open = vi.fn<AgentWorkflowGatewayRuntime["open"]>(async (scope) => ({
    gateway: { id: "skill-gateway", command: process.execPath, args: [], allowedTools: scope.allowedTools }, close,
  }));
  return { runtime: { tools: ["skill.catalog", "skill.load", "skill.read", "python.run"],
    open, close: vi.fn(async () => undefined) }, open, close };
}

describe("AgentService request-scoped Application Skills", () => {
  it("invokes a loaded non-default Model Transport Profile without changing the client default and rejects unloaded Profiles", async () => {
    const { directory, configFile, services } = fixture();
    const requests: Array<{ model: string; authorization?: string }> = [];
    const server = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk.toString(); });
      request.on("end", () => {
        const input = JSON.parse(body) as { model: string };
        requests.push({ model: input.model, authorization: request.headers.authorization });
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ model: input.model,
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: `${input.model}-response` } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const vault = new FileVault(path.join(directory, "vault"));
      await vault.set("default-key", "default-test-credential");
      await vault.set("selected-key", "selected-test-credential");
      const loop = createConfiguredAgentToolLoop({ version: 1, llm: { default: "default", providers: [
        { id: "default", kind: "api", protocol: "openai-compatible", baseUrl, model: "default-model", apiKey: "vault://default-key" },
        { id: "selected", kind: "api", protocol: "openai-compatible", baseUrl, model: "selected-model", apiKey: "vault://selected-key" },
      ] } }, configFile, vault, path.join(directory, "snapshots"), { applicationSkills: services });
      expect(loop).toBeDefined();
      const executorFactory = vi.fn(loop!.executorFactory!);
      const selected: ProviderProfileSnapshot = { ...profile(), runtime: "none", transport: "openai-compatible" };
      const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
        applicationSkills: services, applicationSkillProviderProfile: () => selected,
        toolLoop: { ...loop!, executorFactory },
      });
      await expect(agents.invokeApplicationSkill(invocation())).resolves.toMatchObject({ response: "selected-model-response" });
      expect(executorFactory).toHaveBeenCalledOnce();
      expect(executorFactory).toHaveBeenCalledWith(expect.objectContaining({ allowedSkillIds: ["workspace/example"] }));
      expect(requests).toEqual([{ model: "selected-model", authorization: "Bearer selected-test-credential" }]);
      expect(loop!.providerId).toBe("default");
      await expect(loop!.llm!.nextToolTurn([{ role: "user", content: "Check original default" }], [], { runId: "default-check", turn: 1 }))
        .resolves.toMatchObject({ providerId: "default", assistantText: "default-model-response" });
      expect(requests[1]).toEqual({ model: "default-model", authorization: "Bearer default-test-credential" });
      selected.profileId = "configured-after-client-start";
      await expect(agents.invokeApplicationSkill(invocation({ runId: "unloaded-check" }))).rejects.toMatchObject({ code: "E_AUTH" });
      expect(requests).toHaveLength(2);
      expect(executorFactory).toHaveBeenCalledOnce();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects a non-default Model Transport Profile when only a fixed Provider and no LlmClient is available", async () => {
    const { directory, services } = fixture();
    const nextTurn = vi.fn();
    const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
      applicationSkills: services,
      applicationSkillProviderProfile: () => ({ ...profile(), runtime: "none", transport: "openai-compatible" }),
      toolLoop: { providerId: "default", provider: { nextTurn } },
    });
    await expect(agents.invokeApplicationSkill(invocation())).rejects.toMatchObject({ code: "E_AUTH" });
    expect(nextTurn).not.toHaveBeenCalled();
  });

  it("reuses injected provider-independent services in the configured Tool Loop", async () => {
    const { directory, configFile, services } = fixture();
    const activation = services.activation.loadSkill({ skillId: "workspace/example", scopeId: "host-invocation" });
    const loop = createConfiguredAgentToolLoop({ version: 1, llm: { default: "local", providers: [
      { id: "local", kind: "api", protocol: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1", model: "unused", apiKey: "vault://unused" },
    ] } }, configFile, new FileVault(path.join(directory, "vault")), path.join(directory, "unused-snapshots"), {
      applicationSkills: services,
    });
    expect(loop?.workflowGatewayRuntime).toBeDefined();
    const executor = await loop!.executorFactory!({ taskId: "task", runId: "run", agentId: "application-skill",
      agentCategories: [], mode: "pinned", selectionReason: "host selected", catalogSize: 1,
      candidates: [], pinnedSkillId: "workspace/example", allowedSkillIds: ["workspace/example"],
      approvedReadTools: [], capabilityAuthority: { agentAllowList: [], taskGate: [] },
      restoredActivations: [activation],
    });
    await expect(executor.execute({ callId: "read", name: "read_skill_resource", input: {
      activationId: activation.activationId, path: "references/input.txt" } }, { taskId: "task", runId: "run" }))
      .resolves.toMatchObject({ ok: true, output: { content: "immutable reference" } });
    await loop!.workflowGatewayRuntime!.close();
  });

  it("uses the ordinary Tool Loop, complete snapshot instructions and resources without writing Agent state", async () => {
    const { directory, services, skill } = fixture();
    const nextTurn = vi.fn(async (input) => {
      const initial = JSON.parse(input.messages[0].content.split("\n\n").at(-1));
      expect(initial.activation.instructions).toBe("Read references/input.txt and answer in full.");
      if (input.turn === 1) {
        fs.writeFileSync(path.join(skill, "references/input.txt"), "changed source");
        return { assistantText: "Read the snapshot", finishReason: "tool_calls", toolCalls: [
          { callId: "read", name: "read_skill_resource", input: {
            activationId: initial.activation.activationId, path: "references/input.txt" } },
        ] };
      }
      expect(input.messages.at(-1).toolResult).toMatchObject({ ok: true, output: { content: "immutable reference" } });
      return { assistantText: "Skill response", finishReason: "stop", toolCalls: [] };
    });
    const state = path.join(directory, "agents-state.json");
    const agents = new AgentService(path.join(directory, "agents"), state, {
      applicationSkills: services, toolLoop: { provider: { nextTurn } },
    });
    await expect(agents.invokeApplicationSkill(invocation())).resolves.toMatchObject({
      response: "Skill response", activationId: expect.any(String), bundleHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(nextTurn).toHaveBeenCalledTimes(2);
    expect(fs.existsSync(state)).toBe(false);
    expect(fs.existsSync(path.join(directory, "agents"))).toBe(false);
  });

  it.skipIf(!python)("checkpoints real script artifacts before the next Tool Loop turn, even when the model later fails", async () => {
    const { directory, services, skill } = fixture();
    fs.mkdirSync(path.join(skill, "scripts"));
    fs.writeFileSync(path.join(skill, "scripts/main.py"), [
      "import json, sys", "from pathlib import Path", "json.load(sys.stdin)",
      "Path('artifacts/report.txt').write_text('host-issued report')",
      "print(json.dumps({'ok': True, 'result': {'done': True}, 'artifacts': ['report.txt']}))",
    ].join("\n"));
    fs.writeFileSync(path.join(skill, "skill.json"), JSON.stringify({ schemaVersion: 1, tools: [
      { name: "report", description: "Produce a report", entry: "scripts/main.py",
        inputSchema: { type: "object" }, outputSchema: { type: "object" }, capabilities: ["python"] },
    ] }));
    services.roots.save({ id: "workspace", path: path.dirname(skill), scope: "workspace", enabled: true,
      priority: 10, trustLevel: "trusted-local", runtime: { backend: "trusted-local", python } });
    services.runtime.grant({ skillId: "workspace/example", capabilities: ["python"] });
    services.runtime.prepareEnvironment({ skillId: "workspace/example" });
    const checkpoint = vi.fn(async () => undefined);
    const nextTurn = vi.fn(async (input) => {
      const initial = JSON.parse(input.messages[0].content.split("\n\n").at(-1));
      if (input.turn === 1) return { assistantText: "Generate the report", finishReason: "tool_calls", toolCalls: [
        { callId: "report", name: "run_skill_script", input: {
          activationId: initial.activation.activationId, toolName: "report", input: {} } },
      ] };
      expect(checkpoint).toHaveBeenCalledOnce();
      throw new Error("provider failed after script completed");
    });
    const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
      applicationSkills: services, toolLoop: { provider: { nextTurn } },
    });
    await expect(agents.invokeApplicationSkill(invocation({ capabilities: ["python"], onToolResult: checkpoint })))
      .rejects.toThrow("Application Skill Tool Loop 未完成");
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(checkpoint.mock.calls[0]![0]).toMatchObject({ skillId: "workspace/example", toolName: "report",
      artifacts: [{ handle: expect.stringMatching(/^application-skill-artifact:/), path: "report.txt", bytes: 18 }], stderr: "" });
  });

  it("returns only SDK host-issued receipts, checkpoints them once, and ignores model artifact claims", async () => {
    const { directory, services } = fixture();
    const lease = gateway();
    const receipt = { runId: "real-tool", skillId: "workspace/example", toolName: "report", ok: true as const,
      result: { done: true }, artifacts: [{ handle: "application-skill-artifact:host", path: "report.txt", bytes: 10 }],
      stderr: "private stderr", stderrTruncated: false, durationMs: 1, backend: "trusted-local" as const };
    const checkpoint = vi.fn(async () => undefined);
    const registry = new AgentRuntimeRegistry();
    registry.register({ id: "codex-local", cancel: vi.fn(), execute: async (input) => {
      const hostScope = lease.open.mock.calls[0]![0];
      await hostScope.onToolResult!(receipt);
      await hostScope.onToolResult!(receipt);
      expect(checkpoint).toHaveBeenCalledOnce();
      return { status: "completed", runId: input.runId, finalResponse: '{"artifacts":["forged"]}' };
    } });
    const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
      applicationSkills: services, applicationSkillProviderProfile: () => profile(),
      workflowGatewayRuntime: lease.runtime, runtimeRegistry: registry,
    });
    const result = await agents.invokeApplicationSkill(invocation({ onToolResult: checkpoint }));
    expect(result.toolRuns).toEqual([{ ...receipt, stderr: "" }]);
    expect(result.toolRuns).not.toContain("forged");
    expect(checkpoint).toHaveBeenCalledOnce();
  });

  it.each(["codex-sdk", "claude-agent-sdk"] as const)("uses explicitly selected %s without a Tool Loop", async (runtime) => {
    const { directory, services } = fixture();
    const selected = profile(runtime);
    const lease = gateway();
    const execute = vi.fn(async (input: AgentRuntimeInput) => {
      expect(fs.existsSync(path.join(input.workingDirectory!, ".git"))).toBe(true);
      return { status: "completed" as const, runId: input.runId, finalResponse: "SDK Skill response" };
    });
    const registry = new AgentRuntimeRegistry();
    registry.register({ id: runtime === "codex-sdk" ? "codex-local" : "claude-agent-sdk", execute, cancel: vi.fn() });
    const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
      applicationSkills: services, applicationSkillProviderProfile: () => selected,
      workflowGatewayRuntime: lease.runtime, runtimeRegistry: registry,
    });
    await expect(agents.invokeApplicationSkill(invocation())).resolves.toMatchObject({ response: "SDK Skill response" });
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      sandboxMode: "read-only", prompt: expect.stringContaining("Read references/input.txt"),
      providerProfileSnapshot: expect.objectContaining({ snapshotId: "snapshot", skillIds: ["workspace/example"] }),
    }));
    expect(lease.open).toHaveBeenCalledWith(expect.objectContaining({
      applicationSkills: { mode: "pinned", pinnedSkillId: "workspace/example", allowedSkillIds: ["workspace/example"],
        activations: [expect.objectContaining({ skillId: "workspace/example" })] },
      workflowAuthority: expect.objectContaining({ approvedCapabilities: ["read"], approvedGates: [] }),
    }));
    expect(lease.close).toHaveBeenCalledOnce();
    expect(fs.existsSync(execute.mock.calls[0]![0].workingDirectory!)).toBe(false);
  });

  it("uses a request-local runtime provider without replacing the registry", async () => {
    const { directory, services } = fixture();
    const globalExecute = vi.fn();
    const selected = profile("claude-agent-sdk");
    const registry = new AgentRuntimeRegistry();
    const shared = { id: "claude-agent-sdk", execute: globalExecute, cancel: vi.fn() };
    registry.register(shared);
    const execute = vi.fn(async (input) => ({ status: "completed" as const, runId: input.runId, finalResponse: "configured auth" }));
    const resolve = vi.fn(async () => ({ id: "claude-agent-sdk", execute, cancel: vi.fn() }));
    const lease = gateway();
    const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
      applicationSkills: services, applicationSkillProviderProfile: () => selected,
      applicationSkillRuntimeProvider: resolve, runtimeRegistry: registry, workflowGatewayRuntime: lease.runtime,
    });
    const input = invocation();
    await expect(agents.invokeApplicationSkill(input)).resolves.toMatchObject({ response: "configured auth" });
    expect(resolve).toHaveBeenCalledWith(selected, input);
    expect(globalExecute).not.toHaveBeenCalled();
    expect(registry.get("claude-agent-sdk")).toBe(shared);
  });

  it("fails E_AUTH rather than falling back when the explicit runtime resolver has no backend", async () => {
    const { directory, services } = fixture();
    const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
      applicationSkills: services, applicationSkillProviderProfile: () => profile(),
      applicationSkillRuntimeProvider: async () => undefined, workflowGatewayRuntime: gateway().runtime,
      toolLoop: { provider: { nextTurn: vi.fn() } },
    });
    await expect(agents.invokeApplicationSkill(invocation())).rejects.toMatchObject({ code: "E_AUTH" });
  });

  it("fails E_AUTH without a backend and rejects an unauthorized or expired Profile", async () => {
    const { directory, services } = fixture();
    const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), { applicationSkills: services });
    await expect(agents.invokeApplicationSkill(invocation())).rejects.toMatchObject({ code: "E_AUTH" });
    const selected = profile();
    selected.skillIds = [];
    const execute = vi.fn();
    const registry = new AgentRuntimeRegistry();
    registry.register({ id: "codex-local", execute, cancel: vi.fn() });
    const restricted = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
      applicationSkills: services, applicationSkillProviderProfile: () => selected,
      workflowGatewayRuntime: gateway().runtime, runtimeRegistry: registry,
    });
    await expect(restricted.invokeApplicationSkill(invocation())).rejects.toMatchObject({ code: "E_PERMISSION" });
    selected.expiresAt = "2020-01-01T00:00:00.000Z";
    await expect(restricted.invokeApplicationSkill(invocation())).rejects.toMatchObject({ code: "E_AUTH" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects script invocation before contacting the provider when Trust Grant is missing", async () => {
    const { directory, services, skill } = fixture();
    fs.mkdirSync(path.join(skill, "scripts"));
    fs.writeFileSync(path.join(skill, "scripts/main.py"), "print('not executed')");
    fs.writeFileSync(path.join(skill, "skill.json"), JSON.stringify({ schemaVersion: 1, tools: [
      { name: "run", description: "Run declared script", entry: "scripts/main.py", inputSchema: { type: "object" }, outputSchema: { type: "object" } },
    ] }));
    const nextTurn = vi.fn();
    const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
      applicationSkills: services, toolLoop: { provider: { nextTurn } },
    });
    await expect(agents.invokeApplicationSkill(invocation({ capabilities: ["python"] }))).rejects.toMatchObject({ code: "E_SKILL_GRANT_REQUIRED" });
    expect(nextTurn).not.toHaveBeenCalled();
  });

  it("propagates persistent none/pinned policy and Profile Skill IDs into task SDK gateways", async () => {
    const { directory, services } = fixture();
    const lease = gateway();
    const execute = vi.fn(async (input) => ({ status: "completed" as const, runId: input.runId,
      finalResponse: JSON.stringify({ agentId: "skill-agent", hypotheses: [], suspects: [], confidence: 0.8, evidenceRefs: ["summary"] }) }));
    const registry = new AgentRuntimeRegistry();
    registry.register({ id: "codex-local", execute, cancel: vi.fn() });
    const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
      applicationSkills: services, skillCatalog: new LocalSkillRootProvider(services.roots, { snapshotsRoot: path.join(directory, "snapshots") }),
      runtimeRegistry: registry, workflowGatewayRuntime: lease.runtime,
    });
    agents.save({ agentManifest: 1, id: "skill-agent", name: "Skill Agent", version: "1.0.0",
      category: ["example"], description: "Example analysis", prompt: "Use Example Skill", match: { anyOf: [{ field: "keyword", in: ["example"] }] },
      tools: { allow: ["skill.catalog", "skill.load", "skill.read"] }, runtime: { provider: "codex-local", mode: "read-only" } });
    const input = { taskId: "analysis", ticket: { key: "MX-1", title: "Example" },
      evidence: { summary: "Example", keywords: ["example"] }, providerProfileSnapshot: profile() };
    agents.setSkillBinding("skill-agent", { mode: "none" });
    await agents.analyze(input, ["skill-agent"]);
    expect(lease.open.mock.calls.at(-1)![0].applicationSkills).toMatchObject({ mode: "none", allowedSkillIds: [] });
    agents.setSkillBinding("skill-agent", { mode: "pinned", pinnedSkillId: "workspace/example" });
    await agents.analyze(input, ["skill-agent"]);
    expect(lease.open.mock.calls.at(-1)![0].applicationSkills).toMatchObject({ mode: "pinned", allowedSkillIds: ["workspace/example"] });
    input.providerProfileSnapshot.skillIds = [];
    await expect(agents.analyze(input, ["skill-agent"])).rejects.toMatchObject({
      details: { reasonCode: "E_SKILL_SCOPE_DENIED" },
    });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(lease.open).toHaveBeenCalledTimes(2);
  });

  it("propagates caller cancellation to the Tool Loop provider", async () => {
    const { directory, services } = fixture();
    const caller = new AbortController();
    const nextTurn = vi.fn(async ({ signal }) => new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
      applicationSkills: services, toolLoop: { provider: { nextTurn } },
    });
    const running = agents.invokeApplicationSkill(invocation({ signal: caller.signal }));
    const assertion = expect(running).rejects.toHaveProperty("name", "AbortError");
    await vi.waitFor(() => expect(nextTurn).toHaveBeenCalledOnce());
    caller.abort();
    await assertion;
  });

  it("propagates task cancellation to the SDK and closes the exact lease", async () => {
    const { directory, services } = fixture();
    let finish!: () => void;
    const execute = vi.fn((input: AgentRuntimeInput) => new Promise<Awaited<ReturnType<AgentRuntimeProvider["execute"]>>>((resolve) => {
      finish = () => resolve({ status: "cancelled", runId: input.runId, finalResponse: "" });
    }));
    const cancel = vi.fn(async () => finish());
    const registry = new AgentRuntimeRegistry();
    registry.register({ id: "codex-local", execute, cancel });
    const lease = gateway();
    const agents = new AgentService(path.join(directory, "agents"), path.join(directory, "state.json"), {
      applicationSkills: services, applicationSkillProviderProfile: () => profile(),
      workflowGatewayRuntime: lease.runtime, runtimeRegistry: registry,
    });
    const running = agents.invokeApplicationSkill(invocation());
    const assertion = expect(running).rejects.toHaveProperty("name", "AbortError");
    await vi.waitFor(() => expect(execute).toHaveBeenCalledOnce());
    agents.cancelTask("unrelated");
    expect(cancel).not.toHaveBeenCalled();
    agents.cancelTask("skill-task");
    await assertion;
    expect(cancel).toHaveBeenCalledWith("skill-run");
    expect(cancel).toHaveBeenCalledOnce();
    expect(lease.close).toHaveBeenCalledOnce();
  });
});
