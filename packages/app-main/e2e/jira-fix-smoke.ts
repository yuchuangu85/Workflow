/// <reference lib="dom" />
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { FileVault } from "@jira/core-config";
import { openDatabase, TicketDao } from "@jira/core-storage";
import type { FixEventPage, FixSnapshot, FixTaskSummary } from "@jira/shared-ipc";
import { _electron, type ElectronApplication, type Page } from "playwright";

const pkg = fs.existsSync("dist/cli.js") ? process.cwd() : path.resolve("packages/app-main");
// Staging correctly refuses symlink ancestors (on macOS /tmp is itself a symlink).
const root = fs.realpathSync(
  fs.mkdtempSync(path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "wf-fix-")),
);
const home = path.join(root, "host");
const key = "MX-901";
const id = "log-88";
const bytes = Buffer.from(
  "FATAL EXCEPTION: main\njava.lang.IllegalStateException: private-fixture-text\n    at com.example.Main.open(Main.java:42)\n",
);
const digest = createHash("sha256").update(bytes).digest("hex");
const token = "disposable-fake-smoke-token";
const gitTrace = path.join(root, "git-trace.jsonl");
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: root,
  USERPROFILE: root,
  TMPDIR: root,
  TEMP: root,
  TMP: root,
  APPDATA: root,
  LOCALAPPDATA: root,
  XDG_CACHE_HOME: path.join(root, "cache"),
  XDG_CONFIG_HOME: path.join(root, "config"),
  MX_AGENT_HOME: home,
  MX_AGENT_DESKTOP_GRANTS: "control",
  CODEX_HOME: path.join(root, "codex"),
  CLAUDE_CONFIG_DIR: path.join(root, "claude"),
  GIT_TRACE2_EVENT: gitTrace,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_TERMINAL_PROMPT: "0",
  NODE_NO_WARNINGS: "1",
};
// Only pass GUI/session variables necessary to actually launch Electron on the current platform.
for (const name of [
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "SystemRoot",
  "COMSPEC",
  "PATHEXT",
]) {
  if (process.env[name]) env[name] = process.env[name]!;
}
const runFile = promisify(execFile);
async function cliText(...args: string[]) {
  return (
    await runFile(process.execPath, [path.join(pkg, "dist/cli.js"), ...args], {
      cwd: root,
      env,
      timeout: 25_000,
      maxBuffer: 2 * 1024 * 1024,
    })
  ).stdout.trim();
}
const cli = async <T>(...args: string[]) => JSON.parse(await cliText(...args)) as T;
async function until(check: () => boolean | Promise<boolean>, detail: string): Promise<void> {
  for (const end = Date.now() + 18_000; Date.now() < end;) {
    if (await check()) return;
    await delay(60);
  }
  throw new Error("Timeout: " + detail);
}
async function launch() {
  const app = await _electron.launch({
    args: [path.join(pkg, "dist/main.js"), "--user-data-dir=" + path.join(root, "electron")],
    cwd: root,
    env,
    timeout: 25_000,
  });
  return app;
}
async function pageFor(app: ElectronApplication) {
  const page = await app.firstWindow({ timeout: 20_000 });
  page.setDefaultTimeout(12_000);
  await page.getByRole("navigation", { name: "主导航" }).waitFor();
  assert.ok(
    page.url().startsWith("file://"),
    "Must load the production renderer, not a dev server",
  );
  return page;
}
async function clickTask(page: Page, taskId: string) {
  await page.getByRole("button", { name: "任务中心", exact: true }).click();
  await page.getByTestId("fix-open-" + taskId).click();
  assert.equal(await page.getByTestId("fix-task-id").textContent(), taskId);
}
async function compare(page: Page, snapshot: FixSnapshot) {
  await page.getByTestId("fix-report").waitFor();
  assert.equal(await page.getByTestId("fix-report").textContent(), snapshot.report);
  assert.equal(await page.getByTestId("fix-task-id").textContent(), snapshot.taskId);
  assert.equal(await page.getByTestId("fix-phase").getAttribute("data-phase"), "analyzed");
  assert.equal(
    await page.getByTestId("fix-watermark").textContent(),
    String(snapshot.highWatermark),
  );
  assert.ok((await page.getByTestId("fix-evidence").textContent())?.includes(digest));
  assert.ok(snapshot.summary?.includes("IllegalStateException"));
  assert.match(snapshot.report ?? "", /log-88:1-3/);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-fixture-text|disposable-fake-smoke-token/);
  assert.deepEqual(snapshot.evidence, [{ id, sha256: digest }]);
}
async function watch(taskId: string) {
  const output = await cliText(
    "fix",
    "watch",
    taskId,
    "--interval-ms",
    "25",
    "--timeout-ms",
    "15000",
    "--json",
  );
  const frames = output
    .split("\n")
    .map(
      (line) => JSON.parse(line) as { taskId: string; snapshot: FixSnapshot; events: FixEventPage },
    );
  const final = frames.at(-1)!;
  assert.equal(final.snapshot.phase, "analyzed", JSON.stringify(final.snapshot));
  const seen = frames.flatMap((f) => f.events.events);
  assert.deepEqual(
    seen.map((e) => e.seq),
    Array.from({ length: final.snapshot.highWatermark }, (_, i) => i + 1),
  );
  assert.ok(seen.every((e) => e.taskId === taskId));
  assert.equal(final.events.nextCursor, final.snapshot.highWatermark);
  const show = await cli<FixSnapshot>("fix", "show", taskId);
  assert.deepEqual(final.snapshot, show);
  return show;
}

