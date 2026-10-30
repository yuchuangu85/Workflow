// S17 TaskRunner 全流程测试：开始 → G1 → G2 → G3 → 验证 → G4 走单 → DONE。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AuditWriter,
  CaseDao,
  openDatabase,
  TaskDao,
  TaskLogDao,
  TicketDao,
} from "@jira/core-storage";
import type { JiraRestClient } from "@jira/jira-client";
import { approvalPayloadHash, GateManager } from "@jira/task-core";
import type { JiraWorkflowService } from "@jira/task-core";
import type { JiraTicket } from "@jira/jira-client";
import { findLogDownloadSources, TaskRegistry, type TaskRunner } from "../src/task-runner";
import type { AgentExecutionService } from "../src/agent-service";
import type { RepairWorkspace, ValidationRunner } from "../src/repair-runtime";

function fakeTicket(key: string): JiraTicket {
  return {
    key,
    title: "工单" + key,
    type: "Bug",
    status: "Open",
    priority: "P1",
    assignee: null,
    reporter: null,
    project: "MX",
    components: [],
    labels: [],
    fixVersions: [],
    affectsVersions: [],
    descriptionMd: "",
    environment: null,
    url: "",
    createdAt: "2026-02-03T00:00:00.000Z",
    updatedAt: "2026-02-04T00:00:00.000Z",
  };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-runner-"));
fs.writeFileSync(path.join(dir, "Main.kt"), "fun main() {}\n");
fs.writeFileSync(path.join(dir, "CheckoutViewModel.kt"), "class CheckoutViewModel {}\n");
const db = openDatabase(path.join(dir, "t.db"));
const tickets = new TicketDao(db);
const tasks = new TaskDao(db);
const cases = new CaseDao(db);
cases.seed([
  {
    id: "case-builtin-test",
    summary: "工单MX-1 Bug 人工确认不需要日志 根据测试步骤 描述直接进入源码定位",
    rootCause: "历史初始化顺序错误",
    solution: "增加初始化状态保护",
    outcome: "verified",
    tags: ["test-agent", "crash"],
    evidenceSignature: "fixture",
    category: "test-agent",
    routeDecision: { primary: ["test-agent"] },
    quality: 3,
    source: "builtin",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
]);
const audit = new AuditWriter(db);
const gate = new GateManager();
const events: Array<{ topic: string; payload: Record<string, unknown> }> = [];

const transitionCalls: Array<Record<string, unknown>> = [];
const fakeJira = {
  getIssue: async (key: string) => fakeTicket(key),
  listAttachments: async () => [
    {
      id: "log-1",
      filename: "device.log",
      size: 1024,
      mimeType: "text/plain",
      created: "2026-09-16T00:00:00.000Z",
    },
  ],
  downloadAttachment: async () => Buffer.from("FATAL EXCEPTION: test"),
  getTransitions: async () => [{ id: "21", name: "Resolve" }],
} as unknown as JiraRestClient;
const workflow = {
  async transition(req: Record<string, unknown>) {
    transitionCalls.push(req);
    return { status: "Resolved", previousStatus: "Open" };
  },
} as unknown as JiraWorkflowService;

const routePreferenceCommits = vi.fn();
let configuredCaseRecallTopK: number | undefined;

const testAgentExecution: AgentExecutionService = {
  async acquireLogs(input, ports, options) {
    const { runLogAcquisitionAgent } = await import("../src/log-acquisition-agent");
    let step = 0;
    return runLogAcquisitionAgent({
      taskId: input.taskId, ticket: input.ticket, ports, signal: options?.signal,
      provider: { nextTurn: async ({ toolResults }) => {
        step++;
        if (step === 1) return { assistantText: "List logs", toolCalls: [{ callId: "list", name: "jira.listLogAttachments", input: {} }], finishReason: "tool_calls" };
        if (step === 2) {
          const output = toolResults[0]?.output as { attachments?: Array<{ id: string }> } | undefined;
          return { assistantText: "Download listed logs", toolCalls: [{ callId: "download", name: "jira.downloadLogs", input: { attachmentIds: output?.attachments?.map((item) => item.id) ?? [] } }], finishReason: "tool_calls" };
        }
        return { assistantText: "Finished", toolCalls: [], finishReason: "stop" };
      } },
    });
  },
  async route() {
    return {
      primary: ["test-agent"],
      confidence: 0.9,
      reason: "测试路由",
      source: "l1",
      evidenceRefs: ["summary"],
    };
  },
  overrideRoute(input, agentIds, note) {
    return {
      primary: [...new Set(agentIds)],
      confidence: 1,
      reason: note ?? "人工改派",
      source: "override",
      evidenceRefs: input.evidence.summary ? ["summary"] : [],
    };
  },
  commitRoutePreference(input, primaryAgentId) {
    routePreferenceCommits(
      input.taskId,
      primaryAgentId,
      input.evidence.keywords ?? [],
      tasks.get(input.taskId)?.phase,
    );
  },
  async analyze(input) {
    await input.onRuntimeEvent?.({
      type: "started",
      taskId: input.taskId,
      runId: `runtime-${input.taskId}`,
      agentId: "test-agent",
      metadata: {
        providerId: "codex-local",
        sdkVersion: "0.154.0",
        model: "codex-model-v1",
        cliVersion: "codex-cli 1.2.3",
        gitHead: "d".repeat(40),
        sandboxMode: "read-only",
        workingDirectory: input.sourceRepository?.path,
        configHash: "e".repeat(64),
      },
      at: "2026-09-15T00:00:00.000Z",
    });
    await input.onRuntimeEvent?.({
      type: "thread",
      taskId: input.taskId,
      runId: `runtime-${input.taskId}`,
      threadId: `thread-${input.taskId}`,
      at: "2026-09-15T00:00:01.000Z",
    });
    const repoId = input.sourceRepository?.id ?? "source-main";
    const revised = input.history?.some((entry) => entry.note.includes("空指针防护"));
    const sensitiveCompletion = input.ticket.key === "MX-1";
    const unsafeOnlyCompletion = input.ticket.key === "MX-CASE-UNSAFE";
    const planDraft = unsafeOnlyCompletion
      ? {
          strategy: "\\\\corp-fs\\diagnostics\\alice\\raw.log",
          summary: "github_pat_11AABBCCDDEEFFGGHHIIJJKKLL",
          rootCause: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlLXBhcnQ",
        }
      : sensitiveCompletion
        ? {
            strategy:
              "采用安全轮转 \\\\corp-fs\\diagnostics\\alice\\raw.log，aws_secret_access_key=VerySecretValue1234567890",
            summary: "初始化修复 github_pat_11AABBCCDDEEFFGGHHIIJJKKLL",
            rootCause:
              "accountId=alice-123 的 /home/alice/private.log 使用 AKIA1234567890ABCDEF 和 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlLXBhcnQ",
          }
        : {
            strategy: "测试修复",
            summary: revised ? "测试方案：空指针防护" : "测试方案",
            rootCause: "测试根因",
          };
    return [
      {
        agentId: "test-agent",
        hypotheses: [
          {
            id: "H1",
            statement: "测试根因",
            confidence: 0.9,
            evidenceRefs: ["summary"],
            excluded: false,
          },
        ],
        suspects: [
          { repoId, file: "Main.kt", line: 1, hitBy: "symbol", score: 0.9, evidence: "Main.main" },
        ],
        planDraft: {
          ...planDraft,
          files: ["Main.kt"],
          risk: "低",
          testPlan: "测试",
          patch: "real test patch",
        },
        confidence: 0.9,
        evidenceRefs: ["summary"],
      },
    ];
  },
};
const testRepairWorkspace: RepairWorkspace = {
  async prepare(input) {
    return {
      repositoryId: input.repository.id,
      sourcePath: input.repository.path,
      workspace: input.repository.path,
      branch: "fix/test",
      baseHead: "a".repeat(40),
      remote: "origin",
      remoteUrl: "file:///test-origin.git",
    };
  },
  async applyPatch() {
    return {
      patch: "real test patch",
      stat: " Main.kt | 1 +",
      files: ["Main.kt"],
      nameStatus: "M\tMain.kt",
      sha256: "b".repeat(64),
    };
  },
  async diff() {
    return {
      patch: "real test patch",
      stat: " Main.kt | 1 +",
      files: ["Main.kt"],
      nameStatus: "M\tMain.kt",
      sha256: "b".repeat(64),
    };
  },
  async commit(input) {
    return {
      hash: "c".repeat(40),
      shortHash: "c".repeat(8),
      subject: input.message.split("\n")[0]!,
      message: input.message,
      branch: "fix/test",
    };
  },
  async push(input) {
    return {
      remote: input.remote,
      branch: input.branch,
      commitHash: input.commitHash,
      pushedAt: new Date().toISOString(),
    };
  },
};
const testValidationRunner: ValidationRunner = {
  async run(input) {
    return {
      passed: true,
      commands: [
        {
          command: "test",
          args: [],
          cwd: input.cwd,
          exitCode: 0,
          durationMs: 1,
          stdout: "ok",
          stderr: "",
          logFile: path.join(input.logRoot, "test.log"),
          passed: true,
        },
      ],
    };
  },
};

const registry = new TaskRegistry(
  {
    tickets,
    tasks,
    cases,
    audit,
    gate,
    jira: fakeJira,
    workflow,
    downloadRoot: path.join(dir, "downloads"),
    sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
    agentExecution: testAgentExecution,
    caseRecallTopK: () => configuredCaseRecallTopK,
    repairWorkspace: testRepairWorkspace,
    validationCommands: () => [{ command: "test" }],
    validationRunner: testValidationRunner,
    onEvent: (topic, payload) =>
      events.push({ topic, payload: payload as Record<string, unknown> }),
    upsertTicket: (t) =>
      tickets.upsert({
        ...t,
        components: JSON.stringify(t.components),
        labels: JSON.stringify(t.labels),
        fix_versions: JSON.stringify(t.fixVersions),
        affects_versions: JSON.stringify(t.affectsVersions),
        description_md: t.descriptionMd,
        created_at: t.createdAt,
        updated_at: t.updatedAt,
      }),
  },
  { maxConcurrentTasks: 5 },
);

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待超时");
    await delay(20);
  }
}

