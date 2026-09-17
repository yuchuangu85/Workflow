// 只配了 Jira MCP（没有 REST 实例）时也能"开始分析"：
// create 用 MCP 取单兜底，N1 走同一个源；N2 无法自动下载时必须等待人工确认。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TaskLogDao, TicketDao } from "@jira/core-storage";
import type { JiraTicket } from "@jira/jira-client";
import { GateManager } from "@jira/task-core";
import { TaskRegistry } from "../src/task-runner";
import type { AgentExecutionService } from "../src/agent-service";

function fakeTicket(key: string): JiraTicket {
  return {
    key,
    title: "工单" + key,
    type: "Bug",
    status: "Open",
    priority: "P1",
    assignee: null,
    reporter: null,
    project: "LAUNCHER",
    components: [],
    labels: [],
    fixVersions: [],
    affectsVersions: [],
    descriptionMd: "文件夹的第二屏应用消失",
    environment: null,
    url: "",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-02T00:00:00.000Z",
  };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mx-mcponly-"));
fs.writeFileSync(path.join(dir, "Main.kt"), "fun main() {}\n");
const db = openDatabase(path.join(dir, "t.db"));
const tickets = new TicketDao(db);
const mcpAgentExecution: AgentExecutionService = {
  async route() {
    return {
      primary: ["mcp-test-agent"],
      confidence: 1,
      reason: "test",
      source: "l1",
      evidenceRefs: ["summary"],
    };
  },
  async analyze(input) {
    const repoId = input.sourceRepository?.id ?? "source-main";
    return [
      {
        agentId: "mcp-test-agent",
        hypotheses: [
          {
            id: "H1",
            statement: "MCP 测试根因",
            confidence: 1,
            evidenceRefs: ["summary"],
            excluded: false,
          },
        ],
        suspects: [
          { repoId, file: "Main.kt", line: 1, hitBy: "symbol", score: 1, evidence: "Main" },
        ],
        planDraft: {
          strategy: "test",
          summary: "MCP 测试方案",
          rootCause: "MCP 测试根因",
          files: ["Main.kt"],
          risk: "low",
          testPlan: "test",
          patch: "test patch",
        },
        confidence: 1,
        evidenceRefs: ["summary"],
      },
    ];
  },
};

function makeRegistry(options: { withSource: boolean }) {
  const getIssue = vi.fn(async (key: string) => fakeTicket(key));
  const taskLogs = new TaskLogDao(db);
  const registry = new TaskRegistry({
    tickets,
    tasks: new TaskDao(db),
    taskLogs,
    audit: new AuditWriter(db),
    gate: new GateManager(),
    // 关键：没有 REST 实例，只有 MCP 取单源。
    jira: undefined,
    ticketSource: options.withSource ? { getIssue } : undefined,
    workflow: undefined,
    downloadRoot: path.join(dir, "downloads"),
    sourceRepositories: () => [{ id: "source-main", name: "测试源码", path: dir }],
    agentExecution: mcpAgentExecution,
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
  return { registry, getIssue, taskLogs };
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error("等待超时");
    await delay(20);
  }
}

afterAll(() => db.close());

describe("仅配置 Jira MCP 时开始分析", () => {
  it("本地无该单也能创建任务：用 MCP 源取单兜底", async () => {
    const { registry, getIssue } = makeRegistry({ withSource: true });

    const runner = await registry.create("LAUNCHER-30001");

    expect(getIssue).toHaveBeenCalledWith("LAUNCHER-30001");
    expect(runner.state.id).toBeTruthy();
    // 工单已补进本地库（task_session 外键依赖）。
    expect(tickets.get("LAUNCHER-30001")).toBeTruthy();
  });

  it("没有 REST 时先确认是否需要日志；选择无需日志后按测试步骤进入源码定位", async () => {
    const { registry } = makeRegistry({ withSource: true });

    const runner = await registry.create("LAUNCHER-30002");
    await waitFor(
      () => runner.pending?.gate === "LOG_DOWNLOAD_DECISION" || runner.state.phase === "FAILED",
    );

    expect(runner.state.phase).toBe("FETCHED");
    expect(runner.state.nodeIndex).toBe(1);
    expect(runner.pending?.gate).toBe("LOG_DOWNLOAD_DECISION");
    expect(String((runner.pending?.payload as { reason?: string }).reason)).toContain(
      "是否需要下载并分析日志",
    );
    expect(runner.output.evidence).toBeUndefined();

    await runner.decide(runner.pending!.approvalId, "approve", { mode: "skip" });
    await waitFor(() => runner.pending?.gate === "ROUTE_CONFIRM" || runner.state.phase === "FAILED");
    expect(runner.pending?.gate).toBe("ROUTE_CONFIRM");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(
      () => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM" || runner.state.phase === "FAILED",
    );
    expect(runner.state.phase).not.toBe("FAILED");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "G1" || runner.state.phase === "FAILED");

    expect(runner.state.phase).not.toBe("FAILED");
    expect(runner.pending?.gate).toBe("G1");
    expect(runner.output.logFiles).toEqual([]);
    expect(runner.output.logDownloadMode).toBe("skip");
    expect(String(runner.output.logSkipReason)).toContain("人工确认不需要日志");
    expect(String((runner.output.evidence as { summary?: string }).summary)).toContain(
      "测试步骤/描述",
    );
  });

  it("已手动下载必须检测到日志才允许从 N2 继续", async () => {
    const { registry, taskLogs } = makeRegistry({ withSource: true });
    const key = "LAUNCHER-30003";
    const runner = await registry.create(key);
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD_DECISION");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "download" });
    await waitFor(() => runner.pending?.gate === "LOG_DOWNLOAD");

    await expect(
      runner.decide(runner.pending!.approvalId, "approve", { mode: "manual" }),
    ).rejects.toThrow("未检测到可分析日志");
    expect(runner.pending?.gate).toBe("LOG_DOWNLOAD");
    expect(runner.state.phase).toBe("FETCHED");
    expect(runner.state.nodeIndex).toBe(1);

    const logDir = path.join(dir, "downloads", key);
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, "manual.log"), "FATAL EXCEPTION: test");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "manual" });
    await waitFor(() => runner.pending?.gate === "LOG_ANALYSIS" || runner.state.phase === "FAILED");
    expect(runner.pending?.gate).toBe("LOG_ANALYSIS");
    await runner.decide(runner.pending!.approvalId, "approve", { mode: "analyze" });
    await waitFor(() => runner.pending?.gate === "ROUTE_CONFIRM" || runner.state.phase === "FAILED");
    expect(runner.pending?.gate).toBe("ROUTE_CONFIRM");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(
      () => runner.pending?.gate === "SOURCE_LOCATE_CONFIRM" || runner.state.phase === "FAILED",
    );
    expect(runner.state.phase).not.toBe("FAILED");
    await runner.decide(runner.pending!.approvalId, "approve");
    await waitFor(() => runner.pending?.gate === "G1" || runner.state.phase === "FAILED");

    expect(runner.state.phase).not.toBe("FAILED");
    expect(runner.output.logDownloadMode).toBe("manual");
    expect(runner.output.logFiles).toContain("manual.log");
    expect((runner.output.evidence as { summary: string }).summary).toContain("FATAL");
    expect(taskLogs.rawLines(runner.state.id, "manual.log", { limit: 1 })).toMatchObject({
      lines: [{ line: 1, text: "FATAL EXCEPTION: test" }],
    });
    expect(taskLogs.queryEvidence(runner.state.id).rows).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "keyword", excerpt: "FATAL" })]),
    );
  });

  it("两个源都没有时给出可操作的错误，而不是静默失败", async () => {
    const { registry } = makeRegistry({ withSource: false });

    await expect(registry.create("LAUNCHER-40001")).rejects.toThrow(
      /本地无工单 LAUNCHER-40001.*Jira MCP/,
    );
  });
});
