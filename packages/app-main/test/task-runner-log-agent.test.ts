import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import type { JiraAttachment, JiraRestClient, JiraTicket } from "@jira/jira-client";
import { GateManager } from "@jira/task-core";
import { LlmClient } from "@jira/llm-client";
import type { AgentTurn, ToolLoopProvider } from "@jira/agent-runtime";
import { AgentService, type AgentExecutionService } from "../src/agent-service";
import { createTaskHandlers } from "../src/handlers";
import { TaskRegistry } from "../src/task-runner";
import { createLogDownloadHandlers, readConfiguredDownloadRoot } from "../src/log-download-handlers";

const disposers: Array<() => void> = [];
afterEach(() => { for (const dispose of disposers.splice(0).reverse()) dispose(); });

async function until(test: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!test()) {
    if (Date.now() >= deadline) throw new Error("Log Agent checkpoint timed out");
    await new Promise((done) => setTimeout(done, 10));
  }
}

function scriptedProvider(select = "second", beforeDownload?: () => void) {
  let turn = 0;
  return { nextTurn: vi.fn(async (): Promise<AgentTurn> => {
    turn++;
    if (turn === 1) return { assistantText: "List logs", toolCalls: [{ callId: "list", name: "jira.listLogAttachments", input: {} }], finishReason: "tool_calls" };
    if (turn === 2) {
      beforeDownload?.();
      return { assistantText: "Select relevant log", toolCalls: [{ callId: "download", name: "jira.downloadLogs", input: { attachmentIds: [select] } }], finishReason: "tool_calls" };
    }
    return { assistantText: "Complete", toolCalls: [], finishReason: "stop" };
  }) } satisfies ToolLoopProvider;
}

function fixture(provider?: ToolLoopProvider, llm?: LlmClient) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-log-agent-"));
  const configFile = path.join(root, "config.json");
  const defaultDownloadRoot = path.join(root, "manual");
  const logDownloads = createLogDownloadHandlers({ configFile, defaultRoot: defaultDownloadRoot });
  const db = openDatabase(path.join(root, "storage.db"));
  disposers.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const tasks = new TaskDao(db);
  const tickets = new TicketDao(db);
  const audit = new AuditWriter(db);
  const gate = new GateManager();
  const inventory: JiraAttachment[] = [
    { id: "first", filename: "unrelated.log", size: 50, mimeType: "text/plain", created: "2026-10-28" },
    { id: "second", filename: "crash.log", size: 50, mimeType: "text/plain", created: "2026-10-28" },
  ];
  const ticket: JiraTicket = {
    key: "LOG-1", title: "Investigate crash", status: "Open", type: "Bug", priority: null,
    assignee: null, reporter: null, project: "LOG", components: [], labels: [], fixVersions: [], affectsVersions: [],
    descriptionMd: "Use the crash log", environment: null, url: "", createdAt: "2026-10-28", updatedAt: "2026-10-28",
  };
  const download = vi.fn(async (id: string) => Buffer.from(`FATAL EXCEPTION: ${id}\njava.lang.IllegalStateException\n`));
  const jira = { getIssue: vi.fn(async () => ticket), listAttachments: vi.fn(async () => inventory), downloadAttachment: download } as unknown as JiraRestClient;
  const service = new AgentService(path.join(root, "agents"), path.join(root, "agents.json"), { logAcquisitionProvider: provider, ...(llm ? { llm } : {}) });
  const route = vi.fn(async () => ({ primary: ["test-agent"], confidence: 0.9, reason: "test", source: "l1" as const, evidenceRefs: ["summary"] }));
  const agentExecution: AgentExecutionService = {
    acquireLogs: service.acquireLogs.bind(service), route,
    analyze: async () => [],
  };
  const deps = {
    tasks, tickets, audit, gate, jira, agentExecution,
    downloadRoot: defaultDownloadRoot,
    downloadRootResolver: () => readConfiguredDownloadRoot(configFile, defaultDownloadRoot),
    attachmentArtifactRoot: path.join(root, "artifacts"),
    repositoryLockRoot: path.join(root, "locks"), onEvent: () => {},
    upsertTicket: (value: JiraTicket) => tickets.upsert({
      ...value, components: "[]", labels: "[]", fix_versions: "[]", affects_versions: "[]",
      description_md: value.descriptionMd, created_at: value.createdAt, updated_at: value.updatedAt,
    }),
  };
  const registry = new TaskRegistry(deps);
  const handlers = createTaskHandlers({ registry, tasks, audit, tickets });
  return { root, tasks, audit, registry, handlers, inventory, download, route, agentExecution, jira, deps, logDownloads };
}

