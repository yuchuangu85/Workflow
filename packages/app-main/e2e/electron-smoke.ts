/// <reference lib="dom" />
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import { approvalPayloadHash, describeLogArtifacts, GateManager } from "@jira/task-core";
import type { WorkflowReceiptPage } from "@jira/shared-ipc";
import { _electron as electron, type ElectronApplication } from "playwright";

const repoRoot = path.resolve(process.cwd(), "../..");
const packagesRoot = path.join(repoRoot, "packages");
const mainEntry = path.join(packagesRoot, "app-main/dist/main.js");
const rendererEntry = path.join(packagesRoot, "app-ui/dist/index.html");

interface ProtocolVersionResponse {
  kind: "res";
  requestId: string;
  ok: true;
  data: { transport: "electron"; version: "v1" };
  meta: { ts: number };
}

interface PreloadBridge {
  invoke(
    channel:
      | "protocol.version"
      | "dataLifecycle.storageSummary"
      | "dataLifecycle.manualCleanup.preview"
      | "config.get"
      | "config.set"
      | "config.approveProject"
      | "skill.save"
      | "report.export"
      | "skill.list"
      | "skill.testRender"
      | "skill.delete"
      | "skill.restore"
      | "task.receipts",
    payload: unknown,
  ): Promise<unknown>;
}

function newestSourceMtime(directory: string): number {
  let newest = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestSourceMtime(target));
    } else if (entry.isFile()) {
      newest = Math.max(newest, statSync(target).mtimeMs);
    }
  }
  return newest;
}

function newestWorkspaceBuildInputMtime(): number {
  const inputs = [path.join(repoRoot, "tsconfig.base.json"), path.join(repoRoot, "pnpm-lock.yaml")];
  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const packageRoot = path.join(packagesRoot, entry.name);
    for (const name of ["package.json", "tsconfig.json", "vite.config.ts"]) {
      const input = path.join(packageRoot, name);
      if (existsSync(input)) inputs.push(input);
    }
    const sourceRoot = path.join(packageRoot, "src");
    if (existsSync(sourceRoot)) inputs.push(sourceRoot);
  }
  return Math.max(
    ...inputs.map((input) =>
      statSync(input).isDirectory() ? newestSourceMtime(input) : statSync(input).mtimeMs,
    ),
  );
}

function assertFreshBuild(file: string, newestSourceMtime: number): void {
  assert.ok(
    existsSync(file),
    `missing built artifact: ${file}; run the workspace build before this smoke`,
  );
  assert.ok(
    statSync(file).mtimeMs >= newestSourceMtime,
    `stale built artifact: ${file}; run the workspace build after the latest source change`,
  );
}

function smokeEnvironment(home: string): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") environment[key] = value;
  }
  // The smoke must exercise the production file:// renderer, not a developer server.
  delete environment.MX_WEB_URL;
  delete environment.ELECTRON_RUN_AS_NODE;
  delete environment.MX_AGENT_CLI_GRANTS;
  delete environment.MX_AGENT_MCP_GRANTS;
  return {
    ...environment,
    HOME: home,
    MX_AGENT_HOME: path.join(home, "agent-home"),
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_CACHE_HOME: path.join(home, "cache"),
  };
}

function combineFailures(current: unknown, next: unknown, message: string): unknown {
  return current === undefined ? next : new AggregateError([current, next], message);
}

