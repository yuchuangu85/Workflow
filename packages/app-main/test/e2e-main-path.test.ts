// E2E 主路径（S21 验收 + M4 总验收自动化）：双域搜索 → 开始 → G1~G4 审批 → 走单 → 报告导出。
// 真实装配 registerIpcHandlers（mock ipcMain + wiremock Jira http 服务器）。
import * as fs from "fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "os";
import * as path from "path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FileVault, type VaultKeyProtector } from "@jira/core-config";
import { registerIpcHandlers } from "../src/handlers";
import type { JiraTicketSource } from "../src/jira-mcp-source";
import type { AgentExecutionService } from "../src/agent-service";
import type { RepairWorkspace, ValidationRunner } from "../src/repair-runtime";
import type { JiraTicket } from "@jira/jira-client";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "mx-e2e-home-"));
const origHome = process.env.MX_AGENT_HOME;

let server: http.Server;
let baseUrl = "";
const jiraState = { status: "Open" } as { status: string };
const vaultKeyProtector: VaultKeyProtector = {
  name: "e2e-system-keychain",
  protect: (key) => Buffer.concat([Buffer.from("safe:"), key]),
  unprotect: (protectedKey) => protectedKey.subarray(Buffer.from("safe:").length),
};

function jiraTicket(key: string): Record<string, unknown> {
  return {
    key,
    self: "http://jira/rest/api/3/issue/" + key,
    fields: {
      summary: "启动时偶发崩溃",
      issuetype: { name: "Bug" },
      status: { id: jiraState.status, name: jiraState.status },
      priority: { name: "P1" },
      assignee: { displayName: "zhangsan" },
      reporter: { displayName: "lisi" },
      project: { key: "MX" },
      components: [{ name: "启动" }],
      labels: ["crash"],
      fixVersions: [],
      versions: [],
      description: "复现步骤",
      environment: "Android 14",
      attachment: [],
      created: "2026-02-03T00:00:00.000Z",
      updated: "2026-02-04T00:00:00.000Z",
    },
  };
}

function mcpTicket(key: string): JiraTicket {
  return {
    key,
    title: "启动时偶发崩溃",
    type: "Bug",
    status: jiraState.status,
    priority: "P1",
    assignee: "zhangsan",
    reporter: "lisi",
    project: "MX",
    components: ["启动"],
    labels: ["crash"],
    fixVersions: [],
    affectsVersions: [],
    descriptionMd: "复现步骤",
    environment: "Android 14",
    url: `${baseUrl}/browse/${key}`,
    createdAt: "2026-02-03T00:00:00.000Z",
    updatedAt: "2026-02-04T00:00:00.000Z",
  };
}

beforeAll(async () => {
  process.env.MX_AGENT_HOME = home;
  fs.writeFileSync(path.join(home, "Main.kt"), "fun main() {}\n");
  fs.writeFileSync(
    path.join(home, "config.json"),
    JSON.stringify({ version: 1, jira: { instanceUrl: "http://127.0.0.1:0" } }),
  );
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "", "http://x");
    const respond = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/rest/api/2/serverInfo" && req.method === "GET") {
      respond(200, { deploymentType: "Cloud" });
      return;
    }
    if (url.pathname === "/rest/api/3/issue/MX-1" && req.method === "GET") {
      respond(200, jiraTicket("MX-1"));
      return;
    }
    if (url.pathname === "/rest/api/3/issue/MX-1/transitions" && req.method === "GET") {
      respond(200, {
        transitions: [
          { id: "21", name: "Resolve", to: { id: "Resolved", name: "Resolved" } },
          { id: "31", name: "Close", to: { id: "Closed", name: "Closed" } },
        ],
      });
      return;
    }
    if (url.pathname === "/rest/api/3/issue/MX-1/transitions" && req.method === "POST") {
      jiraState.status = "Resolved";
      respond(204, undefined);
      return;
    }
    if (url.pathname === "/rest/api/3/issue/MX-1/comment" && req.method === "GET") {
      respond(200, { comments: [] });
      return;
    }
    if (url.pathname === "/rest/api/3/search/jql" && req.method === "GET") {
      respond(200, { issues: [jiraTicket("MX-1")], isLast: true });
      return;
    }
    if (url.pathname.startsWith("/rest/api/3/issue/")) {
      respond(404, { errorMessages: ["not found"] });
      return;
    }
    respond(500, {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  fs.writeFileSync(
    path.join(home, "config.json"),
    JSON.stringify({
      version: 1,
      // This fixture deliberately has no explicit REST Jira config.
      repositories: [{ id: "e2e-source", name: "E2E Source", kind: "local", path: home }],
    }),
  );
  // PAT 入 vault（凭证不入配置，D8）。
  const vault = new FileVault(path.join(home, "vault"));
  await vault.set("mcp-jira-token", "test-token");
  fs.writeFileSync(path.join(home, "mcp-servers.json"), JSON.stringify({ version: 1, servers: [{
    id: "e2e-jira", name: "Local Jira MCP", enabled: true, transport: "http", url: baseUrl + "/mcp",
    headers: { "X-JIRA-URL": baseUrl, "X-JIRA-TOKEN": "vault://mcp-jira-token" },
  }] }));
  fs.writeFileSync(path.join(home, "jira-mcp.json"), JSON.stringify({ version: 1, serverId: "e2e-jira" }));
});