async function completeManualOverrideTask(runner: TaskRunner): Promise<void> {
  await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
  await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
  await waitFor(() => runner.pending?.gate === "ROUTE_CONFIRM");
  await runner.overrideRoute(["test-agent"]);
  await waitFor(() => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
  await runner.decide(runner.pending!.approvalId, "approve");
  await waitFor(() => runner.pending?.gate === "G1");
  await runner.decide(runner.pending!.approvalId, "approve");
  await waitFor(() => runner.pending?.gate === "G2");
  await runner.decide(runner.pending!.approvalId, "approve");
  await waitFor(() => runner.pending?.gate === "G3");
  await runner.decide(runner.pending!.approvalId, "approve");
  await waitFor(() => runner.pending?.gate === "VERIFY");
  await runner.decide(runner.pending!.approvalId, "approve");
  await waitFor(() => runner.pending?.gate === "G4");
  await runner.decide(runner.pending!.approvalId, "approve", {
    transitionId: "21",
    resolution: "Fixed",
    comment: "verified override success",
  });
  await waitFor(() => runner.state.phase === "DONE");
}

function createBlockingN1Registry(ticketKey: string) {
  let calls = 0;
  let resolveFirst!: (ticket: JiraTicket) => void;
  const first = new Promise<JiraTicket>((resolve) => {
    resolveFirst = resolve;
  });
  const source = {
    getIssue: vi.fn(async (key: string) => {
      calls += 1;
      return calls === 1 ? first : fakeTicket(key);
    }),
  };
  tickets.upsert({
    ...fakeTicket(ticketKey),
    components: "[]",
    labels: "[]",
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: "",
    created_at: "2026-02-03T00:00:00.000Z",
    updated_at: "2026-02-04T00:00:00.000Z",
  });
  const blockingRegistry = new TaskRegistry(
    {
      tickets,
      tasks,
      audit,
      gate: new GateManager(),
      jira: undefined,
      ticketSource: source,
      workflow,
      downloadRoot: path.join(dir, `downloads-${ticketKey}`),
      sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
      agentExecution: testAgentExecution,
      repairWorkspace: testRepairWorkspace,
      validationCommands: () => [{ command: "test" }],
      validationRunner: testValidationRunner,
      onEvent: () => undefined,
      upsertTicket: (t) =>
        tickets.upsert({
          ...t,
          components: JSON.stringify(t.components),
          labels: JSON.stringify(t.labels),
          fix_versions: JSON.stringify(t.fixVersions),
          affects_versions: JSON.stringify(t.affectsVersions),
          description_md: t.descriptionMd,
          created_at: t.createdAt,
          updated_at: t.updatedAt,
        }),
    },
    { maxConcurrentTasks: 1 },
  );
  return { registry: blockingRegistry, calls: () => calls, resolveFirst };
}

function createAttachmentAdmissionRegistry(
  ticketKey: string,
  listAttachments: () => Promise<
    Array<{ id: string; filename: string; size: number; mimeType: string; created: string }>
  >,
  options: {
    attachmentDownloadBudget?: (
      key: "attachmentBytes" | "attachmentConfirmationBytes",
      observedBytes: number,
    ) => { level: "ok" | "soft" | "hard"; action?: string };
  } = {},
) {
  const downloadAttachment = vi.fn(async () => Buffer.from("FATAL EXCEPTION: admission"));
  const admissionRegistry = new TaskRegistry(
    {
      tickets,
      tasks,
      cases,
      audit,
      gate: new GateManager(),
      jira: {
        getIssue: async () => fakeTicket(ticketKey),
        listAttachments,
        downloadAttachment,
        getTransitions: async () => [{ id: "21", name: "Resolve" }],
      } as unknown as JiraRestClient,
      workflow,
      downloadRoot: path.join(dir, `downloads-admission-${ticketKey}`),
      ...(options.attachmentDownloadBudget
        ? { attachmentDownloadBudget: options.attachmentDownloadBudget }
        : {}),
      sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
      agentExecution: testAgentExecution,
      repairWorkspace: testRepairWorkspace,
      validationCommands: () => [{ command: "test" }],
      validationRunner: testValidationRunner,
      onEvent: () => undefined,
      upsertTicket: (value) =>
        tickets.upsert({
          ...value,
          components: JSON.stringify(value.components),
          labels: JSON.stringify(value.labels),
          fix_versions: JSON.stringify(value.fixVersions),
          affects_versions: JSON.stringify(value.affectsVersions),
          description_md: value.descriptionMd,
          created_at: value.createdAt,
          updated_at: value.updatedAt,
        }),
    },
    { maxConcurrentTasks: 1 },
  );
  return { registry: admissionRegistry, downloadAttachment };
}

function createLogBudgetRegistry(
  ticketKey: string,
  mode: "automatic" | "manual",
  options: {
    downloadedContent?: Buffer;
    logBytes?: { softLimit?: number; hardLimit?: number };
    logLines?: { softLimit?: number; hardLimit?: number };
    prepareManualDirectory?: (directory: string, content: Buffer) => void;
  } = {},
) {
  const taskLogs = new TaskLogDao(db);
  const downloadRoot = path.join(dir, `downloads-log-budget-${mode}-${ticketKey}`);
  const downloadedContent =
    options.downloadedContent ??
    Buffer.from(
      `HEAD-${mode}\n${`${"x".repeat(1023)}\n`.repeat(1_500)}FATAL EXCEPTION NullPointerException TAIL-${mode}\n`,
    );
  if (mode === "manual") {
    const manualDir = path.join(downloadRoot, ticketKey);
    fs.mkdirSync(manualDir, { recursive: true });
    if (options.prepareManualDirectory) {
      options.prepareManualDirectory(manualDir, downloadedContent);
    } else {
      fs.writeFileSync(path.join(manualDir, "device.log"), downloadedContent);
    }
  }
  const taskRegistry = new TaskRegistry(
    {
      tickets,
      tasks,
      taskLogs,
      cases,
      audit,
      gate: new GateManager(),
      ...(mode === "automatic"
        ? {
            jira: {
              getIssue: async () => fakeTicket(ticketKey),
              listAttachments: async () => [
                {
                  id: "budget-log",
                  filename: "device.log",
                  size: downloadedContent.length,
                  mimeType: "text/plain",
                  created: "2026-09-16T00:00:00.000Z",
                },
              ],
              downloadAttachment: async () => downloadedContent,
              getTransitions: async () => [{ id: "21", name: "Resolve" }],
            } as unknown as JiraRestClient,
          }
        : { ticketSource: { getIssue: async () => fakeTicket(ticketKey) } }),
      workflow,
      downloadRoot,
      logAnalysisBudgetLimits: () => ({
        logBytes: options.logBytes ?? { softLimit: 1_024 },
        logLines: options.logLines ?? { softLimit: 100 },
      }),
      sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
      agentExecution: testAgentExecution,
      repairWorkspace: testRepairWorkspace,
      validationCommands: () => [{ command: "test" }],
      validationRunner: testValidationRunner,
      onEvent: () => undefined,
      upsertTicket: (value) =>
        tickets.upsert({
          ...value,
          components: JSON.stringify(value.components),
          labels: JSON.stringify(value.labels),
          fix_versions: JSON.stringify(value.fixVersions),
          affects_versions: JSON.stringify(value.affectsVersions),
          description_md: value.descriptionMd,
          created_at: value.createdAt,
          updated_at: value.updatedAt,
        }),
    },
    { maxConcurrentTasks: 1 },
  );
  return { registry: taskRegistry, taskLogs };
}

async function analyzeBudgetedLogs(mode: "automatic" | "manual") {
  const ticketKey = mode === "automatic" ? "MX-911" : "MX-912";
  const { registry: taskRegistry, taskLogs } = createLogBudgetRegistry(ticketKey, mode);
  const runner = await taskRegistry.create(ticketKey);
  await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
  await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
  if (mode === "manual") {
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "manual" });
  }
  await waitFor(() => runner.pending?.gate === "LOG_ANALYSIS");
  await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
  await waitFor(() => taskLogs.listTaskFiles(runner.state.id).length === 1);
  const [file] = taskLogs.listTaskFiles(runner.state.id);
  const first = taskLogs.rawLines(runner.state.id, file!.sourceFile, { limit: 10 })!;
  const last = taskLogs.rawLines(runner.state.id, file!.sourceFile, {
    offset: Math.max(0, file!.lineCount - 10),
    limit: 10,
  })!;
  return { runner, file: file!, first, last, evidence: taskLogs.queryEvidence(runner.state.id) };
}

async function reachAutomaticLogAnalysis(taskRegistry: TaskRegistry, ticketKey: string) {
  const runner = await taskRegistry.create(ticketKey);
  await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
  await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
  await waitFor(() => runner.pending?.gate === "LOG_ANALYSIS" || runner.state.phase === "FAILED");
  expect(runner.pending?.gate).toBe("LOG_ANALYSIS");
  return runner;
}

async function reachManualLogAnalysis(taskRegistry: TaskRegistry, ticketKey: string) {
  const runner = await taskRegistry.create(ticketKey);
  await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
  await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
  await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD");
  await runner.decide(runner.pending!.approvalId, "approve", { mode: "manual" });
  await waitFor(() => runner.pending?.gate === "LOG_ANALYSIS" || runner.state.phase === "FAILED");
  return runner;
}

async function confirmAutomaticRoute(runner: TaskRunner): Promise<void> {
  await waitFor(() => runner.pending?.gate === "ROUTE_CONFIRM" || runner.state.phase === "FAILED");
  const pending = runner.pending!;
  expect(pending.gate).toBe("ROUTE_CONFIRM");
  expect(pending.createdAt).toEqual(expect.any(Number));
  expect(pending.expiresAt).toBeGreaterThan(pending.createdAt!);
  expect(pending.binding).toEqual({
    taskId: runner.state.id,
    kind: "ROUTE_CONFIRM",
    payloadHash: approvalPayloadHash(pending.payload),
  });
  await runner.decide(pending.approvalId, "approve");
}

