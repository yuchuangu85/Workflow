/// <reference lib="dom" />
import { openMainNavigation } from "./main-navigation";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { FileVault, workspacePaths } from "@jira/core-config";
import { JiraRestClient, toAdf } from "@jira/jira-client";
import type { TaskDeliveryEffect } from "@jira/shared-ipc";
import { AuditWriter, openDatabase, TaskDao, TicketDao } from "@jira/core-storage";
import { _electron, type ElectronApplication } from "playwright";
import { loadTaskDeliveryPolicy, taskDeliveryPrivateDirectory } from "../src/jira-fix-write-policy";
import { createTaskDeliveryAdapters } from "../src/task-delivery-adapters";
import { TaskJiraDelivery } from "../src/task-jira-delivery";
import { TaskJiraRepair, type TaskRepairView } from "../src/task-jira-repair";

async function smoke() {
  const release = process.argv.includes("--release");
  const delivery = release || process.argv.includes("--delivery");
  const pkg = fs.existsSync("dist/main.js") ? process.cwd() : path.resolve("packages/app-main");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wf-phase3-")));
  const home = path.join(root, "host"),
    repo = path.join(root, "source");
  const taskId = "phase3-smoke",
    key = release ? "LAUNCHER-90005" : "SMOKE-3",
    file = "src/fixture.mjs";
  const invoke: string[] = [],
    unexpected: string[] = [];
  const accountId = "phase4-smoke-owner";
  const commentId = "4025";
  const transition = {
    id: "45",
    fromStatusId: "20",
    toStatusId: "30",
    toStatusName: "READY TO RELEASE",
  };
  let released = false;
  const signing = release ? generateKeyPairSync("ed25519") : undefined;
  const releaseId = "fixture-release-receipt-5";
  const jiraCalls: string[] = [];
  let posted: { id: string; author: { accountId: string }; body: unknown } | undefined;
  const server = createServer(async (req, res) => {
    if (
      delivery &&
      req.url?.startsWith("/rest/api/3/") &&
      req.headers.authorization === "Bearer delivery-fixture-only"
    ) {
      const url = new URL(req.url, "http://fixture.invalid");
      const issue = `/rest/api/3/issue/${key}`;
      // The intended fault is after POST. Do not reuse a fixture socket which may expire while
      // the owner is synchronously validating the Windows ACL and authorization before send.
      const send = (data: unknown) =>
        res
          .writeHead(200, { "content-type": "application/json", connection: "close" })
          .end(JSON.stringify(data));
      jiraCalls.push(`${req.method} ${url.pathname}`);
      if (req.method === "GET" && url.pathname === "/rest/api/3/myself") return send({ accountId });
      if (req.method === "GET" && url.pathname === "/rest/api/3/mypermissions")
        return send({
          permissions: {
            ADD_COMMENTS: { havePermission: true },
            TRANSITION_ISSUES: { havePermission: release },
          },
        });
      if (req.method === "GET" && url.pathname === issue)
        return send({
          id: "2025",
          key,
          fields: {
            summary: "Synthetic fixture",
            issuetype: { id: "71", name: "Defect_new" },
            labels: ["Launcher", "fixture-retained"],
            assignee: { accountId: "fixture-assignee" },
            customfield_17854: { id: "30867", value: "Yes" },
            status: {
              id: released ? transition.toStatusId : transition.fromStatusId,
              name: released ? transition.toStatusName : "Open",
            },
          },
        });
      if (release && url.pathname === issue + "/transitions") {
        if (req.method === "GET")
          return send({
            transitions: released
              ? []
              : [
                  {
                    id: transition.id,
                    name: "Mark ready",
                    fields: {},
                    to: { id: transition.toStatusId, name: transition.toStatusName },
                  },
                ],
          });
        if (req.method === "POST" && !released) {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString("utf-8")), {
            transition: { id: transition.id },
            fields: {},
          });
          released = true;
          return res.writeHead(204, { connection: "close" }).end();
        }
      }
      if (req.method === "POST" && url.pathname === issue + "/comment" && !posted) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString("utf-8");
        posted = {
          id: commentId,
          author: { accountId },
          body: (JSON.parse(body) as { body: unknown }).body,
        };
        if (release) return send(posted);
        // The Phase 4 smoke separately tests loss of the response after an applied comment.
        req.socket.destroy();
        return;
      }
      if (req.method === "GET" && url.pathname === issue + "/comment")
        return send({ startAt: 0, total: posted ? 1 : 0, comments: posted ? [posted] : [] });
      if (req.method === "GET" && url.pathname === issue + "/comment/" + commentId && posted)
        return send(posted);
    }
    if (
      req.method !== "POST" ||
      req.url !== "/v1/chat/completions" ||
      req.headers.authorization !== "Bearer repair-fixture-only"
    ) {
      unexpected.push(`${req.method} ${req.url}`);
      res.writeHead(403).end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    invoke.push(body);
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        model: "fixture",
        choices: [
          {
            message: {
              role: "assistant",
              content: JSON.stringify({
                summary: "Narrow fixture patch",
                replacements: [{ path: file, before: "value = 1", after: "value = 2" }],
              }),
            },
          },
        ],
      }),
    );
  });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    }).trim();
  let app: ElectronApplication | undefined;
  try {
    await new Promise<void>((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    fs.mkdirSync(home);
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, file), "export const value = 1;\n");
    git("init", "--quiet", "--template=");
    git("add", ".");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "base",
    );
    const head = git("rev-parse", "HEAD");
    const indexHash = git("write-tree");
    const validators = [{ command: fs.realpathSync(process.execPath), args: ["--check", file] }];
    const policyDir = path.join(root, "policy");
    const policyFile = path.join(policyDir, "task-delivery.json");
    const releasePolicyFile = path.join(policyDir, "task-release.json");
    if (delivery) {
      taskDeliveryPrivateDirectory(policyDir, true);
      fs.writeFileSync(
        policyFile,
        JSON.stringify({
          version: 1,
          ticketKey: key,
          site: origin,
          exclusiveOwner: true,
          repository: repo,
          stages: ["deliver"],
          allowedFiles: [file],
          verification: validators,
          author: { name: "Delivery Smoke", email: "smoke@example.invalid" },
          writeAccountId: accountId,
        }),
        { mode: 0o600 },
      );
    }
    fs.writeFileSync(path.join(repo, file), "// original checkout WIP\n");
    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({
        version: 1,
        repositories: [
          {
            id: "fixture-repo",
            kind: "local",
            name: "Fixture repository",
            path: repo,
            enabled: true,
          },
        ],
        workspace: { validation: { commands: validators } },
        ...(delivery
          ? { jira: { instanceUrl: origin, deployment: "cloud", auth: { type: "bearer" } } }
          : {}),
        llm: {
          default: "fixture",
          providers: [
            {
              id: "fixture",
              kind: "api",
              protocol: "openai-compatible",
              model: "fixture",
              baseUrl: origin + "/v1",
              apiKey: "vault://jira-fix-local-model",
            },
          ],
        },
      }),
    );
    if (signing) {
      fs.writeFileSync(
        releasePolicyFile,
        JSON.stringify({
          version: 1,
          exclusiveOwner: true,
          ticketKey: key,
          site: origin,
          writeAccountId: accountId,
          repository: repo,
          releasePublicKey: signing.publicKey.export({ type: "spki", format: "pem" }),
          issueTypeId: "71",
          issueType: "Defect_new",
          transitionId: transition.id,
          fromStatusId: transition.fromStatusId,
          toStatusId: transition.toStatusId,
          toStatusName: transition.toStatusName,
          syncFieldId: "customfield_17854",
          syncYesOptionId: "30867",
        }),
        { mode: 0o600 },
      );
    }
    const vault = new FileVault(path.join(home, "vault"));
    await vault.set("jira-fix-local-model", "repair-fixture-only");
    if (delivery) await vault.set("jira-fix-write-token", "delivery-fixture-only");
    const db = openDatabase(path.join(home, "storage.db"));
    try {
      new TicketDao(db).upsert({
        key,
        title: "Phase 3 fixture",
        type: "Bug",
        status: "Open",
        priority: null,
        assignee: null,
        reporter: null,
        project: "SMOKE",
        components: "[]",
        labels: "[]",
        fix_versions: "[]",
        affects_versions: "[]",
        description_md: "Synthetic only",
        environment: null,
        url: null,
        created_at: null,
        updated_at: new Date().toISOString(),
      });
      const tasks = new TaskDao(db);
      tasks.upsert({
        id: taskId,
        ticket_key: key,
        phase: "DONE",
        queue_state: "RUNNING",
        workspace: null,
        source_repos: "[]",
        branch: null,
        node_index: 3,
        pending_json: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        output_json: JSON.stringify({
          analysisWorkflow: {
            version: 1,
            status: "completed",
            result: {
              categories: ["crash"],
              evidence: [],
              mode: "offline",
              summary: "Synthetic crash result",
              report: "Synthetic crash evidence",
            },
          },
        }),
      });
      if (delivery) {
        // Seed a real third-phase signature with the real repair/verification engine before
        // launching Electron. The standalone phase-3 smoke covers the earlier UI and model.
        const workRoot = path.join(workspacePaths(home).workspaces, "reviewed-repairs");
        fs.mkdirSync(path.dirname(workRoot), { recursive: true });
        const repair = new TaskJiraRepair({
          tasks,
          audit: new AuditWriter(db),
          workRoot,
          repositories: () => [{ id: "fixture-repo", path: repo }],
          commands: () => validators,
          confirm: async () => true,
          model: () => ({
            profile: { id: "fixture", revision: 1, configHash: "fixture" },
            displayLabel: "fixture",
            invoke: async () => ({
              summary: "Narrow fixture patch",
              replacements: [{ path: file, before: "value = 1", after: "value = 2" }],
            }),
          }),
        });
        const wait = async (status: TaskRepairView["status"]) => {
          const deadline = Date.now() + 120_000;
          while (Date.now() < deadline) {
            const view = JSON.parse(tasks.get(taskId)!.output_json!)
              .repairWorkflow as TaskRepairView;
            if (view.status === status) return view;
            if (view.status === "failed" || view.status === "interrupted")
              throw new Error(view.reason ?? view.status);
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          throw new Error(`Timed out seeding Phase 3: ${status}`);
        };
        try {
          repair.plan({
            taskId,
            repositoryId: "fixture-repo",
            paths: [file],
            commandId: "fixture-plan",
          });
          const plan = (await wait("planned")).plan!;
          repair.apply({ taskId, planId: plan.id, commandId: "fixture-apply" });
          await wait("verified");
          if (signing) {
            // Seed the previous approved chain using the production host service and a local Jira
            // fixture, then exercise the independent fifth phase via the actual Electron window.
            const prior = new TaskJiraDelivery({
              file: path.join(home, "jira-fix-writes.sqlite"),
              source: repair.deliverySource.bind(repair),
              adapters: createTaskDeliveryAdapters({
                home,
                policy: () => loadTaskDeliveryPolicy(policyFile),
                checkSite: (b) => assert.equal(b.p.site, origin),
                jira: () =>
                  new JiraRestClient({
                    baseUrl: origin,
                    deployment: "cloud",
                    tokenProvider: async () => "delivery-fixture-only",
                  }),
              }),
              confirm: async () => true,
            });
            try {
              const phase4 = [
                "commit",
                "record",
                "comment",
              ] as const satisfies readonly TaskDeliveryEffect[];
              for (const effect of phase4) {
                const step = { taskId, planId: plan.id, effect };
                const draft = await prior.preview({
                  ...step,
                  ...(effect === "comment" ? { template: "current-project" } : {}),
                });
                await prior.execute({
                  ...step,
                  intentHash: draft.intentHash,
                  commandId: `seed-${effect}`,
                });
                assert.equal(
                  prior.view(taskId)?.steps[effect]?.status,
                  "completed",
                  `Fixture ${effect} must be verified`,
                );
              }
              const snapshot = prior.view(taskId)!;
              const { commit, record, comment } = snapshot.steps;
              assert.equal(
                snapshot.repositoryId,
                repair.deliverySource(taskId, plan.id).review.repositoryId,
              );
              const payload = Buffer.from(
                JSON.stringify({
                  version: 1,
                  deliveryVerified: true,
                  taskId,
                  planId: snapshot.planId,
                  ticketKey: key,
                  site: origin,
                  repositoryId: snapshot.repositoryId,
                  commitSha: commit!.receipt!.commitSha,
                  recordId: record!.receipt!.recordId,
                  recordSha256: record!.receipt!.recordSha256,
                  commentId: comment!.receipt!.commentId,
                  bodySha256: comment!.receipt!.bodySha256,
                  releaseId,
                  testIssue: "",
                  fromStatusId: transition.fromStatusId,
                  toStatusId: transition.toStatusId,
                  transitionId: transition.id,
                  expiresAt: new Date(Date.now() + 20 * 60_000).toISOString(),
                }),
              );
              fs.writeFileSync(
                path.join(policyDir, `${taskId}.task-release.json`),
                JSON.stringify({
                  payload: payload.toString("base64"),
                  signature: sign(null, payload, signing.privateKey).toString("base64"),
                }),
                { mode: 0o600 },
              );
            } finally {
              await prior.close();
            }
          }
        } finally {
          await repair.close();
        }
      }
    } finally {
      db.close();
    }
    const env: Record<string, string> = Object.fromEntries(
      [
        "PATH",
        "SystemRoot",
        "COMSPEC",
        "PATHEXT",
        "DISPLAY",
        "WAYLAND_DISPLAY",
        "XAUTHORITY",
      ].flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])),
    );
    Object.assign(env, {
      HOME: root,
      USERPROFILE: root,
      TEMP: root,
      TMP: root,
      TMPDIR: root,
      APPDATA: root,
      LOCALAPPDATA: root,
      MX_AGENT_HOME: home,
      MX_AGENT_FIX_MODEL_PROVIDER: "fixture",
      MX_AGENT_FIX_MODEL_ORIGIN: origin,
      MX_AGENT_LOG_LEVEL: "silent",
    });
    if (delivery) env.MX_AGENT_TASK_DELIVERY_POLICY = policyFile;
    if (release) env.MX_AGENT_TASK_RELEASE_POLICY = releasePolicyFile;
    app = await _electron.launch({
      args: [
        path.join(pkg, "dist/main.js"),
        `--user-data-dir=${path.join(root, "electron")}`,
        "--use-mock-keychain",
      ],
      cwd: root,
      env,
      timeout: 25_000,
    });
    const page = await app.firstWindow({ timeout: 25_000 });
    page.setDefaultTimeout(release ? 240_000 : delivery ? 120_000 : 40_000);
    await app.evaluate(({ dialog, safeStorage }) => {
      let secret: string | undefined;
      safeStorage.isEncryptionAvailable = () => true;
      safeStorage.getSelectedStorageBackend = () => "gnome_libsecret";
      safeStorage.encryptString = (value) => {
        secret = value;
        return Buffer.from("fixture-key");
      };
      safeStorage.decryptString = () => {
        if (!secret) throw new Error("missing fixture key");
        return secret;
      };
      const records: Array<{ message: string; detail: string }> = [];
      (globalThis as typeof globalThis & { phase3Smoke?: typeof records }).phase3Smoke = records;
      dialog.showMessageBox = async (
        ...args: [Electron.MessageBoxOptions] | [Electron.BaseWindow, Electron.MessageBoxOptions]
      ) => {
        const o = args.at(-1) as Electron.MessageBoxOptions;
        if (
          !["Jira Agent 第三期", "Jira Agent 第四期", "Jira Agent 第五期"].includes(
            o.title ?? "",
          ) ||
          !o.detail ||
          o.defaultId !== 0 ||
          o.cancelId !== 0
        )
          throw Error("unexpected dialog");
        records.push({ message: o.message, detail: o.detail });
        return { response: 1, checkboxChecked: false };
      };
    });
    await (await openMainNavigation(page)).getByRole("button", { name: "任务中心", exact: true }).click();
    await page.getByRole("button", { name: "查看", exact: true }).click();
    if (!delivery) {
      await page.getByRole("button", { name: "设置修复方案", exact: true }).click();
      await page
        .getByLabel("代码仓库")
        .locator('option[value="fixture-repo"]')
        .waitFor({ state: "attached" });
      await page.getByLabel("代码仓库").selectOption("fixture-repo");
      await page.getByLabel("仓库相对文件路径").fill(file);
      await page.getByRole("button", { name: "生成修复方案", exact: true }).click();
      await page.getByText("Narrow fixture patch", { exact: true }).waitFor();
      await page.getByRole("button", { name: "请求原生审批以应用并验证", exact: true }).click();
      await page.getByText("验证通过", { exact: true }).waitFor();
      const dialogs = await app.evaluate(
        () =>
          (
            globalThis as typeof globalThis & {
              phase3Smoke: Array<{ message: string; detail: string }>;
            }
          ).phase3Smoke,
      );
      assert.equal(dialogs.length, 2);
      assert.match(dialogs[0]!.detail, new RegExp(head));
      assert.match(dialogs[1]!.detail, /\+export const value = 2/);
      assert.equal(invoke.length, 1);
      assert.ok(invoke[0]!.includes("TclLauncher"));
      assert.deepEqual(unexpected, []);
      assert.equal(git("rev-parse", "HEAD"), head);
      assert.equal(fs.readFileSync(path.join(repo, file), "utf8"), "// original checkout WIP\n");
      await page.getByRole("button", { name: "查看报告", exact: true }).click();
      await page
        .getByRole("dialog")
        .getByRole("heading", { name: "第三期 · 隔离修复与验证" })
        .waitFor();
      console.log(
        "PASS: real Electron IPC, fixture loopback model, two native dialog calls, real isolated Node/Git validation; original repo and Jira untouched",
      );
      return;
    }
    const panel = page.getByRole("region", { name: release ? "第五期 · 走单" : "第四阶段交付" });
    const preview = (name: string) =>
      panel.getByRole("button", { name: `预览：${name}`, exact: true });
    const approve = (name: string) =>
      panel.getByRole("button", { name: `请求原生审批：${name}`, exact: true });
    const prepareApproval = async (name: string) => {
      await preview(name).click();
      const button = approve(name);
      await button.or(panel.getByRole("alert")).first().waitFor();
      assert.ok(await button.isVisible(), `Cannot preview ${name}: ${await panel.innerText()}`);
    };
    if (release) {
      await prepareApproval("走单");
      assert.match((await panel.locator("pre span").textContent()) ?? "", new RegExp(releaseId));
      const writes = () =>
        jiraCalls.filter((call) => call.startsWith("POST ") && call.endsWith("/transitions"));
      assert.deepEqual(writes(), []);
      await approve("走单").click();
      const receipt = panel.getByText(releaseId, { exact: true });
      const releaseFailure = panel
        .getByText("部分完成，待确认", { exact: true })
        .or(panel.getByText("结果未知，继续前请先对账", { exact: true }))
        .or(panel.getByRole("alert"));
      await receipt.or(releaseFailure).first().waitFor();
      assert.ok(
        await receipt.isVisible(),
        `${await panel.innerText()} (${JSON.stringify({ jiraCalls, unexpected })})`,
      );
      assert.ok(released);
      assert.deepEqual(writes(), [`POST /rest/api/3/issue/${key}/transitions`]);
      const dialogs = await app.evaluate(
        () =>
          (
            globalThis as typeof globalThis & {
              phase3Smoke: Array<{ message: string; detail: string }>;
            }
          ).phase3Smoke,
      );
      assert.deepEqual(
        dialogs.map((dialog) => dialog.message),
        ["只批准本次流转 Jira 工单？"],
      );
      assert.match(dialogs[0]!.detail, new RegExp(releaseId));
      assert.deepEqual(unexpected, []);
      assert.equal(git("rev-parse", "HEAD"), head);
      assert.equal(git("write-tree"), indexHash);
      assert.equal(fs.readFileSync(path.join(repo, file), "utf8"), "// original checkout WIP\n");
      console.log(
        "PASS: phase 5 Electron → signed proof → separate native approval → one exact fixture transition → complete readback, no push",
      );
      return;
    }
    await prepareApproval("本地提交");
    await approve("本地提交").click();
    await panel.getByText("提交 SHA", { exact: true }).waitFor();
    await prepareApproval("修复记录");
    await approve("修复记录").click();
    await panel.getByText("修复记录 ID", { exact: true }).waitFor();
    assert.equal(jiraCalls.length, 0, "local steps must not contact Jira");
    await panel.getByLabel("Jira 评论模板").selectOption("current-project");
    await prepareApproval("Jira 评论");
    let rawPreview: string;
    try {
      await approve("Jira 评论").waitFor({ timeout: 90_000 });
      rawPreview = (await panel.locator("pre span").textContent()) ?? "";
      assert.match(rawPreview, /\[Test Report\]/);
    } catch (error) {
      console.error(
        `Phase 4 fixture panel after comment preview:\n${await panel.innerText({ timeout: 3_000 })}`,
      );
      throw error;
    }
    await approve("Jira 评论").click();
    const unknown = panel.getByText("结果未知，继续前请先对账", { exact: true });
    const alert = panel.getByRole("alert");
    await unknown.or(alert).first().waitFor();
    assert.ok(
      await unknown.isVisible(),
      `Comment was not admitted: ${await panel.innerText()} (${JSON.stringify({ jiraCalls, unexpected })})`,
    );
    assert.ok(
      posted,
      `Fixture must receive the comment before dropping its response: ${JSON.stringify({ jiraCalls, unexpected })}`,
    );
    const renderedBody = rawPreview.slice(rawPreview.indexOf("[Root Cause]:"));
    assert.deepEqual(
      posted.body,
      toAdf(renderedBody),
      "ADF content must equal the renderer's exact comment preview",
    );
    await panel.getByRole("button", { name: "只读对账：Jira 评论", exact: true }).click();
    try {
      await panel.getByText(commentId, { exact: true }).waitFor({ timeout: 60_000 });
    } catch (error) {
      console.error(
        `Phase 4 fixture readback: ${JSON.stringify({ jiraCalls, unexpected })}\n${await panel.innerText({ timeout: 3000 })}`,
      );
      throw error;
    }
    const deliveryDialogs = await app.evaluate(
      () =>
        (
          globalThis as typeof globalThis & {
            phase3Smoke: Array<{ message: string; detail: string }>;
          }
        ).phase3Smoke,
    );
    assert.deepEqual(
      deliveryDialogs.map((item) => item.message),
      ["只批准本次创建本地提交？", "只批准本次保存 bugfix 记录？", "只批准本次添加 Jira 评论？"],
    );
    assert.match(deliveryDialogs[2]!.detail, /\[Test Report\]/);
    assert.equal(jiraCalls.filter((item) => item.startsWith("POST ")).length, 1);
    assert.ok(jiraCalls.includes(`GET /rest/api/3/issue/${key}/comment/${commentId}`));
    assert.deepEqual(unexpected, []);
    assert.equal(git("rev-parse", "HEAD"), head);
    assert.equal(git("write-tree"), indexHash);
    assert.equal(fs.readFileSync(path.join(repo, file), "utf8"), "// original checkout WIP\n");
    console.log(
      "PASS: phase 4 Electron → three independent native approvals → real isolated commit and local record → lost Jira POST reply → read-only reconciliation; one fixture POST, original repo untouched",
    );
  } finally {
    await app?.close().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
void smoke().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
