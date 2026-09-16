/* global process, setTimeout */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import * as readline from "node:readline";

const configPath = process.argv[2];
if (!configPath) throw new Error("MCP fixture requires a config path");

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error && error.code === "ENOENT") return fallback;
    throw error;
  }
}

function writeJson(file, value) {
  const directory = path.dirname(file);
  const temporary = path.join(directory, `.${path.basename(file)}.${process.pid}.${randomUUID()}.tmp`);
  let descriptor;
  try {
    descriptor = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    fs.renameSync(temporary, file);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    fs.rmSync(temporary, { force: true });
  }
}

function config() {
  return readJson(configPath, {});
}

const initialConfig = config();
const statePath = initialConfig.statePath;
if (!statePath) throw new Error("MCP fixture config requires statePath");
const state = readJson(statePath, { launches: 0, requests: 0, methods: {} });
state.launches += 1;
writeJson(statePath, state);

function responseFor(message, currentConfig) {
  if (message.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: currentConfig.protocolVersion || "2024-11-05",
        capabilities: currentConfig.capabilities || { tools: {} },
        serverInfo: currentConfig.serverInfo || { name: "workflow-mcp-fixture", version: "1.0.0" },
      },
    };
  }
  if (message.method === "tools/list") {
    return { jsonrpc: "2.0", id: message.id, result: { tools: currentConfig.tools || [] } };
  }
  if (message.method === "tools/call") {
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: {
        content: [{ type: "text", text: `fixture:${message.params && message.params.name ? message.params.name : "unknown"}` }],
      },
    };
  }
  return { jsonrpc: "2.0", id: message.id, result: {} };
}

function selectedBehavior(message, currentConfig, methodCount) {
  const configured = currentConfig.behaviors && currentConfig.behaviors[message.method];
  if (!configured) return { kind: "default" };
  const entries = Array.isArray(configured) ? configured : [configured];
  return entries[Math.min(methodCount - 1, entries.length - 1)] || { kind: "default" };
}

function emit(value, behavior) {
  if (behavior.kind === "malformed") {
    process.stdout.write(`${behavior.value || "{malformed-json"}\n`);
    return;
  }

  const payload = JSON.stringify(value);
  if (behavior.kind !== "partial") {
    process.stdout.write(`${payload}\n`);
    return;
  }

  const splitAt = Math.max(1, Math.min(payload.length - 1, behavior.splitAt || Math.floor(payload.length / 2)));
  process.stdout.write(payload.slice(0, splitAt));
  setTimeout(() => process.stdout.write(`${payload.slice(splitAt)}\n`), behavior.delayMs || 10);
}

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  const currentConfig = config();
  state.requests += 1;
  state.methods[message.method] = (state.methods[message.method] || 0) + 1;
  writeJson(statePath, state);

  if (!("id" in message)) return;
  const behavior = selectedBehavior(message, currentConfig, state.methods[message.method]);
  if (behavior.kind === "exit") {
    process.exit(behavior.code || 1);
  }

  let response = responseFor(message, currentConfig);
  if (behavior.kind === "rate-limit") {
    response = {
      jsonrpc: "2.0",
      id: message.id,
      error: {
        code: 429,
        message: behavior.message || "rate limited",
        data: { retryAfterMs: behavior.retryAfterMs || 1000 },
      },
    };
  } else if (behavior.kind === "result") {
    response = { jsonrpc: "2.0", id: message.id, result: behavior.value };
  } else if (behavior.kind === "error") {
    response = {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: behavior.code || -32000, message: behavior.message || "fixture error", data: behavior.data },
    };
  }
  emit(response, behavior);

  const exit = currentConfig.exitAfterRequests;
  if (exit && state.launches <= (exit.launches || 1) && state.requests >= exit.count) {
    setTimeout(() => process.exit(exit.code || 1), exit.delayMs || 0);
  }
});