async function skipLogsForSourceLocation(runner: TaskRunner, confirmSource = true): Promise<void> {
  await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
  await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
  await confirmAutomaticRoute(runner);
  if (confirmSource) {
    await waitFor(() => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    await runner.decide(runner.pending!.approvalId, "approve");
  }
}

async function advanceToVerification(runner: TaskRunner): Promise<void> {
  await skipLogsForSourceLocation(runner);
  await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
  await runner.decide(runner.pending!.approvalId, "approve");
  await waitFor(() => runner.state.phase === "COMMITTED" && runner.pending?.gate === "G2");
  await runner.decide(runner.pending!.approvalId, "approve");
  await waitFor(() => runner.state.phase === "RESOLVED_LOCAL" && runner.pending?.gate === "G3");
  await runner.decide(runner.pending!.approvalId, "approve");
  await waitFor(() => runner.state.phase === "VERIFIED" && runner.pending?.gate === "VERIFY");
}

async function completeVerifiedTask(runner: TaskRunner): Promise<void> {
  await advanceToVerification(runner);
  await runner.decide(runner.pending!.approvalId, "approve");
  await waitFor(() => runner.state.phase === "TRANSITIONING" && runner.pending?.gate === "G4");
  await runner.decide(runner.pending!.approvalId, "approve", {
    transitionId: "21",
    resolution: "Fixed",
    comment: "修复完成",
  });
  await waitFor(() => runner.state.phase === "DONE");
}

beforeAll(() => {});
afterAll(() => db.close());

describe("日志下载来源扫描", () => {
  it("识别云盘分享文件、描述 ZIP 链接和 Jira 附件压缩包", () => {
    const sources = findLogDownloadSources(
      [
        "分享文件：SOC17MT6878NA-21680.zip",
        "云盘链接：https://pan.tcl.com/s/HvkmKrEYTq0",
        "直链：https://downloads.example.com/logs/bugtrace.zip?token=abc",
      ].join("\n"),
      [
        {
          id: "attachment-zip",
          filename: "device-logs.zip",
          size: 2 * 1024 * 1024,
          mimeType: "application/zip",
          created: "2026-08-26T00:00:00.000Z",
        },
        {
          id: "attachment-png",
          filename: "screen.png",
          size: 100,
          mimeType: "image/png",
          created: "2026-08-26T00:00:00.000Z",
        },
      ],
    );

    expect(sources).toEqual(
      expect.arrayContaining([
        {
          kind: "cloud-share",
          name: "SOC17MT6878NA-21680.zip",
          url: "https://pan.tcl.com/s/HvkmKrEYTq0",
        },
        {
          kind: "description-archive",
          name: "bugtrace.zip",
          url: "https://downloads.example.com/logs/bugtrace.zip?token=abc",
        },
        {
          kind: "attachment-archive",
          name: "device-logs.zip",
          attachmentId: "attachment-zip",
          size: 2 * 1024 * 1024,
        },
      ]),
    );
  });

  it("N2 把扫描结果持久化到日志下载确认检查点", async () => {
    const ticket = {
      ...fakeTicket("MX-LOG-SOURCES"),
      descriptionMd:
        "分享文件：SOC17MT6878NA-21680.zip\n云盘链接：https://pan.tcl.com/s/HvkmKrEYTq0",
    };
    const sourceRegistry = new TaskRegistry({
      tickets,
      tasks,
      audit,
      gate: new GateManager(),
      jira: {
        getIssue: async () => ticket,
        listAttachments: async () => [
          {
            id: "attachment-zip",
            filename: "device-logs.zip",
            size: 1024,
            mimeType: "application/zip",
            created: "2026-08-26T00:00:00.000Z",
          },
        ],
      } as unknown as JiraRestClient,
      workflow,
      downloadRoot: path.join(dir, "downloads-source-scan"),
      sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
      agentExecution: testAgentExecution,
      repairWorkspace: testRepairWorkspace,
      validationCommands: () => [{ command: "test" }],
      validationRunner: testValidationRunner,
      onEvent: () => undefined,
      upsertTicket: (value) =>
        tickets.upsert({
          ...value,
          components: JSON.stringify(value.components),
          labels: JSON.stringify(value.labels),
          fix_versions: JSON.stringify(value.fixVersions),
          affects_versions: JSON.stringify(value.affectsVersions),
          description_md: value.descriptionMd,
          created_at: value.createdAt,
          updated_at: value.updatedAt,
        }),
    });

    const runner = await sourceRegistry.create(ticket.key);
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    const payload = runner.pending!.payload as { downloadSources?: unknown[] };
    expect(payload.downloadSources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "cloud-share", name: "SOC17MT6878NA-21680.zip" }),
        expect.objectContaining({ kind: "attachment-archive", name: "device-logs.zip" }),
      ]),
    );
    expect(JSON.parse(tasks.get(runner.state.id)?.output_json ?? "{}")).toMatchObject({
      logDownloadSources: payload.downloadSources,
    });
  });

  it("N2 将 .tar.gz 附件保留为人工解压来源，而不自动作为 gzip 日志下载", async () => {
    const { registry: admissionRegistry, downloadAttachment } = createAttachmentAdmissionRegistry(
      "MX-904",
      async () => [
        {
          id: "archive-tar-gz",
          filename: "device-logs.tar.gz",
          size: 10 * 1024 ** 2,
          mimeType: "application/gzip",
          created: "2026-09-16T00:00:00.000Z",
        },
      ],
    );

    const runner = await admissionRegistry.create("MX-904");
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    expect(runner.pending?.payload).toMatchObject({
      attachmentAdmission: { inventory: [] },
      downloadSources: [
        expect.objectContaining({
          kind: "attachment-archive",
          attachmentId: "archive-tar-gz",
          name: "device-logs.tar.gz",
        }),
      ],
    });

    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD");
    expect(downloadAttachment).not.toHaveBeenCalled();
  });

  it("N2 以主进程附件清单展示大文件警告，并在下载前要求二次确认", async () => {
    const attachment = {
      id: "large-log",
      filename: "device.log",
      size: 600 * 1024 ** 2,
      mimeType: "text/plain",
      created: "2026-09-16T00:00:00.000Z",
    };
    const { registry: admissionRegistry, downloadAttachment } = createAttachmentAdmissionRegistry(
      "MX-901",
      async () => [attachment],
    );

    const runner = await admissionRegistry.create("MX-901");
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    expect(runner.pending?.payload).toMatchObject({
      attachmentAdmission: {
        inventory: [
          {
            attachmentId: "large-log",
            filename: "device.log",
            sizeBytes: 600 * 1024 ** 2,
          },
        ],
        totalBytes: 600 * 1024 ** 2,
        warningCount: 1,
        requiresSecondConfirmation: true,
      },
    });

    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_CONFIRMATION");
    expect(downloadAttachment).not.toHaveBeenCalled();
    expect(JSON.parse(tasks.get(runner.state.id)?.pending_json ?? "{}")).toMatchObject({
      gate: "LOG_DOWNLOAD_CONFIRMATION",
      payload: {
        attachmentAdmission: {
          inventory: [{ attachmentId: "large-log", sizeBytes: 600 * 1024 ** 2 }],
        },
      },
    });

    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await waitFor(() => runner.pending?.gate === "LOG_ANALYSIS" || runner.state.phase === "FAILED");
    expect(runner.pending?.gate).toBe("LOG_ANALYSIS");
    expect(downloadAttachment).toHaveBeenCalledWith("large-log", expect.objectContaining({ signal: expect.any(AbortSignal), maxBytes: expect.any(Number) }));
  });

  it("N2 在确认预算命中 hard limit 时拒绝自动下载", async () => {
    const { registry: admissionRegistry, downloadAttachment } = createAttachmentAdmissionRegistry(
      "MX-903",
      async () => [
        {
          id: "oversized-confirmation-log",
          filename: "device.log",
          size: 600 * 1024 ** 2,
          mimeType: "text/plain",
          created: "2026-09-16T00:00:00.000Z",
        },
      ],
      {
        attachmentDownloadBudget: (key) =>
          key === "attachmentConfirmationBytes"
            ? { level: "hard", action: "reject-download" }
            : { level: "ok" },
      },
    );

    const runner = await admissionRegistry.create("MX-903");
    await waitFor(() => runner.state.phase === "FAILED");

    expect(runner.state.lastError).toContain("超过确认大小上限");
    expect(downloadAttachment).not.toHaveBeenCalled();
  });

  it("N2 在二次确认后重新读取到变更的附件清单时重新发起门禁且不下载", async () => {
    const initial = {
      id: "changing-log",
      filename: "device.log",
      size: 600 * 1024 ** 2,
      mimeType: "text/plain",
      created: "2026-09-16T00:00:00.000Z",
    };
    const changed = { ...initial, size: 601 * 1024 ** 2 };
    let calls = 0;
    const { registry: admissionRegistry, downloadAttachment } = createAttachmentAdmissionRegistry(
      "MX-902",
      async () => {
        calls += 1;
        return [calls >= 3 ? changed : initial];
      },
    );

    const runner = await admissionRegistry.create("MX-902");
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_CONFIRMATION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");

    expect(downloadAttachment).not.toHaveBeenCalled();
    expect(runner.pending?.payload).toMatchObject({
      attachmentAdmission: {
        inventory: [{ attachmentId: "changing-log", sizeBytes: 601 * 1024 ** 2 }],
      },
    });
  });
});

