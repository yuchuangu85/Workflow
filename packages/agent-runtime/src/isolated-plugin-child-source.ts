export const ISOLATED_PLUGIN_CHILD_SOURCE = String.raw`
"use strict";
const readline = require("node:readline");
const { pathToFileURL } = require("node:url");
const crypto = require("node:crypto");

for (const method of ["log", "info", "debug", "warn", "error"]) {
  console[method] = (...args) => process.stderr.write(args.map((value) => {
    try { return typeof value === "string" ? value : JSON.stringify(value); }
    catch { return String(value); }
  }).join(" ") + "\n");
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const pendingTools = new Map();
let initialRequest;

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function safeError(error) {
  return error instanceof Error ? error.message : String(error);
}

function toolCall(toolName, input) {
  if (typeof toolName !== "string" || !toolName) return Promise.reject(new Error("toolName must be a non-empty string"));
  const id = crypto.randomUUID();
  send({ type: "toolCall", id, toolName, input });
  return new Promise((resolve, reject) => pendingTools.set(id, { resolve, reject }));
}

async function loadAgent(pluginFile) {
  const moduleUrl = pathToFileURL(pluginFile).href + "?snapshot=" + crypto.randomUUID();
  const mod = await import(moduleUrl);
  const agent = mod.default ?? mod.agent;
  if (!agent || typeof agent !== "object" || typeof agent.analyze !== "function" || !agent.descriptor) {
    throw new Error("插件导出非法（需 default/agent 导出 Agent）");
  }
  return agent;
}

async function execute(request) {
  const agent = await loadAgent(request.pluginFile);
  if (request.operation === "describe") {
    send({ type: "descriptor", descriptor: agent.descriptor });
    return;
  }
  if (request.operation !== "analyze" || !request.context) throw new Error("invalid sandbox request");
  const tools = Object.freeze({ call: toolCall });
  const context = deepFreeze({ ...request.context, tools });
  const result = await agent.analyze(context);
  send({ type: "result", descriptor: agent.descriptor, result });
}

lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!initialRequest) {
    initialRequest = message;
    void execute(message).then(() => process.exit(0), (error) => {
      send({ type: "error", message: safeError(error) });
      process.exit(1);
    });
    return;
  }
  if (message?.type !== "toolResult" || typeof message.id !== "string") return;
  const pending = pendingTools.get(message.id);
  if (!pending) return;
  pendingTools.delete(message.id);
  if (message.ok) pending.resolve(message.value);
  else pending.reject(new Error(typeof message.error === "string" ? message.error : "tool call denied"));
});
`;
