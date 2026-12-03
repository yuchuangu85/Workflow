/// <reference lib="dom" />
import { openMainNavigation } from "./main-navigation";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { FileVault } from "@jira/core-config";
import type { JiraTaskAnalysisView } from "@jira/shared-ipc";
import { _electron, type ElectronApplication } from "playwright";
import { ExternalHostClient } from "../src/external-host";

async function run(): Promise<void> {
  const pkg = fs.existsSync("dist/main.js") ? process.cwd() : path.resolve("packages/app-main");
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "workflow-readonly-")));
  const home = path.join(root, "host");
  const downloadRoot = path.join(root, "downloads");
  const key = "MX-917";
  const trace = path.join(root, "git.log");
  const token = "fixture-only";
  const content = "FATAL EXCEPTION: main\njava.lang.IllegalStateException: synthetic-private\n    at com.example.Main.run(Main.java:42)\n";
  const capture = process.argv.includes("--mixed") ? content + "2025-11-02 10:00:00.000  100  100 I am_anr: [0,123,com.demo,1,Broadcast of Intent]\n" : content;
  const paths: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "", "http://127.0.0.1");
    paths.push(`${req.method} ${url.pathname}`);
    if (req.method !== "GET" || req.headers.authorization !== `Bearer ${token}` || !url.pathname.endsWith(`/issue/${key}`)) {
      res.writeHead(403).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ key, fields: {
      summary: "Read-only workflow synthetic Crash", description: "Synthetic failure", project: { key: "MX" },
      status: { name: "Open" }, attachment: [], issuetype: { name: "Bug" },
    } }));
  });
  const env: Record<string, string> = Object.fromEntries(
    ["PATH", "SystemRoot", "COMSPEC", "PATHEXT", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR"]
      .flatMap(name => process.env[name] ? [[name, process.env[name]!]] : []),
  );
  Object.assign(env, { HOME: root, USERPROFILE: root, TMP: root, TEMP: root, TMPDIR: root, APPDATA: root, LOCALAPPDATA: root,
    MX_AGENT_HOME: home, MX_AGENT_DESKTOP_GRANTS: "control,approve", MX_AGENT_LOG_LEVEL: "silent", GIT_TRACE2_EVENT: trace,
    CODEX_HOME: path.join(root, "codex"), CLAUDE_CONFIG_DIR: path.join(root, "claude") });
  let host: ChildProcess | undefined;
  let app: ElectronApplication | undefined;
  let ownerOutput = "";
  const client = new ExternalHostClient(home, "cli", ["control", "approve"]);
  const launch = () => _electron.launch({ cwd: root, env, args: [path.join(pkg, "dist/main.js"), `--user-data-dir=${path.join(root, "electron")}`], timeout: 20_000 });
  type Task = { phase: string; pending?: { approvalId: string; gate: string }; output: { analysisWorkflow: JiraTaskAnalysisView } };
  const task = (id: string) => client.call("task.get", { taskId: id }) as Promise<Task>;
  async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean, label: string): Promise<T> {
    const end = Date.now() + 20_000;
    while (Date.now() < end) {
      if (host?.exitCode != null) throw new Error(`Host exited: ${ownerOutput}`);
      const value = await read();
      if (ready(value)) return value;
      await delay(75);
    }
    throw new Error(`Timeout: ${label}; owner output: ${ownerOutput}`);
  }
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    fs.mkdirSync(home);
    fs.mkdirSync(path.join(downloadRoot, key), { recursive: true });
    const file = path.join(downloadRoot, key, "crash.log");
    fs.writeFileSync(file, capture);
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ version: 1,
      jira: { instanceUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, deployment: "cloud" },
      workspace: { downloads: { root: downloadRoot } },
    }));
    await new FileVault(path.join(home, "vault")).set("jira-pat", token);
    host = spawn(process.execPath, [path.join(pkg, "dist/cli.js"), "host", "start", "--allow", "control,approve", "--allow-file-vault"],
      { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [host.stdout!, host.stderr!]) stream.on("data", chunk => { ownerOutput = (ownerOutput + String(chunk)).slice(-8192); });
    await until(async () => ownerOutput, value => value.includes('"state":"ready"'), "headless owner ready");
    const { taskId } = await client.call("task.create", { key, execution: { mode: "analysis-only", commandId: "smoke-v1" } }) as { taskId: string };
    await until(() => task(taskId), t => t.pending?.gate === "LOG_DOWNLOAD_DECISION", "existing logs confirmation");
    app = await launch();
    const before = await app.firstWindow();
    await (await openMainNavigation(before)).getByRole("button", { name: "任务中心", exact: true }).click();
    await before.getByRole("button", { name: "查看", exact: true }).click();
    await before.getByRole("button", { name: "不重新下载，继续流程", exact: true }).click();
    const analysis = await until(() => task(taskId), t => t.pending?.gate === "LOG_ANALYSIS", "analysis confirmation");
    await app.close();
    app = undefined;
    await client.call("task.approve", { taskId, approvalId: analysis.pending!.approvalId, decision: "approve", payload: { mode: "analyze" } });
    const result = await until(() => task(taskId), t => t.phase === "DONE", "headless analysis blocked without a configured SDK");
    assert.equal(result.output.analysisWorkflow.status, "blocked");
    assert.equal(result.output.analysisWorkflow.result, undefined);
    assert.match(result.output.analysisWorkflow.reason ?? "", /请先选择日志分析使用的 AI 连接/);
    app = await launch();
    const after = await app.firstWindow();
    await (await openMainNavigation(after)).getByRole("button", { name: "任务中心", exact: true }).click();
    await after.getByRole("button", { name: "查看", exact: true }).click();
    await after.getByText(/请先选择日志分析使用的 AI 连接/).waitFor();
    assert.ok(paths.length > 0 && paths.every(item => /^GET \/rest\/api\/[23]\/issue\/MX-917$/.test(item)), JSON.stringify(paths));
    assert.equal(fs.existsSync(trace), false);
    assert.equal(fs.readFileSync(file, "utf8"), capture);
    console.log("PASS: Electron reattaches to the same blocked N3; no offline fallback, log download, or Git/Jira write");
  } finally {
    await app?.close().catch(() => {});
    if (host && host.exitCode === null && host.signalCode === null) {
      const closed = new Promise<void>(resolve => host!.once("close", () => resolve()));
      host.kill();
      await closed;
    }
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

void run().catch(error => { console.error(error); process.exitCode = 1; });
