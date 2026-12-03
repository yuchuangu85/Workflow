/// <reference lib="dom" />
import { mainMenu, openMainNavigation } from "./main-navigation";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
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
  await mainMenu(page).waitFor();
  assert.ok(
    page.url().startsWith("file://"),
    "Must load the production renderer, not a dev server",
  );
  return page;
}
async function clickTask(page: Page, taskId: string) {
  await (await openMainNavigation(page)).getByRole("button", { name: "任务中心", exact: true }).click();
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
type WatchFrame = { taskId: string; snapshot: FixSnapshot; events: FixEventPage };
async function waitPhase(taskId: string, phase: FixSnapshot["phase"]) {
  let snap: FixSnapshot | undefined;
  await until(async () => {
    snap = await cli<FixSnapshot>("fix", "show", taskId);
    return snap.phase === phase;
  }, `task ${taskId} reaches ${phase}`);
  return snap!;
}
function decision(
  snap: FixSnapshot,
  operation: "answer" | "permit",
  value: "yes" | "no",
  commandId: string,
) {
  assert.ok(snap.pending);
  return [
    "fix",
    operation,
    snap.taskId,
    "--revision",
    String(snap.revision),
    "--request",
    snap.pending.requestId,
    "--request-revision",
    String(snap.pending.revision),
    "--intent",
    snap.pending.intentHash,
    "--decision",
    value,
    "--command-id",
    commandId,
  ];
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
  let hostClosed: Promise<void> | undefined;
  let observer: ChildProcess | undefined;
  let observerClosed: Promise<void> | undefined;
  async function startHost() {
    const owner = spawn(
      process.execPath,
      [
        path.join(pkg, "dist/cli.js"),
        "host",
        "start",
        "--allow",
        process.argv.includes("--interactions") ? "control,approve" : "control",
        "--allow-file-vault",
      ],
      { env, cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    host = owner;
    hostClosed = new Promise<void>((resolve) => owner.once("close", () => resolve()));
    let stdout = "",
      stderr = "";
    owner.stdout.on("data", (chunk) => {
      stdout = (stdout + String(chunk)).slice(-8192);
    });
    owner.stderr.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-8192);
    });
    await until(() => {
      assert.equal(owner.exitCode, null, stderr);
      return stdout.includes('"state":"ready"');
    }, "headless ready");
  }
  async function stopHost(signal: "SIGKILL" | "SIGTERM") {
    assert.ok(host && hostClosed);
    assert.ok(host.kill(signal), "signal did not reach disposable host");
    await Promise.race([
      hostClosed,
      delay(4500, undefined, { ref: false }).then(() => {
        throw Error("owner not stopped");
      }),
    ]);
    host = undefined;
    hostClosed = undefined;
  }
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

    await startHost();

    if (process.argv.includes("--interactions")) {
      const startTask = (commandId: string, review = false) =>
        cli<FixTaskSummary>(
          "fix",
          "start",
          key,
          ...(review ? ["--review"] : []),
          "--command-id",
          commandId,
          "--json",
        );
      const cancel = (snap: FixSnapshot, commandId: string) =>
        cliText(
          "fix",
          "cancel",
          snap.taskId,
          "--revision",
          String(snap.revision),
          "--command-id",
          commandId,
        );
      const task = await startTask("ordinary-review", true);
      const pending = await waitPhase(task.taskId, "needs_input");
      assert.equal(pending.pending?.kind, "input");
      assert.ok(pending.pending?.canRespond);
      assert.equal(gets.issue, 0, "review cannot implicitly send the initial request");
      app = await launch();
      const page = await pageFor(app);
      await clickTask(page, task.taskId);
      await page.getByTestId("fix-answer-yes").waitFor();
      assert.equal(await page.getByTestId("fix-phase").getAttribute("data-phase"), "needs_input");
      assert.equal(await page.getByTestId("fix-revision").textContent(), String(pending.revision));

      // A real CLI attaches, observes the pending request, then is terminated like a disconnected terminal.
      const watcher = spawn(
        process.execPath,
        [
          path.join(pkg, "dist/cli.js"),
          "fix",
          "attach",
          task.taskId,
          "--interval-ms",
          "25",
          "--timeout-ms",
          "20000",
          "--json",
        ],
        { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      observer = watcher;
      observerClosed = new Promise<void>((resolve) => watcher.once("close", () => resolve()));
      let output = "",
        watchError = "";
      watcher.stdout.on("data", (chunk) => {
        output += String(chunk);
      });
      watcher.stderr.on("data", (chunk) => {
        watchError += String(chunk);
      });
      let frame: WatchFrame | undefined;
      await until(() => {
        assert.equal(watcher.exitCode, null, watchError);
        const line = output.split("\n").slice(0, -1).find(Boolean);
        if (line) frame = JSON.parse(line) as WatchFrame;
        return frame?.snapshot.pending?.requestId === pending.pending!.requestId;
      }, "CLI attached to same pending request");
      assert.ok(watcher.kill("SIGTERM"));
      await observerClosed;
      observer = undefined;
      assert.ok(frame && frame.events.nextCursor === pending.highWatermark);
      const cursor = frame.events.nextCursor;
      assert.equal(
        (await cli<FixSnapshot>("fix", "show", task.taskId)).pending?.requestId,
        pending.pending!.requestId,
      );

      // The same revision is submitted concurrently through actual GUI and CLI surfaces;
      // either side may win. A third command with that original version must be refused.
      const stale = decision(pending, "answer", "yes", "cli-after-race");
      const [guiRace, cliRace] = await Promise.allSettled([
        page.getByTestId("fix-answer-yes").click({ timeout: 2200 }),
        cliText(...decision(pending, "answer", "yes", "cli-versus-gui")),
      ]);
      assert.equal(guiRace.status, "fulfilled", "the GUI must actually click the pending action");
      await until(
        () => content.length === 1,
        "exactly one real attachment download after ordinary answer",
      );
      // A click alone does not prove a competing request arrived. Check the two authenticated
      // transports in the owner's ledger before introducing the third, deliberately stale reply.
      const audit = new DatabaseSync(path.join(home, "storage.db"), { readOnly: true });
      try {
        const outcomes = audit.prepare(`SELECT actor, action, json_extract(payload,'$.code') AS code
          FROM audit_event WHERE task_id=? AND json_extract(payload,'$.operation')='fix.answer'
          AND action IN ('external.operation.completed', 'external.operation.failed') ORDER BY actor`);
        await until(() => outcomes.all(task.taskId).length >= 2, "both answers reached the host");
        const rows = outcomes.all(task.taskId);
        assert.deepEqual(rows.map(row => row.actor), ["cli", "desktop"]);
        assert.equal(rows.filter(row => row.action === "external.operation.completed").length, 1);
        assert.equal(rows.filter(row => row.code === "E_CONFLICT").length, 1);
        assert.equal(cliRace.status === "fulfilled", rows[0].action === "external.operation.completed");
      } finally {
        audit.close();
      }
      await assert.rejects(cliText(...stale));
      assert.equal(gets.issue, 1);
      release(0);
      const replay = await cliText(
        "fix",
        "attach",
        task.taskId,
        "--after",
        String(cursor),
        "--json",
        "--interval-ms",
        "25",
        "--timeout-ms",
        "12000",
      );
      const frames: WatchFrame[] = replay.split("\n").map((line) => JSON.parse(line) as WatchFrame);
      const resumed = frames.at(-1)!;
      assert.equal(resumed.snapshot.phase, "analyzed");
      // The event ledger, not a successful button click, is consumption evidence.
      assert.equal(
        frames.flatMap((x) => x.events.events).filter((e) => e.type === "running").length,
        1,
      );
      const seq = frames.flatMap((x) => x.events.events).map((e) => e.seq);
      assert.deepEqual(
        seq,
        Array.from({ length: resumed.snapshot.highWatermark - cursor }, (_, i) => cursor + i + 1),
      );
      await compare(page, resumed.snapshot);

      const awaiting = await startTask("cancel-before-fetch", true);
      await waitPhase(awaiting.taskId, "needs_input");
      // GUI details may cache the task list; reopen it rather than executing a second task.
      await clickTask(page, awaiting.taskId);
      await page.getByTestId("fix-cancel").click();
      const stoppedWaiting = await waitPhase(awaiting.taskId, "cancelled");
      assert.ok(!stoppedWaiting.pending && !stoppedWaiting.report);
      assert.equal(gets.issue, 1);

      const working = await startTask("cancel-during-get");
      await until(() => content.length === 2, "second task waiting for real response");
      const active = await waitPhase(working.taskId, "analyzing");
      await cancel(active, "cancel-active");
      await waitPhase(working.taskId, "cancelled");
      await until(() => content[1].destroyed, "HTTP stream actually aborted");
      const recovery = await startTask("abrupt-fetch");
      await until(() => content.length === 3, "third task started once");
      const interruptedReview = await startTask("abrupt-pending", true);
      const previous = await waitPhase(interruptedReview.taskId, "needs_input");
      await app.close();
      app = undefined;
      await stopHost("SIGKILL"); // no graceful shutdown hooks, same isolated home on restart
      await startHost();
      for (const created of [recovery, interruptedReview]) {
        const restored = await waitPhase(created.taskId, "interrupted");
        assert.ok(!restored.pending && !restored.report);
        assert.equal(restored.agentRunId, created.agentRunId);
      }
      assert.equal((await startTask("abrupt-fetch")).taskId, recovery.taskId);
      await assert.rejects(cliText(...decision(previous, "answer", "yes", "stale-after-crash")));
      assert.equal(content.length, 3);
      assert.equal(gets.issue, 3, "owner restart must never replay in-flight or unanswered work");

      // Separate lifecycle, explicit mock loopback model and dedicated disposable credential.
      // A headless CLI with the approve grant still has no native human attestation callback.
      await stopHost("SIGTERM");
      const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      const cfgFile = path.join(home, "config.json");
      const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8")) as Record<string, unknown>;
      cfg.llm = {
        default: "fixture",
        providers: [
          {
            id: "fixture",
            kind: "api",
            protocol: "openai-compatible",
            model: "test-only",
            baseUrl: origin + "/v1",
            apiKey: "vault://jira-fix-local-model",
          },
        ],
      };
      fs.writeFileSync(cfgFile, JSON.stringify(cfg));
      await new FileVault(path.join(home, "vault")).set(
        "jira-fix-local-model",
        "model-fixture-only",
      );
      env.MX_AGENT_FIX_MODEL_PROVIDER = "fixture";
      env.MX_AGENT_FIX_MODEL_ORIGIN = origin;
      await startHost();
      const guarded = await startTask("no-headless-permit");
      await until(() => content.length === 4, "permission fixture evidence fetched");
      release(3);
      const auth = await waitPhase(guarded.taskId, "needs_permission");
      assert.equal(auth.pending?.kind, "permission");
      assert.equal(auth.pending?.humanOnly, true);
      assert.equal(auth.pending?.confirmation, "unavailable");
      await assert.rejects(cliText(...decision(auth, "permit", "yes", "no-native-confirmation")));
      await assert.rejects(cliText(...decision(auth, "answer", "yes", "ordinary-is-not-approval")));
      assert.equal(
        (await cli<FixSnapshot>("fix", "show", guarded.taskId)).pending?.requestId,
        auth.pending!.requestId,
      );
      await cancel(auth, "close-headless-permission");
      await waitPhase(guarded.taskId, "cancelled");
      assert.deepEqual(forbidden, [], "no model inference or Jira write is authorized");
      assert.equal(gets.issue, 4);
      assert.equal(gets.inventory, 4);
      assert.equal(content.length, 4);
      assert.ok(
        !fs.existsSync(gitTrace) || !fs.readFileSync(gitTrace, "utf8").trim(),
        "Unexpected Git invocation",
      );
      console.log(
        JSON.stringify({
          result: "passed",
          runtime: "built Electron + real CLI + local headless",
          taskId: task.taskId,
          reconnectedAfter: cursor,
          replayedEvents: seq.length,
          staleAnswerRejected: true,
          cancelledPending: awaiting.taskId,
          cancelledActive: working.taskId,
          ownerCrashInterrupted: [recovery.taskId, interruptedReview.taskId],
          headlessPermitDenied: true,
          jiraGet: gets,
          contentGets: content.length,
          modelRequests: 0,
          jiraWrites: 0,
          gitInvocations: 0,
        }),
      );
      return;
    }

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
    if (observer && observer.exitCode === null && !observer.signalCode) {
      observer.kill("SIGTERM");
      await observerClosed;
    }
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
