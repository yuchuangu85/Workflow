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
import { createReportHandlers, createTaskHandlers } from "../src/handlers";
import { createReadOnlyJiraAnalysis, type ReadOnlyAnalysis } from "../src/task-jira-analysis";
import { TaskRegistry } from "../src/task-runner";
import type { JiraDownloadSkillPort } from "../src/jira-download-skill";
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

function fixture(provider?: ToolLoopProvider, llm?: LlmClient, skill?: JiraDownloadSkillPort, withoutRest = false, localAnalysisFixture = false) {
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
  const delegate = vi.fn<ReadOnlyAnalysis>(async input => ({ summary: "External analysis", report: "External finding",
    mode: "model", categories: ["crash"], evidence: [{ id: "log-1", fileName: input.files[0]!, line: 1 }] }));
  const deps = {
    tasks, tickets, audit, gate, jira: withoutRest ? undefined : jira, agentExecution,
    jiraDownloadSkill: skill, readOnlyJiraAnalysis: localAnalysisFixture
      ? createReadOnlyJiraAnalysis({ workRoot: path.join(root, "readonly-analysis") }) : delegate,
    ticketSource: { getIssue: jira.getIssue.bind(jira) },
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
  return { root, tasks, audit, registry, handlers, inventory, download, route, agentExecution, jira, deps, logDownloads, delegate };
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

  it("does not start downloading or follow a linked ticket directory", async () => {
    const f = fixture(scriptedProvider());
    const downloadRoot = path.join(f.root, "configured-downloads");
    const outside = path.join(f.root, "outside");
    fs.mkdirSync(downloadRoot);
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(downloadRoot, "LOG-1"), process.platform === "win32" ? "junction" : "dir");
    f.logDownloads.saveConfig({ root: downloadRoot });
    const runner = await f.registry.create("LOG-1");
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD");
    expect(runner.output.logAgent).toMatchObject({ status: "manual_required", reason: expect.stringContaining("日志路径") });
    expect(f.download).not.toHaveBeenCalled();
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
    const privateDirectory = (runner.output._logArtifact as { directory: string }).directory;
    const savedFile = path.join(runner.logLocation!.directory, "second.log");
    fs.writeFileSync(savedFile, "user-modified saved log\n");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
    await until(() => !runner.isRunning && runner.pending?.gate === "ROUTE_CONFIRM");
    expect(f.delegate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ directory: privateDirectory, files: ["second.log"] }));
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


describe("TaskRunner canonical Jira download Skill wiring", () => {
  function skillFixture(options: { partial?: boolean; empty?: boolean; withoutRest?: boolean; held?: boolean; fail?: boolean; lateFailure?: boolean } = {}) {
    const skill: JiraDownloadSkillPort = {
      inventory: vi.fn(async () => f.inventory),
      download: vi.fn(async (input) => {
        if (options.fail) throw new Error("private adapter credential failure");
        fs.mkdirSync(f.deps.attachmentArtifactRoot, { recursive: true });
        const directory = input.outputDir!;
        const checkpoint = JSON.parse(f.tasks.get(f.registry.byTicket("LOG-1")!.state.id)!.output_json!);
        expect(checkpoint._logArtifact).toMatchObject({ directory, files: [] });
        const selected = options.partial ? input.attachments.slice(0, 1) : input.attachments;
        const files = options.empty ? [] : selected.map((attachment) => {
          const file = path.join(directory, attachment.filename);
          fs.writeFileSync(file, "FATAL EXCEPTION: main\n");
          return file;
        });
        if (options.partial || options.lateFailure) fs.writeFileSync(path.join(directory, ".partial-crash.log"), "INCOMPLETE MUST NOT BE INGESTED");
        input.onProgress?.({ stage: "downloading", filesCompleted: files.length, totalFiles: input.attachments.length, bytesDownloaded: 20, totalBytes: 100 });
        if (options.lateFailure) throw new Error("subprocess failed after writing logs");
        if (options.held) await new Promise<void>((resolve) => input.signal!.addEventListener("abort", () => resolve(), { once: true }));
        return { directory, files, unavailable: options.partial ? [{ name: "crash.log", reason: "not downloaded" }] : [] };
      }),
    };
    const provider = scriptedProvider();
    const f = fixture(provider, undefined, skill, options.withoutRest);
    const acquire = vi.spyOn(f.agentExecution, "acquireLogs");
    return { ...f, skill, acquire, provider };
  }

  it("uses the usual download confirmation for an empty current Jira folder", async () => {
    const f = skillFixture();
    fs.mkdirSync(path.join(f.deps.downloadRoot, "LOG-1"), { recursive: true });
    const runner = await begin(f);
    expect(runner.pending?.payload).not.toHaveProperty("existingLogs");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    expect(f.skill.download).toHaveBeenCalledTimes(1);
    expect(f.audit.query({ taskId: runner.state.id, action: "log_download.folder_cleared" })).toEqual([]);
    runner.abort("fixture finished");
  });

  it("uses existing nested logs without touching either download implementation", async () => {
    const f = skillFixture();
    const folder = path.join(f.deps.downloadRoot, "LOG-1", "nested");
    fs.mkdirSync(folder, { recursive: true });
    const existing = path.join(folder, "existing.log");
    fs.writeFileSync(existing, "FATAL EXCEPTION: retained log\n");
    const runner = await begin(f);
    expect(f.handlers.get({ taskId: runner.state.id }).pending?.payload).toMatchObject({ existingLogs: { entryCount: 2 } });
    expect((f.handlers.get({ taskId: runner.state.id }).pending?.payload as { existingLogs: unknown }).existingLogs).not.toHaveProperty("digest");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "reuse" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    expect(runner.output.logFiles).toEqual(["nested/existing.log"]);
    expect(f.skill.download).not.toHaveBeenCalled();
    expect(f.download).not.toHaveBeenCalled();
    expect(fs.readFileSync(existing, "utf8")).toContain("retained log");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
    await until(() => !runner.isRunning && runner.pending?.gate === "ROUTE_CONFIRM");
    expect(fs.existsSync(existing)).toBe(true);
    runner.abort("fixture finished");
  });

  it("can reuse existing logs even when a Jira attachment exceeds the download budget", async () => {
    const f = skillFixture();
    const folder = path.join(f.deps.downloadRoot, "LOG-1");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "existing.log"), "retained log");
    f.skill.inventory.mockResolvedValue([{ ...f.inventory[0]!, size: 32 * 1024 ** 3 }]);
    const runner = await begin(f);
    expect(runner.pending?.payload).toMatchObject({ existingLogs: { entryCount: 1 }, attachmentScanWarning: expect.stringContaining("大小上限") });
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "reuse" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    expect(f.skill.download).not.toHaveBeenCalled();
    runner.abort("fixture finished");
  });

  it("reuses a nonempty folder with no analyzable logs and continues without requiring a download", async () => {
    const f = skillFixture();
    const folder = path.join(f.deps.downloadRoot, "LOG-1");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "archive.zip"), "archive");
    const runner = await begin(f);
    expect(runner.pending?.payload).toMatchObject({ existingLogs: { entryCount: 1 } });
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "reuse" });
    await until(() => !runner.isRunning && runner.pending?.gate === "ROUTE_CONFIRM");
    expect(runner.output.logFiles).toEqual([]);
    expect(f.skill.download).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(folder, "archive.zip"))).toBe(true);
    runner.abort("fixture finished");
  });

  it("only clears this Jira folder before the confirmed Skill restart", async () => {
    const f = skillFixture();
    const folder = path.join(f.deps.downloadRoot, "LOG-1");
    const sibling = path.join(f.deps.downloadRoot, "LOG-2");
    fs.mkdirSync(path.join(folder, "nested"), { recursive: true });
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(folder, "nested", "old.log"), "old");
    fs.writeFileSync(path.join(sibling, "keep.log"), "keep");
    const runDownload = f.skill.download.getMockImplementation()!;
    f.skill.download.mockImplementation(async (input) => {
      expect(fs.readdirSync(folder)).toEqual([]);
      expect(fs.readFileSync(path.join(sibling, "keep.log"), "utf8")).toBe("keep");
      return runDownload(input);
    });
    const runner = await begin(f);
    const approval = runner.pending!.approvalId;
    await expect(runner.decide(approval, "approve", { mode: "download" })).rejects.toThrow();
    expect(fs.existsSync(path.join(folder, "nested", "old.log"))).toBe(true);
    expect(f.skill.download).not.toHaveBeenCalled();
    await runner.decide(approval, "approve", { mode: "redownload" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    expect(f.skill.download).toHaveBeenCalledTimes(1);
    expect(f.download).not.toHaveBeenCalled();
    expect(f.audit.query({ taskId: runner.state.id, action: "log_download.folder_cleared" })).toHaveLength(1);
    expect(fs.existsSync(path.join(folder, "nested"))).toBe(false);
    expect(fs.existsSync(path.join(sibling, "keep.log"))).toBe(true);
    runner.abort("fixture finished");
  });

  it("does not clear existing files while waiting for large-attachment confirmation or after skipping it", async () => {
    const f = skillFixture();
    const folder = path.join(f.deps.downloadRoot, "LOG-1");
    fs.mkdirSync(folder, { recursive: true });
    const retained = path.join(folder, "keep.log");
    fs.writeFileSync(retained, "retained log");
    f.skill.inventory.mockResolvedValue([{ ...f.inventory[0]!, size: 600 * 1024 ** 2 }]);
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "redownload" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD_CONFIRMATION");
    expect(fs.readFileSync(retained, "utf8")).toBe("retained log");
    expect(f.skill.download).not.toHaveBeenCalled();
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
    await until(() => !runner.isRunning && runner.pending?.gate === "ROUTE_CONFIRM");
    expect(fs.readFileSync(retained, "utf8")).toBe("retained log");
    expect(f.skill.download).not.toHaveBeenCalled();
    runner.abort("fixture finished");
  });

  it("leaves current and outside files untouched when the folder contains a junction or symlink", async () => {
    const f = skillFixture();
    const folder = path.join(f.deps.downloadRoot, "LOG-1");
    const outside = path.join(f.root, "outside");
    fs.mkdirSync(folder, { recursive: true });
    fs.mkdirSync(outside);
    const insideName = path.join(folder, "keep.log");
    const outsideName = path.join(outside, "keep.log");
    fs.writeFileSync(insideName, "inside");
    fs.writeFileSync(outsideName, "outside");
    fs.symlinkSync(outside, path.join(folder, "link"), process.platform === "win32" ? "junction" : "dir");
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "redownload" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD");
    expect(f.skill.download).not.toHaveBeenCalled();
    expect(fs.readFileSync(insideName, "utf8")).toBe("inside");
    expect(fs.readFileSync(outsideName, "utf8")).toBe("outside");
    runner.abort("fixture finished");
  });

  it("does not clear changes made during attachment revalidation without a new approval", async () => {
    const f = skillFixture();
    const folder = path.join(f.deps.downloadRoot, "LOG-1");
    fs.mkdirSync(folder, { recursive: true });
    const old = path.join(folder, "old.log");
    const newcomer = path.join(folder, "new.log");
    fs.writeFileSync(old, "old");
    const runner = await begin(f);
    const approval = runner.pending!.approvalId;
    // N2 reads the admitted inventory, then the acquisition port revalidates it immediately before starting the Skill.
    const list = f.skill.inventory.getMockImplementation()!;
    f.skill.inventory.mockImplementationOnce(list).mockImplementationOnce(async (...args) => {
      fs.writeFileSync(newcomer, "new");
      return list(...args);
    });
    await runner.decide(approval, "approve", { mode: "redownload" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD_DECISION" && runner.pending.approvalId !== approval);
    expect(runner.pending?.payload).toMatchObject({ existingLogs: { entryCount: 2 } });
    expect(f.skill.download).not.toHaveBeenCalled();
    expect(fs.readFileSync(old, "utf8")).toBe("old");
    expect(fs.readFileSync(newcomer, "utf8")).toBe("new");
    runner.abort("fixture finished");
  });

  it.each([false, true])("uses the injected Skill once without a model or REST download (missing REST: %s)", async (withoutRest) => {
    const f = skillFixture({ withoutRest });
    const runner = await begin(f);
    expect(f.skill.download).not.toHaveBeenCalled();
    const decisionId = runner.pending!.approvalId;
    await runner.decide(decisionId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    expect(f.skill.download).toHaveBeenCalledTimes(1);
    expect(f.skill.download).toHaveBeenCalledWith(expect.objectContaining({
      ticketKey: "LOG-1", signal: expect.any(AbortSignal),
      attachments: [
        { attachmentId: "first", filename: "unrelated.log", sizeBytes: 50 },
        { attachmentId: "second", filename: "crash.log", sizeBytes: 50 },
      ],
    }));
    expect(f.skill.inventory).toHaveBeenCalledTimes(3);
    expect(f.jira.listAttachments).not.toHaveBeenCalled();
    expect(f.download).not.toHaveBeenCalled();
    expect(f.acquire).not.toHaveBeenCalled();
    expect(f.provider.nextTurn).not.toHaveBeenCalled();
    expect(runner.output.logAgent).toMatchObject({ agentId: "log-download-agent", skill: "jira-log-downloader", status: "completed", stage: "downloading", filesCompleted: 2, totalFiles: 2, bytesDownloaded: 20, totalBytes: 100 });
    expect(JSON.parse(f.tasks.get(runner.state.id)!.output_json!).logAgent).toMatchObject({ filesCompleted: 2, bytesDownloaded: 20 });
    expect(runner.logLocation).toMatchObject({ temporary: false });
    expect(fs.existsSync(path.join(runner.logLocation!.directory, "crash.log"))).toBe(true);
    const publicOutput = f.handlers.get({ taskId: runner.state.id }).output;
    expect(JSON.stringify(publicOutput)).not.toContain("jira-log-download-");
    expect(JSON.stringify(publicOutput)).not.toContain(runner.logLocation!.directory);
    runner.abort("fixture finished");
  });

  it("preserves verified partial files and approvals, stops for manual handling, and never replays", async () => {
    const f = skillFixture({ partial: true });
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD");
    expect(runner.output.logAgent).toMatchObject({ skill: "jira-log-downloader", status: "manual_required", filesCompleted: 1 });
    expect(runner.output.logFiles).toEqual(["unrelated.log"]);
    expect(fs.readdirSync(runner.logLocation!.directory)).toEqual(["unrelated.log"]);
    expect((runner.output._logArtifact as { files: { relativePath: string }[] }).files.map((file) => file.relativePath)).toEqual(["unrelated.log"]);
    expect(runner.output.approvedGates).toHaveProperty("LOG_DOWNLOAD_DECISION");
    expect(runner.pending!.payload).toMatchObject({ agentDownloaded: true, agentRetry: true });
    expect(fs.existsSync(path.join(runner.logLocation!.directory, "unrelated.log"))).toBe(true);
    expect(f.route).not.toHaveBeenCalled();
    expect(f.skill.download).toHaveBeenCalledTimes(1);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "retry" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    expect(f.skill.download).toHaveBeenCalledTimes(1);
    runner.abort("fixture finished");
  });

  it("fails closed for empty output or Skill failure, with no REST/model fallback", async () => {
    for (const options of [{ empty: true }, { fail: true }]) {
      const f = skillFixture(options);
      const runner = await begin(f);
      await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
      await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD");
      expect(runner.output.logAgent).toMatchObject({ skill: "jira-log-downloader", status: "manual_required" });
      expect(runner.logLocation).toMatchObject({ temporary: true });
      expect(runner.output.logFiles ?? []).toEqual([]);
      expect(JSON.stringify(runner.output.logAgent)).not.toContain("credential");
      expect(f.download).not.toHaveBeenCalled();
      expect(f.acquire).not.toHaveBeenCalled();
      expect(f.route).not.toHaveBeenCalled();
      runner.abort("fixture finished");
    }
  });

  it("checkpoints staging ownership before subprocess failure and restores only a temporary location without replay", async () => {
    const f = skillFixture({ lateFailure: true });
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD");
    const location = runner.logLocation!;
    expect(location).toMatchObject({ temporary: true });
    expect(path.dirname(location.directory)).toBe(fs.realpathSync(f.deps.attachmentArtifactRoot));
    expect(path.basename(location.directory)).toMatch(/^jira-log-download-/);
    expect(fs.existsSync(path.join(location.directory, "crash.log"))).toBe(true);
    expect(fs.existsSync(path.join(location.directory, ".partial-crash.log"))).toBe(true);
    expect(runner.output._logArtifact).toMatchObject({ directory: location.directory, files: [] });
    expect(runner.output._savedLogArtifact).toBeUndefined();
    expect(runner.output.logDownloadReceipt).toBeUndefined();
    expect(runner.output.logFiles ?? []).toEqual([]);
    expect(runner.output.logAgent).toMatchObject({ status: "manual_required" });
    expect(f.handlers.get({ taskId: runner.state.id }, { includeLogLocation: true }).logLocation).toEqual(location);
    expect(JSON.stringify(f.handlers.get({ taskId: runner.state.id }))).not.toContain(location.directory);
    const restored = new TaskRegistry(f.deps);
    restored.restorePersisted();
    const recovered = restored.get(runner.state.id)!;
    const handlers = createTaskHandlers({ registry: restored, tasks: f.tasks, audit: f.audit });
    expect(recovered.logLocation).toEqual(location);
    expect(handlers.get({ taskId: runner.state.id }, { includeLogLocation: true }).logLocation).toEqual(location);
    expect(recovered.output.logAgent).toMatchObject({ status: "manual_required" });
    expect(recovered.pending?.gate).toBe("LOG_DOWNLOAD");
    expect(f.skill.download).toHaveBeenCalledTimes(1);
    expect(f.acquire).not.toHaveBeenCalled();
    expect(f.download).not.toHaveBeenCalled();
    expect(f.route).not.toHaveBeenCalled();
    await recovered.decide(recovered.pending!.approvalId, "approve", { mode: "retry" });
    await until(() => !recovered.isRunning && recovered.pending?.gate === "LOG_DOWNLOAD_DECISION");
    expect(f.skill.download).toHaveBeenCalledTimes(1);
    recovered.abort("fixture finished");
  });

  it("rejects an apparently successful result after cancellation without saving or replay", async () => {
    const f = skillFixture({ held: true });
    const runner = await begin(f);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await until(() => vi.mocked(f.skill.download).mock.calls.length === 1);
    expect(runner.output.logAgent).toMatchObject({ status: "downloading", skill: "jira-log-downloader", bytesDownloaded: 20 });
    expect(JSON.parse(f.tasks.get(runner.state.id)!.output_json!).logAgent).toMatchObject({ status: "downloading", bytesDownloaded: 20 });
    runner.abort("cancel Skill");
    await until(() => !runner.isRunning);
    expect(runner.state.status).toBe("ABORTED");
    expect(runner.output.logAgent).toMatchObject({ skill: "jira-log-downloader", status: "cancelled" });
    expect(runner.logLocation).toBeNull();
    expect(runner.output.logDownloadReceipt).toBeUndefined();
    expect(f.skill.download).toHaveBeenCalledTimes(1);
    expect(f.download).not.toHaveBeenCalled();
    expect(f.acquire).not.toHaveBeenCalled();
    expect(f.route).not.toHaveBeenCalled();
  });
});


describe("workflow Jira Agent read-only analysis", () => {
  const crash = "FATAL EXCEPTION: main\njava.lang.IllegalStateException: PRIVATE_LOG_EXCERPT\n    at com.example.Sample.run(Sample.java:42)\n";
  function readOnlyFixture() {
    const download = vi.fn<JiraDownloadSkillPort["download"]>(async ({ outputDir, attachments }) => {
      const file = path.join(outputDir, attachments[0]!.filename);
      fs.writeFileSync(file, crash);
      return { directory: outputDir, files: [file], unavailable: [] };
    });
    const skill = { inventory: vi.fn(async () => [{ id: "only", filename: "crash.log", size: Buffer.byteLength(crash), mimeType: "text/plain", created: "2026-11-25" }]), download };
    return { ...fixture(undefined, undefined, skill, false, true), skill };
  }

  it.each(["reuse", "download", "redownload"] as const)("%s hands verified logs to the real kernel and finishes with a preview without starting repair", async mode => {
    const f = readOnlyFixture();
    const other = path.join(f.deps.downloadRoot, "LOG-2");
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, "keep.log"), "keep");
    const local = path.join(f.deps.downloadRoot, "LOG-1", "old.log");
    if (mode !== "download") {
      fs.mkdirSync(path.dirname(local), { recursive: true });
      fs.writeFileSync(local, crash);
    }
    const execution = { mode: "analysis-only", commandId: "same-command" };
    const runner = await f.registry.create("LOG-1", execution);
    expect((await f.registry.create("LOG-1", execution)).state.id).toBe(runner.state.id);
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    const approvalId = runner.pending!.approvalId;
    await runner.decide(approvalId, "approve", { mode: "analyze" });
    await until(() => !runner.isRunning && runner.state.phase === "DONE");
    await expect(runner.decide(approvalId, "approve", { mode: "analyze" })).rejects.toThrow();
    expect(runner.state.nodeIndex).toBe(3);
    expect(runner.output.analysisWorkflow).toMatchObject({ status: "completed", result: { mode: "offline", categories: ["crash"], evidence: [{ lineCount: 4 }] } });
    expect(JSON.stringify(runner.output.analysisWorkflow)).not.toContain("PRIVATE_LOG_EXCERPT");
    expect(f.skill.download).toHaveBeenCalledTimes(mode === "reuse" ? 0 : 1);
    expect(f.download).not.toHaveBeenCalled();
    expect(f.route).not.toHaveBeenCalled();
    expect(f.tasks.effects(runner.state.id, 0)).toEqual([]);
    expect(fs.existsSync(local)).toBe(mode === "reuse");
    expect(fs.readFileSync(path.join(other, "keep.log"), "utf8")).toBe("keep");
    const newRegistry = new TaskRegistry({ ...f.deps, gate: new GateManager() });
    const reports = createReportHandlers({ registry: newRegistry, tasks: f.tasks, tickets: f.deps.tickets, audit: f.audit, reportsRoot: path.join(f.root, "reports") });
    expect(reports.preview({ taskId: runner.state.id }).markdown).toContain("log-1:1-3");
    expect(reports.preview({ taskId: runner.state.id }).markdown).toContain("Jira Agent");
    const html = reports.export({ taskId: runner.state.id, format: "html" });
    expect(fs.readFileSync(html.path, "utf8")).toContain("离线证据摘要");
    expect((await newRegistry.create("LOG-1", execution)).state.id).toBe(runner.state.id);
  });

  it.each([false, true])("runs pinned llm-anr reconstruction and, for mixed logs, the Crash specialist (mixed=%s)", async mixed => {
    const f = readOnlyFixture();
    const local = path.join(f.deps.downloadRoot, "LOG-1", "mixed.log");
    const anchor = "2025-11-02 10:00:00.000  100  100 I am_anr: [0,123,com.demo,1,Broadcast of Intent]";
    const contents = (mixed ? crash : "") + anchor + "\n";
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(local, contents);
    const trace = ['----- pid 123 at 2025-11-02 10:00:01.000 -----', 'Cmd line: com.demo', '',
      '"main" prio=5 tid=1 Native', '  at com.demo.Main.run(Main.java:42)', '----- end 123 -----'].join("\n");
    fs.writeFileSync(path.join(path.dirname(local), "threads.txt"), trace);
    const runner = await f.registry.create("LOG-1", { mode: "analysis-only" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "reuse" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
    await until(() => !runner.isRunning && runner.state.phase === "DONE");
    expect(runner.output.analysisWorkflow).toMatchObject({ status: "completed", result: {
      mode: "offline", categories: mixed ? ["anr", "crash"] : ["anr"],
      report: expect.stringContaining(`[log-1:${mixed ? 4 : 1}]`),
    } });
    const report = JSON.stringify(runner.output.analysisWorkflow);
    expect(report).toContain("llm-anr");
    expect(report).toContain("[log-2:5]");
    expect(report).toContain("2025-11-02 10:00:00.000");
    expect(report.includes("log-1:1-3")).toBe(mixed);
    expect(report).not.toContain("Broadcast of Intent");
    expect(f.skill.download).not.toHaveBeenCalled();
    expect(f.route).not.toHaveBeenCalled();
    expect(f.tasks.effects(runner.state.id, 0)).toEqual([]);
    expect(fs.readFileSync(local, "utf8")).toBe(contents);
  });

  it("does not report Crash success when an ANR indication cannot be grounded in a dated original anchor", async () => {
    const f = readOnlyFixture();
    const local = path.join(f.deps.downloadRoot, "LOG-1", "mixed.log");
    fs.mkdirSync(path.dirname(local), { recursive: true });
    fs.writeFileSync(local, crash + "ANR in com.example\n");
    const runner = await f.registry.create("LOG-1", { mode: "analysis-only" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "reuse" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_ANALYSIS");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
    await until(() => !runner.isRunning && runner.state.phase === "DONE");
    expect(runner.output.analysisWorkflow).toMatchObject({ status: "blocked", reason: expect.stringContaining("llm-anr") });
    expect(f.skill.download).not.toHaveBeenCalled();
    expect(f.route).not.toHaveBeenCalled();
    expect(fs.existsSync(local)).toBe(true);
  });

  it("never replays unsettled read-only analysis after reloading a persisted checkpoint", async () => {
    const f = readOnlyFixture();
    const runner = await f.registry.create("LOG-1", { mode: "analysis-only" });
    await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    const row = f.tasks.get(runner.state.id)!;
    f.tasks.upsert({ ...row, pending_json: null, phase: "LOGS_DOWNLOADED", node_index: 2, queue_state: "RUNNING",
      output_json: JSON.stringify({ ...JSON.parse(row.output_json!), analysisWorkflow: { version: 1, status: "running", stage: "crash" } }) });
    const analysis = vi.fn(f.deps.readOnlyJiraAnalysis);
    const restored = new TaskRegistry({ ...f.deps, gate: new GateManager(), readOnlyJiraAnalysis: analysis });
    restored.restorePersisted();
    const task = restored.get(runner.state.id)!;
    expect(task.state.phase).toBe("FAILED");
    expect(task.output.analysisWorkflow).toMatchObject({ status: "interrupted" });
    await task.start();
    expect(analysis).not.toHaveBeenCalled();
    expect(f.skill.download).not.toHaveBeenCalled();
  });
});
