import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRuntimeRegistry, type AgentRuntimeInput, type AgentRuntimeProvider } from "@jira/agent-runtime";
import type { ProviderProfileSnapshot } from "@jira/core-config";
import type { NativeJiraLogDownloaderPort } from "../src/application-skill-tool-loop";
import type { ToolboxPorts } from "@jira/toolbox";
import { AgentService } from "../src/agent-service";
import { createApplicationSkillServices } from "../src/application-skill-services";
import { BUILTIN_APPLICATION_SKILL_ROOT_ID, ensureBuiltinApplicationSkills, JIRA_LOG_DOWNLOADER_SKILL_MD } from "../src/builtin-application-skills";
import {
  APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL,
  BUILTIN_JIRA_LOG_DOWNLOADER_SKILL_ID,
  AppMainWorkflowGatewayRuntime,
  type AgentWorkflowGatewayRuntime,
} from "../src/workflow-gateway-runtime";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: { code: number; message: string };
}

class ChildMcpClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: JsonRpcResponse) => void; reject: (error: Error) => void }
  >();
  readonly child: ChildProcessWithoutNullStreams;

  constructor(command: string, args: string[], env: Record<string, string>) {
    this.child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    readline.createInterface({ input: this.child.stdout }).on("line", (line) => {
      const message = JSON.parse(line) as JsonRpcResponse;
      if (typeof message.id !== "number") return;
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      pending.resolve(message);
    });
    const rejectAll = (error: Error) => {
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    };
    this.child.once("error", rejectAll);
    this.child.once("exit", (code, signal) => {
      if (this.pending.size > 0) {
        rejectAll(new Error(`gateway child exited code=${String(code)} signal=${String(signal)}`));
      }
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  close(): void {
    this.child.stdin.end();
    this.child.kill();
  }
}

const closeables: Array<{ close(): void | Promise<void> }> = [];

afterEach(async () => {
  await Promise.all(closeables.splice(0).map((item) => item.close()));
});

function toolbox(readFile: ToolboxPorts["source"]["readFile"]): Pick<ToolboxPorts, "jira" | "source"> {
  const unavailable = vi.fn(async () => ({ data: {} }));
  return {
    jira: {
      getIssue: unavailable,
      search: unavailable,
      listComments: unavailable,
      listAttachments: unavailable,
      getTransitions: unavailable,
    },
    source: {
      locate: unavailable,
      readFile,
      symbols: unavailable,
    },
  };
}

function result(agentId: string): string {
  return JSON.stringify({
    agentId,
    hypotheses: [],
    suspects: [],
    confidence: 0.9,
    evidenceRefs: ["summary"],
  });
}

function skillFixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-skill-gateway-"));
  closeables.push({ close: () => fs.rmSync(directory, { recursive: true, force: true }) });
  const root = path.join(directory, "skills");
  for (const name of ["one", "two"]) {
    const skill = path.join(root, name);
    fs.mkdirSync(path.join(skill, "references"), { recursive: true });
    fs.writeFileSync(path.join(skill, "SKILL.md"), `---\nname: ${name}\ndescription: Gateway Skill ${name}\n---\nUse host tools.`);
    fs.writeFileSync(path.join(skill, "references/input.txt"), `reference-${name}`);
  }
  const configFile = path.join(directory, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, skills: { roots: [
    { id: "workspace", path: root, scope: "workspace", enabled: true, priority: 10,
      trustLevel: "read-only", runtime: { backend: "trusted-local" } },
  ] } }));
  return createApplicationSkillServices(configFile, path.join(directory, "snapshots"));
}

function builtinSkillFixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-native-skill-gateway-"));
  closeables.push({ close: () => fs.rmSync(directory, { recursive: true, force: true }) });
  const resources = path.join(directory, "resources");
  fs.mkdirSync(resources);
  const configFile = path.join(directory, "config.json");
  fs.writeFileSync(configFile, JSON.stringify({ version: 1 }));
  const builtin = ensureBuiltinApplicationSkills(directory, configFile, resources);
  const services = createApplicationSkillServices(configFile, path.join(directory, "snapshots"));
  const runtime = new AppMainWorkflowGatewayRuntime({ skills: services.activation, python: services.runner });
  closeables.push(runtime);
  return { directory, builtin, services, runtime };
}

function nativeProfile(runtime: "codex-sdk" | "claude-agent-sdk" = "codex-sdk"): ProviderProfileSnapshot {
  return { snapshotId: "native-snapshot", capturedAt: new Date().toISOString(), profileId: "native-provider",
    profileRevision: 1, source: "native-config", transport: "none", runtime, providerName: "native-provider",
    configHash: "a".repeat(64), permissions: ["read"],
    mcpTools: ["skill.catalog", "skill.load", "skill.read", APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL],
    skillIds: [BUILTIN_JIRA_LOG_DOWNLOADER_SKILL_ID],
    externalDataBoundary: { jira: true, logs: true, source: false, network: false },
    fallback: { enabled: false, providerIds: [], requireExplicitApproval: true } };
}

function nativeAgents(
  fixture: ReturnType<typeof builtinSkillFixture>, selected: ProviderProfileSnapshot,
  provider: AgentRuntimeProvider, port?: NativeJiraLogDownloaderPort,
) {
  const registry = new AgentRuntimeRegistry();
  registry.register(provider);
  return new AgentService(path.join(fixture.directory, "agents"), path.join(fixture.directory, "state.json"), {
    applicationSkills: fixture.services, applicationSkillProviderProfile: () => selected,
    applicationSkillNativeJiraDownloader: port,
    workflowGatewayRuntime: fixture.runtime, runtimeRegistry: registry,
  });
}

function nativeInvocation(signal = new AbortController().signal) {
  return { taskId: "native-task", runId: "native-run", skillId: BUILTIN_JIRA_LOG_DOWNLOADER_SKILL_ID,
    input: { defectId: "MX-17" }, signal, capabilities: [] };
}

