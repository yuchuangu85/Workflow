/// <reference lib="dom" />
import { openMainNavigation } from "./main-navigation";
import assert from "node:assert/strict";
import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import type * as ChildProcessModule from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { _electron, type ElectronApplication, type Page } from "playwright";
import type * as AgentRuntimeModule from "@jira/agent-runtime";

type Json = Record<string, unknown>;
const packageRoot = fs.existsSync("dist/main.js")
  ? process.cwd()
  : path.resolve("packages/app-main");
const repo = path.resolve(packageRoot, "../..");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-skill-smoke-"));
const evidence = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-skill-evidence-"));
const cliEntry = path.join(packageRoot, "dist/cli.js");
const mainEntry = path.join(packageRoot, "dist/main.js");
const packagedExecutable = process.env.MX_SKILL_SMOKE_EXECUTABLE;
const env: Record<string, string> = {};
for (const [name, value] of Object.entries(process.env))
  if (typeof value === "string") env[name] = value;
delete env.MX_WEB_URL;
delete env.ELECTRON_RUN_AS_NODE;
Object.assign(env, {
  MX_AGENT_HOME: home,
  MX_AGENT_CLI_GRANTS: "read,control,configure",
  MX_AGENT_MCP_GRANTS: "read,control,configure",
  MX_AGENT_DESKTOP_GRANTS: "read,control,configure",
  NODE_NO_WARNINGS: "1",
});

function object(value: unknown): Json {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  return value as Json;
}

async function until<T>(read: () => Promise<T | undefined>, message: string): Promise<T> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await sleep(100);
  }
  throw new Error(`Timed out: ${message}`);
}

async function cli(args: string[]): Promise<Json> {
  const { stdout } = await promisify(execFile)(process.execPath, [cliEntry, ...args], {
    env,
    cwd: home,
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return object(JSON.parse(stdout));
}

async function cliCall(operation: string, payload: Json): Promise<unknown> {
  const { stdout } = await promisify(execFile)(process.execPath, [cliEntry, "call", operation, "--params", JSON.stringify(payload)], {
    env, cwd: home, timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout) as unknown;
}

async function ipc(page: Page, channel: string, payload: unknown): Promise<unknown> {
  return page.evaluate(
    async ({ channel, payload }) => {
      const bridge = (
        globalThis as unknown as {
          mxBridge: {
            invoke(
              channel: string,
              payload: unknown,
            ): Promise<{ ok: boolean; data?: unknown; error?: { message?: string } }>;
          };
        }
      ).mxBridge;
      const reply = await bridge.invoke(channel, payload);
      if (!reply.ok) throw new Error(reply.error?.message ?? channel);
      return reply.data;
    },
    { channel, payload },
  );
}

async function ipcDenied(page: Page, channel: string, payload: unknown): Promise<void> {
  const result = await page.evaluate(async ({ channel, payload }) => {
    const bridge = (globalThis as unknown as { mxBridge: { invoke(channel: string, payload: unknown): Promise<{ ok: boolean; error?: { code?: string } }> } }).mxBridge;
    return bridge.invoke(channel, payload);
  }, { channel, payload });
  assert.equal(result.ok, false, "Unattested permission response must not succeed");
  assert.equal(result.error?.code, "E_PERMISSION");
}

async function closeApplication(application: ElectronApplication): Promise<void> {
  const child = application.process();
  const closed = await Promise.race([
    application.close().then(
      () => true,
      () => false,
    ),
    sleep(5000, false, { ref: false }),
  ]);
  if (!closed && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise<void>((resolve) => child.once("close", () => resolve())),
      sleep(5000, undefined, { ref: false }),
    ]);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

function launchApplication(): Promise<ElectronApplication> {
  return _electron.launch({
    ...(packagedExecutable ? { executablePath: packagedExecutable } : {}),
    args: packagedExecutable ? [] : [mainEntry],
    cwd: repo,
    env,
    timeout: 45_000,
  });
}

async function mcp() {
  const child = spawn(
    process.execPath,
    [cliEntry, "mcp", "serve", "--allow", "read,control,configure"],
    { env, cwd: home, stdio: "pipe" },
  );
  child.stdin.on("error", () => undefined);
  const messages = new Map<number, Json>();
  let buffered = "";
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    buffered += chunk;
    for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
      const frame = object(JSON.parse(buffered.slice(0, newline)));
      buffered = buffered.slice(newline + 1);
      if (typeof frame.id === "number") messages.set(frame.id, frame);
    }
  });
  let sequence = 0;
  const rpc = async (method: string, params: Json) => {
    const id = ++sequence;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    const response = await until(async () => {
      assert.equal(child.exitCode, null, stderr);
      return messages.get(id);
    }, method);
    assert.equal(response.error, undefined, JSON.stringify(response));
    return object(response.result);
  };
  await rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "skill-smoke", version: "1" },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return {
    call: async (name: string, input: Json) => {
      const result = await rpc("tools/call", { name, arguments: input });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      return JSON.parse(String(object((result.content as unknown[])[0]).text)) as unknown;
    },
    close: async () => {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null)
        await new Promise<void>((resolve) => child.once("close", () => resolve()));
      assert.equal(child.exitCode, 0, stderr);
    },
    child,
  };
}