function seedReportTask(home: string): void {
  const root = path.join(home, "agent-home");
  mkdirSync(root, { recursive: true });
  const db = openDatabase(path.join(root, "storage.db"));
  const tickets = new TicketDao(db);
  tickets.upsert({
    key: "MX-E2E-REPORT",
    title: "Electron report fixture",
    type: "Bug",
    status: "Resolved",
    priority: "P1",
    assignee: null,
    reporter: null,
    project: "MX",
    components: "[]",
    labels: "[]",
    fix_versions: "[]",
    affects_versions: "[]",
    description_md: "production renderer report fixture",
    environment: null,
    url: null,
    created_at: "2026-09-22T00:00:00.000Z",
    updated_at: "2026-09-22T00:00:00.000Z",
  });
  const tasks = new TaskDao(db);
  tasks.upsert({
    id: "e2e-report-task",
    ticket_key: "MX-E2E-REPORT",
    phase: "FAILED",
    queue_state: "PAUSED_BY_USER",
    workspace: null,
    source_repos: "[]",
    branch: null,
    node_index: 0,
    output_json: JSON.stringify({
      ticket: { key: "MX-E2E-REPORT", title: "Electron report fixture", status: "Resolved" },
      evidence: { summary: "fixture evidence", refs: ["fixture:1"] },
      hypotheses: ["fixture hypothesis"],
      suspects: [],
      plan: { summary: "fixture plan", rootCause: "fixture root cause" },
      logAgent: { agentId: "log-download-agent", status: "completed", attachmentCount: 2 },
    }),
    pending_json: null,
    last_error: "fixture failure",
    created_at: "2026-09-22T00:00:00.000Z",
    updated_at: "2026-09-22T00:00:00.000Z",
  });
  const request = { patchSha256: "b".repeat(64), workspace: "/private/fixture-worktree" };
  for (const attempt of [0, 1]) tasks.claimEffect({ task_id: "e2e-report-task", attempt, kind: "commit",
    operation_key: `e2e-report-task:${attempt}:commit`, request_json: JSON.stringify(request), checkpoint_json: "{}" });
  // Historical rows cannot acquire proof or execution times through migration or a query.
  db.prepare("UPDATE task_effect SET created_at = NULL, updated_at = NULL WHERE attempt = 0").run();
  const gate = new GateManager();
  const approval = gate.request("e2e-report-task", "G2", request);
  gate.approve(approval.approvalId);
  const consumed = gate.consume(approval.approvalId, { taskId: "e2e-report-task", kind: "G2", payloadHash: approvalPayloadHash(request) });
  assert.ok(tasks.bindEffectApproval("e2e-report-task", "commit", 1, JSON.stringify(request), JSON.stringify({
    schemaVersion: 1, approvalRef: consumed.approvalId, businessRunId: "e2e-report-task", attempt: 1, gate: "G2",
    payloadHash: consumed.payloadHash, effectRequestHash: approvalPayloadHash(request), consumedAt: new Date(consumed.consumedAt!).toISOString(),
  })));
  tasks.completeEffect("e2e-report-task", "commit", JSON.stringify({ hash: "a".repeat(40) }), 1);
  db.close();
}

function seedDownloadedLogTask(home: string): string {
  const root = path.join(home, "agent-home");
  const attachmentRoot = path.join(root, "attachments");
  mkdirSync(attachmentRoot, { recursive: true });
  const directory = mkdtempSync(path.join(attachmentRoot, "jira-log-download-"));
  writeFileSync(path.join(directory, "device.log"), "FATAL EXCEPTION: main\n");
  const artifact = describeLogArtifacts(directory);
  const downloadRoot = path.join(home, "configured log downloads");
  const savedDirectory = path.join(downloadRoot, "MX-E2E-LOG", "logs-smoke");
  mkdirSync(savedDirectory, { recursive: true });
  writeFileSync(path.join(savedDirectory, "device.log"), "FATAL EXCEPTION: main\n");
  const savedArtifact = describeLogArtifacts(savedDirectory);
  writeFileSync(path.join(root, "config.json"), JSON.stringify({ version: 1, workspace: { downloads: { root: downloadRoot } } }));
  const db = openDatabase(path.join(root, "storage.db"));
  try {
    const tickets = new TicketDao(db);
    tickets.upsert({ ...tickets.get("MX-E2E-REPORT")!, key: "MX-E2E-LOG", title: "Downloaded log path fixture" });
    const tasks = new TaskDao(db);
    tasks.upsert({
      ...tasks.get("e2e-report-task")!, id: "e2e-log-task", ticket_key: "MX-E2E-LOG",
      phase: "LOGS_DOWNLOADED", node_index: 2, last_error: null,
      output_json: JSON.stringify({
        logAgent: { agentId: "log-download-agent", status: "completed", attachmentCount: 1 },
        logDownloadMode: "automatic", logDownloadStorage: "configured", logFiles: ["device.log"],
        _logArtifact: artifact, _savedLogArtifact: savedArtifact,
      }),
    });
  } finally { db.close(); }
  return savedArtifact.directory;
}

