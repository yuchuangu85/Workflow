// Shipped renderer and CLI with disposable headless/desktop owners and loopback Jira/model fixtures.
// The desktop scenario mocks only OS key protection and native dialog choices; no personal credentials.
import { mainMenu, openMainNavigation } from "./main-navigation";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { FileVault } from "@jira/core-config";
import type {
  ConversationReceipt,
  ConversationView,
  ConversationListPage,
  FixSnapshot,
  FixTaskSummary,
} from "@jira/shared-ipc";
import { _electron, type ElectronApplication } from "playwright";

const pkg = fs.existsSync("dist/cli.js") ? process.cwd() : path.resolve("packages/app-main");
const exec = promisify(execFile);
const ticket = "MX-901",
  logId = "log-conversation";
const log = Buffer.from(
  "FATAL EXCEPTION: main\njava.lang.IllegalStateException: private-fixture\n    at com.example.Main.open(Main.java:42)\n",
);
const root = fs.realpathSync(
  fs.mkdtempSync(path.join(process.platform === "win32" ? process.env.TEMP! : "/tmp", "wf-cv-")),
);
const home = path.join(root, "owner"),
  trace = path.join(root, "git-trace.jsonl");
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  HOME: root,
  USERPROFILE: root,
  TMPDIR: root,
  TEMP: root,
  TMP: root,
  APPDATA: root,
  LOCALAPPDATA: root,
  XDG_CONFIG_HOME: path.join(root, "config"),
  XDG_CACHE_HOME: path.join(root, "cache"),
  MX_AGENT_HOME: home,
  CODEX_HOME: path.join(root, "codex"),
  CLAUDE_CONFIG_DIR: path.join(root, "claude"),
  MX_AGENT_DESKTOP_GRANTS: "control",
  GIT_TRACE2_EVENT: trace,
  NODE_NO_WARNINGS: "1",
};
for (const k of [
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",
  "XDG_RUNTIME_DIR",
  "SystemRoot",
  "COMSPEC",
  "PATHEXT",
])
  if (process.env[k]) env[k] = process.env[k]!;
