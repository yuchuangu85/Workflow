/// <reference lib="dom" />
import { mainMenu, openMainNavigation } from "./main-navigation";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AppConfig } from "@jira/core-config";
import { openDatabase, TicketDao } from "@jira/core-storage";
import type { AutomaticTaskExecution, TaskAutomationView } from "@jira/shared-ipc";
import { _electron as electron, type ElectronApplication, type Locator, type Page } from "playwright";

const repoRoot = path.resolve(process.cwd(), "../..");
const packagesRoot = path.join(repoRoot, "packages");
const mainEntry = path.join(packagesRoot, "app-main/dist/main.js");
const rendererEntry = path.join(packagesRoot, "app-ui/dist/index.html");
const ticketKey = "MX-E2E-AUTO";
const repositoryId = "automation-smoke-local";
const translations = JSON.parse(readFileSync(
  path.join(packagesRoot, "app-ui/src/i18n/locales/en.json"), "utf8",
)) as Record<string, string>;
const text = (key: string): string => {
  assert.equal(typeof translations[key], "string", `missing smoke translation: ${key}`);
  return translations[key].replace("{{key}}", ticketKey);
};

type SmokeChannel = "protocol.version" | "repo.list" | "task.list" | "task.create" | "task.get";
interface PreloadBridge {
  invoke(channel: SmokeChannel, payload: unknown): Promise<unknown>;
}
interface SmokeTask {
  taskId: string;
  ticketKey: string;
  phase: string;
  nodeIndex: number;
  lastError?: string;
  output: { automation?: TaskAutomationView; _automationAuthorization?: unknown };
}

function newestMtime(target: string): number {
  const stat = statSync(target);
  if (!stat.isDirectory()) return stat.mtimeMs;
  return Math.max(0, ...readdirSync(target).map((entry) => newestMtime(path.join(target, entry))));
}

function newestBuildInputMtime(): number {
  const inputs = [path.join(repoRoot, "tsconfig.base.json"), path.join(repoRoot, "pnpm-lock.yaml")];
  for (const entry of readdirSync(packagesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const name of ["src", "package.json", "tsconfig.json", "vite.config.ts"]) {
      const input = path.join(packagesRoot, entry.name, name);
      if (existsSync(input)) inputs.push(input);
    }
  }
  return Math.max(...inputs.map(newestMtime));
}

function assertFreshBuild(newestInput: number): void {
  for (const artifact of [mainEntry, path.join(path.dirname(mainEntry), "preload.js"), rendererEntry]) {
    assert.ok(existsSync(artifact), `missing production artifact: ${artifact}; rebuild before this smoke`);
    assert.ok(statSync(artifact).mtimeMs >= newestInput,
      `stale production artifact: ${artifact}; rebuild after the latest production edits, then rerun this smoke`);
  }
}