describe("TaskRunner（S17 全流程）", () => {
  it.each([
    {
      label: "byte hard limit",
      ticketKey: "MX-913",
      content: Buffer.from("x".repeat(64)),
      logBytes: { hardLimit: 32 },
      logLines: {},
    },
    {
      label: "line hard limit",
      ticketKey: "MX-914",
      content: Buffer.from("one\ntwo\nthree\n"),
      logBytes: {},
      logLines: { hardLimit: 2 },
    },
  ])("N3 手动日志 $label 保留 E_PAYLOAD_TOO_LARGE，且 N2 不预分析", async (fixture) => {
    const { registry: taskRegistry } = createLogBudgetRegistry(fixture.ticketKey, "manual", {
      downloadedContent: fixture.content,
      logBytes: fixture.logBytes,
      logLines: fixture.logLines,
    });
    const runner = await reachManualLogAnalysis(taskRegistry, fixture.ticketKey);

    expect(runner.pending?.gate).toBe("LOG_ANALYSIS");
    expect(runner.state.nodeIndex).toBe(2);
    expect(runner.output.logFiles).toEqual(["device.log"]);

    taskRegistry.pauseQueue();
    try {
      await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
      runner.queueState = "RUNNING";
      await expect(runner.start()).resolves.toMatchObject({
        phase: "FAILED",
        nodeIndex: 2,
        lastError: expect.stringMatching(/日志累计超过硬上限/),
      });
    } finally {
      taskRegistry.resumeQueue();
      if (
        runner.state.status === "RUNNING" &&
        runner.state.phase !== "FAILED" &&
        runner.state.phase !== "DONE"
      ) {
        runner.abort("test cleanup");
      }
    }
  });

  it("N3 选择 skip 时不读取手动日志", async () => {
    const ticketKey = "MX-915";
    const { registry: taskRegistry } = createLogBudgetRegistry(ticketKey, "manual", {
      downloadedContent: Buffer.from("x".repeat(64)),
      logBytes: { hardLimit: 1 },
      logLines: {},
    });
    const runner = await reachManualLogAnalysis(taskRegistry, ticketKey);

    expect(runner.pending?.gate).toBe("LOG_ANALYSIS");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
    await confirmAutomaticRoute(runner);
    await waitFor(
      () => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM" || runner.state.phase === "FAILED",
    );

    expect(runner.state.phase).not.toBe("FAILED");
    expect(runner.pending?.gate).toBe("SOURCE_LOCATE_CONFIRM");
    expect(runner.output.logAnalysisMode).toBe("skip");
  });

  it("N3 automatic artifact directory replacement fails closed before analysis", async () => {
    const ticketKey = "MX-921";
    const { registry: taskRegistry } = createLogBudgetRegistry(ticketKey, "automatic", {
      logBytes: {},
      logLines: {},
    });
    const runner = await reachAutomaticLogAnalysis(taskRegistry, ticketKey);
    const artifact = runner.output._logArtifact as { directory: string };
    expect(artifact?.directory).toBeTruthy();
    const original = `${artifact.directory}-original`;
    fs.renameSync(artifact.directory, original);
    fs.mkdirSync(artifact.directory, { mode: 0o700 });
    fs.writeFileSync(path.join(artifact.directory, "budget-log.log"), "FATAL injected");

    await expect(
      runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" }),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(runner.pending?.gate).toBe("LOG_ANALYSIS");
    fs.rmSync(original, { recursive: true, force: true });
    fs.rmSync(artifact.directory, { recursive: true, force: true });
  });

  it("N3 skip and inactive abort clean exact automatic private artifacts", async () => {
    const skipKey = "MX-922";
    const { registry: skipRegistry } = createLogBudgetRegistry(skipKey, "automatic", {
      logBytes: {},
      logLines: {},
    });
    const skipRunner = await reachAutomaticLogAnalysis(skipRegistry, skipKey);
    const skippedArtifact = skipRunner.output._logArtifact as { directory: string };
    await skipRunner.decide(skipRunner.pending!.approvalId, "approve", { mode: "skip" });
    expect(fs.existsSync(skippedArtifact.directory)).toBe(false);
    expect(skipRunner.output._logArtifact).toBeUndefined();

    const abortKey = "MX-923";
    const { registry: abortRegistry } = createLogBudgetRegistry(abortKey, "automatic", {
      logBytes: {},
      logLines: {},
    });
    const abortRunner = await reachAutomaticLogAnalysis(abortRegistry, abortKey);
    const abortedArtifact = abortRunner.output._logArtifact as { directory: string };
    abortRunner.abort("test abort");
    expect(fs.existsSync(abortedArtifact.directory)).toBe(false);
    expect(abortRunner.output._logArtifact).toBeUndefined();
  });

  it("recovery blocks an automatic LOG_ANALYSIS checkpoint whose private artifact is replaced", async () => {
    const ticketKey = "MX-924";
    const { registry: taskRegistry } = createLogBudgetRegistry(ticketKey, "automatic", {
      logBytes: {},
      logLines: {},
    });
    const runner = await reachAutomaticLogAnalysis(taskRegistry, ticketKey);
    const artifact = runner.output._logArtifact as { directory: string };
    const original = `${artifact.directory}-recovery-original`;
    fs.renameSync(artifact.directory, original);
    fs.mkdirSync(artifact.directory, { mode: 0o700 });
    fs.writeFileSync(path.join(artifact.directory, "budget-log.log"), "FATAL replacement");

    const { registry: restarted } = createLogBudgetRegistry(ticketKey, "automatic", {
      logBytes: {},
      logLines: {},
    });
    restarted.restorePersisted();
    const restored = restarted.byTicket(ticketKey)!;
    expect(restored.state.phase).toBe("FAILED");
    expect(restored.output.recovery).toMatchObject({ state: "manual_required" });
    expect(restored.output._logArtifact).toBeUndefined();
    // A mismatched replacement is intentionally left untouched rather than recursively deleted.
    expect(fs.existsSync(artifact.directory)).toBe(true);
    fs.rmSync(original, { recursive: true, force: true });
    fs.rmSync(artifact.directory, { recursive: true, force: true });
  });

  it("N2 手动日志存在性校验拒绝没有合格文件的目录", async () => {
    const ticketKey = "MX-916";
    const { registry: taskRegistry } = createLogBudgetRegistry(ticketKey, "manual", {
      prepareManualDirectory: (manualDir) => {
        fs.mkdirSync(path.join(manualDir, "nested", "archive.log"), { recursive: true });
        fs.writeFileSync(path.join(manualDir, "nested", "README.md"), "not a log");
      },
    });
    const runner = await taskRegistry.create(ticketKey);
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD");

    await expect(
      runner.decide(runner.pending!.approvalId, "approve", { mode: "manual" }),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(runner.pending?.gate).toBe("LOG_DOWNLOAD");
    expect(runner.output.logFiles).toBeUndefined();
  });

  it("N2 手动日志目录消失时保留 E_NOT_FOUND，而不是改写为 E_VALIDATION", async () => {
    const ticketKey = "MX-917";
    const { registry: taskRegistry } = createLogBudgetRegistry(ticketKey, "manual");
    const runner = await taskRegistry.create(ticketKey);
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD");

    fs.rmSync(path.join(dir, `downloads-log-budget-manual-${ticketKey}`, ticketKey), {
      recursive: true,
      force: true,
    });
    await expect(
      runner.decide(runner.pending!.approvalId, "approve", { mode: "manual" }),
    ).rejects.toMatchObject({ code: "E_NOT_FOUND" });
    expect(runner.pending?.gate).toBe("LOG_DOWNLOAD");
    expect(runner.output.logFiles).toBeUndefined();
  });

  it("N2 手动日志拒绝指向任务目录外部的任务根符号链接", async () => {
    const ticketKey = "MX-918";
    const external = path.join(dir, `external-logs-${ticketKey}`);
    fs.mkdirSync(external, { recursive: true });
    fs.writeFileSync(path.join(external, "external.log"), "FATAL external content");
    const { registry: taskRegistry } = createLogBudgetRegistry(ticketKey, "manual", {
      prepareManualDirectory: (manualDir) => {
        fs.rmSync(manualDir, { recursive: true, force: true });
        fs.symlinkSync(external, manualDir, "dir");
      },
    });
    const runner = await taskRegistry.create(ticketKey);
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD");

    await expect(
      runner.decide(runner.pending!.approvalId, "approve", { mode: "manual" }),
    ).rejects.toMatchObject({ code: "E_VALIDATION" });
    expect(runner.pending?.gate).toBe("LOG_DOWNLOAD");
    expect(runner.output.logFiles).toBeUndefined();
  });

  it("N5 多文件证据仅引用实际包含信号的保留行", async () => {
    const ticketKey = "MX-919";
    const { registry: taskRegistry, taskLogs } = createLogBudgetRegistry(ticketKey, "manual", {
      logBytes: {},
      logLines: {},
      prepareManualDirectory: (manualDir) => {
        fs.writeFileSync(path.join(manualDir, "a.log"), "first file has no analyzer signal\n");
        fs.writeFileSync(
          path.join(manualDir, "b.log"),
          [
            "second file preface",
            "still no signal",
            "FATAL NullPointerException HTTP 503 at src/Main.java:42",
          ].join("\n"),
        );
      },
    });
    const runner = await reachManualLogAnalysis(taskRegistry, ticketKey);

    expect(runner.pending?.gate).toBe("LOG_ANALYSIS");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
    await waitFor(() => taskLogs.queryEvidence(runner.state.id).total === 4);

    const rows = taskLogs.queryEvidence(runner.state.id).rows;
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "exception", exceptionType: "NullPointerException" }),
        expect.objectContaining({ type: "error", errorCode: "HTTP 503" }),
        expect.objectContaining({ type: "keyword", excerpt: expect.stringContaining("FATAL") }),
        expect.objectContaining({
          type: "stack",
          excerpt: expect.stringContaining("src/Main.java:42"),
        }),
      ]),
    );
    expect(rows.every((row) => row.sourceFile === "b.log" && row.line === 3)).toBe(true);
    expect(rows).not.toContainEqual(expect.objectContaining({ sourceFile: "a.log", line: 1 }));
  });

  it("N5 持久化使用分析器提供的精确来源，不以子串猜测文件或行号", async () => {
    const ticketKey = "MX-920";
    const { registry: taskRegistry, taskLogs } = createLogBudgetRegistry(ticketKey, "manual", {
      logBytes: {},
      logLines: {},
      prepareManualDirectory: (manualDir) => {
        fs.writeFileSync(path.join(manualDir, "a.log"), "prefixMain.kt:42suffix\n");
        fs.writeFileSync(path.join(manualDir, "b.log"), "at Main.kt:42\n");
      },
    });
    const runner = await reachManualLogAnalysis(taskRegistry, ticketKey);

    await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
    await waitFor(() => taskLogs.queryEvidence(runner.state.id).total === 2);

    const mainFrame = taskLogs
      .queryEvidence(runner.state.id)
      .rows.find((row) => row.type === "stack" && row.excerpt === "Main.kt:42");
    expect(mainFrame).toMatchObject({ sourceFile: "b.log", line: 1 });
  });

  it("N5 自动与手动日志路径共用 aggregate 预算，并仅持久化有界片段", async () => {
    const automatic = await analyzeBudgetedLogs("automatic");
    const manual = await analyzeBudgetedLogs("manual");

    for (const result of [automatic, manual]) {
      expect(result.file).toMatchObject({ lineCount: expect.any(Number) });
      expect(result.file.sourceFile).toMatch(/\.log$/);
      expect(result.file.lineCount).toBeLessThanOrEqual(20_000);
      expect(result.first.lines.map((line) => line.text).join("\n")).toContain("HEAD-");
      expect(result.last.lines.map((line) => line.text).join("\n")).toContain("TAIL-");
      expect(result.evidence.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "exception", exceptionType: "NullPointerException" }),
        ]),
      );
      expect(result.runner.output.evidence).toMatchObject({
        summary: expect.stringContaining("软限"),
      });
    }
    expect(automatic.file.lineCount).toBe(manual.file.lineCount);
  }, 30_000);
  it("开始→自动节点→G1 等待方案审批", async () => {
    const searchRanked = vi.spyOn(cases, "searchRanked");
    const runner = await registry.create("MX-1");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    expect(runner.pending?.approvalId).toBeTruthy();
    // 在停到门禁的同一时刻落完整检查点；重启后流程页据此还原当前等待节点与已走节点。
    const checkpoint = tasks.get(runner.state.id);
    expect(checkpoint).toMatchObject({
      phase: runner.state.phase,
      queue_state: runner.queueState,
      node_index: runner.state.nodeIndex,
      pending_json: JSON.stringify(runner.pending),
    });
    expect(JSON.parse(checkpoint?.output_json ?? "{}")).toMatchObject({ ticket: { key: "MX-1" } });
    expect(runner.output.ticket).toMatchObject({ key: "MX-1" });
    expect(runner.output.evidence).toBeDefined();
    expect(runner.output.caseMemory).toEqual([
      expect.objectContaining({ id: "case-builtin-test" }),
    ]);
    expect(runner.output.arbitration).toMatchObject({ caseIds: ["case-builtin-test"] });
    expect(searchRanked).toHaveBeenCalledWith(expect.any(String), { topK: 3, threshold: 0.6 });
    searchRanked.mockRestore();
    expect(runner.output.agentRuntime).toMatchObject({
      runId: `runtime-${runner.state.id}`,
      threadId: `thread-${runner.state.id}`,
      metadata: {
        model: "codex-model-v1",
        cliVersion: "codex-cli 1.2.3",
        gitHead: "d".repeat(40),
      },
    });
    expect(JSON.parse(checkpoint?.output_json ?? "{}").agentRuntime).toMatchObject({
      metadata: {
        model: "codex-model-v1",
        cliVersion: "codex-cli 1.2.3",
        gitHead: "d".repeat(40),
      },
    });
    expect(events.some((e) => e.topic === "task.node" && e.payload.nodeId === "N1 拉取工单")).toBe(
      true,
    );
    expect(events.some((e) => e.topic === "task.waiting_human")).toBe(true);
  });

  it("caseInjectionCount budget caps production case recall", async () => {
    configuredCaseRecallTopK = 1;
    const searchRanked = vi.spyOn(cases, "searchRanked");
    try {
      const runner = await registry.create("MX-CASE-BUDGET");
      await skipLogsForSourceLocation(runner);
      await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
      expect(searchRanked).toHaveBeenCalledWith(expect.any(String), { topK: 1, threshold: 0.6 });
      runner.abort("budget test complete");
    } finally {
      searchRanked.mockRestore();
      configuredCaseRecallTopK = undefined;
    }
  });

  it("G1 批准 → G2 → G3 → 验证 → G4 逐级推进", async () => {
    const runner = registry.byTicket("MX-1");
    expect(runner).toBeDefined();
    // G1 批准
    await runner!.decide(runner!.pending!.approvalId, "approve", undefined, "方案 OK");
    await waitFor(() => runner!.state.phase === "COMMITTED" && runner!.pending?.gate === "G2");
    // G2 批准
    await runner!.decide(runner!.pending!.approvalId, "approve", undefined, "确认提交");
    await waitFor(() => runner!.state.phase === "RESOLVED_LOCAL" && runner!.pending?.gate === "G3");
    // G3 批准
    await runner!.decide(runner!.pending!.approvalId, "approve", undefined, "确认推送");
    await waitFor(() => runner!.state.phase === "VERIFIED" && runner!.pending?.gate === "VERIFY");
    // 人工验证通过
    await runner!.decide(runner!.pending!.approvalId, "approve");
    await waitFor(() => runner!.state.phase === "TRANSITIONING" && runner!.pending?.gate === "G4");
    // G4 走单（带表单参数）
    await runner!.decide(runner!.pending!.approvalId, "approve", {
      transitionId: "21",
      resolution: "Fixed",
      comment: "修复完成",
    });
    await waitFor(() => runner!.state.phase === "DONE");
    expect(transitionCalls).toHaveLength(1);
    expect(transitionCalls[0]).toMatchObject({ key: "MX-1", transitionId: "21" });
    expect(runner!.output.walkOrder).toMatchObject({ status: "Resolved" });
    // 任务入库，并蒸馏为不含原始日志/宿主路径的长期案例。
    expect(tasks.get(runner!.state.id)?.phase).toBe("DONE");
    const distilled = cases.search("初始化修复", 10).find((item) => item.source === "auto");
    expect(distilled).toMatchObject({
      outcome: "verified",
      quality: 3,
      status: "active",
      routeDecision: { primary: ["test-agent"] },
    });
    expect(distilled?.evidenceSignature).toMatch(/^[0-9a-f]{64}$/);
    expect([distilled?.summary, distilled?.rootCause, distilled?.solution].join(" ")).not.toMatch(
      /alice|github_pat_|AKIA1234567890ABCDEF|eyJhbGci|VerySecretValue|private\.log|corp-fs|raw\.log/i,
    );
    expect([distilled?.summary, distilled?.rootCause, distilled?.solution].join(" ")).toContain(
      "[REDACTED]",
    );
    const taskAudit = audit.query({ taskId: runner!.state.id });
    expect(taskAudit.map((row) => row.action)).toEqual(
      expect.arrayContaining(["case.recalled", "case.saved", "agent.arbitrated"]),
    );
    expect(JSON.parse(taskAudit.find((row) => row.action === "case.saved")!.payload)).toMatchObject(
      {
        quality: 3,
        qualityDelta: 3,
        firstPassG1: true,
        validationPassed: true,
        redactions: expect.any(Number),
      },
    );
  });

  it("验证驳回会惩罚已召回案例、排除负质量案例并保留审计", async () => {
    cases.seed([
      {
        id: "case-verify-rejection",
        summary: "工单MX-2 Bug 人工确认不需要日志 根据测试步骤 描述直接进入源码定位",
        rootCause: "历史判断",
        solution: "历史方案",
        outcome: "verified",
        tags: ["test-agent"],
        evidenceSignature: "verify-rejection",
        category: "test-agent",
        routeDecision: { primary: ["test-agent"] },
        quality: 1,
        source: "builtin",
        createdAt: "2026-01-02T00:00:00.000Z",
      },
      {
        id: "case-verify-unattributed",
        summary: "工单MX-2 Bug 人工确认不需要日志 根据测试步骤 描述直接进入源码定位",
        rootCause: "另一条历史判断",
        solution: "另一条历史方案",
        outcome: "verified",
        tags: ["test-agent"],
        evidenceSignature: "verify-unattributed",
        category: "test-agent",
        routeDecision: { primary: ["test-agent"] },
        quality: 3,
        source: "builtin",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
    const runner = await registry.create("MX-2");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "COMMITTED" && runner.pending?.gate === "G2");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "RESOLVED_LOCAL" && runner.pending?.gate === "G3");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "VERIFIED" && runner.pending?.gate === "VERIFY");
    // 验证不通过 → 回 ANALYZING（FSM 回退路径）
    await runner.decide(
      runner.pending!.approvalId,
      "reject",
      {
        recallAttribution: {
          caseId: "case-verify-rejection",
          failure: "misleading_solution",
        },
      },
      "案例建议导致验证失败",
    );
    await waitFor(
      () => runner.pending?.gate === "ROUTE_CONFIRM" || runner.state.phase === "FAILED",
    );
    expect(runner.state.phase).not.toBe("FAILED");
    expect(cases.get("case-verify-rejection")).toMatchObject({ quality: -1, status: "excluded" });
    expect(cases.get("case-verify-unattributed")).toMatchObject({
      quality: 3,
      status: "active",
    });
    const rejectionAudit = audit.query({ taskId: runner.state.id });
    expect(rejectionAudit.map((row) => row.action)).toEqual(
      expect.arrayContaining(["gate.rejected", "case.excluded"]),
    );
    expect(
      JSON.parse(rejectionAudit.find((row) => row.action === "case.excluded")!.payload),
    ).toMatchObject({
      caseId: "case-verify-rejection",
      quality: -1,
      delta: -2,
      attribution: {
        caseId: "case-verify-rejection",
        failure: "misleading_solution",
      },
      selectedAgentId: "test-agent",
      influence: {
        caseId: "case-verify-rejection",
        match: "route_primary",
        score: 1,
      },
    });
    expect(rejectionAudit.some((row) => row.action === "case.saved")).toBe(false);
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    expect(runner.state.phase).toBe("PLAN_READY");
    expect(runner.output.caseMemory).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "case-verify-rejection" })]),
    );
  });

  it("未提供结构化 recall 归因时不惩罚已召回案例", async () => {
    cases.seed([
      {
        id: "case-no-recall-attribution",
        summary: "工单MX-CASE-NO-ATTR Bug 人工确认不需要日志 根据测试步骤 描述直接进入源码定位",
        rootCause: "历史判断",
        solution: "历史方案",
        outcome: "verified",
        tags: ["test-agent"],
        evidenceSignature: "no-recall-attribution",
        category: "test-agent",
        routeDecision: { primary: ["test-agent"] },
        quality: 1,
        source: "builtin",
        createdAt: "2026-01-03T00:00:00.000Z",
      },
    ]);
    const runner = await registry.create("MX-CASE-NO-ATTR");
    await advanceToVerification(runner);
    await runner.decide(runner.pending!.approvalId, "reject", undefined, "测试未通过");
    await waitFor(
      () => runner.pending?.gate === "ROUTE_CONFIRM" || runner.state.phase === "FAILED",
    );

    expect(cases.get("case-no-recall-attribution")).toMatchObject({
      quality: 1,
      status: "active",
    });
    const rejectionAudit = audit.query({ taskId: runner.state.id });
    expect(rejectionAudit.map((row) => row.action)).toEqual(
      expect.arrayContaining(["gate.rejected", "case.attribution.unverified"]),
    );
    expect(rejectionAudit.map((row) => row.action)).not.toEqual(
      expect.arrayContaining(["case.downgraded", "case.excluded", "case.needs_review"]),
    );
    expect(
      JSON.parse(
        rejectionAudit.find((row) => row.action === "case.attribution.unverified")!.payload,
      ),
    ).toMatchObject({
      reason: "no_recall_attribution",
      selectedAgentId: "test-agent",
    });
  });

  it("无胜出决策影响证据的归因最多将案例标记为待复核", async () => {
    cases.seed([
      {
        id: "case-uncertain-attribution",
        summary: "工单MX-CASE-UNCERTAIN Bug 人工确认不需要日志 根据测试步骤 描述直接进入源码定位",
        rootCause: "历史判断",
        solution: "历史方案",
        outcome: "verified",
        tags: ["other-agent"],
        evidenceSignature: "uncertain-attribution",
        category: "other-agent",
        routeDecision: { primary: ["other-agent"] },
        quality: 3,
        source: "builtin",
        createdAt: "2026-01-04T00:00:00.000Z",
      },
    ]);
    const runner = await registry.create("MX-CASE-UNCERTAIN");
    await advanceToVerification(runner);
    await runner.decide(runner.pending!.approvalId, "reject", {
      recallAttribution: {
        caseId: "case-uncertain-attribution",
        failure: "not_applicable",
      },
    });
    await waitFor(
      () => runner.pending?.gate === "ROUTE_CONFIRM" || runner.state.phase === "FAILED",
    );

    expect(cases.get("case-uncertain-attribution")).toMatchObject({
      quality: 3,
      status: "needs_review",
      reviewRequired: true,
    });
    const rejectionAudit = audit.query({ taskId: runner.state.id });
    expect(rejectionAudit.map((row) => row.action)).toEqual(
      expect.arrayContaining(["case.needs_review"]),
    );
    expect(
      JSON.parse(rejectionAudit.find((row) => row.action === "case.needs_review")!.payload),
    ).toMatchObject({
      caseId: "case-uncertain-attribution",
      quality: 3,
      attribution: {
        caseId: "case-uncertain-attribution",
        failure: "not_applicable",
      },
      reason: "no_durable_selected_decision_influence",
    });
    expect(rejectionAudit.map((row) => row.action)).not.toEqual(
      expect.arrayContaining(["case.downgraded", "case.excluded"]),
    );
  });

  it("仅含敏感 completion 内容时拒绝蒸馏而不写入案例", async () => {
    const runner = await registry.create("MX-CASE-UNSAFE");
    await completeVerifiedTask(runner);

    const taskAudit = audit.query({ taskId: runner.state.id });
    expect(taskAudit.map((row) => row.action)).toEqual(expect.arrayContaining(["case.rejected"]));
    expect(taskAudit.some((row) => row.action === "case.saved")).toBe(false);
    expect(
      JSON.parse(taskAudit.find((row) => row.action === "case.rejected")!.payload),
    ).toMatchObject({
      reason: "unsafe_or_incomplete_completion_summary",
      source: "auto",
    });
  });

  it("G1 驳回任务置失败；重试回 QUERYING", async () => {
    const runner = await registry.create("MX-3");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    await runner.decide(runner.pending!.approvalId, "reject", undefined, "方案不可行");
    expect(runner.state.phase).toBe("FAILED");
    runner.retry();
    await confirmAutomaticRoute(runner);
    await waitFor(
      () => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM" || runner.state.phase === "FAILED",
    );
    expect(runner.state.phase).not.toBe("FAILED");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "PLAN_READY");
    expect(runner.state.status).toBe("RUNNING");
  });

  it("重试新 generation 清除旧路由、人工改派和路由派生分析", async () => {
    const runner = await registry.create("MX-ROUTE-RETRY");
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
    await waitFor(() => runner.pending?.gate === "ROUTE_CONFIRM");
    await runner.overrideRoute(["test-agent"]);
    await waitFor(() => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "G1");
    await runner.decide(runner.pending!.approvalId, "reject", undefined, "retry route generation");
    expect(runner.state.phase).toBe("FAILED");

    registry.pauseQueue();
    try {
      runner.retry();
      expect(runner.output).toMatchObject({ runGeneration: 1 });
      for (const key of [
        "route",
        "routeOverride",
        "agentResults",
        "agentResult",
        "arbitration",
        "suspects",
        "caseMemory",
      ]) {
        expect(runner.output).not.toHaveProperty(key);
      }
      const persisted = JSON.parse(tasks.get(runner.state.id)!.output_json) as Record<
        string,
        unknown
      >;
      expect(persisted.runGeneration).toBe(1);
      expect(persisted).not.toHaveProperty("routeOverride");
      expect(persisted).not.toHaveProperty("agentResult");
    } finally {
      registry.resumeQueue();
    }

    await waitFor(() => runner.pending?.gate === "ROUTE_CONFIRM");
    expect(runner.output.route).toMatchObject({
      agents: ["test-agent"],
      source: "l1",
      generation: 1,
    });
    expect(runner.output.routeOverride).toBeUndefined();
  });

  it("同 generation 副作用对账重试保留人工路由和路由派生状态", async () => {
    const runner = await registry.create("MX-ROUTE-RECONCILE");
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
    await waitFor(() => runner.pending?.gate === "ROUTE_CONFIRM");
    await runner.overrideRoute(["test-agent"]);
    await waitFor(() => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "G1");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "G2");
    expect(tasks.effects(runner.state.id, 0).length).toBeGreaterThan(0);
    await runner.decide(
      runner.pending!.approvalId,
      "reject",
      undefined,
      "reconcile current effect",
    );
    expect(runner.state.phase).toBe("FAILED");

    const route = structuredClone(runner.output.route);
    const routeOverride = structuredClone(runner.output.routeOverride);
    const agentResult = structuredClone(runner.output.agentResult);
    registry.pauseQueue();
    try {
      runner.retry();
      expect(runner.output.runGeneration).toBe(0);
      expect(runner.output.route).toEqual(route);
      expect(runner.output.routeOverride).toEqual(routeOverride);
      expect(runner.output.agentResult).toEqual(agentResult);
      expect(JSON.parse(tasks.get(runner.state.id)!.output_json)).toMatchObject({
        runGeneration: 0,
        route,
        routeOverride,
        agentResult,
      });
    } finally {
      registry.resumeQueue();
      await waitFor(() => !runner.isRunning);
      runner.abort("test cleanup after same-generation reconciliation");
      await waitFor(() => runner.state.status === "ABORTED");
    }
  });

  it("TaskRunner 独占持久 route audit，且 actor 精确", async () => {
    const runner = await registry.create("MX-ROUTE-AUDIT");
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
    await waitFor(() => runner.pending?.gate === "ROUTE_CONFIRM");

    expect(audit.query({ taskId: runner.state.id, action: "route.decision" })).toEqual([
      expect.objectContaining({ actor: "system" }),
    ]);

    await runner.overrideRoute(["test-agent"]);
    expect(audit.query({ taskId: runner.state.id, action: "route.decision" })).toHaveLength(1);
    expect(audit.query({ taskId: runner.state.id, action: "route.overridden" })).toEqual([
      expect.objectContaining({ actor: "human" }),
    ]);
  });

  it("仅在人工改派任务验证并成功完成后提交跨任务路由偏好", async () => {
    routePreferenceCommits.mockClear();

    const failed = await registry.create("MX-ROUTE-PREF-FAILED");
    await waitFor(() => failed.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await failed.decide(failed.pending!.approvalId, "approve", { mode: "skip" });
    await waitFor(() => failed.pending?.gate === "ROUTE_CONFIRM");
    await failed.overrideRoute(["test-agent"]);
    await waitFor(() => failed.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    await failed.decide(failed.pending!.approvalId, "approve");
    await waitFor(() => failed.pending?.gate === "G1");
    await failed.decide(failed.pending!.approvalId, "reject", undefined, "override task failed");
    expect(failed.state.phase).toBe("FAILED");
    expect(routePreferenceCommits).not.toHaveBeenCalled();

    const successful = await registry.create("MX-ROUTE-PREF-SUCCESS");
    await waitFor(() => successful.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await successful.decide(successful.pending!.approvalId, "approve", { mode: "skip" });
    await waitFor(() => successful.pending?.gate === "ROUTE_CONFIRM");
    await successful.overrideRoute(["test-agent"]);
    await waitFor(() => successful.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    await successful.decide(successful.pending!.approvalId, "approve");
    await waitFor(() => successful.pending?.gate === "G1");
    await successful.decide(successful.pending!.approvalId, "approve");
    await waitFor(() => successful.pending?.gate === "G2");
    await successful.decide(successful.pending!.approvalId, "approve");
    await waitFor(() => successful.pending?.gate === "G3");
    await successful.decide(successful.pending!.approvalId, "approve");
    await waitFor(() => successful.pending?.gate === "VERIFY");
    expect(routePreferenceCommits).not.toHaveBeenCalled();

    await successful.decide(successful.pending!.approvalId, "approve");
    await waitFor(() => successful.pending?.gate === "G4");
    expect(routePreferenceCommits).not.toHaveBeenCalled();
    await successful.decide(successful.pending!.approvalId, "approve", {
      transitionId: "21",
      resolution: "Fixed",
      comment: "verified override success",
    });
    await waitFor(() => successful.state.phase === "DONE");
    expect(routePreferenceCommits).toHaveBeenCalledTimes(1);
    expect(routePreferenceCommits).toHaveBeenCalledWith(
      successful.state.id,
      "test-agent",
      expect.any(Array),
      "DONE",
    );
  });

  it("完成后偏好提交失败不改变已持久化的 DONE 状态", async () => {
    routePreferenceCommits.mockReset();
    routePreferenceCommits.mockImplementationOnce(() => {
      throw new Error("route preference store unavailable");
    });
    const runner = await registry.create("MX-ROUTE-PREF-COMMIT-FAIL");

    await completeManualOverrideTask(runner);

    expect(runner.state.phase).toBe("DONE");
    expect(tasks.get(runner.state.id)?.phase).toBe("DONE");
    expect(
      audit.query({ taskId: runner.state.id, action: "route.preference_commit_failed" }),
    ).toEqual([expect.objectContaining({ actor: "system" })]);
  });

  it("完成后案例蒸馏失败不提交偏好或改变已持久化的 DONE 状态", async () => {
    routePreferenceCommits.mockReset();
    const distill = vi.spyOn(cases, "distill").mockImplementationOnce(() => {
      throw new Error("case store unavailable");
    });
    try {
      const runner = await registry.create("MX-ROUTE-CASE-DISTILL-FAIL");

      await completeManualOverrideTask(runner);

      expect(runner.state.phase).toBe("DONE");
      expect(tasks.get(runner.state.id)?.phase).toBe("DONE");
      expect(routePreferenceCommits).not.toHaveBeenCalled();
      expect(audit.query({ taskId: runner.state.id, action: "case.distillation_failed" })).toEqual([
        expect.objectContaining({ actor: "system" }),
      ]);
    } finally {
      distill.mockRestore();
    }
  });

  it("节点执行中拒绝人工改派，且不写入持久化路由", async () => {
    const race = createBlockingN1Registry("MX-ROUTE-RACE");
    const runner = await race.registry.create("MX-ROUTE-RACE");
    await waitFor(() => race.calls() === 1);

    await expect(runner.overrideRoute(["test-agent"])).rejects.toThrow(
      "节点仍在执行，不能人工改派",
    );
    expect(runner.output.routeOverride).toBeUndefined();
    expect(JSON.parse(tasks.get(runner.state.id)!.output_json)).not.toHaveProperty("routeOverride");

    race.resolveFirst(fakeTicket("MX-ROUTE-RACE"));
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
  });

  it("并发暂停/恢复保留 N1 single-flight，不重发未结束请求", async () => {
    const race = createBlockingN1Registry("MX-PAUSE-RESUME");
    const runner = await race.registry.create("MX-PAUSE-RESUME");
    await waitFor(() => race.calls() === 1);
    const flight = runner.start();
    expect(runner.start()).toBe(flight);
    runner.pause();
    expect(runner.state.status).toBe("RUNNING");
    expect(runner.isRunning).toBe(true);
    await Promise.all([runner.resume(), runner.resume()]);
    expect(race.calls()).toBe(1);
    race.resolveFirst(fakeTicket("MX-PAUSE-RESUME"));
    await flight;
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    expect(race.calls()).toBe(1);
    expect(runner.state).toMatchObject({ phase: "FETCHED", nodeIndex: 1, status: "RUNNING" });
  });

  it("暂停等节点完成并保留下一个检查点，恢复不重跑已完成节点", async () => {
    const race = createBlockingN1Registry("MX-PAUSE-WAIT");
    const runner = await race.registry.create("MX-PAUSE-WAIT");
    await waitFor(() => race.calls() === 1);
    const flight = runner.start();
    runner.pause();
    expect(runner.queueState).toBe("RUNNING");
    race.resolveFirst(fakeTicket("MX-PAUSE-WAIT"));
    await flight;
    expect(runner.state).toMatchObject({ phase: "FETCHED", nodeIndex: 1, status: "PAUSED" });
    expect(runner.queueState).toBe("PAUSED_BY_USER");
    await runner.resume();
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    expect(race.calls()).toBe(1);
  });

  it("中止等待 N1 结束，未结束不能重试；结束后重试单次入队", async () => {
    const race = createBlockingN1Registry("MX-ABORT-RETRY");
    const runner = await race.registry.create("MX-ABORT-RETRY");
    await waitFor(() => race.calls() === 1);
    const flight = runner.start();
    runner.abort("用户中止");
    expect(() => runner.retry()).toThrow(/仍在执行/);
    await expect(runner.resume()).rejects.toThrow(/中止/);
    expect(race.calls()).toBe(1);
    race.resolveFirst(fakeTicket("MX-ABORT-RETRY"));
    await flight;
    expect(runner.state.status).toBe("ABORTED");
    runner.retry();
    expect(() => runner.retry()).toThrow();
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    expect(race.calls()).toBe(2);
  });
  it("恢复预检期间拒绝继续、审批和调度；人工处理态拒绝通用重试", async () => {
    const runner = await registry.create("MX-RECOVERY-GUARD");
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" && !runner.isRunning);
    const recoveryGeneration = runner.beginRecoveryValidation();
    expect(recoveryGeneration).not.toBeNull();
    expect(runner.isRecoveryChecking).toBe(true);
    await expect(runner.resume()).rejects.toThrow(/恢复预检尚未完成/);
    await expect(
      runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" }),
    ).rejects.toThrow(/恢复预检尚未完成/);

    // Defence in depth: an invalid scheduler state cannot start a preflight-held runner.
    runner.state.status = "RUNNING";
    runner.queueState = "RUNNING";
    await runner.start();
    expect(runner.isRunning).toBe(false);
    expect(runner.pending?.gate).toBe("LOG_DOWNLOAD_DECISION");

    runner.blockRecovery(new Error("workspace replaced"), recoveryGeneration!);
    expect(runner.state.phase).toBe("FAILED");
    expect(runner.output.recovery).toMatchObject({ state: "manual_required" });
    expect(() => runner.retry()).toThrow(/恢复已转人工处理/);
    runner.completeRecoveryValidation(recoveryGeneration!);
    expect(runner.output.recovery).toMatchObject({ state: "manual_required" });
  });

  it("事件与审计可回溯", () => {
    const rows = audit.query({ taskId: registry.list()[0]?.state.id ?? "" });
    expect(rows.length).toBeGreaterThan(0);
    const topics = new Set(events.map((e) => e.topic));
    expect(topics.has("task.state_changed")).toBe(true);
    expect(topics.has("task.node")).toBe(true);
  });
});

// —— S18 验收：切换 commit skill 后提交格式变化 ——
import { SkillStore } from "@jira/skill-engine";
import type { SkillManifest } from "@jira/skill-engine";

describe("TaskRunner commit skill 渲染（S18 验收）", () => {
  const skillDir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-skill-runner-"));
  const skillStore = new SkillStore({
    userDir: path.join(skillDir, "user"),
    stateFile: path.join(skillDir, "state.json"),
  });
  const registry2 = new TaskRegistry({
    tickets,
    tasks,
    audit,
    gate,
    jira: fakeJira,
    workflow,
    downloadRoot: path.join(dir, "downloads"),
    sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
    agentExecution: testAgentExecution,
    repairWorkspace: testRepairWorkspace,
    validationCommands: () => [{ command: "test" }],
    validationRunner: testValidationRunner,
    onEvent: (topic, payload) =>
      events.push({ topic, payload: payload as Record<string, unknown> }),
    upsertTicket: (t) =>
      tickets.upsert({
        ...t,
        components: JSON.stringify(t.components),
        labels: JSON.stringify(t.labels),
        fix_versions: JSON.stringify(t.fixVersions),
        affects_versions: JSON.stringify(t.affectsVersions),
        description_md: t.descriptionMd,
        created_at: t.createdAt,
        updated_at: t.updatedAt,
      }),
    skillStore,
  });

  async function runToCommit(key: string): Promise<TaskRunner> {
    const runner = await registry2.create(key);
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "COMMITTED" && runner.pending?.gate === "G2");
    // G2 批准后 N11 提交节点执行 commit skill 渲染。
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.state.phase === "RESOLVED_LOCAL" && runner.pending?.gate === "G3");
    return runner;
  }

  async function releaseCommitFixture(runner: TaskRunner): Promise<void> {
    await waitFor(() => !runner.isRunning);
    runner.abort("测试 fixture 清理");
  }

  it("内置 commit.conventional 默认渲染 fix(JIRA-KEY): 前缀", async () => {
    const runner = await runToCommit("MX-10");
    try {
      const commit = runner.output.commit as Record<string, unknown>;
      expect(String(commit.message)).toContain("fix(MX-10)");
      const cs = runner.output.commitSkill as { id: string; ok: boolean };
      expect(cs).toMatchObject({ id: "commit.conventional", ok: true });
    } finally {
      await releaseCommitFixture(runner);
    }
  });

  it("切换默认 commit skill 后提交格式变化（验收）", async () => {
    const custom: SkillManifest = {
      skillManifest: 1,
      id: "commit.team",
      name: "团队提交规范",
      version: "1.0.0",
      bindTo: "n12.commit",
      prompt: "chore: $plan.summary",
      variables: { summary: "$plan.summary" },
      rules: [],
      requiresApproval: true,
    };
    skillStore.save(custom, "user");
    skillStore.setEnabled("commit.team", true);
    skillStore.setDefault("n12.commit", "commit.team");
    let runner: TaskRunner | undefined;
    try {
      runner = await runToCommit("MX-11");
      const commit = runner.output.commit as Record<string, unknown>;
      expect(String(commit.message)).toContain("chore:");
      expect(String(commit.message)).not.toContain("fix(MX-11)");
    } finally {
      if (runner) await releaseCommitFixture(runner);
      // 回退内置默认，不影响后续任务。
      skillStore.setDefault("n12.commit", "commit.conventional");
    }
  });
});