async function run() {
  let app: ElectronApplication | undefined;
  let host: ChildProcess | undefined;
  let hostClosed: Promise<unknown> | undefined;
  const content: ServerResponse[] = [];
  const gets = { issue: 0, inventory: 0, commentList: 0 };
  const forbidden: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "", "http://127.0.0.1");
    const json = (data: unknown) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (req.method !== "GET" || req.headers.authorization !== "Bearer " + token) {
      forbidden.push(String(req.method) + " " + url.pathname);
      res.writeHead(403).end();
      return;
    }
    if (url.pathname === "/rest/api/3/issue/" + key) {
      if (url.searchParams.get("fields") === "attachment") gets.inventory++;
      else gets.issue++;
      json({
        key,
        fields: {
          summary: "Java crash fixture",
          project: { key: "MX" },
          status: { name: "Open" },
          description: "Synthetic JVM failure",
          attachment: [{ id, filename: "crash.log", mimeType: "text/plain", size: bytes.length }],
          issuetype: { name: "Bug" },
        },
      });
    } else if (url.pathname === "/rest/api/3/issue/" + key + "/comment") {
      gets.commentList++;
      json({ comments: [] });
    } else if (url.pathname === "/rest/api/3/attachment/content/" + id) {
      // Hold the real HTTP read. The caller has returned; client attachment/exit cannot finish the job.
      content.push(res);
    } else {
      forbidden.push(String(req.method) + " " + url.pathname);
      res.writeHead(404).end();
    }
  });
  const release = (index: number) =>
    content[index]
      .writeHead(200, { "content-type": "text/plain", "content-length": bytes.length })
      .end(bytes);
  try {
    fs.mkdirSync(home, { mode: 0o700 });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({
        version: 1,
        jira: {
          instanceUrl: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
          deployment: "cloud",
        },
      }),
    );
    await new FileVault(path.join(home, "vault")).set("jira-pat", token);
    const db = openDatabase(path.join(home, "storage.db"));
    try {
      new TicketDao(db).upsert({
        key,
        title: "Java crash fixture",
        type: "Bug",
        status: "Open",
        priority: null,
        assignee: null,
        reporter: null,
        project: "MX",
        components: "[]",
        labels: "[]",
        fix_versions: "[]",
        affects_versions: "[]",
        description_md: "Local GUI search fixture",
        environment: null,
        url: null,
        created_at: null,
        updated_at: new Date().toISOString(),
      });
    } finally {
      db.close();
    }

    host = spawn(
      process.execPath,
      [path.join(pkg, "dist/cli.js"), "host", "start", "--allow", "control", "--allow-file-vault"],
      { env, cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    hostClosed = new Promise<void>((resolve) => host!.once("close", () => resolve()));
    let stdout = "",
      stderr = "";
    host.stdout!.on("data", (chunk) => {
      stdout += String(chunk);
    });
    host.stderr!.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-8192);
    });
    await until(() => {
      assert.equal(host!.exitCode, null, stderr);
      return stdout.includes('"state":"ready"');
    }, "headless ready");

    const start = ["fix", "start", key, "--command-id", "cli-stable", "--json"];
    const first = await cli<FixTaskSummary>(...start);
    assert.equal((await cli<FixTaskSummary>(...start)).taskId, first.taskId);
    await until(() => content.length === 1, "first content GET");
    app = await launch();
    let page = await pageFor(app);
    await clickTask(page, first.taskId);
    await until(
      async () => (await page.getByTestId("fix-phase").getAttribute("data-phase")) === "analyzing",
      "GUI saw in-flight CLI task",
    );
    release(0);
    const cliResult = await watch(first.taskId);
    await compare(page, cliResult);
    assert.equal(gets.issue, 1);
    assert.equal(gets.inventory, 1);
    assert.equal(content.length, 1);

    await page.getByRole("textbox", { name: "搜索框" }).fill(key);
    await page.getByRole("listbox").getByText(key, { exact: true }).click();
    await page.getByRole("textbox", { name: "搜索框" }).fill("");
    await page.getByTestId("fix-start").waitFor();
    const beforeInventory = gets.inventory;
    await page.getByTestId("fix-start").click();
    await until(() => content.length === 2, "GUI task reached real attachment read");
    const guiTaskId = (await page.getByTestId("fix-task-id").textContent())!;
    assert.notEqual(guiTaskId, first.taskId);
    const listed = await cli<FixTaskSummary[]>("fix", "list", "--ticket", key);
    assert.deepEqual(
      new Set(listed.map((task) => task.taskId)),
      new Set([first.taskId, guiTaskId]),
    );
    assert.equal((await cli<FixSnapshot>("fix", "show", guiTaskId)).phase, "analyzing");
    await app.close();
    app = undefined;
    assert.equal((await cli<{ kind: string }>("host", "status")).kind, "headless");
    assert.equal((await cli<FixSnapshot>("fix", "show", guiTaskId)).phase, "analyzing");
    release(1);
    const guiResult = await watch(guiTaskId);
    assert.equal(guiResult.report, cliResult.report);
    assert.equal(guiResult.summary, cliResult.summary);
    assert.equal(guiResult.highWatermark, cliResult.highWatermark);
    assert.deepEqual(guiResult.evidence, cliResult.evidence);
    assert.equal(gets.issue, 2);
    assert.equal(gets.inventory - beforeInventory, 1);
    assert.equal(content.length, 2);

    app = await launch();
    page = await pageFor(app);
    await clickTask(page, guiTaskId);
    await compare(page, guiResult);
    assert.deepEqual(forbidden, [], "Unexpected Jira method or path");
    assert.equal(content.length, 2, "Reattachment must never rerun evidence acquisition");
    // No source repository is configured, and Git would emit a trace even for a read. No external
    // command is used by the offline analysis fixture.
    assert.ok(
      !fs.existsSync(gitTrace) || !fs.readFileSync(gitTrace, "utf8").trim(),
      "Unexpected Git invocation",
    );
    console.log(
      JSON.stringify({
        result: "passed",
        transport: "built Electron + CLI / headless owner",
        cliToGui: first.taskId,
        guiToCli: guiTaskId,
        guiDetachedBeforeCompletion: true,
        evidenceSha256: digest,
        phase: guiResult.phase,
        highWatermark: guiResult.highWatermark,
        jiraGet: gets,
        contentGets: content.length,
        jiraWrites: 0,
        gitInvocations: 0,
      }),
    );
  } finally {
    for (const response of content) if (!response.writableEnded) response.destroy();
    if (app) await app.close().catch(() => app?.process().kill("SIGTERM"));
    if (host && host.exitCode === null && host.signalCode === null) {
      host.kill("SIGTERM");
      if (
        !(await Promise.race([hostClosed!.then(() => true), delay(4000, false, { ref: false })]))
      ) {
        host.kill("SIGKILL");
        await hostClosed;
      }
    }
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
