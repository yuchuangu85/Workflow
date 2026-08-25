// 只配了 Jira MCP（没有 REST 实例）时也能"开始分析"：
// create 用 MCP 取单兜底，N1 走同一个源，N2 跳过附件下载而不是整条失败。
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@mx/core-storage";
import type { JiraTicket } from "@mx/jira-client";
import { GateManager } from "@mx/task-core";
import { TaskRegistry } from "../src/task-runner";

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
const db = openDatabase(path.join(dir, "t.db"));
const tickets = new TicketDao(db);

function makeRegistry(options: { withSource: boolean }) {
  const getIssue = vi.fn(async (key: string) => fakeTicket(key));
  const registry = new TaskRegistry({
    tickets,
    tasks: new TaskDao(db),
    audit: new AuditWriter(db),
    gate: new GateManager(),
    // 关键：没有 REST 实例，只有 MCP 取单源。
    jira: undefined,
    ticketSource: options.withSource ? { getIssue } : undefined,
    workflow: undefined,
    downloadRoot: path.join(dir, "downloads"),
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
  return { registry, getIssue };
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

  it("没有 REST 也不卡在 N2：跳过附件下载并推进到 G1 审批", async () => {
    const { registry } = makeRegistry({ withSource: true });

    const runner = await registry.create("LAUNCHER-30002");
    await waitFor(() => runner.pending?.gate === "G1" || runner.state.phase === "FAILED");

    expect(runner.state.phase).not.toBe("FAILED");
    expect(runner.pending?.gate).toBe("G1");
    expect(runner.output.logFiles).toEqual([]);
    // 原因记录下来，流程页能看清是"没配 REST"而不是"工单没有日志"。
    expect(String(runner.output.logSkipReason)).toContain("未配置 Jira 实例");
    expect((runner.output.evidence as { summary: string }).summary).toContain("未配置 Jira 实例");
  });

  it("两个源都没有时给出可操作的错误，而不是静默失败", async () => {
    const { registry } = makeRegistry({ withSource: false });

    await expect(registry.create("LAUNCHER-40001")).rejects.toThrow(
      /本地无工单 LAUNCHER-40001.*Jira MCP/,
    );
  });
});