afterAll(() => {
  server.close();
  if (origHome === undefined) delete process.env.MX_AGENT_HOME;
  else process.env.MX_AGENT_HOME = origHome;
});

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("E2E 主路径（S21）", () => {
  it("MCP-derived REST: 双域搜索 → 开始 → G1~G4 审批 → 走单 → 报告导出", async () => {
    // mock ipcMain 装配真实 handlers
    const handlers = new Map<string, (payload: unknown) => unknown>();
    const ipcMain = {
      handle: (ch: string, fn: (e: unknown, p: unknown) => unknown) => {
        handlers.set(ch, fn as never);
      },
    } as unknown as Electron.IpcMain;
    const events: Array<{ topic: string }> = [];
    const jiraMcpSource = {
      search: async () => [mcpTicket("MX-1")],
      searchPage: async () => ({ issues: [mcpTicket("MX-1")], total: 1, startAt: 0, isLast: true }),
      searchNaturalLanguage: async () => [mcpTicket("MX-1")],
      getIssue: async (key: string) => mcpTicket(key),
    } satisfies JiraTicketSource;
    const agentExecution: AgentExecutionService = {
      async route() { return { primary: ["e2e-agent"], confidence: 1, reason: "e2e", source: "l1", evidenceRefs: ["summary"] }; },
      async analyze(input) {
        const repoId = input.sourceRepository?.id ?? "e2e-source";
        return [{ agentId: "e2e-agent", hypotheses: [{ id: "H1", statement: "E2E 根因", confidence: 1, evidenceRefs: ["summary"], excluded: false }], suspects: [{ repoId, file: "Main.kt", line: 1, hitBy: "symbol", score: 1, evidence: "Main" }], planDraft: { strategy: "E2E", summary: "E2E 修复", rootCause: "E2E 根因", files: ["Main.kt"], risk: "低", testPlan: "E2E", patch: "e2e patch" }, confidence: 1, evidenceRefs: ["summary"] }];
      },
    };
    const repairWorkspace: RepairWorkspace = {
      async prepare(input) { return { repositoryId: input.repository.id, sourcePath: input.repository.path, workspace: home, branch: "fix/e2e", baseHead: "a".repeat(40), remote: "origin", remoteUrl: "file:///test-origin.git" }; },
      async applyPatch() { return { patch: "e2e patch", stat: " Main.kt | 1 +", files: ["Main.kt"], nameStatus: "M\tMain.kt", sha256: "b".repeat(64) }; },
      async diff() { return { patch: "e2e patch", stat: " Main.kt | 1 +", files: ["Main.kt"], nameStatus: "M\tMain.kt", sha256: "b".repeat(64) }; },
      async commit(input) { return { hash: "c".repeat(40), shortHash: "c".repeat(8), subject: input.message.split("\n")[0]!, message: input.message, branch: "fix/e2e" }; },
      async push(input) { return { remote: input.remote, branch: input.branch, commitHash: input.commitHash, pushedAt: new Date().toISOString() }; },
    };
    const validationRunner: ValidationRunner = { async run(input) { return { passed: true, commands: [{ command: "e2e", args: [], cwd: input.cwd, exitCode: 0, durationMs: 1, stdout: "ok", stderr: "", logFile: path.join(home, "e2e.log"), passed: true }] }; } };
    registerIpcHandlers(ipcMain, (topic) => events.push({ topic }), {
      jiraMcpSource,
      agentExecution,
      repairWorkspace,
      validationRunner,
      validationCommands: () => [{ command: "e2e" }],
      vaultKeyProtector,
    });
    const invoke = async <T>(channel: string, payload: unknown): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error("channel 未注册: " + channel);
      return (await fn(undefined, payload)) as T;
    };

    // 1) 双域搜索：Jira 搜索出结果
    const search = await invoke<Array<{ key: string; source: string }>>("ticket.searchJira", {
      mode: "jql",
      projectName: "MX",
      jql: "project=MX ORDER BY updated DESC",
    });
    expect(search.some((r) => r.key === "MX-1" && r.source === "jira")).toBe(true);
    // 本地域（初始为空也可查询）
    const local = await invoke<unknown[]>("ticket.searchLocal", { query: "" });
    expect(Array.isArray(local)).toBe(true);

    // 2) 开始分析 → 自动节点推进到 G1 方案审批
    const { taskId } = await invoke<{ taskId: string }>("task.create", { key: "MX-1" });
    expect(taskId).toBeTruthy();
    const waitPending = async (gate: string): Promise<{ approvalId: string }> => {
      for (let i = 0; i < 200; i += 1) {
        const v = await invoke<{ pending: { approvalId: string; gate: string } | null }>(
          "task.get",
          {
            taskId,
          },
        );
        if (v.pending?.gate === gate) return { approvalId: v.pending.approvalId };
        await delay(20);
      }
      throw new Error("等待审批超时: " + gate);
    };
    const logDecision = await waitPending("LOG_DOWNLOAD_DECISION");
    expect(events.some((e) => e.topic === "task.waiting_human")).toBe(true);
    // 是否下载日志必须人工确认；本 fixture 无附件，确认下载后进入手动下载/无需日志兜底门禁。
    await invoke("task.approve", {
      taskId,
      approvalId: logDecision.approvalId,
      decision: "approve",
      payload: { mode: "download" },
    });
    const logDownload = await waitPending("LOG_DOWNLOAD");
    // 用户确认当前问题无需日志，N3 会根据工单描述生成 evidence 后继续源码定位。
    await invoke("task.approve", {
      taskId,
      approvalId: logDownload.approvalId,
      decision: "approve",
      payload: { mode: "skip" },
    });
    const routeConfirm = await waitPending("ROUTE_CONFIRM");
    await invoke("task.approve", {
      taskId,
      approvalId: routeConfirm.approvalId,
      decision: "approve",
    });
    const sourceConfirm = await waitPending("SOURCE_LOCATE_CONFIRM");
    await invoke("task.approve", {
      taskId,
      approvalId: sourceConfirm.approvalId,
      decision: "approve",
    });
    const g1 = await waitPending("G1");

    // 3) G1 → G2 → G3 → 验证 → G4 逐级批准
    await invoke("task.approve", {
      taskId,
      approvalId: g1.approvalId,
      decision: "approve",
      note: "方案 OK",
    });
    const g2 = await waitPending("G2");
    await invoke("task.approve", { taskId, approvalId: g2.approvalId, decision: "approve" });
    const g3 = await waitPending("G3");
    await invoke("task.approve", { taskId, approvalId: g3.approvalId, decision: "approve" });
    const verify = await waitPending("VERIFY");
    await invoke("task.approve", { taskId, approvalId: verify.approvalId, decision: "approve" });
    const g4 = await waitPending("G4");
    // G4 带走单表单参数（transitionId/resolution/评论）
    await invoke("task.approve", {
      taskId,
      approvalId: g4.approvalId,
      decision: "approve",
      payload: { transitionId: "21", resolution: "Fixed", comment: "修复完成" },
    });

    // 4) 走单成功 → DONE + Jira 状态回查 Resolved
    let phase = "";
    for (let i = 0; i < 200; i += 1) {
      const v = await invoke<{ phase: string; output: { walkOrder?: { status: string } } }>(
        "task.get",
        {
          taskId,
        },
      );
      phase = v.phase;
      if (phase === "DONE") {
        expect(v.output.walkOrder?.status).toBe("Resolved");
        break;
      }
      await delay(20);
    }
    expect(phase).toBe("DONE");
    expect(jiraState.status).toBe("Resolved");

    // 5) 报告导出（文件名默认 JIRA-KEY）
    const rep = await invoke<{ path: string; fileName: string }>("report.export", {
      taskId,
      format: "md",
    });
    expect(rep.fileName).toBe("MX-1-analysis-report.md");
    expect(fs.existsSync(rep.path)).toBe(true);
    const content = fs.readFileSync(rep.path, "utf8");
    expect(content).toContain("# MX-1 分析报告");
    expect(content).toContain("## 7. 走单结果");
    expect(content).toContain("Resolved");
    expect(fs.existsSync(path.join(home, "vault", "vault.key"))).toBe(false);
    expect(fs.existsSync(path.join(home, "vault", "vault.key.safe"))).toBe(true);
  }, 30000);
});
