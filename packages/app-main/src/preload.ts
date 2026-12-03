// Sandboxed Electron preloads cannot require arbitrary Node modules. This small, generated
// mirror of shared-ipc's string registry keeps the bridge self-contained at runtime.
import { contextBridge, ipcRenderer } from "electron";

const CHANNELS = new Set([
  "protocol.version",
  "conversation.create",
  "conversation.list",
  "conversation.get",
  "conversation.send",
  "conversation.archive",
  "fix.start",
  "fix.list",
  "fix.snapshot",
  "fix.events",
  "fix.answer",
  "fix.permit",
  "fix.cancel",
  "fix.writePlan",
  "fix.writeExecute",
  "fix.writeStatus",
  "agentRun.catalog",
  "agentRun.list",
  "agentRun.start",
  "agentRun.get",
  "agentRun.events",
  "agentRun.cancel",
  "agentRun.interactions",
  "agentRun.provideInput",
  "agentRun.respondPermission",
  "agentRun.readArtifact",
  "app.getState",
  "app.openPath",
  "app.notify",
  "config.get",
  "config.set",
  "config.test",
  "config.approveProject",
  "vault.set",
  "vault.delete",
  "vault.list",
  "ticket.pull",
  "ticket.searchLocal",
  "ticket.searchJira",
  "ticket.searchNaturalLanguage",
  "ticket.import",
  "ticket.get",
  "ticket.receipt",
  "ticket.refreshStatus",
  "ticket.attachment.download",
  "ticket.image.fetch",
  "ticket.transition",
  "ticket.comment",
  "ticket.duplicate.find",
  "ticket.duplicate.confirm",
  "ticket.duplicateConfirm",
  "ticket.duplicate.result",
  "ticket.clone",
  "task.create",
  "task.queue",
  "task.moveToFront",
  "task.removeFromQueue",
  "task.pauseInQueue",
  "task.pauseQueue",
  "task.resumeQueue",
  "task.queueSnapshot",
  "task.list",
  "task.get",
  "task.receipts",
  "task.records",
  "task.timeline.get",
  "task.pause",
  "task.takeOver",
  "task.abort",
  "task.resume",
  "task.retry",
  "task.approve",
  "task.repairPlan",
  "task.repairApply",
  "task.deliveryPreview",
  "task.deliveryExecute",
  "task.deliveryReconcile",
  "task.overrideRoute",
  "task.queueCounts",
  "filter.save",
  "filter.list",
  "filter.delete",
  "filter.export",
  "filter.import",
  "mcp.list",
  "mcp.get",
  "mcp.builtins",
  "mcp.tools",
  "mcp.callTool",
  "mcp.messages",
  "mcp.add",
  "mcp.update",
  "mcp.setSecret",
  "mcp.importConfig",
  "mcp.exportConfig",
  "mcp.remove",
  "mcp.test",
  "mcp.reconnect",
  "mcp.enableTool",
  "mcp.disableTool",
  "jiraMcp.getConfig",
  "jiraMcp.saveConfig",
  "jiraMcp.test",
  "skill.list",
  "skill.save",
  "skill.rebind",
  "skill.delete",
  "skill.restore",
  "skill.purge",
  "skill.import",
  "skill.importDirectory",
  "skill.export",
  "skill.setDefault",
  "skill.setEnabled",
  "skill.testRender",
  "skillRoot.list",
  "skillRoot.save",
  "skillRoot.delete",
  "skillRoot.rescan",
  "skillRoot.catalog",
  "applicationSkill.list",
  "applicationSkill.listProviders",
  "applicationSkill.saveProvider",
  "applicationSkill.import",
  "applicationSkill.invoke",
  "applicationSkill.runTool",
  "applicationSkill.listRuns",
  "applicationSkill.getRun",
  "applicationSkill.runEvents",
  "applicationSkill.cancelRun",
  "applicationSkill.readArtifact",
  "applicationSkill.load",
  "applicationSkill.readResource",
  "applicationSkill.testActivate",
  "applicationSkill.reviewTrust",
  "applicationSkill.grantTrust",
  "applicationSkill.revokeTrust",
  "applicationSkill.checkPython",
  "applicationSkill.prepareEnvironment",
  "applicationSkill.testTool",
  "ticketChat.models",
  "ticketChat.list",
  "ticketChat.create",
  "ticketChat.get",
  "ticketChat.start",
  "ticketChat.stop",
  "ticketChat.rename",
  "ticketChat.remove",
  "aiSettings.get",
  "aiSettings.detect",
  "aiSettings.save",
  "aiSettings.select",
  "aiSettings.test",
  "aiSettings.remove",
  "local-agent.discover",
  "local-agent.preview-import",
  "local-agent.import",
  "local-agent.refresh",
  "local-agent.remove",
  "local-agent.test",
  "local-agent.list",
  "agent.list",
  "agent.save",
  "agent.delete",
  "agent.restore",
  "agent.purge",
  "agent.import",
  "agent.importDirectory",
  "agent.export",
  "agent.setEnabled",
  "agent.setSkillBinding",
  "report.getConfig",
  "report.saveConfig",
  "report.selectDirectory",
  "report.preview",
  "report.export",
  "archive.list",
  "archive.get",
  "repo.list",
  "repo.add",
  "repo.remove",
  "repo.selectDirectory",
  "repo.sync",
  "index.build",
  "index.clear",
  "index.status",
  "scheduler.status",
  "scheduler.setEnabled",
  "upgrade.status",
  "upgrade.dryRun",
  "upgrade.apply",
  "upgrade.rollback",
  "download.engineStatus",
  "download.start",
  "logDownload.getConfig",
  "logDownload.saveConfig",
  "logDownload.list",
  "logDownload.delete",
  "dataBackup.export",
  "dataBackup.import",
  "case.library.metrics",
  "case.cleanup.preview",
  "case.cleanup.pending",
  "case.cleanup.create",
  "case.cleanup.confirm",
  "case.cleanup.cancel",
  "dataLifecycle.storageSummary",
  "dataLifecycle.manualCleanup.preview",
  "dataLifecycle.manualCleanup.confirm",
  "dataLifecycle.workspaceCleanup.pending",
  "dataLifecycle.workspaceCleanup.confirm",
  "dataLifecycle.workspaceCleanup.cancel",
  "logs.stream.subscribe",
  "logs.stream.unsubscribe",
  "logs.query",
  "logs.ingestRenderer",
  "diag.export",
]);
const TOPICS = new Set([
  "task.state_changed",
  "task.node",
  "task.waiting_human",
  "task.progress",
  "task.done",
  "task.timeline",
  "queue.changed",
  "ticket.pulled",
  "mcp.status_changed",
  "logs.entry",
  "filter.applied",
  "applicationSkill.catalogChanged",
  "task.provider_profile.boundary",
  "scheduler.status_changed",
  "scheduler.alert",
]);
const MAX_IPC_PAYLOAD_BYTES = 1024 * 1024;
const MAX_IPC_EVENT_BYTES = 256 * 1024;
const MAX_SUBSCRIPTIONS_PER_RENDERER = 32;

