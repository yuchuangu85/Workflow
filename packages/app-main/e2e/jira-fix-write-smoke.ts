// Live desktop owner, shipped renderer, CLI and Git. HTTP, release signer, OS keychain and
// native-dialog choices are disposable fixtures. No production approval hook or external account.
import { mainMenu, openMainNavigation } from "./main-navigation";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import * as fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { FileVault } from "@jira/core-config";
import type { FixSnapshot, FixTaskSummary, FixWritePlan, FixWriteStatus } from "@jira/shared-ipc";
import { _electron, type ElectronApplication } from "playwright";

const run = promisify(execFile);
const pkg = fs.existsSync("dist/main.js") ? process.cwd() : path.resolve("packages/app-main");
const ticket = "MX-901",
  testIssue = "QA-8",
  account = "m3-fixture-writer";
const readToken = "fixture-read",
  writeToken = "fixture-write";
const filename = "value.js";
const src = "const value = null;\n",
  changed = "const value = 1;\n";
const log = Buffer.from(
  "FATAL EXCEPTION: main\njava.lang.IllegalStateException: fixture\n    at com.example.Main.open(Main.java:42)\n",
);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const save = (file: string, data: unknown) =>
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
async function until(f: () => Promise<boolean>, why: string) {
  for (const end = Date.now() + 25_000; Date.now() < end;) {
    if (await f()) return;
    await delay(100);
  }
  throw Error("Timeout: " + why);
}
type CommentResponse = "acknowledged" | "lost-after-store";
function createFixture(response: CommentResponse) {
  let statusId = "10",
    comment: { id: string; body: unknown; author: { accountId: string } } | undefined;
  const proof = {
    exact: response === "acknowledged",
    attempts: 0,
    mismatchedReads: 0,
    exactReads: 0,
  };
  const writes: string[] = [],
    unexpected: string[] = [];
  const prefix = "/rest/api/3/",
    issue = prefix + "issue/";
  const server = createServer(async (req, res) => {
    const { pathname: url, searchParams } = new URL(req.url ?? "/", "http://127.0.0.1");
    const op = req.method + " " + url,
      read = req.headers.authorization === "Bearer " + readToken;
    function json(value: unknown, status = 200) {
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    }
    try {
      if (!read && req.headers.authorization !== "Bearer " + writeToken) throw Error("auth");
      if (
        req.method === "GET" &&
        (url === issue + ticket || (!read && url === issue + testIssue))
      ) {
        const key = url.slice(issue.length);
        return json({
          key,
          fields: {
            project: { key: key.split("-")[0] },
            summary: "Controlled repair fixture",
            status: { name: "Fixture", id: key === ticket ? statusId : "70" },
            issuetype: { name: "Bug" },
            description: "Synthetic failure",
            attachment: [
              { id: "log-1", filename: "crash.log", mimeType: "text/plain", size: log.length },
            ],
          },
        });
      }
      if (req.method === "GET" && url === issue + ticket + "/comment") {
        const comments = comment ? [comment] : [];
        return json({ startAt: 0, total: comments.length, maxResults: 100, comments });
      }
      if (read && req.method === "GET" && url === prefix + "attachment/content/log-1") {
        res.writeHead(200, { "content-type": "text/plain", "content-length": log.length }).end(log);
        return;
      }
      if (read) throw Error("unexpected read credential use");
      if (req.method === "GET" && url === prefix + "myself") return json({ accountId: account });
      if (req.method === "GET" && url === prefix + "mypermissions") {
        const p = searchParams.get("permissions") ?? "";
        assert.equal(searchParams.get("issueKey"), ticket);
        assert.ok(["ADD_COMMENTS", "TRANSITION_ISSUES"].includes(p));
        return json({ permissions: { [p]: { havePermission: true } } });
      }
      if (req.method === "GET" && url === issue + ticket + "/comment/1001" && comment) {
        // The listing has the exact marker. The independent lookup must also prove the author.
        if (!proof.exact) {
          proof.mismatchedReads++;
          return json({ ...comment, author: { accountId: "other-fixture-user" } });
        }
        proof.exactReads++;
        return json(comment);
      }
      if (req.method === "GET" && url === issue + ticket + "/transitions")
        return json({
          transitions:
            statusId === "10"
              ? [{ id: "6", name: "Tested", to: { id: "20", name: "Tested" }, fields: {} }]
              : [],
        });
      if (req.method === "POST") {
        if (url === issue + ticket + "/comment") proof.attempts++;
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (url === issue + ticket + "/comment" && !comment) {
          assert.equal(body.body.type, "doc");
          comment = { id: "1001", body: body.body, author: { accountId: account } };
          writes.push("comment");
          if (response === "lost-after-store") {
            // Jira has committed the comment. Cut the actual HTTP connection before response headers.
            res.destroy();
            return;
          }
          return json(comment, 201);
        }
        if (url === issue + ticket + "/transitions" && statusId === "10") {
          assert.deepEqual(body, { transition: { id: "6" }, fields: {} });
          writes.push("transition");
          statusId = "20";
          res.writeHead(204).end();
          return;
        }
      }
      throw Error("unexpected request");
    } catch (error) {
      unexpected.push(op + ": " + String(error));
      json({ error: "Fixture rejected request" }, 403);
    }
  });
  return { server, writes, unexpected, proof };
}

