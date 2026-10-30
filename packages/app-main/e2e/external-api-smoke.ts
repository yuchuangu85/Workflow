import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AuditWriter, openDatabase, TaskDao } from "@jira/core-storage";

type Json = Record<string, unknown>;
const LIMIT = 2 * 1024 * 1024;
const TIMEOUT = 15_000;
const keys = ["MX-901", "MX-902"];
const packageRoot = existsSync("dist/cli.js") ? process.cwd() : path.resolve("packages/app-main");
const entry = path.join(packageRoot, "dist/cli.js");
// Keep Unix socket paths short and contain runtime-generated scratch files in the disposable home.
const home = mkdtempSync(
  path.join(process.platform === "win32" ? os.tmpdir() : "/tmp", "wf-api-smoke-"),
);
const children = new Map<ChildProcess, Promise<void>>();
const cancelled = new AbortController();
const env: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  TMPDIR: home,
  TMP: home,
  TEMP: home,
  HOME: home,
  MX_AGENT_HOME: home,
  XDG_CONFIG_HOME: path.join(home, "config"),
  XDG_CACHE_HOME: path.join(home, "cache"),
  CODEX_HOME: path.join(home, "codex"),
  CLAUDE_CONFIG_DIR: path.join(home, "claude"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_TERMINAL_PROMPT: "0",
  NODE_NO_WARNINGS: "1",
};

function object(value: unknown): Json {
  assert.ok(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "Expected JSON object",
  );
  return value as Json;
}

function track(child: ChildProcess): Promise<void> {
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => {
      children.delete(child);
      resolve();
    }),
  );
  children.set(child, closed);
  return closed;
}

async function until<T>(
  read: () => T | undefined | Promise<T | undefined>,
  label: string,
): Promise<T> {
  const deadline = Date.now() + TIMEOUT;
  while (Date.now() < deadline) {
    cancelled.signal.throwIfAborted();
    const value = await read();
    if (value !== undefined) return value;
    await sleep(25);
  }
  throw new Error(`Timed out: ${label}`);
}

async function cli(args: string[], success = true): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [entry, ...args],
      {
        cwd: home,
        env,
        encoding: "utf8",
        timeout: TIMEOUT,
        maxBuffer: LIMIT,
        killSignal: "SIGKILL",
        signal: cancelled.signal,
      },
      (error, stdout, stderr) => {
        try {
          if (!success) {
            assert.ok(
              error && typeof error.code === "number" && error.code !== 0 && !error.signal,
              `Expected a normal nonzero exit: ${args.join(" ")}: ${stderr}`,
            );
            resolve({ stdout, stderr, code: error.code });
          } else {
            assert.ifError(error && new Error(`${args.join(" ")}: ${stderr}`, { cause: error }));
            resolve(JSON.parse(stdout.trim()) as unknown);
          }
        } catch (failure) {
          reject(failure);
        }
      },
    );
    track(child);
  });
}