function python(): string {
  const probe = spawnSync("python3", ["-c", "import sys,venv; print(sys.executable)"], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(probe.status, 0, "A real Python with venv is required for this smoke");
  return fs.realpathSync(probe.stdout.trim());
}

async function run() {
  let application: ElectronApplication | undefined;
  let lastPage: Page | undefined;
  let transport: Awaited<ReturnType<typeof mcp>> | undefined;
  let headless: ChildProcessWithoutNullStreams | undefined;
  let providerFailure: unknown;
  let providerTurns = 0;
  let electronOutput = "";
  const watch = (app: ElectronApplication) => {
    app
      .process()
      .stderr?.setEncoding("utf8")
      .on("data", (chunk: string) => {
        electronOutput += chunk;
      });
  };
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk: string) => {
      body += chunk;
    });
    request.on("end", () => {
      try {
        providerTurns++;
        const payload = object(JSON.parse(body));
        const messages = payload.messages as Json[];
        const hasTool = messages.some((message) => message.role === "tool");
        const content = String(
          messages.find((message) => message.role === "system")?.content ?? "",
        );
        const context = object(JSON.parse(content.slice(content.lastIndexOf("\n\n") + 2)));
        const activation = object(context.activation);
        const input = object(context.input);
        const message = hasTool
          ? { role: "assistant", content: `Completed ${String(input.title)}` }
          : {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "real-script",
                  type: "function",
                  function: {
                    name: "run_skill_script",
                    arguments: JSON.stringify({
                      activationId: activation.activationId,
                      toolName: "build-report",
                      input,
                    }),
                  },
                },
              ],
            };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            id: "smoke-completion",
            choices: [{ index: 0, message, finish_reason: hasTool ? "stop" : "tool_calls" }],
            usage: { prompt_tokens: 10, completion_tokens: 10 },
          }),
        );
      } catch (error) {
        providerFailure = error;
        response.writeHead(500).end("Local fixture error");
      }
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({
        version: 1,
        llm: {
          default: "smoke-model",
          providers: [
            {
              id: "smoke-model",
              kind: "api",
              protocol: "openai-compatible",
              baseUrl: `http://127.0.0.1:${port}/v1`,
              model: "local-fixture",
              apiKey: "vault://smoke-key",
            },
          ],
        },
      }),
    );
    const source = path.join(home, "source", "smoke-report");
    fs.cpSync(path.join(packageRoot, "resources/builtin-skills/offline-report"), source, {
      recursive: true,
    });
    const skill = path.join(source, "SKILL.md");
    fs.writeFileSync(
      skill,
      fs.readFileSync(skill, "utf8").replace("name: offline-report", "name: smoke-report"),
    );
    application = await launchApplication();
    watch(application);
    let page = await application.firstWindow();
    lastPage = page;
    await page.waitForLoadState("domcontentloaded");
    const bridgeProof = await application.evaluate(
      async ({ app }, localRuntimePackage) => {
        const runtimePackage = app.isPackaged
          ? `${app.getAppPath()}/node_modules/@jira/agent-runtime`
          : localRuntimePackage;
        const require = process
          .getBuiltinModule("module")
          .createRequire(`${runtimePackage}/package.json`);
        const { WorkflowGatewayHostPort, WorkflowGatewayServer } = require(
          runtimePackage,
        ) as typeof AgentRuntimeModule;
        const hostPort = new WorkflowGatewayHostPort();
        hostPort.register(
          {
            name: "skill.catalog",
            kind: "skill",
            description: "Smoke bridge",
            inputSchema: { type: "object" },
          },
          () => ({ proof: true }),
        );
        const server = new WorkflowGatewayServer({
          identity: {
            gatewayId: "electron-smoke",
            taskId: "electron-smoke",
            runId: "electron-smoke",
          },
          hostPort,
          allowedTools: ["skill.catalog"],
        });
        try {
          const gateway = await server.start();
          const { spawnSync } = require("node:child_process") as typeof ChildProcessModule;
          const child = spawnSync(gateway.command, ["-p", "process.versions.node"], {
            env: { ...process.env, ...gateway.env },
            encoding: "utf8",
            timeout: 5000,
          });
          return {
            launcher: gateway.env?.ELECTRON_RUN_AS_NODE,
            status: child.status,
            version: child.stdout.trim(),
          };
        } finally {
          await server.stop();
        }
      },
      path.join(packageRoot, "node_modules/@jira/agent-runtime"),
    );
    assert.equal(bridgeProof.launcher, "1");
    assert.equal(bridgeProof.status, 0);
    assert.match(bridgeProof.version, /^\d+\.\d+\.\d+$/);
    await (await openMainNavigation(page)).getByRole("button", { name: /Skill/ }).click();
    await page.getByLabel("宿主 Skill 目录").fill(source);
    await page.getByRole("button", { name: "导入完整 Skill", exact: true }).click();
    await page.getByText(/已导入 smoke-report/).waitFor();
    const entries = (await ipc(page, "applicationSkill.list", {})) as Json[];
    const imported = entries.find((entry) => entry.name === "smoke-report");
    assert.ok(imported, "GUI import did not publish the complete package");
    const roots = (await ipc(page, "skillRoot.list", {})) as Json[];
    const root = roots.find((candidate) => candidate.id === imported.rootId);
    assert.ok(root);
    const configRoot = { ...root };
    delete configRoot.status;
    await ipc(page, "skillRoot.save", {
      root: {
        ...configRoot,
        trustLevel: "trusted-local",
        runtime: { backend: "trusted-local", python: python() },
      },
    });
    await ipc(page, "applicationSkill.grantTrust", {
      skillId: imported.id,
      capabilities: ["python"],
    });
    await ipc(page, "mcp.setSecret", { entry: "smoke-key", value: "local-fixture-key" });
    await page.getByLabel("执行 Skill").selectOption(String(imported.id));
    await page.getByLabel("声明 Tool").selectOption("build-report");
    await page.getByLabel("JSON 输入").fill(JSON.stringify({ title: "GUI real script" }));
    await page.getByRole("button", { name: "准备 Tool 环境", exact: true }).click();
    await page.getByText("Tool 环境：ready", { exact: true }).waitFor();
    await page.getByRole("button", { name: "脚本执行", exact: true }).click();
    const scriptRun = await until(async () => {
      const list = await cli(["application-skill", "runs"]);
      const candidate = (list.runs as Json[]).find(
        (run) => run.skillId === imported.id && run.kind === "tool",
      );
      if (!candidate) return undefined;
      assert.notEqual(candidate.status, "failed", JSON.stringify(candidate));
      return candidate.status === "completed"
        ? cli(["application-skill", "get", String(candidate.id)])
        : undefined;
    }, "GUI -> real Python -> CLI result");
    assert.equal(object(object(scriptRun.result).result).title, "GUI real script");
    transport = await mcp();
    const observed = object(await transport.call("applicationSkill.getRun", { id: scriptRun.id }));
    assert.equal(observed.status, "completed");
    const artifact = object((object(scriptRun.result).artifacts as unknown[])[0]);
    const bytes = object(await transport.call("applicationSkill.readArtifact", {
      id: scriptRun.id,
      handle: artifact.handle,
    }));
    assert.match(Buffer.from(String(bytes.content), "base64").toString("utf8"), /GUI real script/);
    await page.getByLabel("JSON 输入").fill(JSON.stringify({ title: "GUI full invocation" }));
    await page.getByRole("button", { name: "指令调用", exact: true }).click();
    const invocation = await until(async () => {
      const list = await cli(["application-skill", "runs"]);
      const candidate = (list.runs as Json[]).find(
        (run) => run.skillId === imported.id && run.kind === "invoke",
      );
      if (!candidate) return undefined;
      if (candidate.status === "failed")
        throw new Error(
          JSON.stringify(await cli(["application-skill", "get", String(candidate.id)])),
        );
      return candidate.status === "completed"
        ? cli(["application-skill", "get", String(candidate.id)])
        : undefined;
    }, "GUI invocation -> loopback provider -> real Python -> host checkpoint");
    assert.match(String(object(invocation.result).response), /GUI full invocation/);
    assert.equal((object(invocation.result).toolRuns as unknown[]).length, 1);
    assert.ok(providerTurns >= 2);
    assert.equal(providerFailure, undefined);
    await page
      .getByRole("button", { name: `查看运行 ${String(invocation.id)}`, exact: true })
      .click();
    await application.evaluate(
      ({ session }, destination) => {
        session.defaultSession.once("will-download", (_event, item) =>
          item.setSavePath(destination),
        );
      },
      path.join(evidence, "report.md"),
    );
    await page.getByRole("button", { name: "下载产物 report.md", exact: true }).click();
    await until(async () => {
      const errors = await page.getByRole("alert").allTextContents();
      if (errors.length) throw new Error(errors.join("; "));
      return fs.existsSync(path.join(evidence, "report.md")) ? true : undefined;
    }, "native Electron artifact download");
    assert.match(fs.readFileSync(path.join(evidence, "report.md"), "utf8"), /GUI full invocation/);
    for (const width of [1440, 820]) {
      await application.evaluate(
        ({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 900),
        width,
      );
      await page.getByLabel("执行 Skill").scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(evidence, `skills-${width}.png`) });
    }
    await page.close();
    assert.equal(
      (await cli(["host", "status"])).kind,
      "desktop",
      "closing the window unexpectedly stopped its owner host",
    );
    await transport.close();
    transport = undefined;
    await closeApplication(application);
    application = undefined;
    headless = spawn(
      process.execPath,
      [
        cliEntry,
        "host",
        "start",
        "--allow",
        "read,control,configure",
        "--mcp-allow",
        "read,control,configure",
      ],
      { cwd: home, env, stdio: "pipe" },
    );
    let ready = "";
    let headlessError = "";
    headless.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      ready += chunk;
    });
    headless.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      headlessError += chunk;
    });
    await until(async () => {
      assert.equal(headless!.exitCode, null, headlessError);
      return ready.includes('"state":"ready"') ? true : undefined;
    }, "headless host startup");
    application = await launchApplication();
    watch(application);
    page = await application.firstWindow();
    lastPage = page;
    await page.waitForLoadState("domcontentloaded");
    await (await openMainNavigation(page)).getByRole("button", { name: /Skill/ }).click();
    const attached = object(await ipc(page, "applicationSkill.getRun", { id: invocation.id }));
    assert.equal(attached.status, "completed");
    assert.equal((await cli(["host", "status"])).kind, "headless");
    // A standalone Skill receipt is not a generic AgentRun. Exercise the actual
    // new owner protocol through three real transports without fabricating a
    // human confirmation in a headless host.
    const trust = object(await ipc(page, "applicationSkill.reviewTrust", { skillId: imported.id, capabilities: ["python"] }));
    assert.equal(trust.trustStatus, "active");
    assert.equal(typeof trust.bundleHash, "string");
    const capabilityRequest = {
      schemaVersion: 1, commandId: "agent-skill-smoke-permission", goal: "Build an offline report through the declared Skill capability",
      definition: { id: "workflow-skill-tool", version: "1" },
      profile: { id: "host-skill-policy", revision: 1, configHash: "declared-skill-v1" },
      inputSchemaVersion: 1, outputSchemaVersion: 1,
      input: { skillId: imported.id, toolName: "build-report", bundleHash: trust.bundleHash, input: { title: "Unapproved Agent Skill execution" } },
      budget: { maxCalls: 1, maxDepth: 0, maxParallel: 1, timeoutMs: 60_000 },
    };
    const capabilityRun = object(await cliCall("agentRun.start", capabilityRequest));
    const agentRunId = String(capabilityRun.agentRunId);
    assert.match(agentRunId, /^agent-run-/);
    transport = await mcp();
    const capabilityPending = await until(async () => {
      const run = object(await ipc(page, "agentRun.get", { agentRunId }));
      assert.notEqual(run.status, "failed", JSON.stringify(run));
      return run.status === "needs_permission" ? run : undefined;
    }, "AgentRun awaiting durable exact Skill permission");
    const mcpCapability = object(await transport.call("agentRun.get", { agentRunId }));
    assert.equal(mcpCapability.status, "needs_permission");
    assert.equal(object(await cliCall("agentRun.get", { agentRunId })).status, "needs_permission");
    const mcpInteractions = await transport.call("agentRun.interactions", {}) as Json[];
    assert.ok(Array.isArray(mcpInteractions));
    assert.ok(mcpInteractions.some((candidate) => candidate.agentRunId === agentRunId));
    const interactions = await ipc(page, "agentRun.interactions", {}) as Json[];
    const permission = interactions.find((candidate) => candidate.agentRunId === agentRunId);
    assert.ok(permission, "GUI cannot discover the headless permission interaction");
    assert.equal(permission.kind, "permission"); assert.equal(permission.humanOnly, true);
    const answer = { commandId: "unattested-smoke-response", agentRunId, requestId: permission.id, revision: permission.revision, value: true };
    await ipcDenied(page, "agentRun.respondPermission", answer);
    assert.equal(object(await cliCall("agentRun.get", { agentRunId })).status, "needs_permission");
    const receiptsBefore = capabilityPending.receipts as Json[];
    assert.ok(receiptsBefore?.some((receipt) => receipt.status === "needs_permission"));
    assert.ok(!receiptsBefore.some((receipt) => receipt.status === "executing" || receipt.status === "completed"), "A permission-pending Skill must not execute");
    await (await openMainNavigation(page)).getByRole("button", { name: /Agent/ }).click();
    const agentPanel = page.getByRole("region", { name: "Agent 运行与待办", exact: true });
    await agentPanel.getByRole("button", { name: "刷新运行", exact: true }).click();
    await agentPanel.getByText(agentRunId, { exact: true }).first().waitFor();
    await agentPanel.getByRole("region", { name: `权限待办 ${String(permission.id)}`, exact: true }).waitFor();
    const agentRow = agentPanel.getByRole("row").filter({ hasText: agentRunId });
    await agentRow.getByRole("button", { name: "查看运行", exact: true }).click();
    await agentPanel.getByRole("region", { name: "Agent 运行详情", exact: true }).waitFor();
    for (const width of [1440, 820]) {
      await application.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0].setContentSize(width, 900), width);
      await agentPanel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: path.join(evidence, `agent-runs-permission-${width}.png`) });
    }
    const eventPage = object(await transport.call("agentRun.events", { agentRunId, cursor: 0 }));
    assert.ok((eventPage.events as Json[]).some((event) => event.status === "needs_permission"));
    const cancelledCapability = object(await transport.call("agentRun.cancel", { agentRunId }));
    assert.equal(cancelledCapability.status, "cancelled");
    assert.equal(object(await ipc(page, "agentRun.get", { agentRunId })).status, "cancelled");
    assert.equal(object(await cliCall("agentRun.get", { agentRunId })).status, "cancelled");
    assert.equal(object(await cliCall("agentRun.start", capabilityRequest)).agentRunId, agentRunId);
    assert.equal(object(await cliCall("agentRun.get", { agentRunId })).status, "cancelled");
    await transport.close(); transport = undefined;
    await agentPanel.getByRole("button", { name: "刷新运行", exact: true }).click();
    await agentRow.getByText("已取消", { exact: true }).waitFor();
    await page.screenshot({ path: path.join(evidence, "agent-runs-cancelled.png") });
    fs.writeFileSync(path.join(evidence, "agent-run-acceptance.json"), JSON.stringify({
      agentRunId, definition: capabilityRequest.definition, gui: true, cli: true, mcp: true,
      pendingPermissionVisible: true, unattestedApprovalDenied: true, pendingToolNotExecuted: true,
      cancellationConfirmed: true, duplicateCommandNotReplayed: true,
      evidenceBoundary: "Real compiled Electron/CLI/MCP owner transports; real prepared Python fixture. Agent capability is deliberately not approved or executed; no real model/Jira/Windows/container/release evidence.",
    }, null, 2));
    await closeApplication(application);
    application = undefined;
    assert.equal(
      (await cli(["host", "status"])).kind,
      "headless",
      "attached GUI stopped somebody else's host",
    );
    await cli(["host", "stop"]);
    await new Promise<void>((resolve) => {
      if (headless!.exitCode !== null || headless!.signalCode !== null) resolve();
      else headless!.once("close", () => resolve());
    });
    headless = undefined;
    fs.writeFileSync(
      path.join(evidence, "acceptance.json"),
      JSON.stringify(
        {
          imported: imported.id,
          scriptRun: scriptRun.id,
          invocation: invocation.id,
          providerTurns,
          gui: true,
          cli: true,
          mcp: true,
          attachedHeadless: true,
        },
        null,
        2,
      ),
    );
    console.log(`Application Skill Electron/CLI/MCP smoke passed. Evidence: ${evidence}`);
  } finally {
    if (lastPage && !lastPage.isClosed())
      await lastPage
        .screenshot({ path: path.join(evidence, "last-page.png") })
        .catch(() => undefined);
    fs.writeFileSync(path.join(evidence, "electron-stderr.log"), electronOutput);
    if (fs.existsSync(path.join(home, "logs")))
      fs.cpSync(path.join(home, "logs"), path.join(evidence, "logs"), { recursive: true });
    console.log(`Skill smoke evidence directory: ${evidence}`);
    if (transport) {
      transport.child.kill("SIGTERM");
      await transport.close().catch(() => undefined);
    }
    if (application) await closeApplication(application).catch(() => undefined);
    if (headless) {
      headless.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (headless!.exitCode !== null) resolve();
        else headless!.once("close", () => resolve());
      });
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  }
}

void run().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