async function begin(f: ReturnType<typeof fixture>) {
  const runner = await f.registry.create("LOG-1");
  await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
  return runner;
}

describe("TaskRunner log-download Agent", () => {
  it("executes native Claude CLI tool intents through the complete task download and configured storage path", async () => {
    const script = [
      "let input='';process.stdin.on('data',chunk=>input+=chunk);",
      "process.stdin.on('end',()=>{const request=JSON.parse(input);",
      "const toolCalls=request.turn===1?[{callId:'list-native',name:'jira.listLogAttachments',input:{}}]:request.turn===2?[{callId:'download-native',name:'jira.downloadLogs',input:{attachmentIds:['second']}}]:[];",
      "process.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'',structured_output:{protocol:'mx.tool-loop.v1',assistantText:'Host owns execution',toolCalls,finishReason:toolCalls.length?'tool_calls':'stop'},usage:{input_tokens:10,output_tokens:5}}));});",
    ].join("\n");
    const llm = new LlmClient({
      allowExternalApi: true,
      allowedCliCommands: [process.execPath],
      defaultProviderId: "native-claude-fixture",
      providers: [{ id: "native-claude-fixture", kind: "cli", command: process.execPath, args: ["-e", script, "--"], cliOutputFormat: "claude-json" }],
    });
    const f = fixture(undefined, llm);
    const configuredRoot = path.join(f.root, "configured-native-cli-logs");
    fs.mkdirSync(configuredRoot);
    f.logDownloads.saveConfig({ root: configuredRoot });
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    expect(f.download).toHaveBeenCalledTimes(1);
    expect(runner.output.logAgent).toMatchObject({ status: "completed", attachmentCount: 1 });
    expect(path.relative(fs.realpathSync(configuredRoot), runner.logLocation!.directory).split(path.sep)[0]).toBe("LOG-1");
    expect(fs.existsSync(path.join(runner.logLocation!.directory, "second.log"))).toBe(true);
    expect(runner.output.logDownloadReceipt).toMatchObject({ files: ["second.log"] });
    runner.abort("fixture finished");
  });

  it("waits for authorization, then lets the model select and download a strict subset", async () => {
    const provider = scriptedProvider();
    const f = fixture(provider);
    const runner = await begin(f);
    expect(provider.nextTurn).not.toHaveBeenCalled();
    expect(f.download).not.toHaveBeenCalled();
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    expect(f.download).toHaveBeenCalledTimes(1);
    expect(f.download.mock.calls[0][0]).toBe("second");
    expect(runner.output.logFiles).toEqual(["second.log"]);
    expect(runner.output.logAgent).toMatchObject({ agentId: "log-download-agent", status: "completed", attachmentCount: 1 });
    expect(f.handlers.get({ taskId: runner.state.id }).output).not.toHaveProperty("_logArtifact");
    const desktopView = f.handlers.get({ taskId: runner.state.id }, { includeLogLocation: true });
    const artifactDirectory = (runner.output._logArtifact as { directory: string }).directory;
    const savedLocation = desktopView.logLocation!;
    expect(savedLocation).toEqual({ directory: expect.any(String), temporary: false });
    expect(path.relative(fs.realpathSync(f.deps.downloadRoot), savedLocation.directory).split(path.sep)[0]).toBe("LOG-1");
    expect(fs.existsSync(path.join(desktopView.logLocation!.directory, "second.log"))).toBe(true);
    expect(f.handlers.get({ taskId: runner.state.id })).not.toHaveProperty("logLocation");
    expect(f.handlers.get({ taskId: runner.state.id, includeLogLocation: true })).not.toHaveProperty("logLocation");
    expect(f.handlers.list()[0]).not.toHaveProperty("logLocation");
    expect(f.handlers.get({ taskId: runner.state.id }).output).not.toHaveProperty("_savedLogArtifact");
    expect(JSON.stringify(f.handlers.get({ taskId: runner.state.id }))).not.toContain(savedLocation.directory);
    expect(JSON.stringify(provider.nextTurn.mock.calls)).not.toContain(artifactDirectory);
    expect(JSON.stringify(provider.nextTurn.mock.calls)).not.toContain(savedLocation.directory);
    expect(f.audit.query({ taskId: runner.state.id, action: "log.agent.downloaded" })).toHaveLength(1);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
    await until(() => !runner.isRunning && runner.pending?.gate === "ROUTE_CONFIRM");
    expect(f.route).toHaveBeenCalledTimes(1);
    expect(runner.output._logArtifact).toBeUndefined();
    expect(f.handlers.get({ taskId: runner.state.id }, { includeLogLocation: true }).logLocation).toEqual(savedLocation);
    expect(fs.existsSync(artifactDirectory)).toBe(false);
    runner.abort("fixture finished");
    expect(fs.existsSync(path.join(savedLocation.directory, "second.log"))).toBe(true);
    const archived = createTaskHandlers({ registry: new TaskRegistry(f.deps), tasks: f.tasks, audit: f.audit });
    expect(archived.get({ taskId: runner.state.id }, { includeLogLocation: true }).logLocation).toEqual(savedLocation);
    expect(archived.get({ taskId: runner.state.id })).not.toHaveProperty("logLocation");
  });

  it("uses a changed settings directory without restarting the task and keeps that saved location after another settings change", async () => {
    const f = fixture(scriptedProvider());
    const firstRoot = path.join(f.root, "first-downloads");
    const secondRoot = path.join(f.root, "changed-downloads");
    fs.mkdirSync(firstRoot);
    fs.mkdirSync(secondRoot);
    f.logDownloads.saveConfig({ root: firstRoot });
    const runner = await begin(f);
    f.logDownloads.saveConfig({ root: secondRoot });
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");

    const location = runner.logLocation!;
    expect(location.temporary).toBe(false);
    expect(path.relative(fs.realpathSync(secondRoot), location.directory).split(path.sep)[0]).toBe("LOG-1");
    expect(fs.readdirSync(firstRoot)).toEqual([]);
    expect(f.logDownloads.list()).toEqual([expect.objectContaining({ ticketKey: "LOG-1", name: "second.log" })]);

    f.logDownloads.saveConfig({ root: firstRoot });
    expect(runner.logLocation).toEqual(location);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
    await until(() => !runner.isRunning && runner.pending?.gate === "ROUTE_CONFIRM");
    expect(runner.output._logArtifact).toBeUndefined();
    expect(fs.existsSync(path.join(location.directory, "second.log"))).toBe(true);
    expect(runner.logLocation).toEqual(location);
    runner.abort("fixture finished");
  });

  it("re-reads the configured directory when saving a download that was already in progress", async () => {
    const f = fixture(scriptedProvider());
    const firstRoot = path.join(f.root, "first-downloads");
    const secondRoot = path.join(f.root, "changed-during-download");
    fs.mkdirSync(firstRoot);
    fs.mkdirSync(secondRoot);
    f.logDownloads.saveConfig({ root: firstRoot });
    f.download.mockImplementation(async () => {
      f.logDownloads.saveConfig({ root: secondRoot });
      return Buffer.from("FATAL EXCEPTION: main\n");
    });
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    expect(path.relative(fs.realpathSync(secondRoot), runner.logLocation!.directory).split(path.sep)[0]).toBe("LOG-1");
    expect(fs.readdirSync(firstRoot)).toEqual([]);
    runner.abort("fixture finished");
  });

  it.skipIf(process.platform === "win32")("does not silently succeed or fall back when the configured ticket directory is unsafe", async () => {
    const f = fixture(scriptedProvider());
    const downloadRoot = path.join(f.root, "configured-downloads");
    const outside = path.join(f.root, "outside");
    fs.mkdirSync(downloadRoot);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(downloadRoot, "LOG-1"), "dir");
    f.logDownloads.saveConfig({ root: downloadRoot });
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD");
    expect(runner.output.logAgent).toMatchObject({ status: "manual_required", reason: expect.stringContaining("保存") });
    expect(runner.output._savedLogArtifact).toBeUndefined();
    expect(runner.output.logDownloadStorage).toBeUndefined();
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.existsSync(f.deps.downloadRoot)).toBe(false);
    runner.abort("fixture finished");
  });

  it("analyzes the immutable private copy rather than user-modified saved logs", async () => {
    const f = fixture(scriptedProvider());
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    const savedFile = path.join(runner.logLocation!.directory, "second.log");
    fs.writeFileSync(savedFile, "user-modified saved log\n");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
    await until(() => !runner.isRunning && runner.pending?.gate === "ROUTE_CONFIRM");
    expect(JSON.stringify(runner.output.evidence)).not.toContain("user-modified");
    expect(fs.readFileSync(savedFile, "utf8")).toBe("user-modified saved log\n");
    expect(runner.output._logArtifact).toBeUndefined();
    runner.abort("fixture finished");
  });

  it("does not download when a model merely claims success", async () => {
    const provider: ToolLoopProvider = { nextTurn: async () => ({ assistantText: "I downloaded every log", toolCalls: [], finishReason: "stop" }) };
    const f = fixture(provider);
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD");
    expect(f.download).not.toHaveBeenCalled();
    expect(f.handlers.get({ taskId: runner.state.id }, { includeLogLocation: true }).logLocation).toBeNull();
    expect(runner.output.logAgent).toMatchObject({ status: "manual_required" });
    runner.abort("fixture finished");
  });

  it("reports a provider failure before download and shows the current manual directory only to the desktop", async () => {
    const f = fixture({ nextTurn: async () => { throw new Error("/private/provider/secret"); } });
    const configuredRoot = path.join(f.root, "changed-log-directory");
    fs.mkdirSync(configuredRoot);
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD");
    expect(f.download).not.toHaveBeenCalled();
    expect(runner.output.logAgent).toMatchObject({ status: "manual_required", reason: expect.stringContaining("模型调用失败") });
    expect(JSON.stringify(runner.output.logAgent)).not.toContain("/private/provider/secret");
    expect(JSON.stringify(runner.output.logAgent)).not.toContain("E_LOG_ACQUISITION_INCOMPLETE");
    f.logDownloads.saveConfig({ root: configuredRoot });
    const desktop = f.handlers.get({ taskId: runner.state.id }, { includeLogLocation: true });
    expect(desktop.pending?.payload).toMatchObject({ downloadDir: path.join(configuredRoot, "LOG-1") });
    expect(f.handlers.get({ taskId: runner.state.id }).pending?.payload).not.toHaveProperty("downloadDir");
    runner.abort("fixture finished");
  });

  it("hides the log path if its private directory has been replaced without deleting either directory", async () => {
    const f = fixture(scriptedProvider());
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    delete runner.output._savedLogArtifact;
    const directory = runner.logLocation!.directory;
    const original = `${directory}-original`;
    fs.renameSync(directory, original);
    fs.mkdirSync(directory);

    expect(f.handlers.get({ taskId: runner.state.id }, { includeLogLocation: true }).logLocation).toBeNull();
    expect(fs.existsSync(path.join(original, "second.log"))).toBe(true);
    expect(fs.existsSync(directory)).toBe(true);
    runner.abort("fixture finished");
  });

  it("fails closed to manual handling when no model is configured", async () => {
    const f = fixture();
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD");
    expect(f.download).not.toHaveBeenCalled();
    expect(runner.output.logAgent).toMatchObject({ reason: expect.stringContaining("未配置") });
    runner.abort("fixture finished");
  });

  it("rejects a forged or cross-ticket attachment ID before network download", async () => {
    const f = fixture(scriptedProvider("other-ticket-attachment"));
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD");
    expect(f.download).not.toHaveBeenCalled();
    runner.abort("fixture finished");
  });

  it("revalidates live metadata after the Agent list turn and requests new consent on drift", async () => {
    const f = fixture(scriptedProvider("second", () => { f.inventory[1] = { ...f.inventory[1], size: 51 }; }));
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    expect(f.download).not.toHaveBeenCalled();
    expect(runner.pending?.payload).toMatchObject({ reason: expect.stringContaining("变化") });
    runner.abort("fixture finished");
  });

  it("explicit skip never starts the log Agent or attachment download", async () => {
    const provider = scriptedProvider();
    const f = fixture(provider);
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
    await until(() => !runner.isRunning && runner.pending?.gate === "ROUTE_CONFIRM");
    expect(provider.nextTurn).not.toHaveBeenCalled();
    expect(f.download).not.toHaveBeenCalled();
    runner.abort("fixture finished");
  });

  it("abort cancels a held stream, cleans private staging and never advances to analysis", async () => {
    const f = fixture(scriptedProvider());
    const cancelled = vi.fn();
    const request = vi.fn(async () => new Response(new ReadableStream({ cancel: cancelled })));
    f.jira.downloadAttachmentStream = request;
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => request.mock.calls.length === 1);
    runner.abort("stop log Agent");
    await until(() => !runner.isRunning);
    expect(runner.state.status).toBe("ABORTED");
    expect(runner.output.logAgent).toMatchObject({ status: "cancelled" });
    expect(cancelled).toHaveBeenCalled();
    expect(f.route).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.join(f.root, "artifacts"))).toEqual([]);
  });

  it("keeps a downloaded artifact for explicit confirmation when the Agent final turn fails, including restart", async () => {
    const scripted = scriptedProvider();
    const f = fixture({ nextTurn: async (input) => {
      if (input.turn === 3) throw new Error("provider failed after download");
      return scripted.nextTurn(input);
    } });
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD");
    expect(runner.pending!.payload).toMatchObject({ agentDownloaded: true });
    expect(runner.output.logAgent).toMatchObject({ reason: expect.stringContaining("附件已下载并保存") });
    const location = f.handlers.get({ taskId: runner.state.id }, { includeLogLocation: true }).logLocation;
    expect(location).toEqual({ directory: expect.any(String), temporary: false });
    expect(f.download).toHaveBeenCalledTimes(1);
    const restored = new TaskRegistry(f.deps);
    restored.restorePersisted();
    const recovered = restored.get(runner.state.id)!;
    const restoredHandlers = createTaskHandlers({ registry: restored, tasks: f.tasks, audit: f.audit });
    expect(restoredHandlers.get({ taskId: runner.state.id }, { includeLogLocation: true }).logLocation).toEqual(location);
    await recovered.decide(recovered.pending!.approvalId, "approve", { mode: "manual" });
    await until(() => !recovered.isRunning && recovered.pending?.gate === "LOG_ANALYSIS");
    expect(recovered.output.logFiles).toEqual(["second.log"]);
    expect(f.download).toHaveBeenCalledTimes(1);
    recovered.abort("fixture finished");
    expect(restoredHandlers.get({ taskId: runner.state.id }, { includeLogLocation: true }).logLocation).toEqual(location);
  });

  it("retries the log Agent only after a new explicit download confirmation", async () => {
    const provider: ToolLoopProvider = { nextTurn: vi.fn(async () => ({ assistantText: "Unable to choose", toolCalls: [], finishReason: "stop" })) };
    const f = fixture(provider);
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD");
    const beforeRetry = vi.mocked(provider.nextTurn).mock.calls.length;
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "retry" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    expect(vi.mocked(provider.nextTurn).mock.calls).toHaveLength(beforeRetry);
    expect(f.download).not.toHaveBeenCalled();
    expect(runner.output.logDownloadDecision).toBeUndefined();
    runner.abort("fixture finished");
  });
});