function launch(args: string[]) {
  const child: ChildProcessWithoutNullStreams = spawn(process.execPath, [entry, ...args], {
    cwd: home,
    env,
    stdio: "pipe",
  });
  const closed = track(child);
  const messages: Json[] = [];
  let pending = "";
  let stderr = "";
  let bytes = 0;
  let fault: Error | undefined;
  const fail = (error: Error): void => {
    fault ??= error;
    child.kill("SIGTERM");
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > LIMIT) {
      fail(new Error("Subprocess stdout exceeded budget"));
      return;
    }
    pending += chunk;
    for (let newline = pending.indexOf("\n"); newline >= 0; newline = pending.indexOf("\n")) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      try {
        assert.ok(line.trim(), "Unexpected blank stdout line");
        messages.push(object(JSON.parse(line)));
        assert.ok(messages.length <= 128, "Too many subprocess stdout frames");
      } catch (error) {
        fail(new Error(`Non-JSON stdout: ${line.slice(0, 200)}`, { cause: error }));
      }
    }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    if (Buffer.byteLength(stderr) + Buffer.byteLength(chunk) > LIMIT)
      fail(new Error("Subprocess stderr exceeded budget"));
    else stderr += chunk;
  });
  const check = (): void => {
    if (fault) throw fault;
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`Subprocess exited early: ${stderr}`);
  };
  const message = (find: (value: Json) => boolean): Promise<Json> =>
    until(
      () => {
        check();
        return messages.find(find);
      },
      `${args.join(" ")} response`,
    );
  const write = (data: string | Buffer): Promise<void> =>
    new Promise((resolve, reject) => {
      check();
      child.stdin.write(data, (error) => (error ? reject(error) : resolve()));
    });
  let sequence = 0;
  const rpc = async (method: string, params: Json = {}, fragmented = false): Promise<Json> => {
    const id = ++sequence;
    const frame = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    if (fragmented) {
      const split = frame.indexOf(Buffer.from("\u4e2d")) + 1;
      assert.ok(split > 0, "Fragment fixture must contain a Chinese UTF-8 code point");
      await write(frame.subarray(0, split));
      await sleep(10);
      await write(frame.subarray(split, split + 1));
      await sleep(10);
      await write(frame.subarray(split + 1));
    } else await write(frame);
    return message((value) => value.id === id);
  };
  const finish = async (): Promise<void> => {
    child.stdin.end();
    await until(() => (children.has(child) ? undefined : true), "stdio process exit");
    await closed;
    if (fault) throw fault;
    assert.equal(child.exitCode, 0, stderr);
    assert.equal(pending, "", "Unterminated stdout frame");
    for (const value of messages) assert.equal(value.jsonrpc, "2.0", "Non-JSONRPC stdout");
  };
  return { child, closed, messages, message, write, rpc, finish };
}

async function facade(allow?: string) {
  const process = launch(["mcp", "serve", ...(allow ? ["--allow", allow] : [])]);
  const initialized = await process.rpc(
    "initialize",
    {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "\u4e2d\u6587 fragmented smoke", version: "1" },
    },
    true,
  );
  assert.equal(object(initialized.result).protocolVersion, "2025-11-25");
  await process.write(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n",
  );
  const listing = object((await process.rpc("tools/list")).result);
  assert.ok(Array.isArray(listing.tools));
  return { ...process, names: listing.tools.map((tool) => String(object(tool).name)) };
}

function tool(reply: Json): Json {
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  const result = object(reply.result);
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.ok(Array.isArray(result.content));
  return object(JSON.parse(String(object(result.content[0]).text)));
}

function issue(key: string): Json {
  return {
    key,
    fields: {
      summary: "\u4e2d\u6587 local smoke",
      project: { key: "MX" },
      status: { name: "Open" },
      issuetype: { name: "Bug" },
      description: "Local read-only fixture; skip logs and retain human checkpoints.",
      created: "2026-01-01T00:00:00Z",
      updated: "2026-01-01T00:00:00Z",
    },
  };
}

