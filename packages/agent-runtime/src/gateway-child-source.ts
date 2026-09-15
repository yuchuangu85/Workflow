export const WORKFLOW_GATEWAY_CHILD_SOURCE = String.raw`
"use strict";
const crypto = require("node:crypto");
const net = require("node:net");

const protocolVersion = 1;
const port = Number(process.env.WORKFLOW_GATEWAY_PORT);
const token = process.env.WORKFLOW_GATEWAY_TOKEN || "";
const identity = {
  gatewayId: process.env.WORKFLOW_GATEWAY_ID || "",
  taskId: process.env.WORKFLOW_TASK_ID || "",
  runId: process.env.WORKFLOW_RUN_ID || "",
};
const maxBytes = Number(process.env.WORKFLOW_GATEWAY_MAX_BYTES || 262144);
const timeoutMs = Number(process.env.WORKFLOW_GATEWAY_TIMEOUT_MS || 30000);
const allowedTools = new Set((process.env.WORKFLOW_ALLOWED_TOOLS || "").split(",").filter(Boolean));
const pendingHost = new Map();
const activeMcp = new Map();
let socket;
let hostReady;
let hostBuffer = "";

function safeError(error) {
  return error instanceof Error ? error.message : String(error);
}

function mcpSend(message) {
  const encoded = JSON.stringify(message) + "\n";
  if (Buffer.byteLength(encoded) > maxBytes) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id ?? null, error: { code: -32603, message: "E_GATEWAY_RESPONSE_TOO_LARGE" } }) + "\n");
    return;
  }
  process.stdout.write(encoded);
}

function hostSend(message) {
  const encoded = JSON.stringify(message) + "\n";
  if (Buffer.byteLength(encoded) > maxBytes) throw new Error("E_GATEWAY_REQUEST_TOO_LARGE");
  socket.write(encoded);
}

function failPending(error) {
  for (const pending of pendingHost.values()) pending.reject(error);
  pendingHost.clear();
  hostReady = undefined;
  socket = undefined;
}

function receiveHost(chunk) {
  hostBuffer += chunk.toString("utf8");
  for (;;) {
    const newline = hostBuffer.indexOf("\n");
    if (newline < 0) {
      if (Buffer.byteLength(hostBuffer) > maxBytes) socket.destroy(new Error("E_GATEWAY_RESPONSE_TOO_LARGE"));
      return;
    }
    const line = hostBuffer.slice(0, newline);
    hostBuffer = hostBuffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch { socket.destroy(new Error("E_GATEWAY_INVALID_RESPONSE")); return; }
    if (message.type === "ready") continue;
    if (message.type !== "result" || typeof message.id !== "string") continue;
    const pending = pendingHost.get(message.id);
    if (!pending) continue;
    pendingHost.delete(message.id);
    clearTimeout(pending.timer);
    if (message.ok) pending.resolve(message.value);
    else pending.reject(new Error(message.error && message.error.code || "E_GATEWAY_HANDLER_FAILED"));
  }
}

function connectHost() {
  if (hostReady) return hostReady;
  hostReady = new Promise((resolve, reject) => {
    const candidate = net.createConnection({ host: "127.0.0.1", port });
    socket = candidate;
    const onError = (error) => { reject(error); failPending(error); };
    candidate.once("error", onError);
    candidate.once("connect", () => {
      candidate.off("error", onError);
      candidate.on("error", failPending);
      candidate.on("close", () => failPending(new Error("E_GATEWAY_HOST_CLOSED")));
      candidate.on("data", receiveHost);
      hostSend({ type: "hello", protocolVersion, token, identity });
      resolve();
    });
  });
  return hostReady;
}

async function hostRequest(type, requestId, fields) {
  await connectHost();
  const id = crypto.randomUUID();
  const requestIdentity = { ...identity, requestId };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingHost.delete(id);
      try { hostSend({ type: "cancel", identity: requestIdentity }); } catch {}
      reject(new Error("E_GATEWAY_TIMEOUT"));
    }, timeoutMs);
    pendingHost.set(id, { resolve, reject, timer });
    try { hostSend({ type, id, identity: requestIdentity, ...fields }); }
    catch (error) { clearTimeout(timer); pendingHost.delete(id); reject(error); }
  });
}

function mcpError(id, code, message) {
  mcpSend({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleMcp(message) {
  if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    if (message && Object.prototype.hasOwnProperty.call(message, "id")) mcpError(message.id, -32600, "Invalid Request");
    return;
  }
  if (message.method === "notifications/initialized") return;
  if (message.method === "notifications/cancelled") {
    const mcpId = message.params && message.params.requestId;
    const requestId = activeMcp.get(String(mcpId));
    if (requestId) {
      activeMcp.delete(String(mcpId));
      await connectHost();
      hostSend({ type: "cancel", identity: { ...identity, requestId } });
    }
    return;
  }
  const id = message.id;
  if (id === undefined || id === null) return;
  if (message.method === "initialize") {
    mcpSend({ jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: identity.gatewayId, version: "1.0.0" } } });
    return;
  }
  if (message.method === "ping") { mcpSend({ jsonrpc: "2.0", id, result: {} }); return; }
  const requestId = crypto.randomUUID();
  try {
    if (message.method === "tools/list") {
      const routes = await hostRequest("list", requestId, {});
      const tools = routes.filter((route) => allowedTools.has(route.name)).map((route) => ({ name: route.name, description: route.description, inputSchema: route.inputSchema }));
      mcpSend({ jsonrpc: "2.0", id, result: { tools } });
      return;
    }
    if (message.method === "tools/call") {
      const name = message.params && message.params.name;
      const input = message.params && message.params.arguments || {};
      if (typeof name !== "string" || !allowedTools.has(name)) { mcpError(id, -32602, "E_GATEWAY_ROUTE_DENIED"); return; }
      activeMcp.set(String(id), requestId);
      const value = await hostRequest("invoke", requestId, { toolName: name, input });
      activeMcp.delete(String(id));
      mcpSend({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value } });
      return;
    }
    mcpError(id, -32601, "Method not found");
  } catch (error) {
    activeMcp.delete(String(id));
    const messageText = safeError(error);
    mcpError(id, messageText === "E_GATEWAY_CANCELLED" ? -32800 : -32603, messageText);
  }
}

if (!Number.isInteger(port) || port < 1 || port > 65535 || !token || !identity.gatewayId || !identity.taskId || !identity.runId || allowedTools.size === 0) {
  process.stderr.write("E_GATEWAY_INVALID_BOOTSTRAP\n");
  process.exit(1);
}

let mcpBuffer = "";
let droppingOversizedInput = false;
process.stdin.on("data", (chunk) => {
  let text = chunk.toString("utf8");
  if (droppingOversizedInput) {
    const newline = text.indexOf("\n");
    if (newline < 0) return;
    droppingOversizedInput = false;
    text = text.slice(newline + 1);
  }
  mcpBuffer += text;
  for (;;) {
    const newline = mcpBuffer.indexOf("\n");
    if (newline < 0) {
      if (Buffer.byteLength(mcpBuffer) > maxBytes) {
        mcpError(null, -32700, "E_GATEWAY_REQUEST_TOO_LARGE");
        mcpBuffer = "";
        droppingOversizedInput = true;
      }
      return;
    }
    const line = mcpBuffer.slice(0, newline);
    mcpBuffer = mcpBuffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch { mcpError(null, -32700, "Parse error"); continue; }
    if (Buffer.byteLength(line) > maxBytes) { mcpError((message && message.id) ?? null, -32700, "E_GATEWAY_REQUEST_TOO_LARGE"); continue; }
    void handleMcp(message);
  }
});
process.stdin.on("end", () => { if (socket) socket.destroy(); });
`;