class PreloadIpcError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PreloadIpcError";
  }
}

function jsonByteLength(value: unknown): number | null {
  try {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? null : new TextEncoder().encode(encoded).byteLength;
  } catch {
    return null;
  }
}

function assertPayload(payload: unknown, limit: number, label: string): void {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new PreloadIpcError("E_VALIDATION", "IPC 请求载荷必须是对象");
  }
  const bytes = jsonByteLength(payload);
  if (bytes === null)
    throw new PreloadIpcError("E_VALIDATION", `${label} 必须是可序列化的 JSON 值`);
  if (bytes > limit)
    throw new PreloadIpcError("E_PAYLOAD_TOO_LARGE", `${label} 不能超过 ${limit} 字节`);
}

function isEnvelope(value: unknown): value is { kind: string; topic?: string; payload?: unknown } {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  const meta = item.meta as Record<string, unknown> | undefined;
  return (
    typeof item.kind === "string" &&
    !!meta &&
    typeof meta.ts === "number" &&
    Number.isFinite(meta.ts)
  );
}

function requestId(): string {
  const runtimeCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (runtimeCrypto?.randomUUID) return runtimeCrypto.randomUUID();
  return `xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`.replace(/[xy]/g, (char) => {
    const random = Math.floor(Math.random() * 16);
    const value = char === "x" ? random : (random & 3) | 8;
    return value.toString(16);
  });
}

class SlidingWindowRateLimiter {
  private readonly timestamps: number[] = [];
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}
  tryConsume(now = Date.now()): boolean {
    while (this.timestamps.length > 0 && this.timestamps[0]! <= now - this.windowMs)
      this.timestamps.shift();
    if (this.timestamps.length >= this.limit) return false;
    this.timestamps.push(now);
    return true;
  }
}

const subscriptions = new Map<string, number>();
const eventLimiter = new SlidingWindowRateLimiter(120, 10_000);

const bridge = {
  invoke: (channel: string, payload: unknown): Promise<unknown> => {
    if (!CHANNELS.has(channel))
      throw new PreloadIpcError("E_CHANNEL_UNKNOWN", `IPC channel 未声明: ${channel}`);
    assertPayload(payload, MAX_IPC_PAYLOAD_BYTES, "IPC 请求载荷");
    const id = requestId();
    const record = payload as Record<string, unknown>;
    const taskId =
      typeof record.taskId === "string" && record.taskId.length <= 256 ? record.taskId : undefined;
    const traceId =
      typeof record.traceId === "string" && record.traceId.length <= 256
        ? record.traceId
        : `ipc-${id}`;
    return ipcRenderer.invoke(channel, {
      kind: "req",
      requestId: id,
      channel,
      payload,
      meta: { ts: Date.now(), traceId, correlationId: id, ...(taskId ? { taskId } : {}) },
    }) as Promise<unknown>;
  },
  on: (topic: string, handler: (payload: unknown) => void): (() => void) => {
    if (!TOPICS.has(topic))
      throw new PreloadIpcError("E_CHANNEL_UNKNOWN", `IPC topic 未声明: ${topic}`);
    const current = subscriptions.get(topic) ?? 0;
    if (current >= MAX_SUBSCRIPTIONS_PER_RENDERER)
      throw new PreloadIpcError("E_CONFLICT", "IPC 订阅数量超过限制");
    subscriptions.set(topic, current + 1);
    const listener = (_event: unknown, envelope: unknown): void => {
      if (!isEnvelope(envelope) || envelope.kind !== "evt" || envelope.topic !== topic) return;
      const bytes = jsonByteLength(envelope.payload);
      if (bytes === null || bytes > MAX_IPC_EVENT_BYTES || !eventLimiter.tryConsume()) return;
      handler(envelope.payload);
    };
    ipcRenderer.on(topic, listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      ipcRenderer.removeListener(topic, listener);
      const next = (subscriptions.get(topic) ?? 1) - 1;
      if (next <= 0) subscriptions.delete(topic);
      else subscriptions.set(topic, next);
    };
  },
};

contextBridge.exposeInMainWorld("mxBridge", bridge);