async function run(): Promise<void> {
  const requests: string[] = [];
  let fixtureFailure: unknown;
  let holdLookup = false;
  let lookupHeld = false;
  let releaseLookup: (() => void) | undefined;
  const server = createServer((request, response) => {
    void (async () => {
      assert.equal(request.url, "/mcp");
      if (request.method === "DELETE") {
        response.writeHead(204).end();
        return;
      }
      if (request.method === "GET") {
        response.writeHead(405).end();
        return;
      }
      assert.equal(request.method, "POST");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += Buffer.byteLength(chunk);
        assert.ok(size <= 64 * 1024, "Fixture request exceeded budget");
        chunks.push(Buffer.from(chunk));
      }
      const message = object(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      let result: unknown;
      if (message.method === "initialize")
        result = {
          protocolVersion: "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "local-jira-smoke", version: "1" },
        };
      else if (message.method === "tools/list")
        result = {
          tools: [
            {
              name: "jira_get_issue",
              description: "Local issue fixture",
              annotations: { readOnlyHint: true },
              inputSchema: {
                type: "object",
                properties: { issueKey: { type: "string" } },
                required: ["issueKey"],
              },
            },
            {
              name: "jira_search",
              description: "Local search fixture",
              annotations: { readOnlyHint: true },
              inputSchema: {
                type: "object",
                properties: {
                  jql: { type: "string" },
                  startAt: { type: "integer" },
                  maxResults: { type: "integer" },
                },
                required: ["jql"],
              },
            },
          ],
        };
      else if (message.method === "ping") result = {};
      else {
        assert.equal(message.method, "tools/call");
        const params = object(message.params);
        const args = object(params.arguments);
        const name = String(params.name);
        requests.push(name);
        assert.ok(requests.length <= 100, "Too many fixture tool calls");
        assert.ok(["jira_get_issue", "jira_search"].includes(name), "No mutating fixture tools");
        if (name === "jira_get_issue")
          assert.ok(keys.includes(String(args.issueKey)), "Unknown fixture issue");
        if (name === "jira_get_issue" && holdLookup) {
          lookupHeld = true;
          await new Promise<void>((resolve) => {
            releaseLookup = resolve;
          });
        }
        const data =
          name === "jira_get_issue"
            ? issue(String(args.issueKey))
            : { issues: keys.map(issue), total: keys.length, startAt: 0, maxResults: 50 };
        result = { content: [{ type: "text", text: JSON.stringify(data) }] };
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    })().catch((error: unknown) => {
      fixtureFailure ??= error;
      response.writeHead(500).end("Local fixture failed");
    });
  });
  server.requestTimeout = 5_000;
  const stop = (): void => cancelled.abort(new Error("Smoke interrupted"));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const deadline = setTimeout(
    () => cancelled.abort(new Error("Smoke exceeded 120 seconds")),
    120_000,
  );
  try {
    assert.ok(existsSync(entry), "Build app-main before running the external smoke");
    assert.ok(
      statSync(entry).mtimeMs >= statSync(path.join(packageRoot, "src/cli.ts")).mtimeMs,
      "Rebuild stale compiled CLI",
    );
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    writeFileSync(
      path.join(home, "mcp-servers.json"),
      JSON.stringify({
        version: 1,
        defaults: { healthCheck: { enabled: false } },
        servers: [
          {
            id: "local-smoke",
            enabled: true,
            transport: "http",
            status: "active",
            url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
            timeout: { connectMs: 2_000, requestMs: 5_000 },
            retry: { max: 0, backoffMs: 100 },
          },
        ],
      }),
    );
    writeFileSync(
      path.join(home, "jira-mcp.json"),
      JSON.stringify({ version: 1, serverId: "local-smoke" }),
    );
    const host = launch([
      "host",
      "start",
      "--allow",
      "read,control,approve",
      "--mcp-allow",
      "read,control",
    ]);
    const ready = await host.message((value) => value.state === "ready");
    assert.equal(ready.pid, host.child.pid);
    const duplicate = object(await cli(["host", "start"], false));
    assert.match(String(duplicate.stderr), /E_CONFLICT|已有.*宿主/);
    const imported = object(await cli(["ticket", "import", ...keys]));
    assert.deepEqual(imported.imported, keys);
    assert.deepEqual(imported.failed, []);
    const searched = await cli(["ticket", "search", "--jira", "--jql", "ORDER BY updated DESC"]);
    assert.ok(Array.isArray(searched) && searched.length === keys.length);
    const created = object(await cli(["task", "create", keys[0]]));
    const taskId = String(created.taskId);
    const get = async (id: string): Promise<Json> => object(await cli(["task", "get", id]));
    const checkpoint = await until(async () => {
      const task = await get(taskId);
      assert.notEqual(task.phase, "FAILED", JSON.stringify(task));
      return task.pending && object(task.pending).gate === "LOG_DOWNLOAD_DECISION"
        ? task
        : undefined;
    }, "manual log checkpoint");
    const timeline = object(await cli(["task", "timeline", taskId]));
    assert.ok(Array.isArray(timeline.items) && timeline.items.length > 0);
    await cli(["task", "pause", taskId]);
    assert.equal((await get(taskId)).status, "PAUSED");
    await cli(["task", "resume", taskId]);
    assert.equal(
      object((await get(taskId)).pending).approvalId,
      object(checkpoint.pending).approvalId,
    );

    const readonly = await facade();
    assert.ok(readonly.names.includes("task.get"));
    assert.ok(!readonly.names.includes("task.create") && !readonly.names.includes("task.approve"));
    assert.equal(
      tool(await readonly.rpc("tools/call", { name: "task.get", arguments: { taskId } })).taskId,
      taskId,
    );
    for (const name of ["task.create", "task.approve"]) {
      const denied = await readonly.rpc("tools/call", {
        name,
        arguments: { key: keys[1], taskId },
      });
      assert.equal(object(denied.error).code, -32602);
    }
    await readonly.finish();
    assert.deepEqual(await cli(["task", "list", "--ticket", keys[1]]), []);
    const control = await facade("control");
    assert.ok(control.names.includes("task.create") && control.names.includes("task.abort"));
    assert.ok(!control.names.includes("task.approve"));
    const secondId = String(
      tool(await control.rpc("tools/call", { name: "task.create", arguments: { key: keys[1] } }))
        .taskId,
    );
    await control
      .rpc("tools/call", {
        name: "task.abort",
        arguments: { taskId: secondId, reason: "Local smoke complete" },
      })
      .then(tool);
    await until(
      async () => ((await get(secondId)).status === "ABORTED" ? true : undefined),
      "MCP task abort settlement",
    );
    await control.finish();

    // Seed original ledger history for a terminal no-Agent task, never a live sender.
    const receiptDb = openDatabase(path.join(home, "storage.db"));
    try {
      const tasks = new TaskDao(receiptDb);
      for (const attempt of [0, 1]) tasks.claimEffect({ task_id: secondId, attempt, kind: "commit",
        operation_key: `${secondId}:${attempt}:commit`, request_json: JSON.stringify({ workspace: "/private/fixture", token: "fixture-secret" }),
        checkpoint_json: "{}" });
      tasks.completeEffect(secondId, "commit", JSON.stringify({ hash: "a".repeat(40) }), 1);
    } finally { receiptDb.close(); }
    const receiptParams = { taskId: secondId, limit: 1 };
    const receiptPage = object(await cli(["call", "task.receipts", "--params", JSON.stringify(receiptParams)]));
    assert.equal(receiptPage.hasMore, true);
    assert.equal(object((receiptPage.receipts as unknown[])[0]).status, "outcome_unknown");
    assert.equal(object(object((receiptPage.receipts as unknown[])[0]).intent).agentRunId, undefined);
    assert.doesNotMatch(JSON.stringify(receiptPage), /private|fixture-secret/);
    const receiptFacade = await facade();
    assert.ok(receiptFacade.names.includes("task.receipts") && receiptFacade.names.includes("ticket.receipt"));
    assert.deepEqual(tool(await receiptFacade.rpc("tools/call", { name: "task.receipts", arguments: receiptParams })), receiptPage);
    const lastPage = tool(await receiptFacade.rpc("tools/call", { name: "task.receipts",
      arguments: { ...receiptParams, cursor: receiptPage.nextCursor } }));
    assert.equal(lastPage.hasMore, false);
    assert.equal(object((lastPage.receipts as unknown[])[0]).status, "completed");
    const forged = await receiptFacade.rpc("tools/call", { name: "task.receipts", arguments: { ...receiptParams, approvalRef: "forged" } });
    const rejected = object(forged.result);
    assert.equal(rejected.isError, true);
    assert.match(String(object((rejected.content as unknown[])[0]).text), /additional properties/);
    await receiptFacade.finish();

    const nodeInput = path.join(home, "skip.json");
    writeFileSync(nodeInput, JSON.stringify({ mode: "skip" }));
    await cli([
      "task",
      "approve",
      taskId,
      "--approval",
      String(object(checkpoint.pending).approvalId),
      "--decision",
      "approve",
      "--input",
      nodeInput,
      "--note",
      "Local fixture: no logs required",
    ]);
    await until(
      async () =>
        object((await get(taskId)).output).logDownloadDecision === "skip" ? true : undefined,
      "durable skip decision",
    );
    const replay = object(
      await cli(["task", "timeline", taskId, "--after-id", String(timeline.highWatermark)]),
    );
    assert.ok(Array.isArray(replay.items) && replay.items.length > 0);
    assert.ok(
      replay.items.every((item) => Number(object(item).id) > Number(timeline.highWatermark)),
    );
    const report = object(await cli(["report", "export", "--task", taskId, "--format", "md"]));
    const reportPath = String(report.path);
    assert.ok(path.resolve(reportPath).startsWith(path.join(home, "reports") + path.sep));
    assert.match(readFileSync(reportPath, "utf8"), new RegExp(keys[0]));
    const status = object(await cli(["host", "status"]));
    assert.equal(status.pid, ready.pid);
    assert.equal(status.instance, ready.instance);
    // Hold an admitted read across stop; successful completion must precede ownership release.
    holdLookup = true;
    const inFlight = cli(["ticket", "get", keys[0]]);
    void inFlight.catch(() => undefined);
    await until(() => (lookupHeld ? true : undefined), "admitted read before shutdown");
    assert.equal(object(await cli(["host", "stop"])).requested, true);
    assert.ok(children.has(host.child), "Host exited before draining the admitted read");
    releaseLookup!();
    assert.equal(object(await inFlight).key, keys[0]);
    await until(() => (children.has(host.child) ? undefined : true), "host shutdown drain");
    await host.closed;
    assert.equal(host.child.exitCode, 0);
    assert.ok(
      !existsSync(path.join(home, "runtime-host/owner.json")),
      "Application owner not released",
    );
    assert.equal(host.messages.length, 1, "Host stdout must contain only readiness JSON");
    const db = openDatabase(path.join(home, "storage.db"));
    try {
      const tasks = new TaskDao(db);
      assert.equal(JSON.parse(tasks.get(taskId)!.output_json!).logDownloadDecision, "skip");
      assert.equal(tasks.get(secondId)!.queue_state, "ABORTED");
      const audit = new AuditWriter(db);
      assert.ok(audit.query({ taskId, action: "task.created" }).some((row) => row.actor === "cli"));
      assert.ok(
        audit.query({ taskId, action: "log_download.decided" }).some((row) => row.actor === "cli"),
      );
      assert.ok(
        audit
          .query({ taskId: secondId, action: "task.created" })
          .some((row) => row.actor === "mcp"),
      );
      assert.equal(
        Number(db.prepare("SELECT COUNT(*) AS count FROM task_effect").get()!.count),
        2,
        "Unexpected write-effect permit",
      );
      assert.equal(tasks.effects(taskId).length, 0, "Read-only smoke created a live task write permit");
      assert.equal(tasks.effect(secondId, "commit", 0)?.status, "pending", "Receipt query reconciled an unknown write");
    } finally {
      db.close();
    }
    assert.equal(fixtureFailure, undefined);
    assert.ok(
      requests.includes("jira_search") &&
        requests.filter((name) => name === "jira_get_issue").length >= 3,
    );
    assert.equal(children.size, 0, "Subprocess leaked before cleanup");
    process.stdout.write(
      JSON.stringify({
        ok: true,
        cli: "compiled dist/cli.js",
        hostPid: ready.pid,
        taskId,
        secondId,
        checkpoint: "LOG_DOWNLOAD_DECISION",
        approval: "skip",
        report: "exported",
        mcp: "read-only default, explicit control, fragmented Chinese UTF-8, pure JSONRPC",
        audit: "cli and mcp",
        receipts: "same paginated no-Agent history via compiled CLI/MCP, unknown preserved, no replay",
        fixtureCalls: requests.length,
        admittedReadDrained: true,
        ownerReleased: true,
      }) + "\n",
    );
  } finally {
    clearTimeout(deadline);
    releaseLookup?.();
    try {
      for (const [child] of children) child.kill("SIGTERM");
      let force: ReturnType<typeof setTimeout> | undefined;
      let limit: ReturnType<typeof setTimeout> | undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          force = setTimeout(() => {
            for (const [child] of children) child.kill("SIGKILL");
          }, 2_000);
          limit = setTimeout(() => reject(new Error("Failed to reap smoke subprocesses")), 5_000);
          void Promise.all([...children.values()]).then(() => resolve(), reject);
        });
      } finally {
        clearTimeout(force);
        clearTimeout(limit);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      rmSync(home, { recursive: true, force: true });
    }
  }
}

void run().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