describe("TaskRunner N5 源码配置门禁", () => {
  function createSourceRegistry(
    sources: Array<{ id: string; name: string; path: string }>,
  ): TaskRegistry {
    return new TaskRegistry({
      tickets,
      tasks,
      audit,
      gate: new GateManager(),
      jira: fakeJira,
      workflow,
      downloadRoot: path.join(dir, "downloads"),
      sourceRepositories: () => sources,
      agentExecution: testAgentExecution,
      repairWorkspace: testRepairWorkspace,
      validationCommands: () => [{ command: "test" }],
      validationRunner: testValidationRunner,
      onEvent: () => undefined,
      upsertTicket: (t) =>
        tickets.upsert({
          ...t,
          components: JSON.stringify(t.components),
          labels: JSON.stringify(t.labels),
          fix_versions: JSON.stringify(t.fixVersions),
          affects_versions: JSON.stringify(t.affectsVersions),
          description_md: t.descriptionMd,
          created_at: t.createdAt,
          updated_at: t.updatedAt,
        }),
    });
  }

  it("未配置源码时停在 N5；配置后重新检测才进入 G1", async () => {
    const sources: Array<{ id: string; name: string; path: string }> = [];
    const sourceRegistry = createSourceRegistry(sources);
    const runner = await sourceRegistry.create("MX-SOURCE-1");
    await skipLogsForSourceLocation(runner, false);
    await waitFor(
      () => runner.pending?.gate === "SOURCE_CONFIG" || runner.state.phase === "FAILED",
    );

    expect(runner.state.phase).toBe("ROUTING");
    expect(runner.state.nodeIndex).toBe(4);
    expect(runner.pending?.gate).toBe("SOURCE_CONFIG");
    expect(runner.output.suspects).toBeUndefined();

    const sourcePath = fs.mkdtempSync(path.join(dir, "source-configured-"));
    fs.writeFileSync(path.join(sourcePath, "Main.kt"), "fun main() {}\n");
    sources.push({ id: "configured", name: "已配置源码", path: sourcePath });
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "retry" });
    await waitFor(
      () => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM" || runner.state.phase === "FAILED",
    );
    expect(runner.state.phase).not.toBe("FAILED");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "G1" || runner.state.phase === "FAILED");

    expect(runner.state.phase).not.toBe("FAILED");
    expect(runner.output.sourceRepository).toMatchObject({ id: "configured", path: sourcePath });
  });

  it("源码定位完成后必须人工确认，确认后才进入修复方案", async () => {
    const sourceRegistry = createSourceRegistry([
      { id: "configured-confirm", name: "待确认源码", path: dir },
    ]);
    const runner = await sourceRegistry.create("MX-SOURCE-CONFIRM");
    await skipLogsForSourceLocation(runner, false);
    await waitFor(() => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM");
    expect(runner.state.phase).toBe("LOCATING");
    expect(runner.pending?.payload).toMatchObject({
      title: "确认源码定位结果",
      sourceRepository: { id: "configured-confirm" },
    });
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "G1");
    expect(runner.state.phase).toBe("PLAN_READY");
  });

  it("配置多个源码时停在 N5，必须选择有效源码后继续", async () => {
    const sourceA = fs.mkdtempSync(path.join(dir, "source-a-"));
    const sourceB = fs.mkdtempSync(path.join(dir, "source-b-"));
    fs.writeFileSync(path.join(sourceA, "Main.kt"), "fun main() {}\n");
    fs.writeFileSync(path.join(sourceB, "Main.kt"), "fun main() {}\n");
    const sourceRegistry = createSourceRegistry([
      { id: "app", name: "主应用", path: sourceA },
      { id: "library", name: "基础库", path: sourceB },
    ]);
    const runner = await sourceRegistry.create("MX-SOURCE-2");
    await skipLogsForSourceLocation(runner, false);
    await waitFor(
      () => runner.pending?.gate === "SOURCE_SELECT" || runner.state.phase === "FAILED",
    );

    expect(runner.state.phase).toBe("ROUTING");
    expect(runner.state.nodeIndex).toBe(4);
    expect((runner.pending?.payload as { repositories?: unknown[] }).repositories).toHaveLength(2);
    await expect(
      runner.decide(runner.pending!.approvalId, "approve", { repositoryId: "missing" }),
    ).rejects.toThrow("请选择有效的源码路径");
    expect(runner.pending?.gate).toBe("SOURCE_SELECT");

    await runner.decide(runner.pending!.approvalId, "approve", { repositoryId: "library" });
    await waitFor(
      () => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM" || runner.state.phase === "FAILED",
    );
    expect(runner.state.phase).not.toBe("FAILED");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "G1" || runner.state.phase === "FAILED");

    expect(runner.state.phase).not.toBe("FAILED");
    expect(runner.output.sourceRepository).toMatchObject({ id: "library", path: sourceB });
    expect(tasks.get(runner.state.id)?.source_repos).toBe(JSON.stringify(["library"]));
  });
});