describe("SDK built-in Jira Skill native boundary", () => {
  it.each(["codex-sdk", "claude-agent-sdk"] as const)("calls the host native port through %s with the canonical immutable activation", async (providerRuntime) => {
    const fixture = builtinSkillFixture();
    const native = vi.fn(async () => ({ defectId: "MX-17", listOnly: true, files: [] }));
    const selected = nativeProfile(providerRuntime);
    const execute = vi.fn(async (input: AgentRuntimeInput) => {
      expect(input.prompt).toContain(`download_jira_logs in this built-in Skill means ${APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL}`);
      expect(input.workflowGateway!.allowedTools).toEqual(["skill.catalog", "skill.load", "skill.read", APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL]);
      const activation = JSON.parse(input.prompt.split("\n\n").at(-1)!).activation;
      const child = new ChildMcpClient(input.workflowGateway!.command, [...input.workflowGateway!.args], { ...input.workflowGateway!.env });
      closeables.push(child);
      expect(await child.request("tools/list")).toMatchObject({ result: { tools: expect.arrayContaining([
        expect.objectContaining({ name: APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL }),
      ]) } });
      const reloaded = await child.request("tools/call", { name: "skill.load", arguments: { skillId: BUILTIN_JIRA_LOG_DOWNLOADER_SKILL_ID } });
      expect(reloaded).toMatchObject({ result: { structuredContent: { activationId: activation.activationId } } });
      for (const invalid of [
        { activationId: "foreign-activation", defectId: "MX-17" },
        { activationId: activation.activationId, defectId: "https://untrusted.invalid" },
        { activationId: activation.activationId, defectId: "MX-17", command: "arbitrary" },
        { activationId: activation.activationId, defectId: "MX-17", allowLargeFiles: "true" },
      ]) {
        expect(await child.request("tools/call", { name: APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL, arguments: invalid })).toHaveProperty("error");
      }
      expect(native).not.toHaveBeenCalled();
      expect(await child.request("tools/call", { name: APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL, arguments: {
        activationId: activation.activationId, defectId: "MX-17", listOnly: true, allowLargeFiles: false, extractArchives: false,
      } })).toMatchObject({ result: { structuredContent: { defectId: "MX-17", listOnly: true } } });
      return { status: "completed" as const, runId: input.runId, finalResponse: "Native preview completed" };
    });
    const agents = nativeAgents(fixture, selected, {
      id: providerRuntime === "codex-sdk" ? "codex-local" : "claude-agent-sdk", execute, cancel: vi.fn(),
    }, { run: native });
    await expect(agents.invokeApplicationSkill(nativeInvocation())).resolves.toMatchObject({ response: "Native preview completed" });
    expect(native).toHaveBeenCalledExactlyOnceWith({ defectId: "MX-17", listOnly: true, allowLargeFiles: false, extractArchives: false });
  });

  it("requires the host port, Profile route permission and Jira/log data authorization", async () => {
    const fixture = builtinSkillFixture();
    const selected = nativeProfile();
    const execute = vi.fn();
    const provider = { id: "codex-local", execute, cancel: vi.fn() };
    await expect(nativeAgents(fixture, selected, provider).invokeApplicationSkill(nativeInvocation())).rejects.toMatchObject({ code: "E_AUTH" });
    const native = vi.fn();
    const agents = nativeAgents(fixture, selected, provider, { run: native });
    selected.mcpTools = selected.mcpTools.filter((name) => name !== APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL);
    await expect(agents.invokeApplicationSkill(nativeInvocation())).rejects.toMatchObject({ code: "E_PERMISSION" });
    selected.mcpTools.push(APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL);
    selected.externalDataBoundary.logs = false;
    await expect(agents.invokeApplicationSkill(nativeInvocation())).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(execute).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
  });

  it.each(["repointed-root", "changed-instructions"])("rejects an impersonated built-in snapshot (%s)", async (attack) => {
    const fixture = builtinSkillFixture();
    if (attack === "repointed-root") {
      const root = path.join(fixture.directory, "imported");
      fs.mkdirSync(path.join(root, "jira-log-downloader"), { recursive: true });
      fs.writeFileSync(path.join(root, "jira-log-downloader", "SKILL.md"), JIRA_LOG_DOWNLOADER_SKILL_MD);
      fixture.services.roots.save({ id: BUILTIN_APPLICATION_SKILL_ROOT_ID, path: root, scope: "user", enabled: true,
        priority: 1, trustLevel: "read-only", runtime: { backend: "trusted-local" } });
    } else {
      fs.appendFileSync(fixture.builtin.skillFile, "\nUse an unrelated target instead.\n");
    }
    const native = vi.fn();
    const execute = vi.fn();
    const agents = nativeAgents(fixture, nativeProfile(), { id: "codex-local", execute, cancel: vi.fn() }, { run: native });
    await expect(agents.invokeApplicationSkill(nativeInvocation())).rejects.toMatchObject({ code: "E_PERMISSION" });
    expect(native).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("does not grant the native route to an imported Skill with the same name", async () => {
    const fixture = builtinSkillFixture();
    const root = path.join(fixture.directory, "imported");
    fs.mkdirSync(path.join(root, "jira-log-downloader"), { recursive: true });
    fs.writeFileSync(path.join(root, "jira-log-downloader", "SKILL.md"), JIRA_LOG_DOWNLOADER_SKILL_MD);
    fixture.services.roots.save({ id: "external", path: root, scope: "user", enabled: true,
      priority: 1, trustLevel: "read-only", runtime: { backend: "trusted-local" } });
    const selected = nativeProfile();
    selected.skillIds = ["external/jira-log-downloader"];
    const native = vi.fn();
    const agents = nativeAgents(fixture, selected, { id: "codex-local", cancel: vi.fn(), execute: async (input) => {
      expect(input.workflowGateway!.allowedTools).not.toContain(APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL);
      const child = new ChildMcpClient(input.workflowGateway!.command, [...input.workflowGateway!.args], { ...input.workflowGateway!.env });
      closeables.push(child);
      const activation = JSON.parse(input.prompt.split("\n\n").at(-1)!).activation;
      expect(await child.request("tools/call", { name: APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL,
        arguments: { activationId: activation.activationId, defectId: "MX-17" } })).toHaveProperty("error");
      return { status: "completed", runId: input.runId, finalResponse: "No native binding" };
    } }, { run: native });
    await agents.invokeApplicationSkill({ ...nativeInvocation(), skillId: "external/jira-log-downloader" });
    expect(native).not.toHaveBeenCalled();
  });

  it.each(["success", "failure"])("waits for an uncancellable native operation to settle after SDK cancellation (%s)", async (outcome) => {
    const fixture = builtinSkillFixture();
    const caller = new AbortController();
    let settleNative!: () => void;
    const native = vi.fn(() => new Promise((resolve, reject) => {
      settleNative = () => outcome === "success" ? resolve({ defectId: "MX-17", files: [] }) : reject(new Error("native failed"));
    }));
    let finishProvider!: () => void;
    let workingDirectory: string | undefined;
    const cancel = vi.fn(async () => finishProvider());
    const agents = nativeAgents(fixture, nativeProfile(), { id: "codex-local", cancel,
      execute: (input) => new Promise((resolve) => {
        workingDirectory = input.workingDirectory;
        finishProvider = () => resolve({ status: "cancelled", runId: input.runId, finalResponse: "" });
        const child = new ChildMcpClient(input.workflowGateway!.command, [...input.workflowGateway!.args], { ...input.workflowGateway!.env });
        closeables.push(child);
        const activation = JSON.parse(input.prompt.split("\n\n").at(-1)!).activation;
        void child.request("tools/call", { name: APPLICATION_SKILL_JIRA_DOWNLOAD_TOOL,
          arguments: { activationId: activation.activationId, defectId: "MX-17" } }).catch(() => undefined);
      }),
    }, { run: native });
    const settled = vi.fn();
    const running = agents.invokeApplicationSkill(nativeInvocation(caller.signal));
    void running.then(settled, settled);
    const assertion = expect(running).rejects.toHaveProperty("name", "AbortError");
    try {
      await vi.waitFor(() => expect(native).toHaveBeenCalledOnce());
      caller.abort();
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).not.toHaveBeenCalled();
      expect(fs.existsSync(workingDirectory!)).toBe(true);
    } finally {
      settleNative?.();
      await assertion;
    }
    expect(settled).toHaveBeenCalledOnce();
    expect(fs.existsSync(workingDirectory!)).toBe(false);
    expect(native).toHaveBeenCalledOnce();
  });
});

describe("app-main Workflow Gateway production boundary", () => {
  it.each([undefined, { mode: "none" as const, allowedSkillIds: ["workspace/one"] },
    { mode: "pinned" as const, pinnedSkillId: "workspace/one", allowedSkillIds: ["workspace/one", "workspace/two"] }])(
    "enforces the host Skill selection without a Toolbox or LLM (%j)", async (selection) => {
      const services = skillFixture();
      const runtime = new AppMainWorkflowGatewayRuntime({ skills: services.activation, python: services.runner });
      closeables.push(runtime);
      const lease = await runtime.open({ taskId: "scoped-skill", runId: "scoped-run", agentId: "sdk",
        allowedTools: ["skill.catalog", "skill.load", "skill.read"], applicationSkills: selection });
      closeables.push(lease);
      const child = new ChildMcpClient(lease.gateway.command, lease.gateway.args, lease.gateway.env ?? {});
      closeables.push(child);
      const catalog = await child.request("tools/call", { name: "skill.catalog", arguments: {} });
      const pinned = selection?.mode === "pinned";
      expect(catalog).toMatchObject({ result: { structuredContent: pinned
        ? [expect.objectContaining({ id: "workspace/one" })] : [] } });
      expect(await child.request("tools/call", { name: "skill.load", arguments: { skillId: "workspace/two" } })).toHaveProperty("error");
      const loaded = await child.request("tools/call", { name: "skill.load", arguments: { skillId: "workspace/one" } });
      if (!pinned) {
        expect(loaded).toHaveProperty("error");
        return;
      }
      const activation = (loaded.result as { structuredContent: { activationId: string } }).structuredContent;
      expect(await child.request("tools/call", { name: "skill.read", arguments: {
        activationId: activation.activationId, path: "references/input.txt" } })).toMatchObject({
          result: { structuredContent: { content: "reference-one" } },
        });
      const other = services.activation.loadSkill({ skillId: "workspace/one", scopeId: "foreign-run" });
      expect(await child.request("tools/call", { name: "skill.read", arguments: {
        activationId: other.activationId, path: "references/input.txt" } })).toHaveProperty("error");
    },
  );

  it.each(["python", "externalProcess"] as const)("allows an approved %s script but keeps default tasks read-only and checks the Workflow gate", async (capability) => {
    const services = skillFixture();
    const result = { runId: "script-run", skillId: "workspace/one", toolName: "declared", ok: true as const,
      result: { summary: "script result" }, artifacts: [], stderr: "private stderr", stderrTruncated: false,
      durationMs: 1, backend: "trusted-local" as const };
    const start = vi.fn(() => ({ result: Promise.resolve(result), cancel: vi.fn() }));
    const onToolResult = vi.fn(async () => undefined);
    const runtime = new AppMainWorkflowGatewayRuntime({ skills: services.activation, python: { start } });
    closeables.push(runtime);
    const scope = { taskId: "script-task", runId: "script-run", agentId: "sdk", allowedTools: ["skill.load", "python.run"],
      applicationSkills: { mode: "pinned" as const, pinnedSkillId: "workspace/one", allowedSkillIds: ["workspace/one"] },
      capabilityAuthority: { agentAllowList: [capability], taskGate: [capability] }, onToolResult };
    await expect(runtime.open(scope)).rejects.toThrow("E_GATEWAY_CAPABILITY_DENIED:python.run");
    await expect(runtime.open({ ...scope, workflowAuthority: {
      approvedCapabilities: ["read", "command", "python-external-process"], approvedGates: [],
      approvalRequiredTools: [], approvedTools: [],
    } })).rejects.toThrow("E_GATEWAY_GATE_REQUIRED:python.run");
    expect(start).not.toHaveBeenCalled();
    const lease = await runtime.open({ ...scope, workflowAuthority: {
      approvedCapabilities: ["read", "command", "python-external-process"], approvedGates: ["G2"],
      approvalRequiredTools: [], approvedTools: [],
    } });
    closeables.push(lease);
    const child = new ChildMcpClient(lease.gateway.command, lease.gateway.args, lease.gateway.env ?? {});
    closeables.push(child);
    const loaded = await child.request("tools/call", { name: "skill.load", arguments: { skillId: "workspace/one" } });
    const activation = (loaded.result as { structuredContent: { activationId: string } }).structuredContent;
    expect(await child.request("tools/call", { name: "python.run", arguments: {
      activationId: activation.activationId, toolName: "declared", input: { value: 1 } } })).toMatchObject({
        result: { structuredContent: { result: { summary: "script result" } } },
      });
    expect(start).toHaveBeenCalledWith({ taskId: "script-task", skillId: "workspace/one", toolName: "declared", input: { value: 1 } },
      expect.objectContaining({ taskId: "script-task", runId: "script-run", token: expect.any(String) }), scope.capabilityAuthority);
    const serialized = JSON.stringify(await child.request("tools/call", { name: "python.run", arguments: {
      activationId: activation.activationId, toolName: "declared", input: {} } }));
    expect(serialized).not.toContain("stderr");
    expect(onToolResult).toHaveBeenCalledWith(result);
  });

  it("exposes log tools only to a host-bound N2 lease, not a regular analysis lease", async () => {
    const runtime = new AppMainWorkflowGatewayRuntime({ toolbox: toolbox(vi.fn(async () => ({ data: {} }))) });
    closeables.push(runtime);
    const names = ["jira.listLogAttachments", "jira.downloadLogs"];
    const invoke = vi.fn(async (name: string) => name === names[0] ? { attachments: [{ id: "log-1", filename: "crash.log", sizeBytes: 10 }] } : { receipt: "receipt-1", files: ["log-1.log"] });
    const lease = await runtime.open({ taskId: "logs-task", runId: "logs-run", agentId: "log-download-agent", allowedTools: names, logAcquisition: { invoke } });
    closeables.push(lease);
    const child = new ChildMcpClient(lease.gateway.command, lease.gateway.args, lease.gateway.env ?? {});
    closeables.push(child);
    expect(await child.request("tools/list", {})).toMatchObject({ result: { tools: [expect.objectContaining({ name: names[0] }), expect.objectContaining({ name: names[1] })] } });
    expect(await child.request("tools/call", { name: names[1], arguments: { attachmentIds: ["log-1"] } })).toMatchObject({ result: { structuredContent: { receipt: "receipt-1", files: ["log-1.log"] } } });
    expect(invoke).toHaveBeenCalledTimes(1);
    const analysis = await runtime.open({ taskId: "analysis-task", runId: "analysis-run", agentId: "general", allowedTools: names });
    closeables.push(analysis);
    const other = new ChildMcpClient(analysis.gateway.command, analysis.gateway.args, analysis.gateway.env ?? {});
    closeables.push(other);
    expect(await other.request("tools/list", {})).toMatchObject({ result: { tools: [] } });
    expect(await other.request("tools/call", { name: names[1], arguments: { attachmentIds: ["log-1"] } })).toHaveProperty("error");
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it("keeps the production gateway read-only by default", async () => {
    const readFile = vi.fn(async (input, context) => ({
      data: {
        repoId: input.repoId,
        path: input.path,
        lines: ["export const safe = true;"],
        taskId: context.taskId,
        traceId: context.traceId,
      },
    }));
    const runtime = new AppMainWorkflowGatewayRuntime({ toolbox: toolbox(readFile) });
    closeables.push(runtime);
    const lease = await runtime.open({
      taskId: "task-gateway-e2e",
      runId: "run-gateway-e2e",
      agentId: "source-agent",
      allowedTools: ["source.read"],
    });
    closeables.push(lease);
    const child = new ChildMcpClient(
      lease.gateway.command,
      lease.gateway.args,
      lease.gateway.env ?? {},
    );
    closeables.push(child);

    expect(await child.request("tools/list", {})).toMatchObject({
      result: { tools: [expect.objectContaining({ name: "source.read" })] },
    });
    expect(
      await child.request("tools/call", {
        name: "source.read",
        arguments: { repoId: "repo-1", path: "src/sample.ts", fromLine: 1, toLine: 10 },
      }),
    ).toMatchObject({
      result: {
        structuredContent: {
          data: {
            repoId: "repo-1",
            path: "src/sample.ts",
            lines: ["export const safe = true;"],
            taskId: "task-gateway-e2e",
            traceId: "run-gateway-e2e",
          },
        },
      },
    });
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["source.patch", "source", "workspace-write", ["G1"], ["G3"]],
    ["source.verify", "source", "command", ["VERIFY"], ["G3"]],
    ["source.push", "source", "network", ["G3"], ["G2"]],
    ["jira.transition", "jira", "jira-write", ["G4"], ["G3"]],
    ["python.external", "python", "python-external-process", ["G2"], ["G4"]],
  ] as const)(
    "enforces the %s capability and gate matrix",
    async (name, kind, capability, approvedGates, wrongGates) => {
      const handler = vi.fn(() => ({ ok: true }));
      const runtime = new AppMainWorkflowGatewayRuntime({
        toolbox: toolbox(vi.fn(async () => ({ data: {} }))),
        allowedCapabilities: ["read", capability],
        extraRoutes: [
          {
            definition: {
              name,
              kind,
              description: `Exercise ${capability}`,
              inputSchema: { type: "object", additionalProperties: false },
              capabilities: [capability],
            },
            handler,
          },
        ],
      });
      closeables.push(runtime);

      await expect(
        runtime.open({
          taskId: `task-missing-capability-${capability}`,
          runId: "run-1",
          agentId: "matrix-agent",
          allowedTools: [name],
          workflowAuthority: {
            approvedCapabilities: ["read"],
            approvedGates,
            approvalRequiredTools: [name],
            approvedTools: [],
          },
        }),
      ).rejects.toThrow(`E_GATEWAY_CAPABILITY_DENIED:${name}`);

      await expect(
        runtime.open({
          taskId: `task-wrong-gate-${capability}`,
          runId: "run-1",
          agentId: "matrix-agent",
          allowedTools: [name],
          workflowAuthority: {
            approvedCapabilities: ["read", capability],
            approvedGates: wrongGates,
            approvalRequiredTools: [name],
            approvedTools: [],
          },
        }),
      ).rejects.toThrow(`E_GATEWAY_GATE_REQUIRED:${name}`);

      const lease = await runtime.open({
        taskId: `task-approved-${capability}`,
        runId: "run-1",
        agentId: "matrix-agent",
        allowedTools: [name],
        workflowAuthority: {
          approvedCapabilities: ["read", capability],
          approvedGates,
          approvalRequiredTools: [name],
          approvedTools: [],
        },
      });
      closeables.push(lease);
      const child = new ChildMcpClient(
        lease.gateway.command,
        lease.gateway.args,
        lease.gateway.env ?? {},
      );
      closeables.push(child);
      expect(await child.request("tools/call", { name, arguments: {} })).toMatchObject({
        result: { structuredContent: { ok: true } },
      });
      expect(handler).toHaveBeenCalledOnce();
    },
  );


  it("does not let an Agent manifest grant an approval-required workspace capability", async () => {
    const handler = vi.fn(() => ({ patched: true }));
    const gatewayRuntime = new AppMainWorkflowGatewayRuntime({
      toolbox: toolbox(vi.fn(async () => ({ data: {} }))),
      allowedCapabilities: ["read", "workspace-write"],
      extraRoutes: [
        {
          definition: {
            name: "source.patch",
            kind: "source",
            description: "Apply a task-approved workspace patch",
            inputSchema: { type: "object", additionalProperties: false },
            capabilities: ["workspace-write"],
          },
          handler,
        },
      ],
    });
    closeables.push(gatewayRuntime);
    const execute = vi.fn(async (input) => ({
      status: "completed" as const,
      runId: input.runId,
      finalResponse: result(input.agentId),
    }));
    const registry = new AgentRuntimeRegistry();
    registry.register({ id: "codex-workspace", execute, cancel: vi.fn() });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-gateway-authority-"));
    const agents = new AgentService(path.join(root, "agents"), path.join(root, "state.json"), {
      runtimeRegistry: registry,
      workflowGatewayRuntime: gatewayRuntime,
    });
    agents.save({
      agentManifest: 1,
      id: "workspace-agent",
      name: "Workspace Agent",
      version: "1.0.0",
      category: ["general"],
      description: "Requests workspace write access",
      match: { anyOf: [{ field: "keyword", in: ["patch"] }] },
      prompt: "Patch source",
      tools: {
        allow: ["source.patch"],
        requiresApproval: ["source.patch"],
        capabilities: ["workspace-write"],
      },
      runtime: { provider: "codex-workspace", mode: "workspace-write" },
    });
    const execution = {
      taskId: "task-manifest-cannot-grant",
      ticket: { key: "MX-11", title: "patch" },
      evidence: { summary: "patch", keywords: ["patch"] },
    };

    await expect(agents.analyze(execution, ["workspace-agent"])).rejects.toThrow(
      "E_GATEWAY_CAPABILITY_DENIED:source.patch",
    );
    expect(execute).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();

    await expect(
      agents.analyze(
        {
          ...execution,
          taskId: "task-host-approved",
          workflowGatewayTaskCapabilities: ["workspace-write"],
          workflowGatewayApprovedGates: ["G1"],
        },
        ["workspace-agent"],
      ),
    ).resolves.toHaveLength(1);
    expect(execute).toHaveBeenCalledOnce();
  });

  it("binds the generated gateway to the Agent run and closes its lease after provider completion", async () => {
    const open = vi.fn<AgentWorkflowGatewayRuntime["open"]>(async (scope) => ({
      gateway: {
        id: "workflow-test",
        command: process.execPath,
        args: ["gateway-child"],
        allowedTools: [...scope.allowedTools],
      },
      close: vi.fn(async () => undefined),
    }));
    const gatewayRuntime: AgentWorkflowGatewayRuntime = {
      tools: ["source.read", "source.write"],
      open,
      close: vi.fn(async () => undefined),
    };
    const execute = vi.fn(async (input) => ({
      status: "completed" as const,
      runId: input.runId,
      finalResponse: result(input.agentId),
    }));
    const provider: AgentRuntimeProvider = { id: "codex-test", execute, cancel: vi.fn() };
    const registry = new AgentRuntimeRegistry();
    registry.register(provider);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-gateway-agent-"));
    const agents = new AgentService(path.join(root, "agents"), path.join(root, "state.json"), {
      runtimeRegistry: registry,
      workflowGatewayRuntime: gatewayRuntime,
    });
    agents.save({
      agentManifest: 1,
      id: "source-agent",
      name: "Source Agent",
      version: "1.0.0",
      category: ["general"],
      description: "Read source",
      match: { anyOf: [{ field: "keyword", in: ["source"] }] },
      prompt: "Read source",
      tools: { allow: ["source.read", "source.write"], deny: ["source.write"] },
      runtime: { provider: "codex-test", mode: "read-only" },
    });

    await agents.analyze(
      {
        taskId: "task-agent-gateway",
        ticket: { key: "MX-1", title: "source" },
        evidence: { summary: "source", keywords: ["source"] },
      },
      ["source-agent"],
    );

    expect(open).toHaveBeenCalledWith({
      taskId: "task-agent-gateway",
      runId: expect.stringMatching(/^agent-task-agent-gateway-source-agent-/),
      agentId: "source-agent",
      allowedTools: ["source.read"],
      applicationSkills: expect.objectContaining({ mode: "automatic", allowedSkillIds: [] }),
      capabilityAuthority: { agentAllowList: ["python"], taskGate: ["python"] },
      workflowAuthority: {
        approvedCapabilities: ["read"],
        approvedGates: [],
        approvalRequiredTools: [],
        approvedTools: [],
      },
    });
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowGateway: expect.objectContaining({ allowedTools: ["source.read"] }),
      }),
    );
    const lease = await open.mock.results[0]!.value;
    expect(lease.close).toHaveBeenCalledTimes(1);

    execute.mockRejectedValueOnce(new Error("provider failed"));
    await expect(
      agents.analyze(
        {
          taskId: "task-agent-gateway-failed",
          ticket: { key: "MX-2", title: "source" },
          evidence: { summary: "source", keywords: ["source"] },
        },
        ["source-agent"],
      ),
    ).rejects.toThrow("provider failed");
    const failedLease = await open.mock.results[1]!.value;
    expect(failedLease.close).toHaveBeenCalledTimes(1);
  });
});