function smokeEnvironment(home: string): Record<string, string> {
  // Do not inherit provider credentials or the user's Agent configuration roots.
  const environment: Record<string, string> = {};
  for (const key of ["PATH", "TMPDIR", "SystemRoot", "DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "LANG", "LC_ALL"]) {
    if (process.env[key]) environment[key] = process.env[key]!;
  }
  return {
    ...environment,
    HOME: home,
    MX_AGENT_HOME: path.join(home, "agent-home"),
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    CODEX_HOME: path.join(home, "codex"),
    CLAUDE_CONFIG_DIR: path.join(home, "claude"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_TERMINAL_PROMPT: "0",
  };
}

function git(source: string, environment: Record<string, string>, args: string[]): string {
  return execFileSync("git", ["-C", source, ...args], {
    env: environment, encoding: "utf8", timeout: 5_000,
  }).trim();
}

function sourceSnapshot(source: string, environment: Record<string, string>): unknown {
  return {
    head: git(source, environment, ["rev-parse", "HEAD"]),
    status: git(source, environment, ["status", "--porcelain", "--untracked-files=all"]),
    refs: git(source, environment, ["for-each-ref", "--format=%(refname):%(objectname)"]),
    remotes: git(source, environment, ["remote", "-v"]),
    worktrees: git(source, environment, ["worktree", "list", "--porcelain"]),
    contents: readFileSync(path.join(source, "src/example.ts"), "utf8"),
  };
}

function seed(home: string, environment: Record<string, string>): string {
  const source = path.join(home, "source");
  mkdirSync(path.join(source, "src"), { recursive: true });
  writeFileSync(path.join(source, "src/example.ts"), "export const smoke = true;\n");
  git(source, environment, ["init", "--initial-branch=main"]);
  git(source, environment, ["add", "src/example.ts"]);
  git(source, environment, ["-c", "user.name=Local smoke", "-c", "user.email=smoke@example.invalid",
    "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${os.devNull}`, "commit", "-m", "Local smoke fixture"]);
  assert.equal(git(source, environment, ["remote"]), "", "fixture must not have a remote");

  const root = environment.MX_AGENT_HOME;
  mkdirSync(root, { recursive: true });
  mkdirSync(path.join(home, "workspaces"), { recursive: true });
  const config: AppConfig = {
    version: 1,
    repositories: [{ id: repositoryId, name: "Local automation smoke", kind: "local", path: source, branch: "main", enabled: true }],
    workspace: {
      root: path.join(home, "workspaces"),
      // Required for authorization capture; N1 must fail before any command runs.
      validation: { commands: [{ command: "node", args: ["--version"], timeoutMs: 1_000 }] },
    },
  };
  writeFileSync(path.join(root, "config.json"), JSON.stringify(config));
  const db = openDatabase(path.join(root, "storage.db"));
  try {
    const now = new Date().toISOString();
    new TicketDao(db).upsert({
      key: ticketKey, title: "Local automatic execution smoke", type: "Bug", status: "Open", priority: "P2",
      assignee: null, reporter: null, project: "MX", components: "[]", labels: "[]", fix_versions: "[]",
      affects_versions: "[]", description_md: "Local-only authorization fixture; no external services.",
      environment: null, url: null, created_at: now, updated_at: now,
    });
  } finally {
    db.close();
  }
  return source;
}

async function ipc<T>(page: Page, channel: SmokeChannel, payload: unknown): Promise<T> {
  const response = await page.evaluate(async (request) => {
    const bridge = (globalThis as typeof globalThis & { mxBridge?: PreloadBridge }).mxBridge;
    if (!bridge) throw new Error("production preload bridge is unavailable");
    return bridge.invoke(request.channel, request.payload);
  }, { channel, payload }) as { kind?: string; ok?: boolean; data?: T; error?: unknown };
  assert.equal(response.kind, "res", `${channel}: invalid IPC envelope`);
  assert.equal(response.ok, true, `${channel}: ${JSON.stringify(response.error)}`);
  return response.data as T;
}

async function resize(application: ElectronApplication, page: Page, width: number): Promise<void> {
  await application.evaluate(({ BrowserWindow }, size) => {
    BrowserWindow.getAllWindows()[0].setContentSize(size.width, size.height);
  }, { width, height: 900 });
  await page.waitForFunction((expected) => innerWidth === expected, width);
}

async function dialogLayout(page: Page): Promise<unknown> {
  const report = await page.getByRole("dialog").evaluate((sheet) => {
    const bounds = sheet.getBoundingClientRect();
    const violations: string[] = [];
    if (bounds.x < -1 || bounds.y < -1 || bounds.right > innerWidth + 1 || bounds.bottom > innerHeight + 1) {
      violations.push("dialog outside viewport");
    }
    if (sheet.scrollWidth > sheet.clientWidth + 1) violations.push("dialog horizontal overflow");
    if (document.documentElement.scrollWidth > innerWidth + 1) violations.push("page horizontal overflow");
    const controls = Array.from(sheet.querySelectorAll("input, select, textarea, button"))
      .map((element) => {
        const { x, y, width, height, right, bottom } = element.getBoundingClientRect();
        return { name: element.closest("label")?.textContent?.trim() ?? element.textContent?.trim(), x, y, width, height, right, bottom };
      })
      .filter((item) => item.width > 0 && item.height > 0);
    for (const control of controls) {
      if (control.x < bounds.x - 1 || control.right > bounds.right + 1) {
        violations.push(`control outside dialog: ${control.name}`);
      }
    }
    for (let i = 0; i < controls.length; i++) {
      for (let j = i + 1; j < controls.length; j++) {
        const a = controls[i];
        const b = controls[j];
        if (Math.min(a.right, b.right) - Math.max(a.x, b.x) > 1 &&
            Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) > 1) {
          violations.push(`overlapping controls: ${a.name} / ${b.name}`);
        }
      }
    }
    for (const element of Array.from(sheet.querySelectorAll("label, h3, [role=alert], button"))) {
      const parent = element.getBoundingClientRect();
      for (const node of Array.from(element.childNodes)) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const line of Array.from(range.getClientRects())) {
          if (line.left < parent.x - 1 || line.right > parent.right + 1) {
            violations.push(`text outside parent: ${node.textContent.trim()}`);
          }
        }
      }
    }
    return { viewport: { width: innerWidth, height: innerHeight }, bounds: bounds.toJSON(),
      scrollHeight: sheet.scrollHeight, clientHeight: sheet.clientHeight, controls, violations };
  });
  assert.deepEqual(report.violations, [], JSON.stringify(report));
  return report;
}

async function run(): Promise<void> {
  const buildInput = newestBuildInputMtime();
  assertFreshBuild(buildInput);
  const evidence = mkdtempSync(path.join(os.tmpdir(), "workflow-task-automation-evidence-"));
  const home = realpathSync(mkdtempSync(path.join(os.tmpdir(), "workflow-task-automation-home-")));
  const environment = smokeEnvironment(home);
  const screenshots: string[] = [];
  const layouts: unknown[] = [];
  const pageErrors: string[] = [];
  const networkAttempts: string[] = [];
  let application: ElectronApplication | undefined;
  let page: Page | undefined;
  let failure: unknown;
  let task: SmokeTask | undefined;
  console.log(`Task automation smoke evidence: ${evidence}`);
  try {
    const source = seed(home, environment);
    const before = sourceSnapshot(source, environment);
    application = await electron.launch({
      args: [mainEntry, `--user-data-dir=${path.join(home, "electron-profile")}`, "--disable-background-networking"],
      cwd: home,
      env: environment,
      timeout: 45_000,
    });
    const isolated = await application.evaluate(({ app, session }) => {
      session.defaultSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] },
        (_request, callback) => callback({ cancel: true }));
      return { home: process.env.HOME, agentHome: process.env.MX_AGENT_HOME, userData: app.getPath("userData") };
    });
    assert.equal(isolated.home, home);
    assert.equal(isolated.agentHome, environment.MX_AGENT_HOME);
    assert.equal(isolated.userData, path.join(home, "electron-profile"));
    page = await application.firstWindow({ timeout: 45_000 });
    page.setDefaultTimeout(5_000);
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("request", (request) => {
      if (/^(https?|wss?):/.test(request.url())) networkAttempts.push(request.url());
    });
    await page.waitForLoadState("domcontentloaded");
    assert.equal(page.url(), pathToFileURL(rendererEntry).href);
    await page.evaluate(() => localStorage.setItem("mx.language", "en"));
    await page.reload();
    await mainMenu(page).waitFor();
    assert.deepEqual(await ipc(page, "protocol.version", {}), { transport: "electron", version: "v1" });
    const repos = await ipc<Array<{ id: string; path: string }>>(page, "repo.list", {});
    assert.equal(repos.length, 1);
    assert.equal(repos[0].id, repositoryId);
    assert.equal(repos[0].path, source);

    // Search the real local ticket index and open its detail; do not replace the renderer bridge.
    await page.getByRole("textbox", { name: "Search", exact: true }).fill(ticketKey);
    await page.getByRole("listbox").locator("li").filter({ hasText: ticketKey }).click();
    await page.getByRole("heading", { name: new RegExp(ticketKey) }).waitFor();
    await page.getByRole("textbox", { name: "Search", exact: true }).fill("");
    await page.getByRole("listbox").waitFor({ state: "detached" });
    const automatic = page.getByRole("button", { name: text("execution.automaticAction"), exact: true });
    const manual = page.getByRole("button", { name: /^Start analysis$/i });
    assert.equal(await manual.isEnabled(), true, "existing manual start must remain available");

    for (const width of [1280, 820]) {
      await resize(application, page, width);
      await automatic.click();
      const dialog: Locator = page.getByRole("dialog", { name: text("execution.authorize"), exact: true });
      await dialog.waitFor();
      const commit = dialog.getByRole("checkbox", { name: text("execution.allowCommit"), exact: true });
      const push: Locator = dialog.getByRole("checkbox", { name: text("execution.allowPush"), exact: true });
      const jira = dialog.getByRole("checkbox", { name: text("execution.allowJira"), exact: true });
      for (const grant of [commit, push, jira]) assert.equal(await grant.isChecked(), false);
      assert.equal(await push.isDisabled(), true);
      assert.equal(await jira.isDisabled(), true);
      await dialog.getByRole("combobox", { name: /^Repository/ }).selectOption(repositoryId);
      const branch = dialog.getByLabel(text("execution.branch"), { exact: true });
      assert.equal(await branch.inputValue(), `fix/${ticketKey}`);
      const scope = dialog.getByRole("textbox", { name: /^Allowed paths/ });
      await scope.fill("src/example.ts");
      const start = dialog.getByRole("button", { name: text("execution.start"), exact: true });
      assert.equal(await start.isDisabled(), true, "per-task confirmation is required");
      await branch.press("Enter");
      assert.deepEqual(await ipc(page, "task.list", {}), [], "unconfirmed form created a task");
      await dialog.getByRole("checkbox", { name: text("execution.confirm"), exact: true }).check();
      for (const invalid of ["../outside.ts", "/tmp/outside.ts", ".git/config", "src/*.ts"]) {
        await scope.fill(invalid);
        await start.click();
        assert.equal(await dialog.getByRole("alert").innerText(), text("execution.error.scope"));
        assert.deepEqual(await ipc(page, "task.list", {}), [], `invalid scope created a task: ${invalid}`);
      }
      layouts.push({ state: "invalid-scope", width, report: await dialogLayout(page) });
      const invalidScreenshot = path.join(evidence, `authorization-${width}.png`);
      await page.screenshot({ path: invalidScreenshot });
      screenshots.push(invalidScreenshot);

      await scope.fill("src/example.ts\nsrc/components/");
      await commit.check();
      assert.equal(await push.isEnabled(), true);
      assert.equal(await jira.isDisabled(), true);
      await push.check();
      // This path is display-only: the fixture has no origin and this form is never submitted.
      await dialog.getByLabel(text("execution.remoteUrl"), { exact: true }).fill(path.join(home, "unused-origin.git"));
      await jira.check();
      await dialog.getByLabel(text("execution.transitionId"), { exact: true }).fill("31");
      await dialog.getByLabel(text("execution.comment"), { exact: true }).fill("Local-only GUI fixture; do not submit these write grants.");
      for (const position of ["top", "bottom"]) {
        await dialog.evaluate((element, target) => {
          element.scrollTop = target === "top" ? 0 : element.scrollHeight;
        }, position);
        layouts.push({ state: `expanded-${position}`, width, report: await dialogLayout(page) });
        const screenshot = path.join(evidence, `authorization-expanded-${width}-${position}.png`);
        await page.screenshot({ path: screenshot });
        screenshots.push(screenshot);
      }
      await push.uncheck();
      assert.equal(await jira.isChecked(), false);
      assert.equal(await jira.isDisabled(), true);
      assert.equal(await dialog.getByLabel(text("execution.transitionId"), { exact: true }).count(), 0);
      await push.check();
      assert.equal(await jira.isChecked(), false, "push re-enable restored a revoked Jira grant");
      await jira.check();
      await commit.uncheck();
      assert.equal(await push.isChecked(), false);
      assert.equal(await push.isDisabled(), true);
      assert.equal(await jira.isChecked(), false);
      assert.equal(await jira.isDisabled(), true);
      if (width === 1280) await dialog.getByRole("button", { name: /^Cancel$/ }).click();
      else await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      assert.equal(await automatic.evaluate((button) => document.activeElement === button), true);
      assert.deepEqual(await ipc(page, "task.list", {}), [], "cancel/Escape created a task");
      assert.equal(await manual.isEnabled(), true);
    }

    // Bounded IPC/runtime probe only: no Jira/provider is configured, so stop at failed N1.
    const execution: AutomaticTaskExecution = {
      mode: "automatic", repositoryId, branch: `fix/${ticketKey}`, allowedPaths: ["src/example.ts"],
      logMode: "skip", minConfidence: 0.8, maxDurationMinutes: 1, allowCommit: false, allowPush: false,
    };
    const { taskId } = await ipc<{ taskId: string }>(page, "task.create", { key: ticketKey, execution });
    await page.waitForFunction(async (id) => {
      const bridge = (globalThis as typeof globalThis & { mxBridge?: PreloadBridge }).mxBridge;
      const response = await bridge?.invoke("task.get", { taskId: id }) as { ok?: boolean; data?: SmokeTask };
      return response?.ok && response.data?.phase === "FAILED";
    }, taskId, { timeout: 15_000, polling: 100 });
    task = await ipc<SmokeTask>(page, "task.get", { taskId });
    assert.equal(task.ticketKey, ticketKey);
    assert.equal(task.phase, "FAILED");
    assert.equal(task.nodeIndex, 0, "runtime probe advanced beyond N1");
    assert.match(task.lastError ?? "", /Jira|MCP/);
    assert.equal(task.output.automation?.mode, "automatic");
    assert.equal(task.output.automation?.state, "failed");
    assert.deepEqual(task.output.automation?.policy, execution);
    assert.equal(task.output._automationAuthorization, undefined, "private authority leaked over IPC");
    await (await openMainNavigation(page)).getByRole("button", { name: text("nav.tasks"), exact: true }).click();
    await page.locator("tr").filter({ hasText: ticketKey }).getByRole("button", { name: /^View$/i }).click();
    await page.getByRole("heading", { name: new RegExp(ticketKey) }).waitFor();
    const mode = page.getByRole("region", { name: text("execution.mode"), exact: true });
    await mode.getByText(text("execution.automatic"), { exact: true }).waitFor();
    await mode.getByText(text("execution.state.failed"), { exact: true }).waitFor();
    assert.equal(await mode.getByText(text("execution.notGranted"), { exact: true }).count(), 3);
    assert.equal(await mode.getByRole("button", { name: text("execution.takeOver"), exact: true }).count(), 0);
    await mode.scrollIntoViewIfNeeded();
    const modeLayout = await mode.evaluate((element) => ({
      width: innerWidth, pageWidth: document.documentElement.scrollWidth,
      bounds: element.getBoundingClientRect().toJSON(),
      overflow: Array.from(element.querySelectorAll("dt, dd")).some((item) => item.scrollWidth > item.clientWidth + 1),
    }));
    assert.ok(modeLayout.pageWidth <= modeLayout.width + 1, "failed flow page overflows horizontally");
    assert.equal(modeLayout.overflow, false, "failed flow policy text overflows");
    layouts.push({ state: "failed-N1-mode", report: modeLayout });
    const flowScreenshot = path.join(evidence, "failed-N1-mode-820.png");
    await page.screenshot({ path: flowScreenshot });
    screenshots.push(flowScreenshot);
    assert.deepEqual(sourceSnapshot(source, environment), before, "smoke mutated source, refs, remotes or worktrees");
    assert.deepEqual(pageErrors, [], "renderer raised an uncaught error");
    assert.deepEqual(networkAttempts, [], "local-only smoke attempted external renderer traffic");
    assert.equal(newestBuildInputMtime(), buildInput, "production inputs changed during smoke; rebuild and rerun");
  } catch (error) {
    failure = error;
    if (page && !page.isClosed()) {
      try {
        const screenshot = path.join(evidence, "failure.png");
        await page.screenshot({ path: screenshot, timeout: 5_000 });
        screenshots.push(screenshot);
      } catch (captureError) {
        failure = new AggregateError([failure, captureError], "smoke and failure screenshot failed");
      }
    }
  } finally {
    if (application) {
      try { await application.close(); }
      catch (error) { failure = new AggregateError([failure, error], "Electron close failed"); }
    }
    try { rmSync(home, { recursive: true, force: true }); }
    catch (error) { failure = new AggregateError([failure, error], "isolated HOME cleanup failed"); }
    writeFileSync(path.join(evidence, "evidence.json"), JSON.stringify({
      passed: failure === undefined, renderer: pathToFileURL(rendererEntry).href, buildInput,
      screenshots, layouts, pageErrors, networkAttempts, task,
      boundary: "Production GUI authorization/layout smoke plus IPC creation failing at N1; not full business E2E.",
    }, null, 2));
  }
  console.log(JSON.stringify({ evidence, screenshots }, null, 2));
  if (failure !== undefined) throw failure;
  console.log("Task automation production GUI smoke passed (no external services; N1 failure only).");
}

void run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