type DialogHarness = {
  armed?: { gate: string; response: 0 | 1 };
  shown: { message: string; detail: string; response: number }[];
};
type HarnessGlobal = typeof globalThis & { m3Smoke: DialogHarness };
async function arm(app: ElectronApplication, gate: string, response: 0 | 1) {
  await app.evaluate(
    (_, decision) => {
      (globalThis as HarnessGlobal).m3Smoke.armed = decision;
    },
    { gate, response },
  );
}
async function smoke(response: CommentResponse) {
  if (typeof process.getuid !== "function")
    throw Error("M3 private-policy smoke requires POSIX file ownership");
  const root = fs.realpathSync(fs.mkdtempSync(path.join("/tmp", "wf-m3-")));
  const home = path.join(root, "owner"),
    repo = path.join(root, "repo"),
    ops = path.join(root, "operator");
  const policy = path.join(ops, "policy.json");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    USERPROFILE: root,
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    APPDATA: root,
    LOCALAPPDATA: root,
    MX_AGENT_HOME: home,
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    CODEX_HOME: path.join(root, "codex"),
    CLAUDE_CONFIG_DIR: path.join(root, "claude"),
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: os.devNull,
    MX_AGENT_DESKTOP_GRANTS: "control,approve",
    MX_AGENT_CLI_GRANTS: "control,approve",
    MX_AGENT_FIX_WRITE_POLICY: policy,
    NODE_NO_WARNINGS: "1",
  };
  for (const k of ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR"])
    if (process.env[k]) env[k] = process.env[k]!;
  async function cli<T>(...args: string[]): Promise<T> {
    const out = await run(process.execPath, [path.join(pkg, "dist/cli.js"), ...args, "--json"], {
      cwd: root,
      env,
      timeout: 45_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    return JSON.parse(out.stdout) as T;
  }
  const git = async (...args: string[]) =>
    (await run("/usr/bin/git", args, { cwd: repo, env })).stdout.trim();
  const { server, writes, unexpected, proof } = createFixture(response);
  let app: ElectronApplication | undefined;
  try {
    for (const dir of [home, repo, ops]) fs.mkdirSync(dir, { mode: 0o700 });
    await git("init", "-q");
    fs.writeFileSync(path.join(repo, filename), src);
    await git("add", filename);
    await git(
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=f@example.invalid",
      "commit",
      "-qm",
      "fixture baseline",
    );
    const base = await git("rev-parse", "HEAD");
    await new Promise<void>((ok, fail) => {
      server.once("error", fail);
      server.listen(0, "127.0.0.1", ok);
    });
    const site = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const keys = generateKeyPairSync("ed25519");
    save(policy, {
      version: 1,
      ticketKey: ticket,
      site,
      exclusiveOwner: true,
      repository: repo,
      stages: ["repair", "deliver", "transition"],
      allowedFiles: [filename],
      writeAccountId: account,
      verification: [{ command: fs.realpathSync(process.execPath), args: ["--check", filename] }],
      author: { name: "Fixture", email: "fix@example.invalid" },
      transition: {
        id: "6",
        fromStatusId: "10",
        toStatusId: "20",
        testIssue,
        testStatusId: "70",
        releasePublicKey: String(keys.publicKey.export({ type: "spki", format: "pem" })),
      },
    });
    save(path.join(home, "config.json"), {
      version: 1,
      jira: { instanceUrl: site, deployment: "cloud" },
    });
    const vault = new FileVault(path.join(home, "vault"));
    await vault.set("jira-pat", readToken);
    await vault.set("jira-fix-write-token", writeToken);
    app = await _electron.launch({
      args: [
        path.join(pkg, "dist/main.js"),
        "--user-data-dir=" + path.join(root, "electron"),
        "--use-mock-keychain",
      ],
      cwd: root,
      env,
      timeout: 25_000,
    });
    const page = await app.firstWindow({ timeout: 20_000 });
    page.setDefaultTimeout(20_000);
    await mainMenu(page).waitFor();
    assert.ok(page.url().startsWith("file://"));
    await app.evaluate(({ dialog, safeStorage }) => {
      // Only this test process sees these stubs. No unconditional approval or real OS keychain I/O.
      let held: string | undefined;
      safeStorage.isEncryptionAvailable = () => true;
      safeStorage.getSelectedStorageBackend = () => "gnome_libsecret";
      safeStorage.encryptString = (plainText: string) => {
        held = plainText;
        return Buffer.from("smoke-only-key-handle");
      };
      safeStorage.decryptString = (handle: Buffer) => {
        if (!held || handle.toString() !== "smoke-only-key-handle")
          throw Error("Unexpected fixture key");
        return held;
      };
      const h: DialogHarness = { shown: [] };
      (globalThis as HarnessGlobal).m3Smoke = h;
      dialog.showMessageBox = async (
        ...args: [Electron.MessageBoxOptions] | [Electron.BaseWindow, Electron.MessageBoxOptions]
      ) => {
        const o = args[args.length - 1] as Electron.MessageBoxOptions;
        const armed = h.armed;
        h.armed = undefined;
        if (
          !armed ||
          o.title !== "Jira 受控写入" ||
          o.defaultId !== 0 ||
          o.cancelId !== 0 ||
          !o.message.startsWith(armed.gate) ||
          !o.detail?.includes("授权摘要：")
        )
          throw Error("Unexpected native confirmation");
        h.shown.push({ message: o.message, detail: o.detail, response: armed.response });
        return { response: armed.response, checkboxChecked: false };
      };
    });
    assert.equal((await cli<{ kind: string }>("host", "status")).kind, "desktop");
    const { taskId } = await cli<FixTaskSummary>(
      "fix",
      "start",
      ticket,
      "--command-id",
      "start-smoke",
    );
    await until(async () => {
      const s = await cli<FixSnapshot>("fix", "show", taskId);
      assert.ok(!["blocked", "interrupted", "cancelled"].includes(s.phase), JSON.stringify(s));
      return s.phase === "analyzed";
    }, "analysis");
    const snap = await cli<FixSnapshot>("fix", "show", taskId);
    assert.ok(snap.report && snap.writePolicyHash);
    save(path.join(ops, taskId + ".repair.json"), {
      version: 1,
      taskId,
      ticketKey: ticket,
      reportSha256: sha(snap.report),
      analysisRevision: snap.revision,
      baseHead: base,
      rootCause: "Fixture returns a null value",
      replacements: [{ path: filename, before: src, after: changed }],
    });
    const plan = (stage: string) =>
      cli<FixWritePlan>("fix", "write-plan", taskId, "--stage", stage);
    const status = () => cli<FixWriteStatus>("fix", "write-status", taskId);
    const execute = (p: FixWritePlan, commandId: string) => {
      assert.ok(p.intentHash);
      return cli<FixWriteStatus>(
        "fix",
        "write-execute",
        taskId,
        "--stage",
        p.stage,
        "--revision",
        String(p.revision),
        "--intent",
        p.intentHash,
        "--command-id",
        commandId,
      );
    };
    const repair = await plan("repair");
    assert.ok(repair.canExecute, JSON.stringify(repair));
    assert.deepEqual(repair.patch?.files, [filename]);
    await arm(app, "G1", 0);
    await assert.rejects(execute(repair, "denied-repair"));
    assert.ok(!(await status()).receipts.some((r) => r.status === "completed"));
    await (await openMainNavigation(page)).getByRole("button", { name: "任务中心", exact: true }).click();
    await page.getByTestId("fix-open-" + taskId).click();
    await page.getByTestId("fix-write-open").click();
    await page.getByTestId("fix-write-plan-repair").click();
    assert.match(await page.getByTestId("fix-write-diff").innerText(), /\+const value = 1;/);
    await arm(app, "G1", 1);
    await page.getByTestId("fix-write-execute").click();
    await until(
      async () => (await status()).phase === "verified_local",
      "GUI G1 and real verification",
    );
    assert.deepEqual(writes, []);
    const delivery = await plan("deliver");
    assert.ok(delivery.canExecute, JSON.stringify(delivery));
    assert.equal(delivery.actions.length, 3);
    const repositoryId = delivery.scope
      ?.find((v) => v.startsWith("repository:"))
      ?.slice("repository:".length);
    assert.match(repositoryId ?? "", /^[a-f0-9]{64}$/);
    await arm(app, "G2", 1);
    let delivered = await execute(delivery, "deliver-smoke");
    if (response === "lost-after-store") {
      assert.equal(delivered.phase, "outcome_unknown", JSON.stringify(delivered));
      assert.deepEqual(
        delivered.receipts.filter((r) => r.status === "completed").map((r) => r.effect),
        ["repair", "commit", "record"],
      );
      const pending = delivered.receipts.find((r) => r.effect === "comment");
      assert.equal(pending?.status, "outcome_unknown");
      // A duplicate command can retrieve the stored result; a new command cannot reuse a stale plan.
      assert.deepEqual((await execute(delivery, "deliver-smoke")).receipts, delivered.receipts);
      await assert.rejects(execute(delivery, "retry-uncertain-delivery"));
      assert.equal((await plan("deliver")).canExecute, false);
      assert.equal((await plan("transition")).canExecute, false);
      await page.getByTestId("fix-write-unknown").waitFor();
      await page.getByTestId("fix-write-plan-deliver").click();
      await page.getByTestId("fix-write-blockers").waitFor();
      assert.ok(await page.getByTestId("fix-write-execute").isDisabled());
      await until(async () => {
        const s = await status();
        assert.equal(s.phase, "outcome_unknown");
        assert.equal(s.receipts.find((r) => r.id === pending?.id)?.status, "outcome_unknown");
        return proof.mismatchedReads > 0;
      }, "mismatched HTTP readback leaves the exact receipt unknown in both clients");
      assert.equal(proof.attempts, 1, "even unsuccessful duplicate POSTs count");
      assert.deepEqual(writes, ["comment"]);
      // All writes stay disabled. Restore evidence on the HTTP fixture alone, then query status.
      proof.exact = true;
      await until(async () => {
        delivered = await status();
        return delivered.phase === "completed_local";
      }, "read-only HTTP reconciliation after exact evidence is visible");
      const reconciled = delivered.receipts.find((r) => r.id === pending?.id);
      assert.equal(reconciled?.status, "completed");
      assert.match(reconciled.summary, /只读对账/);
      assert.ok(proof.exactReads > 0);
      assert.equal(proof.attempts, 1);
      assert.deepEqual(writes, ["comment"]);
      await page.getByRole("button", { name: "刷新写入回执" }).click();
      await until(
        async () =>
          (await page.getByTestId("fix-write-status").innerText()).includes("completed_local"),
        "GUI sees reconciled receipt",
      );
      assert.equal(await page.getByTestId("fix-write-unknown").count(), 0);
    }
    assert.equal(delivered.phase, "completed_local", JSON.stringify(delivered));
    assert.deepEqual(
      delivered.receipts.filter((r) => r.status === "completed").map((r) => r.effect),
      ["repair", "commit", "record", "comment"],
    );
    assert.deepEqual(writes, ["comment"]);
    const record = fs.readFileSync(path.join(home, "jira-fix-records", taskId + ".md"), "utf8");
    const commitSha = /本地提交：([a-f0-9]{40})/.exec(record)?.[1];
    assert.ok(commitSha && commitSha !== base);
    const beforeProof = await plan("transition");
    assert.ok(!beforeProof.canExecute && !beforeProof.intentHash && beforeProof.blockers.length);
    await page.getByTestId("fix-write-plan-transition").click();
    await page.getByTestId("fix-write-blockers").waitFor();
    assert.ok(await page.getByTestId("fix-write-execute").isDisabled());
    assert.deepEqual(writes, ["comment"]);
    const payload = Buffer.from(
      JSON.stringify({
        version: 1,
        taskId,
        ticketKey: ticket,
        site,
        repositoryId,
        commitSha,
        releaseId: "fixture-release-1",
        testIssue,
        fromStatusId: "10",
        toStatusId: "20",
        transitionId: "6",
        expiresAt: new Date(Date.now() + 120000).toISOString(),
      }),
    );
    save(path.join(ops, taskId + ".release.json"), {
      payload: payload.toString("base64"),
      signature: sign(null, payload, keys.privateKey).toString("base64"),
    });
    await page.getByTestId("fix-write-plan-transition").click();
    await until(
      async () =>
        (await page.getByTestId("fix-write-plan").innerText()).includes("fixture-release-1"),
      "signed release displayed in GUI",
    );
    await arm(app, "G4", 1);
    await page.getByTestId("fix-write-execute").click();
    await until(async () => (await status()).phase === "transitioned", "GUI G4");
    const final = await status();
    assert.deepEqual(
      final.receipts.filter((r) => r.status === "completed").map((r) => r.effect),
      ["repair", "commit", "record", "comment", "transition"],
    );
    const dialogs = await app.evaluate(() => (globalThis as HarnessGlobal).m3Smoke.shown);
    assert.deepEqual(
      dialogs.map((d) => d.message.slice(0, 2) + ":" + d.response),
      ["G1:0", "G1:1", "G2:1", "G4:1"],
    );
    assert.ok(dialogs.every((d) => d.detail.includes(taskId)));
    assert.ok(dialogs[2].detail.includes(delivery.intentHash!));
    assert.ok(dialogs[3].detail.includes(commitSha));
    assert.equal(await git("rev-parse", "HEAD"), base);
    assert.equal(await git("status", "--porcelain"), "");
    assert.equal(await git("remote"), "");
    assert.deepEqual(writes, ["comment", "transition"]);
    assert.deepEqual(unexpected, []);
    assert.equal(proof.attempts, 1);
    console.log(
      JSON.stringify({
        result: "passed",
        runtime: "built desktop owner + GUI + CLI + local Git",
        jira: "loopback Cloud REST fixture",
        commentResponse: response,
        commentPostAttempts: proof.attempts,
        mismatchedCommentReadbacks: proof.mismatchedReads,
        keychainAndNativeDecision: "Playwright mocks",
        release: "fixture signature only",
        taskId,
        commitSha,
        sourceUnchanged: true,
        deniedG1: true,
        blockedG4WithoutProof: true,
        receipts: final.receipts.map((r) => r.effect),
        jiraWrites: writes,
      }),
    );
  } finally {
    if (app) await app.close().catch(() => app?.process().kill("SIGTERM"));
    server.closeAllConnections();
    if (server.listening) await new Promise<void>((ok) => server.close(() => ok()));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
smoke("acknowledged")
  .then(() => smoke("lost-after-store"))
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