async function cli<T>(...args: string[]) {
  const { stdout } = await exec(
    process.execPath,
    [path.join(pkg, "dist/cli.js"), ...args, "--json"],
    { cwd: root, env, timeout: 20000 },
  );
  return JSON.parse(stdout) as T;
}
async function until(test: () => boolean | Promise<boolean>, label: string) {
  for (const end = Date.now() + 15000; Date.now() < end;) {
    if (await test()) return;
    await delay(100);
  }
  throw Error("Timeout: " + label);
}
async function smoke() {
  const requests = { body: 0, writes: 0, unexpected: [] as string[] },
    fixtureToken = "disposable-conversation-token";
  const modelToken = "conversation-fixture-only",
    model = "test-ranker",
    posts: string[] = [];
  const server = createServer(async (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const json = (data: unknown) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (req.method === "POST" && u.pathname === "/v1/chat/completions") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      posts.push(createHash("sha256").update(bytes).digest("hex"));
      try {
        assert.equal(req.headers.authorization, "Bearer " + modelToken);
        const body = JSON.parse(bytes.toString());
        assert.equal(body.model, model);
        assert.equal(body.tools, undefined);
        assert.doesNotMatch(bytes.toString(), /private-fixture|disposable-conversation-token/);
        const facts = JSON.parse(body.messages[1].content).facts;
        assert.ok(facts.some((f: { key: string }) => f.key === "f0"));
        json({ model, choices: [{ message: { role: "assistant", content: '{"keys":["f0"]}' } }] });
      } catch (e) {
        requests.unexpected.push("model: " + String(e));
        res.writeHead(400).end();
      }
      return;
    }
    if (req.method !== "GET") requests.writes++;
    if (req.method === "GET" && req.headers.authorization === "Bearer " + fixtureToken) {
      if (u.pathname === "/rest/api/3/issue/" + ticket) {
        json({
          key: ticket,
          fields: {
            summary: "Synthetic crash",
            project: { key: "MX" },
            status: { name: "Open" },
            description: "Test ticket",
            issuetype: { name: "Bug" },
            attachment: [
              { id: logId, filename: "crash.log", mimeType: "text/plain", size: log.length },
            ],
          },
        });
        return;
      }
      if (u.pathname === "/rest/api/3/issue/" + ticket + "/comment") {
        json({ comments: [] });
        return;
      }
      if (u.pathname === "/rest/api/3/attachment/content/" + logId) {
        requests.body++;
        res.writeHead(200, { "content-type": "text/plain", "content-length": log.length }).end(log);
        return;
      }
    }
    requests.unexpected.push(req.method + " " + u.pathname);
    res.writeHead(403).end();
  });
  let app: ElectronApplication | undefined,
    owner: ChildProcess | undefined,
    ownerClosed: Promise<void> | undefined;
  async function start() {
    const proc = spawn(
      process.execPath,
      [path.join(pkg, "dist/cli.js"), "host", "start", "--allow", "control", "--allow-file-vault"],
      { env, cwd: root, stdio: ["ignore", "pipe", "pipe"] },
    );
    owner = proc;
    ownerClosed = new Promise<void>((r) => proc.once("close", () => r()));
    let output = "",
      errors = "";
    proc.stdout.on("data", (chunk) => {
      output = (output + chunk).slice(-8192);
    });
    proc.stderr.on("data", (chunk) => {
      errors = (errors + chunk).slice(-8192);
    });
    await until(() => {
      assert.equal(proc.exitCode, null, errors);
      return output.includes('"state":"ready"');
    }, "owner ready");
  }
  async function stop() {
    if (owner && owner.exitCode === null && !owner.signalCode) {
      owner.kill("SIGTERM");
      if (
        !(await Promise.race([ownerClosed!.then(() => true), delay(4000, false, { ref: false })]))
      ) {
        owner.kill("SIGKILL");
        await ownerClosed;
      }
    }
    owner = undefined;
    ownerClosed = undefined;
  }
  async function desktop(taskId: string) {
    app = await _electron.launch({
      args: [
        path.join(pkg, "dist/main.js"),
        "--user-data-dir=" + path.join(root, "electron"),
        "--use-mock-keychain",
      ],
      cwd: root,
      env,
      timeout: 25000,
    });
    const page = await app.firstWindow({ timeout: 20000 });
    page.setDefaultTimeout(12000);
    await mainMenu(page).waitFor();
    assert.ok(page.url().startsWith("file://"));
    await (await openMainNavigation(page)).getByRole("button", { name: "任务中心", exact: true }).click();
    await page.getByTestId("fix-open-" + taskId).click();
    await page.getByTestId("fix-chat-open").click();
    return page;
  }
  try {
    fs.mkdirSync(home, { mode: 0o700 });
    await new Promise<void>((ok, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", ok);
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
    await new FileVault(path.join(home, "vault")).set("jira-pat", fixtureToken);
    await start();
    const { taskId } = await cli<FixTaskSummary>(
      "fix",
      "start",
      ticket,
      "--command-id",
      "cv-smoke-start",
    );
    await until(async () => {
      const snap = await cli<FixSnapshot>("fix", "show", taskId);
      assert.ok(
        !["cancelled", "blocked", "interrupted"].includes(snap.phase),
        JSON.stringify(snap),
      );
      return snap.phase === "analyzed";
    }, "offline analysis");
    const snapshot = await cli<FixSnapshot>("fix", "show", taskId);
    const create = (key: string) =>
      cli<ConversationReceipt>("chat", "create", taskId, "--command-id", key);
    const first = await create("cv-cli-create"),
      id = first.conversationId;
    const get = (sessionId: string, ...args: string[]) =>
      cli<ConversationView>("chat", "show", sessionId, ...args);
    const send = (sessionId: string, rev: number, q: string, key: string, history = false) =>
      cli<ConversationReceipt>(
        "chat",
        "send",
        sessionId,
        "--question",
        q,
        "--revision",
        String(rev),
        "--command-id",
        key,
        ...(history ? ["--use-history"] : []),
      );
    async function settled(sessionId: string, seq: number) {
      let v: ConversationView | undefined;
      await until(
        async () => {
          v = await get(sessionId);
          const row = v.turns.find((t) => t.seq === seq);
          if (row) assert.ok(!["failed", "interrupted"].includes(row.status), JSON.stringify(row));
          return row?.status === "completed";
        },
        "turn " + seq + " in " + sessionId,
      );
      return v!;
    }
    let page = await desktop(taskId);
    await page.getByTestId("fix-chat-select-" + id).click();
    const guiQuestion = "依据哪段日志？";
    await page.getByTestId("fix-chat-question").fill(guiQuestion);
    await page.getByTestId("fix-chat-send").click();
    const seen = await settled(id, 1),
      one = seen.turns[0];
    assert.equal(one.question, guiQuestion);
    assert.equal(one.taskRevision, snapshot.revision);
    assert.equal(seen.session.taskId, taskId);
    assert.equal(seen.session.agentRunId, snapshot.agentRunId);
    assert.ok(one.answer?.citations.length, JSON.stringify(one));
    assert.ok(
      one.answer.citations.some(
        (c) => c.kind === "evidence" && c.id === logId && c.sha256 === snapshot.evidence[0].sha256,
      ),
    );
    await assert.rejects(
      send(id, seen.session.revision, "提交这个修复", "no-history"),
      "implicit history must fail",
    );
    const cliQuestion = "提交这个修复";
    const posted = await send(id, seen.session.revision, cliQuestion, "cv-cli-turn", true);
    let second = await settled(id, 2);
    assert.equal(second.turns[1].turnId, posted.turnId);
    assert.equal(second.turns[1].answer?.suggestedStage, "deliver");
    const replay = await send(id, seen.session.revision, cliQuestion, "cv-cli-turn", true);
    assert.deepEqual(posted, replay, "retry yields the same receipt");
    // No refresh: an idle GUI must pick up a remote turn that is already complete.
    const projection = page.getByTestId("fix-chat-projection");
    await projection.waitFor();
    const turn = page.getByTestId("fix-chat-turn-2");
    assert.ok((await turn.innerText()).includes(cliQuestion));
    assert.equal(await turn.getByRole("button").count(), 0);
    await page.getByTestId("fix-chat-question").fill("继续解释证据");
    assert.ok(
      await page.getByTestId("fix-chat-send").isDisabled(),
      "history rebase cannot be implicit",
    );
    // Create from the GUI in the same task. A second independently addressable session is visible to CLI.
    await page.getByTestId("fix-chat-create").click();
    await until(
      async () => (await page.getByTestId("fix-chat-id").textContent()) !== id,
      "second GUI session",
    );
    const other = (await page.getByTestId("fix-chat-id").textContent())!;
    const listed = await cli<ConversationListPage>("chat", "list", taskId);
    assert.deepEqual(new Set(listed.sessions.map((x) => x.conversationId)), new Set([id, other]));
    const empty = await get(other);
    assert.equal(empty.turns.length, 0);
    await send(other, empty.session.revision, "当前状态是什么？", "independent-turn");
    await settled(other, 1);
    await page.getByTestId("fix-chat-refresh").click();
    await page.getByTestId("fix-chat-turn-1").waitFor();
    assert.ok((await page.getByTestId("fix-chat-turn-1").innerText()).includes("当前状态是什么？"));
    // New renderer, CLI client and owner process. Reattach using the original ID, never replaying a turn.
    await app!.close();
    app = undefined;
    await stop();
    await start();
    assert.deepEqual(await get(id), second);
    page = await desktop(taskId);
    await page.getByTestId("fix-chat-select-" + id).click();
    await page.getByTestId("fix-chat-question").fill("继续解释证据");
    assert.ok(await page.getByTestId("fix-chat-send").isDisabled());
    await page.getByTestId("fix-chat-history").check();
    await page.getByTestId("fix-chat-send").click();
    second = await settled(id, 3);
    assert.deepEqual(
      second.turns.map((t) => t.seq),
      [1, 2, 3],
    );
    assert.equal(second.turns[2].useHistory, true);
    assert.equal(second.turns[2].question, "继续解释证据");
    const latest = await get(id, "--limit", "1");
    assert.deepEqual(
      latest.turns.map((t) => t.seq),
      [3],
    );
    assert.ok(latest.nextBefore);
    const older = await get(id, "--limit", "2", "--before", String(latest.nextBefore));
    assert.deepEqual(
      older.turns.map((t) => t.seq),
      [1, 2],
    );
    await page.getByTestId("fix-chat-archive").click();
    await page.getByTestId("fix-chat-archived").waitFor();
    const archived = await get(id);
    assert.ok(archived.session.archived);
    assert.equal((await get(other)).session.archived, false);
    await assert.rejects(send(id, archived.session.revision, "再来一轮", "after-archive", true));
    assert.deepEqual(
      await cli<FixSnapshot>("fix", "show", taskId),
      snapshot,
      "conversation cannot modify task",
    );
    assert.equal(
      (await cli<{ receipts: unknown[] }>("fix", "write-status", taskId)).receipts.length,
      0,
    );
    const pendingTask = await cli<FixTaskSummary>(
      "fix",
      "start",
      ticket,
      "--review",
      "--command-id",
      "review-before-evidence",
    );
    const waiting = await cli<FixSnapshot>("fix", "show", pendingTask.taskId);
    assert.equal(waiting.phase, "needs_input");
    const reviewSession = await cli<ConversationReceipt>(
      "chat",
      "create",
      pendingTask.taskId,
      "--command-id",
      "waiting-conversation",
    );
    const review = await get(reviewSession.conversationId);
    await cli<ConversationReceipt>(
      "chat",
      "archive",
      reviewSession.conversationId,
      "--revision",
      String(review.session.revision),
      "--command-id",
      "archive-while-pending",
    );
    assert.ok((await get(reviewSession.conversationId)).session.archived);
    assert.deepEqual(
      await cli<FixSnapshot>("fix", "show", pendingTask.taskId),
      waiting,
      "archive cannot answer the pending request, cancel the task, or start fetching",
    );
    // Reuse the same persisted task, but now start a desktop owner. Stub only the OS-facing
    // ports in this disposable process; there is no production approval/environment switch.
    await app!.close();
    app = undefined;
    await stop();
    const site = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const cfg = path.join(home, "config.json"),
      config = JSON.parse(fs.readFileSync(cfg, "utf8"));
    config.llm = {
      default: "fixture-ranker",
      providers: [
        {
          id: "fixture-ranker",
          kind: "api",
          protocol: "openai-compatible",
          model,
          baseUrl: site + "/v1",
          apiKey: "vault://jira-conversation-local-model",
        },
      ],
    };
    fs.writeFileSync(cfg, JSON.stringify(config));
    await new FileVault(path.join(home, "vault")).set("jira-conversation-local-model", modelToken);
    Object.assign(env, {
      MX_AGENT_CLI_GRANTS: "control,approve",
      MX_AGENT_DESKTOP_GRANTS: "control,approve",
      MX_AGENT_CONVERSATION_MODEL_PROVIDER: "fixture-ranker",
      MX_AGENT_CONVERSATION_MODEL_ORIGIN: site,
    });
    page = await desktop(taskId);
    assert.equal((await cli<{ kind: string }>("host", "status")).kind, "desktop");
    const local = await cli<ConversationReceipt>(
      "chat",
      "create",
      taskId,
      "--mode",
      "local-model",
      "--command-id",
      "local-ranker-session",
    );
    const cid = local.conversationId;
    const captured = await app!.evaluateHandle(
      ({ safeStorage, dialog }, expected) => {
        let master = "",
          decision = 0;
        const shown: string[] = [];
        safeStorage.isEncryptionAvailable = () => true;
        safeStorage.getSelectedStorageBackend = () => "gnome_libsecret";
        safeStorage.encryptString = (text: string) => {
          master = text;
          return Buffer.from("fixture-master-handle");
        };
        safeStorage.decryptString = (v: Buffer) => {
          if (v.toString() !== "fixture-master-handle" || !master)
            throw Error("fixture vault mismatch");
          return master;
        };
        dialog.showMessageBox = async (
          ...args: [Electron.MessageBoxOptions] | [Electron.BaseWindow, Electron.MessageBoxOptions]
        ) => {
          const o = args.at(-1) as Electron.MessageBoxOptions;
          if (
            !o.detail ||
            o.title !== "只读 Jira 会话" ||
            !o.detail.includes(expected.cid) ||
            !o.detail.includes(expected.taskId) ||
            !o.detail.includes(expected.site) ||
            !o.detail.includes(expected.model) ||
            o.defaultId !== 0 ||
            o.cancelId !== 0 ||
            !/SHA-256：[a-f0-9]{64}/.test(o.detail) ||
            decision > 1
          )
            throw Error("Unexpected or duplicate native confirmation");
          shown.push(o.detail);
          return { response: decision++, checkboxChecked: false };
        };
        return shown;
      },
      { cid, taskId, site, model },
    );
    await send(cid, (await get(cid)).session.revision, "依据哪段日志？", "denied-model-send");
    await until(
      async () => (await get(cid)).turns[0]?.status === "failed",
      "native deny fails local-model turn",
    );
    assert.equal(posts.length, 0, "denied model turn sent bytes");
    assert.equal((await captured.jsonValue()).length, 1);
    await page.getByTestId("fix-chat-refresh").click();
    await page.getByTestId("fix-chat-select-" + cid).click();
    await page.getByTestId("fix-chat-question").fill("依据哪段日志？");
    await page.getByTestId("fix-chat-history").check();
    await page.getByTestId("fix-chat-send").click();
    const modelTurn = (await settled(cid, 2)).turns[1];
    assert.ok(modelTurn.answer?.citations.length);
    assert.equal(posts.length, 1);
    const shown = await captured.jsonValue();
    await captured.dispose();
    assert.equal(shown.length, 2);
    assert.ok(
      shown[1].includes(modelTurn.turnId) && shown[1].includes(posts[0]),
      "dialog must bind actual turn and HTTP payload",
    );
    assert.deepEqual(await cli<FixSnapshot>("fix", "show", taskId), snapshot);
    assert.deepEqual(requests, { body: 1, writes: 0, unexpected: [] });
    assert.ok(!fs.existsSync(trace) || !fs.readFileSync(trace, "utf8").trim(), "no Git call");
    console.log(
      JSON.stringify({
        result: "passed",
        runtime: "built Electron + CLI + restarted headless owner + desktop owner",
        jira: "loopback fixture",
        mode: "evidence and local-model fixture; no native thread",
        sessions: 4,
        modelEvidence: "loopback fixture, mocked OS keychain and native decisions",
        modelPostsAfterDeny: 0,
        modelPostsAfterAllow: posts.length,
        archiveDuringReview: waiting.phase,
        idleGuiSawRemoteTurn: true,
        turns: archived.turns.length + 1 + 2,
        taskUnchanged: true,
        writeReceipts: 0,
        jiraWrites: requests.writes,
        attachmentReads: requests.body,
        projectedStage: "deliver",
        guiHistoryOptIn: true,
      }),
    );
  } finally {
    if (app) await app.close().catch(() => app?.process().kill("SIGTERM"));
    await stop();
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((ok) => server.close(() => ok()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
smoke().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