describe("TaskRunner G1 修复方案多轮人机确认", () => {
  it("人工反馈会保留会话并生成新的待确认方案，确认后才进入修复", async () => {
    const runner = await registry.create("MX-DIALOG-1");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");

    const firstApprovalId = runner.pending!.approvalId;
    await runner.decide(firstApprovalId, "approve", {
      action: "revise",
      feedback: "请先确认启动初始化的空指针防护，并补充回归测试范围。",
    });

    expect(runner.state.phase).toBe("PLAN_READY");
    // N6 等待人工时 pipeline 不推进索引；新一轮仍停在同一个方案审批节点。
    expect(runner.state.nodeIndex).toBe(5);
    expect(runner.pending?.gate).toBe("G1");
    expect(runner.pending?.approvalId).not.toBe(firstApprovalId);
    expect(runner.output.plan).toMatchObject({
      revision: 2,
      summary: expect.stringContaining("空指针防护"),
    });
    expect(runner.output.planConversation).toEqual([
      expect.objectContaining({ role: "assistant", revision: 1 }),
      expect.objectContaining({
        role: "human",
        content: "请先确认启动初始化的空指针防护，并补充回归测试范围。",
      }),
      expect.objectContaining({ role: "assistant", revision: 2 }),
    ]);
    expect(tasks.get(runner.state.id)?.output_json ?? "").toContain("空指针防护");
    expect(
      events.some(
        (event) =>
          event.topic === "task.waiting_human" &&
          event.payload.approvalId === runner.pending?.approvalId,
      ),
    ).toBe(true);

    await runner.decide(runner.pending!.approvalId, "approve", { action: "confirm" });
    await waitFor(() => runner.state.phase === "COMMITTED" && runner.pending?.gate === "G2");
  });

  it("提交反馈时必须提供具体内容", async () => {
    const runner = await registry.create("MX-DIALOG-2");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.pending?.gate === "G1");

    await expect(
      runner.decide(runner.pending!.approvalId, "approve", { action: "revise", feedback: "  " }),
    ).rejects.toThrow("请填写对修复方案的反馈");
    expect(runner.pending?.gate).toBe("G1");
  });
});