async function run(): Promise<void> {
  const newestBuildInputMtime = newestWorkspaceBuildInputMtime();
  assertFreshBuild(mainEntry, newestBuildInputMtime);
  assertFreshBuild(rendererEntry, newestBuildInputMtime);

  const home = mkdtempSync(path.join(os.tmpdir(), "workflow-electron-smoke-"));
  const logAgentEvidence = mkdtempSync(path.join(os.tmpdir(), "workflow-log-agent-gui-"));
  const projectRoot = path.join(home, "project");
  const projectConfig = path.join(projectRoot, ".mx-jira-agent", "config.json");
  mkdirSync(path.dirname(projectConfig), { recursive: true });
  writeFileSync(projectConfig, JSON.stringify({ version: 1, logging: { retentionDays: 7 } }));
  seedReportTask(home);
  const downloadedLogDirectory = seedDownloadedLogTask(home);
  let application: ElectronApplication | undefined;
  let failure: unknown;
  try {
    application = await electron.launch({
      args: [mainEntry],
      cwd: repoRoot,
      env: smokeEnvironment(home),
      timeout: 45_000,
    });

    let page = await application.firstWindow({ timeout: 45_000 });
    await page.waitForLoadState("domcontentloaded", { timeout: 45_000 });
    assert.equal(
      page.url(),
      pathToFileURL(rendererEntry).href,
      "renderer did not load the built file:// entry",
    );
    await page
      .getByRole("navigation", { name: "主导航" })
      .waitFor({ state: "visible", timeout: 45_000 });
    assert.equal(await page.title(), "Jira 故障自愈 Agent 客户端");

    const externalCli = (...args: string[]) => spawnSync(process.execPath,
      [path.join(packagesRoot, "app-main/dist/cli.js"), ...args],
      { env: smokeEnvironment(home), encoding: "utf8", timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
    const hostStatus = externalCli("host", "status");
    assert.equal(hostStatus.status, 0, hostStatus.stderr);
    assert.equal(JSON.parse(hostStatus.stdout).kind, "desktop");
    const sharedTask = externalCli("task", "get", "e2e-report-task");
    assert.equal(sharedTask.status, 0, sharedTask.stderr);
    assert.equal(JSON.parse(sharedTask.stdout).ticketKey, "MX-E2E-REPORT");
    const sharedLogTask = externalCli("task", "get", "e2e-log-task");
    assert.equal(sharedLogTask.status, 0, sharedLogTask.stderr);
    assert.equal(Object.hasOwn(JSON.parse(sharedLogTask.stdout), "logLocation"), false);
    assert.ok(!sharedLogTask.stdout.includes(downloadedLogDirectory));
    const receiptArgs = ["call", "task.receipts", "--params", JSON.stringify({ taskId: "e2e-report-task" })];
    const receiptRead = externalCli(...receiptArgs);
    assert.equal(receiptRead.status, 0, receiptRead.stderr);
    const receipts = JSON.parse(receiptRead.stdout) as WorkflowReceiptPage;
    assert.deepEqual(receipts.receipts.map(receipt => [receipt.status, receipt.provenance?.approvalStatus]),
      [["outcome_unknown", "legacy_unavailable"], ["completed", "verified"]]);
    assert.ok(receipts.receipts.every(receipt => receipt.intent.agentRunId === undefined));
    assert.doesNotMatch(receiptRead.stdout, /private|fixture-worktree/);
    const deniedControl = externalCli("task", "create", "MX-E2E-REPORT");
    assert.notEqual(deniedControl.status, 0);
    assert.match(deniedControl.stderr, /control/);

    const protocol = (await page.evaluate(async (): Promise<unknown> => {
      const bridge = (globalThis as typeof globalThis & { mxBridge?: PreloadBridge }).mxBridge;
      if (!bridge) throw new Error("typed preload bridge is unavailable");
      return bridge.invoke("protocol.version", {});
    })) as ProtocolVersionResponse;
    assert.equal(protocol.kind, "res");
    assert.equal(protocol.ok, true);
    assert.ok(protocol.requestId.length > 0);
    assert.ok(Number.isFinite(protocol.meta.ts));
    assert.deepEqual(protocol.data, { transport: "electron", version: "v1" });

    const projectConfig = (await page.evaluate(async (root): Promise<unknown> => {
      const bridge = (globalThis as typeof globalThis & { mxBridge?: PreloadBridge }).mxBridge;
      if (!bridge) throw new Error("typed preload bridge is unavailable");
      const user = await bridge.invoke("config.set", {
        scope: "user",
        patch: { workspace: { root } },
      });
      const pending = await bridge.invoke("config.get", { scope: "project" });
      if (!user || typeof user !== "object" || (user as { kind?: unknown }).kind !== "res") {
        throw new Error("config.set response envelope is invalid");
      }
      if (!pending || typeof pending !== "object" || (pending as { kind?: unknown }).kind !== "res") {
        throw new Error("config.get project response envelope is invalid");
      }
      return { user, pending };
    }, projectRoot)) as {
      pending: { kind?: string; ok?: boolean; data?: { projectApproval?: { state?: string; fingerprint?: string } } };
    };
    assert.equal(projectConfig.pending.ok, true);
    assert.equal(projectConfig.pending.data?.projectApproval?.state, "pending");
    const fingerprint = projectConfig.pending.data?.projectApproval?.fingerprint;
    assert.match(String(fingerprint), /^[a-f0-9]{64}$/);
    const approval = (await page.evaluate(async (value): Promise<unknown> => {
      const bridge = (globalThis as typeof globalThis & { mxBridge?: PreloadBridge }).mxBridge;
      if (!bridge) throw new Error("typed preload bridge is unavailable");
      return bridge.invoke("config.approveProject", { fingerprint: value });
    }, fingerprint)) as { kind?: string; ok?: boolean; data?: { view?: { projectApproval?: { state?: string } } } };
    assert.equal(approval.ok, true);
    assert.equal(approval.data?.view?.projectApproval?.state, "approved");

    const skillId = `e2e.smoke.${Date.now().toString(36)}`;
    const skillManifest = {
      skillManifest: 1,
      id: skillId,
      name: "Electron smoke Skill",
      version: "1.0.0",
      bindTo: "n12.commit",
      prompt: "test: $ticket.key",
      variables: { key: "$ticket.key" },
      rules: [],
      requiresApproval: true,
    };
    const skillRoundtrip = (await page.evaluate(async (manifest): Promise<unknown> => {
      const bridge = (globalThis as typeof globalThis & { mxBridge?: PreloadBridge }).mxBridge;
      if (!bridge) throw new Error("typed preload bridge is unavailable");
      const saved = await bridge.invoke("skill.save", { manifest, level: "user" });
      const listed = await bridge.invoke("skill.list", {});
      const rendered = await bridge.invoke("skill.testRender", {
        manifest,
        context: { ticket: { key: "MX-1" } },
      });
      const deleted = await bridge.invoke("skill.delete", { id: manifest.id, level: "user" });
      const restored = await bridge.invoke("skill.restore", { id: manifest.id, level: "user" });
      return { saved, listed, rendered, deleted, restored };
    }, skillManifest)) as {
      saved: { ok?: boolean };
      listed: { ok?: boolean; data?: Array<{ id?: string }> };
      rendered: { ok?: boolean; data?: { ok?: boolean; output?: string } };
      deleted: { ok?: boolean };
      restored: { ok?: boolean };
    };
    assert.equal(skillRoundtrip.saved.ok, true);
    assert.equal(skillRoundtrip.listed.data?.some((item) => item.id === skillId), true);
    assert.equal(skillRoundtrip.rendered.data?.ok, true);
    assert.equal(skillRoundtrip.rendered.data?.output, "test: MX-1");
    assert.equal(skillRoundtrip.deleted.ok, true);
    assert.equal(skillRoundtrip.restored.ok, true);

    const report = (await page.evaluate(async (): Promise<unknown> => {
      const bridge = (globalThis as typeof globalThis & { mxBridge?: PreloadBridge }).mxBridge;
      if (!bridge) throw new Error("typed preload bridge is unavailable");
      return bridge.invoke("report.export", {
        taskId: "e2e-report-task",
        format: "md",
      });
    })) as { kind?: string; ok?: boolean; data?: { path?: string; fileName?: string } };
    assert.equal(report.ok, true);
    assert.equal(report.data?.fileName, "MX-E2E-REPORT-analysis-report.md");
    assert.ok(report.data?.path);

    const lifecycle = (await page.evaluate(async (): Promise<unknown> => {
      const bridge = (globalThis as typeof globalThis & { mxBridge?: PreloadBridge }).mxBridge;
      if (!bridge) throw new Error("typed preload bridge is unavailable");
      const storageSummary = await bridge.invoke("dataLifecycle.storageSummary", {});
      const manualCleanupPreview = await bridge.invoke("dataLifecycle.manualCleanup.preview", {});
      if (
        !storageSummary ||
        typeof storageSummary !== "object" ||
        Array.isArray(storageSummary) ||
        (storageSummary as { kind?: unknown }).kind !== "res" ||
        (storageSummary as { ok?: unknown }).ok !== true ||
        !manualCleanupPreview ||
        typeof manualCleanupPreview !== "object" ||
        Array.isArray(manualCleanupPreview) ||
        (manualCleanupPreview as { kind?: unknown }).kind !== "res" ||
        (manualCleanupPreview as { ok?: unknown }).ok !== true
      ) {
        throw new Error("data lifecycle IPC response envelope is invalid");
      }
      return {
        storageSummary: (storageSummary as { data?: unknown }).data,
        manualCleanupPreview: (manualCleanupPreview as { data?: unknown }).data,
      };
    })) as {
      storageSummary: {
        categories?: unknown[];
        totals?: { itemCount?: unknown; totalBytes?: unknown };
      };
      manualCleanupPreview: { inventory?: unknown[]; inventoryDigest?: unknown };
    };
    assert.ok(Array.isArray(lifecycle.storageSummary.categories));
    assert.equal(typeof lifecycle.storageSummary.totals?.itemCount, "number");
    assert.equal(typeof lifecycle.storageSummary.totals?.totalBytes, "number");
    assert.ok(Array.isArray(lifecycle.manualCleanupPreview.inventory));
    assert.match(String(lifecycle.manualCleanupPreview.inventoryDigest), /^[a-f0-9]{64}$/);

    const settings = page.getByRole("button", { name: "设置", exact: true });
    await settings.click();
    await page.getByRole("heading", { name: "设置", exact: true }).waitFor({ state: "visible" });
    await page.locator("button.settings-module-button").filter({ hasText: "通用" }).click();
    await page.getByRole("heading", { name: "通用", exact: true }).waitFor({ state: "visible" });
    await page.getByText(projectRoot, { exact: false }).waitFor({ state: "visible" });
    await page.getByText(/状态：approved/).waitFor({ state: "visible" });
    await page.locator("button.settings-module-button").filter({ hasText: "数据与隐私" }).click();
    await page.getByRole("heading", { name: "本地存储用量", exact: true }).waitFor({
      state: "visible",
    });
    await page.getByRole("heading", { name: "应用托管数据清理", exact: true }).waitFor({
      state: "visible",
    });
    assert.equal(await settings.getAttribute("aria-pressed"), "true");

    for (const [navigation, heading] of [
      ["任务中心", "任务中心"],
      ["历史归档", "历史归档"],
      ["日志查看", "日志查看"],
      ["MCP 管理", "MCP 管理"],
      ["Skill 管理", "Skill 管理"],
      ["Agent 管理", "Agent 管理"],
    ] as const) {
      await page.getByRole("button", { name: navigation, exact: true }).click();
      await page.getByRole("heading", { name: heading, exact: true }).waitFor({
        state: "visible",
        timeout: 45_000,
      });
      if (navigation === "Skill 管理") {
        await page.getByText("Electron smoke Skill", { exact: true }).waitFor({ state: "visible" });
      }
      if (navigation === "任务中心") {
        await page.locator("tr").filter({ hasText: "MX-E2E-LOG" }).getByRole("button", { name: "查看", exact: true }).click();
        const downloadedLogAgent = page.getByRole("status", { name: "日志下载 Agent", exact: true });
        await downloadedLogAgent.getByText(downloadedLogDirectory, { exact: true }).waitFor({ state: "visible" });
        assert.equal(await downloadedLogAgent.getByText("临时目录，分析完成后自动清理", { exact: true }).count(), 0,
          "Saved logs must not be presented as temporary artifacts");
        for (const width of [1280, 820]) {
          await application.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size, 900), width);
          await page.waitForFunction((expected) => innerWidth === expected, width);
          assert.equal(await downloadedLogAgent.evaluate(element => element.scrollWidth > element.clientWidth + 1), false,
            "Downloaded log path overflows its status band");
          await page.screenshot({ path: path.join(logAgentEvidence, `log-path-${width}.png`) });
        }
        await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 900));
        await page.getByRole("button", { name: /回列表/ }).click();
        const taskRow = page.locator("tr").filter({ hasText: "MX-E2E-REPORT" });
        await taskRow.getByRole("button", { name: "查看", exact: true }).click();
        await page.getByRole("heading", { name: /MX-E2E-REPORT.*分析流程/ }).waitFor({ state: "visible" });
        const logAgent = page.getByRole("status", { name: "日志下载 Agent", exact: true });
        await logAgent.waitFor({ state: "visible" });
        const receiptPanel = page.getByRole("region", { name: "业务执行回执", exact: true });
        await receiptPanel.getByRole("button", { name: "查询执行回执", exact: true }).click();
        await receiptPanel.getByText("已核对原 Gate 审批", { exact: true }).waitFor({ state: "visible" });
        await receiptPanel.getByText("历史审批证明不可用", { exact: true }).waitFor({ state: "visible" });
        assert.equal(await receiptPanel.getByText("git.commit", { exact: true }).count(), 2);
        assert.equal(await receiptPanel.getByRole("button").count(), 1, "Receipt view gained a write action");
        for (const width of [1280, 820]) {
          await application.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(size, 900), width);
          await page.waitForFunction((expected) => innerWidth === expected, width);
          const layout = await logAgent.evaluate((element) => {
            const bounds = element.getBoundingClientRect();
            return { viewport: innerWidth, pageWidth: document.documentElement.scrollWidth, x: bounds.x, right: bounds.right, scroll: element.scrollWidth, client: element.clientWidth };
          });
          assert.ok(layout.x >= 0 && layout.right <= layout.viewport + 1, "log Agent band exceeds the viewport");
          assert.ok(layout.pageWidth <= layout.viewport + 1, "log Agent flow page overflows horizontally");
          assert.ok(layout.scroll <= layout.client + 1, "log Agent status overflows its container");
          await page.screenshot({ path: path.join(logAgentEvidence, `log-agent-${width}.png`) });
          await receiptPanel.scrollIntoViewIfNeeded();
          const receiptOverflow = await receiptPanel.evaluate(element =>
            element.scrollWidth > element.clientWidth + 1 || Array.from(element.querySelectorAll("dt, dd"))
              .some(item => item.scrollWidth > item.clientWidth + 1));
          assert.equal(receiptOverflow, false, "Receipt metadata overflows its container");
          await page.screenshot({ path: path.join(logAgentEvidence, `workflow-receipts-${width}.png`) });
        }
        await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1280, 900));
        await page.getByRole("button", { name: /导出报告/ }).click();
        await page.getByRole("button", { name: "导出", exact: true }).click();
        await page.getByText(/已导出:/).waitFor({ state: "visible" });
        await page.getByRole("button", { name: "关闭", exact: true }).click();
        await page.getByRole("button", { name: /回列表/ }).click();
        await page.getByRole("heading", { name: "任务中心", exact: true }).waitFor({ state: "visible" });
      }
    }

    // Restart the same production app/home and verify the persisted failed task remains visible.
    await application.close();
    application = undefined;
    application = await electron.launch({
      args: [mainEntry],
      cwd: repoRoot,
      env: smokeEnvironment(home),
      timeout: 45_000,
    });
    page = await application.firstWindow({ timeout: 45_000 });
    await page.waitForLoadState("domcontentloaded", { timeout: 45_000 });
    await page.getByRole("navigation", { name: "主导航" }).waitFor({ state: "visible", timeout: 45_000 });
    await page.getByRole("button", { name: "任务中心", exact: true }).click();
    await page.getByRole("heading", { name: "任务中心", exact: true }).waitFor({ state: "visible" });
    await page.locator("tr").filter({ hasText: "MX-E2E-REPORT" }).waitFor({ state: "visible" });
    const restarted = externalCli(...receiptArgs);
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.deepEqual(JSON.parse(restarted.stdout), receipts, "Restart changed the immutable receipt projection");
    const guiReceipts = await page.evaluate(async (): Promise<unknown> => {
      const bridge = (globalThis as typeof globalThis & { mxBridge?: PreloadBridge }).mxBridge;
      return bridge!.invoke("task.receipts", { taskId: "e2e-report-task" });
    }) as { ok: boolean; data: WorkflowReceiptPage };
    assert.equal(guiReceipts.ok, true);
    assert.deepEqual(guiReceipts.data, receipts, "GUI and compiled CLI read different receipts");
    const db = openDatabase(path.join(home, "agent-home/storage.db"));
    try {
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM task_effect").get()!.n), 2);
      assert.equal(new TaskDao(db).effect("e2e-report-task", "commit", 0)?.status, "pending");
    } finally { db.close(); }

    console.log(`Log Agent GUI evidence: ${logAgentEvidence}`);
    console.log("Electron production renderer smoke passed");
  } catch (error) {
    failure = error;
  } finally {
    if (application) {
      try {
        await application.close();
      } catch (error) {
        failure = combineFailures(
          failure,
          error,
          "Electron smoke and application close both failed",
        );
      }
    }
    try {
      rmSync(home, { recursive: true, force: true });
    } catch (error) {
      failure = combineFailures(failure, error, "Electron smoke cleanup failed");
    }
  }
  if (failure !== undefined) throw failure;
}

void run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
