import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import type { JiraAttachment, JiraRestClient, JiraTicket } from "@jira/jira-client";
import { GateManager } from "@jira/task-core";
import type { AgentTurn, ToolLoopProvider } from "@jira/agent-runtime";
import { AgentService, type AgentExecutionService } from "../src/agent-service";
import { createTaskHandlers } from "../src/handlers";
import { TaskRegistry } from "../src/task-runner";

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

function fixture(provider?: ToolLoopProvider) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "task-log-agent-"));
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
  const service = new AgentService(path.join(root, "agents"), path.join(root, "agents.json"), { logAcquisitionProvider: provider });
  const route = vi.fn(async () => ({ primary: ["test-agent"], confidence: 0.9, reason: "test", source: "l1" as const, evidenceRefs: ["summary"] }));
  const agentExecution: AgentExecutionService = {
    acquireLogs: service.acquireLogs.bind(service), route,
    analyze: async () => [],
  };
  const deps = {
    tasks, tickets, audit, gate, jira, agentExecution,
    downloadRoot: path.join(root, "manual"), attachmentArtifactRoot: path.join(root, "artifacts"),
    repositoryLockRoot: path.join(root, "locks"), onEvent: () => {},
    upsertTicket: (value: JiraTicket) => tickets.upsert({
      ...value, components: "[]", labels: "[]", fix_versions: "[]", affects_versions: "[]",
      description_md: value.descriptionMd, created_at: value.createdAt, updated_at: value.updatedAt,
    }),
  };
  const registry = new TaskRegistry(deps);
  const handlers = createTaskHandlers({ registry, tasks, audit, tickets });
  return { root, tasks, audit, registry, handlers, inventory, download, route, agentExecution, jira, deps };
}

async function begin(f: ReturnType<typeof fixture>) {
  const runner = await f.registry.create("LOG-1");
  await until(() => !runner.isRunning && runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
  return runner;
}

describe("TaskRunner log-download Agent", () => {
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
    expect(f.audit.query({ taskId: runner.state.id, action: "log.agent.downloaded" })).toHaveLength(1);
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
    await until(() => !runner.isRunning && runner.pending?.gate === "ROUTE_CONFIRM");
    expect(f.route).toHaveBeenCalledTimes(1);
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
    expect(runner.output.logAgent).toMatchObject({ status: "manual_required" });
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
    expect(f.download).toHaveBeenCalledTimes(1);
    const restored = new TaskRegistry(f.deps);
    restored.restorePersisted();
    const recovered = restored.get(runner.state.id)!;
    await recovered.decide(recovered.pending!.approvalId, "approve", { mode: "manual" });
    await until(() => !recovered.isRunning && recovered.pending?.gate === "LOG_ANALYSIS");
    expect(recovered.output.logFiles).toEqual(["second.log"]);
    expect(f.download).toHaveBeenCalledTimes(1);
    recovered.abort("fixture finished");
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