describe("TaskRunner Agent 分析集成", () => {
  it("N4 路由、N5 源码定位调用已启用 Agent，N6 使用其方案草稿进入 G1", async () => {
    const calls: Array<{
      stage: string;
      agentIds?: string[];
      sourceRepository?: { id: string };
      history?: Array<{ actor: "human" | "ai"; note: string }>;
    }> = [];
    const agentRegistry = new TaskRegistry({
      tickets,
      tasks,
      audit,
      gate,
      jira: fakeJira,
      workflow,
      downloadRoot: path.join(dir, "downloads-agent"),
      sourceRepositories: () => [{ id: "source-agent", name: "Agent 源码", path: dir }],
      agentExecution: {
        async route() {
          calls.push({ stage: "route" });
          return {
            primary: ["checkout-agent"],
            confidence: 0.9,
            reason: "命中结算关键字",
            source: "l1",
            evidenceRefs: ["summary"],
          };
        },
        async analyze(input, agentIds) {
          calls.push({
            stage: "analyze",
            agentIds,
            sourceRepository: input.sourceRepository,
            history: input.history?.map(({ actor, note }) => ({ actor, note })),
          });
          return [
            {
              agentId: "checkout-agent",
              hypotheses: [
                {
                  id: "H-checkout",
                  statement: "结算状态在边界条件下未正确刷新",
                  confidence: 0.88,
                  evidenceRefs: ["summary"],
                  excluded: false,
                },
              ],
              suspects: [
                {
                  repoId: "source-agent",
                  file: "CheckoutViewModel.kt",
                  line: 1,
                  hitBy: "symbol",
                  score: 0.88,
                  evidence: "CheckoutViewModel",
                },
              ],
              planDraft: {
                strategy: "修正结算状态同步",
                summary: "Agent 修复方案：补齐结算成功后的状态刷新。",
                rootCause: "结算状态未刷新",
                files: ["CheckoutViewModel.kt"],
                risk: "需验证重复回调。",
                testPlan: "覆盖成功与重复回调场景。",
                patch: "real checkout patch",
              },
              confidence: 0.88,
              evidenceRefs: ["summary"],
            },
          ];
        },
      },
      onEvent: () => undefined,
      upsertTicket: (t) =>
        tickets.upsert({
          ...t,
          components: JSON.stringify(t.components),
          labels: JSON.stringify(t.labels),
          fix_versions: JSON.stringify(t.fixVersions),
          affects_versions: JSON.stringify(t.affectsVersions),
          description_md: t.descriptionMd,
          created_at: t.createdAt,
          updated_at: t.updatedAt,
        }),
    });

    const runner = await agentRegistry.create("MX-AGENT");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");

    expect(calls).toContainEqual({ stage: "route" });
    expect(calls).toContainEqual({
      stage: "analyze",
      agentIds: ["checkout-agent"],
      sourceRepository: { id: "source-agent", name: "Agent 源码", path: dir },
    });
    expect(runner.output.route).toMatchObject({ agents: ["checkout-agent"] });
    expect(runner.output.agentResult).toMatchObject({ agentId: "checkout-agent" });
    expect(runner.output.hypotheses).toEqual(["结算状态在边界条件下未正确刷新"]);
    expect(runner.output.plan).toMatchObject({
      summary: "Agent 修复方案：补齐结算成功后的状态刷新。",
      files: ["CheckoutViewModel.kt"],
      agentId: "checkout-agent",
    });

    const firstApprovalId = runner.pending!.approvalId;
    await runner.decide(firstApprovalId, "approve", {
      action: "revise",
      feedback: "请增加重复回调和异常回滚的验证。",
    });
    await waitFor(() => runner.pending?.gate === "G1");
    const analyzeCalls = calls.filter((call) => call.stage === "analyze");
    expect(analyzeCalls).toHaveLength(2);
    expect(analyzeCalls[1]).toMatchObject({
      stage: "analyze",
      sourceRepository: { id: "source-agent" },
      history: expect.arrayContaining([
        { actor: "human", note: "请增加重复回调和异常回滚的验证。" },
      ]),
    });
    expect(runner.output.plan).toMatchObject({
      revision: 2,
      summary: "Agent 修复方案：补齐结算成功后的状态刷新。",
    });
    expect(runner.output.planConversation).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "human", content: "请增加重复回调和异常回滚的验证。" }),
      ]),
    );
  });

  it("召回最多三个高相似案例，并以案例相似度影响仲裁胜者", async () => {
    const exactSummary = "工单MX-CASE-ARB Bug 人工确认不需要日志 根据测试步骤 描述直接进入源码定位";
    cases.seed(
      [
        ["case-arb-memory", "memory-agent", "2026-02-05T00:00:00.000Z"],
        ["case-arb-noise-1", "noise-agent-1", "2026-02-04T00:00:00.000Z"],
        ["case-arb-noise-2", "noise-agent-2", "2026-02-03T00:00:00.000Z"],
        ["case-arb-fourth", "noise-agent-3", "2026-02-02T00:00:00.000Z"],
      ].map(([id, agentId, createdAt]) => ({
        id,
        summary: exactSummary,
        rootCause: `历史根因 ${agentId}`,
        solution: `历史方案 ${agentId}`,
        outcome: "verified",
        tags: [agentId],
        evidenceSignature: id,
        category: agentId,
        routeDecision: { primary: [agentId] },
        quality: 3,
        source: "builtin",
        createdAt,
      })),
    );
    cases.seed([
      {
        id: "case-arb-below-threshold",
        summary: "完全无关的案例",
        rootCause: "无关根因",
        solution: "无关方案",
        outcome: "verified",
        tags: ["memory-agent"],
        evidenceSignature: "below-threshold",
        category: "memory-agent",
        routeDecision: { primary: ["memory-agent"] },
        quality: 3,
        source: "builtin",
        createdAt: "2026-02-06T00:00:00.000Z",
      },
    ]);

    const arbitrationRegistry = new TaskRegistry({
      tickets,
      tasks,
      cases,
      audit,
      gate,
      jira: fakeJira,
      workflow,
      downloadRoot: path.join(dir, "downloads-case-arbitration"),
      sourceRepositories: () => [{ id: "source-main", name: "仲裁源码", path: dir }],
      agentExecution: {
        async route() {
          return {
            primary: ["control-agent", "memory-agent"],
            confidence: 0.9,
            reason: "比较同分候选",
            source: "l1",
            evidenceRefs: ["summary"],
          };
        },
        async analyze(input) {
          const result = (agentId: string) => ({
            agentId,
            hypotheses: [
              {
                id: `H-${agentId}`,
                statement: "同等证据假设",
                confidence: 0.8,
                evidenceRefs: ["summary"],
                excluded: false,
              },
            ],
            suspects: [
              {
                repoId: input.sourceRepository?.id ?? "source-main",
                file: "Main.kt",
                line: 1,
                hitBy: "symbol" as const,
                score: 0.8,
                evidence: "Main.main",
              },
            ],
            planDraft: {
              strategy: "同等方案",
              summary: `候选方案 ${agentId}`,
              rootCause: "同等根因",
              files: ["Main.kt"],
              risk: "低",
              testPlan: "同等测试",
              patch: "real test patch",
            },
            confidence: 0.8,
            evidenceRefs: ["summary"],
          });
          return [result("control-agent"), result("memory-agent")];
        },
      },
      onEvent: () => undefined,
      upsertTicket: (t) =>
        tickets.upsert({
          ...t,
          components: JSON.stringify(t.components),
          labels: JSON.stringify(t.labels),
          fix_versions: JSON.stringify(t.fixVersions),
          affects_versions: JSON.stringify(t.affectsVersions),
          description_md: t.descriptionMd,
          created_at: t.createdAt,
          updated_at: t.updatedAt,
        }),
    });

    const runner = await arbitrationRegistry.create("MX-CASE-ARB");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.state.phase === "PLAN_READY" && runner.pending?.gate === "G1");

    expect(runner.output.caseMemory).toEqual([
      expect.objectContaining({ id: "case-arb-memory" }),
      expect.objectContaining({ id: "case-arb-noise-1" }),
      expect.objectContaining({ id: "case-arb-noise-2" }),
    ]);
    expect(runner.output.agentResult).toMatchObject({ agentId: "memory-agent" });
    expect(runner.output.arbitration).toMatchObject({
      caseIds: ["case-arb-memory", "case-arb-noise-1", "case-arb-noise-2"],
      selectedAgentId: "memory-agent",
      selectedCaseInfluences: [
        {
          caseId: "case-arb-memory",
          match: "route_primary",
          score: 1,
        },
      ],
      scores: expect.arrayContaining([
        expect.objectContaining({
          agentId: "memory-agent",
          detail: expect.objectContaining({ caseSimilarity: 1 }),
        }),
        expect.objectContaining({
          agentId: "control-agent",
          detail: expect.objectContaining({ caseSimilarity: 0 }),
        }),
      ]),
    });
    expect(runner.output.arbitration).not.toMatchObject({
      caseIds: expect.arrayContaining(["case-arb-fourth", "case-arb-below-threshold"]),
    });
  });
});

describe("A06 exact repair approval identity", () => {
  function a06Registry() {
    // Earlier suites intentionally retain writers at approval checkpoints. Use a
    // separate source identity so this slice exercises Gate binding, not their lock.
    const sourceRoot = fs.mkdtempSync(path.join(dir, "a06-source-"));
    for (const file of ["Main.kt", "CheckoutViewModel.kt"])
      fs.copyFileSync(path.join(dir, file), path.join(sourceRoot, file));
    return new TaskRegistry({ tickets, tasks, audit, gate, jira: fakeJira, workflow,
      downloadRoot: path.join(dir, "a06-downloads"),
      sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: sourceRoot }],
      repositoryLockRoot: path.join(sourceRoot, ".repository-locks"),
      agentExecution: testAgentExecution, repairWorkspace: testRepairWorkspace,
      validationCommands: () => [{ command: "test" }], validationRunner: testValidationRunner,
      onEvent: () => undefined,
      upsertTicket: t => tickets.upsert({ ...t, components: "[]", labels: "[]", fix_versions: "[]", affects_versions: "[]",
        description_md: t.descriptionMd, created_at: t.createdAt, updated_at: t.updatedAt }),
    });
  }
  it.each(["patch", "files", "repository"])("rejects %s drift from the G1 request before preparing a worktree", async field => {
    const runner = await a06Registry().create(`MX-A06-G1-${field}`);
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.pending?.gate === "G1");
    const approvalId = runner.pending!.approvalId;
    const prepare = vi.spyOn(testRepairWorkspace, "prepare");
    try {
      if (field === "repository") runner.output.sourceRepository = { id: "other", name: "other", path: dir };
      else (runner.output.plan as Record<string, unknown>)[field] = field === "patch" ? "different exact patch" : ["CheckoutViewModel.kt"];
      await runner.decide(approvalId, "approve");
      await waitFor(() => runner.state.phase === "FAILED");
      expect(prepare).not.toHaveBeenCalled();
      expect(gate.get(approvalId)?.status).toBe("approved");
      expect(tasks.effect(runner.state.id, "repair-patch")?.status).toBe("pending");
    } finally { prepare.mockRestore(); }
  });
  it("pins the exact approved patch digest for manual commits too and records G1/G2 consumed proof", async () => {
    const runner = await a06Registry().create("MX-A06-MANUAL-COMMIT");
    await skipLogsForSourceLocation(runner);
    await waitFor(() => runner.pending?.gate === "G1");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "G2");
    const commit = vi.spyOn(testRepairWorkspace, "commit");
    try {
      await runner.decide(runner.pending!.approvalId, "approve");
      await waitFor(() => runner.pending?.gate === "G3");
      expect(commit).toHaveBeenCalledWith(expect.objectContaining({ expectedPatchSha256: "b".repeat(64) }));
      for (const [kind, expectedGate] of [["repair-patch", "G1"], ["commit", "G2"]]) {
        const row = tasks.effect(runner.state.id, kind)!;
        const proof = JSON.parse(row.approval_json!);
        expect(proof).toMatchObject({ gate: expectedGate, businessRunId: runner.state.id, attempt: 0,
          effectRequestHash: approvalPayloadHash(JSON.parse(row.request_json)) });
        expect(gate.get(proof.approvalRef)?.status).toBe("consumed");
      }
    } finally { commit.mockRestore(); runner.abort("A06 proof assertion complete"); }
  });
});
