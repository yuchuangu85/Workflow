// IPC 契约 §5/§6 的 channel 与事件主题常量（v1 全集）。

export const CHANNELS = {
  protocol: { version: "protocol.version" },
  conversation: {
    create: "conversation.create",
    list: "conversation.list",
    get: "conversation.get",
    send: "conversation.send",
    archive: "conversation.archive",
  },
  fix: {
    start: "fix.start",
    list: "fix.list",
    snapshot: "fix.snapshot",
    events: "fix.events",
    answer: "fix.answer",
    permit: "fix.permit",
    cancel: "fix.cancel",
    writePlan: "fix.writePlan",
    writeExecute: "fix.writeExecute",
    writeStatus: "fix.writeStatus",
  },
  agentRun: {
    catalog: "agentRun.catalog",
    list: "agentRun.list",
    start: "agentRun.start",
    get: "agentRun.get",
    events: "agentRun.events",
    cancel: "agentRun.cancel",
    interactions: "agentRun.interactions",
    provideInput: "agentRun.provideInput",
    respondPermission: "agentRun.respondPermission",
    readArtifact: "agentRun.readArtifact",
  },
  app: {
    getState: "app.getState",
    openPath: "app.openPath",
    notify: "app.notify",
  },
  config: {
    get: "config.get",
    set: "config.set",
    test: "config.test",
    approveProject: "config.approveProject",
  },
  vault: {
    set: "vault.set",
    delete: "vault.delete",
    list: "vault.list",
  },
  ticket: {
    pull: "ticket.pull",
    searchLocal: "ticket.searchLocal",
    searchJira: "ticket.searchJira",
    searchNaturalLanguage: "ticket.searchNaturalLanguage",
    import: "ticket.import",
    get: "ticket.get",
    receipt: "ticket.receipt",
    refreshStatus: "ticket.refreshStatus",
    attachmentDownload: "ticket.attachment.download",
    imageFetch: "ticket.image.fetch",
    transition: "ticket.transition",
    comment: "ticket.comment",
    duplicateFind: "ticket.duplicate.find",
    duplicateConfirm: "ticket.duplicate.confirm",
    legacyDuplicateConfirm: "ticket.duplicateConfirm",
    duplicateResult: "ticket.duplicate.result",
    clone: "ticket.clone",
  },
  task: {
    create: "task.create",
    queue: "task.queue",
    moveToFront: "task.moveToFront",
    removeFromQueue: "task.removeFromQueue",
    pauseInQueue: "task.pauseInQueue",
    pauseQueue: "task.pauseQueue",
    resumeQueue: "task.resumeQueue",
    queueSnapshot: "task.queueSnapshot",
    list: "task.list",
    get: "task.get",
    receipts: "task.receipts",
    records: "task.records",
    timeline: "task.timeline.get",
    pause: "task.pause",
    abort: "task.abort",
    resume: "task.resume",
    retry: "task.retry",
    approve: "task.approve",
    repairPlan: "task.repairPlan",
    repairApply: "task.repairApply",
    deliveryPreview: "task.deliveryPreview",
    deliveryExecute: "task.deliveryExecute",
    deliveryReconcile: "task.deliveryReconcile",
    overrideRoute: "task.overrideRoute",
    takeOver: "task.takeOver",
    /** 队列计数快照：顶栏角标挂载时先取一次，之后靠 queue.changed 增量更新。 */
    queueCounts: "task.queueCounts",
  },
  filter: {
    save: "filter.save",
    list: "filter.list",
    delete: "filter.delete",
    export: "filter.export",
    import: "filter.import",
  },
  mcp: {
    list: "mcp.list",
    get: "mcp.get",
    builtins: "mcp.builtins",
    tools: "mcp.tools",
    callTool: "mcp.callTool",
    messages: "mcp.messages",
    add: "mcp.add",
    update: "mcp.update",
    setSecret: "mcp.setSecret",
    importConfig: "mcp.importConfig",
    exportConfig: "mcp.exportConfig",
    remove: "mcp.remove",
    test: "mcp.test",
    reconnect: "mcp.reconnect",
    enableTool: "mcp.enableTool",
    disableTool: "mcp.disableTool",
  },
  jiraMcp: {
    getConfig: "jiraMcp.getConfig",
    saveConfig: "jiraMcp.saveConfig",
    test: "jiraMcp.test",
  },
  skill: {
    list: "skill.list",
    save: "skill.save",
    rebind: "skill.rebind",
    delete: "skill.delete",
    restore: "skill.restore",
    purge: "skill.purge",
    import: "skill.import",
    importDirectory: "skill.importDirectory",
    export: "skill.export",
    setDefault: "skill.setDefault",
    setEnabled: "skill.setEnabled",
    testRender: "skill.testRender",
  },
  skillRoot: {
    list: "skillRoot.list",
    save: "skillRoot.save",
    delete: "skillRoot.delete",
    rescan: "skillRoot.rescan",
    catalog: "skillRoot.catalog",
  },
  applicationSkill: {
    list: "applicationSkill.list",
    load: "applicationSkill.load",
    readResource: "applicationSkill.readResource",
    testActivate: "applicationSkill.testActivate",
    reviewTrust: "applicationSkill.reviewTrust",
    grantTrust: "applicationSkill.grantTrust",
    revokeTrust: "applicationSkill.revokeTrust",
    checkPython: "applicationSkill.checkPython",
    prepareEnvironment: "applicationSkill.prepareEnvironment",
    testTool: "applicationSkill.testTool",
    import: "applicationSkill.import",
    invoke: "applicationSkill.invoke",
    runTool: "applicationSkill.runTool",
    listRuns: "applicationSkill.listRuns",
    getRun: "applicationSkill.getRun",
    runEvents: "applicationSkill.runEvents",
    cancelRun: "applicationSkill.cancelRun",
    readArtifact: "applicationSkill.readArtifact",
    listProviders: "applicationSkill.listProviders",
    saveProvider: "applicationSkill.saveProvider",
  },
  ticketChat: {
    models: "ticketChat.models",
    list: "ticketChat.list",
    create: "ticketChat.create",
    get: "ticketChat.get",
    start: "ticketChat.start",
    stop: "ticketChat.stop",
    rename: "ticketChat.rename",
    remove: "ticketChat.remove",
  },
  aiSettings: {
    get: "aiSettings.get",
    detect: "aiSettings.detect",
    save: "aiSettings.save",
    select: "aiSettings.select",
    test: "aiSettings.test",
    remove: "aiSettings.remove",
  },
  localAgent: {
    discover: "local-agent.discover",
    previewImport: "local-agent.preview-import",
    import: "local-agent.import",
    refresh: "local-agent.refresh",
    remove: "local-agent.remove",
    test: "local-agent.test",
    list: "local-agent.list",
  },
  agent: {
    list: "agent.list",
    save: "agent.save",
    delete: "agent.delete",
    restore: "agent.restore",
    purge: "agent.purge",
    import: "agent.import",
    importDirectory: "agent.importDirectory",
    export: "agent.export",
    setEnabled: "agent.setEnabled",
    setSkillBinding: "agent.setSkillBinding",
  },
  report: {
    getConfig: "report.getConfig",
    saveConfig: "report.saveConfig",
    selectDirectory: "report.selectDirectory",
    preview: "report.preview",
    export: "report.export",
  },
  archive: {
    list: "archive.list",
    get: "archive.get",
  },
  repo: {
    list: "repo.list",
    add: "repo.add",
    remove: "repo.remove",
    selectDirectory: "repo.selectDirectory",
    sync: "repo.sync",
  },
  index: {
    build: "index.build",
    clear: "index.clear",
    status: "index.status",
  },
  scheduler: {
    status: "scheduler.status",
    setEnabled: "scheduler.setEnabled",
  },
  upgrade: {
    status: "upgrade.status",
    dryRun: "upgrade.dryRun",
    apply: "upgrade.apply",
    rollback: "upgrade.rollback",
  },
  download: {
    engineStatus: "download.engineStatus",
    start: "download.start",
  },
  logDownload: {
    getConfig: "logDownload.getConfig",
    saveConfig: "logDownload.saveConfig",
    list: "logDownload.list",
    delete: "logDownload.delete",
  },
  dataBackup: {
    export: "dataBackup.export",
    import: "dataBackup.import",
  },
  caseLibrary: {
    metrics: "case.library.metrics",
  },
  caseCleanup: {
    preview: "case.cleanup.preview",
    pending: "case.cleanup.pending",
    create: "case.cleanup.create",
    confirm: "case.cleanup.confirm",
    cancel: "case.cleanup.cancel",
  },
  dataLifecycle: {
    storageSummary: "dataLifecycle.storageSummary",
    manualCleanupPreview: "dataLifecycle.manualCleanup.preview",
    manualCleanupConfirm: "dataLifecycle.manualCleanup.confirm",
    pendingWorkspaceCleanup: "dataLifecycle.workspaceCleanup.pending",
    confirmWorkspaceCleanup: "dataLifecycle.workspaceCleanup.confirm",
    cancelWorkspaceCleanup: "dataLifecycle.workspaceCleanup.cancel",
  },
  logs: {
    streamSubscribe: "logs.stream.subscribe",
    streamUnsubscribe: "logs.stream.unsubscribe",
    query: "logs.query",
    ingestRenderer: "logs.ingestRenderer",
  },
  diag: { export: "diag.export" },
} as const;

export type DataLifecycleStorageKind =
  | "logs"
  | "audit"
  | "tickets"
  | "attachments"
  | "workspaces"
  | "repository-clones"
  | "source-index"
  | "tickets"
  | "reports"
  | "cases"
  | "backups"
  | "diagnostics"
  | "preferences";

/**
 * Aggregate-only lifecycle view intended for the renderer. Resource IDs, names, paths, and
 * metadata are deliberately excluded so the storage screen cannot disclose local filesystem
 * layout.
 */
export type DataLifecycleByteEstimateBasis = "filesystem-bytes" | "unknown";
export type DataLifecycleStorageByteEstimateBasis =
  DataLifecycleByteEstimateBasis | "logical-bytes" | "mixed";

export interface DataLifecycleStorageCategory {
  kind: DataLifecycleStorageKind;
  itemCount: number;
  totalBytes: number;
  retainedBytes: number;
  protectedBytes: number;
  automaticDeletableBytes: number;
  /** Describes what totalBytes measures; logical bytes are not filesystem reclaim estimates. */
  byteEstimateBasis?: DataLifecycleStorageByteEstimateBasis;
  /** Byte basis for automaticDeletableBytes; an empty subset is a known filesystem-byte zero. */
  automaticDeletableByteEstimateBasis?: DataLifecycleStorageByteEstimateBasis;
  /** Byte basis for retainedBytes + protectedBytes; an empty subset is a known filesystem-byte zero. */
  retainedOrProtectedByteEstimateBasis?: DataLifecycleStorageByteEstimateBasis;
  unknownByteItemCount?: number;
}

export interface DataLifecycleStorageSummary {
  generatedAt: string;
  categories: DataLifecycleStorageCategory[];
  totals: Omit<DataLifecycleStorageCategory, "kind">;
}

export type DataLifecycleManualCleanupKind =
  | "attachments"
  | "audit"
  | "repository-clones"
  | "source-index"
  | "tickets"
  | "reports"
  | "diagnostics"
  | "preferences";

/** Opaque handles identify a current exact-inventory entry without disclosing its filesystem name. */
export type DataLifecycleRecoveryMode = "backup" | "rebuildable";

export interface DataLifecycleManualCleanupCandidate {
  handle: string;
  kind: DataLifecycleManualCleanupKind;
  /** Known managed-file bytes only; zero with unknown basis must not be presented as freed space. */
  bytes: number;
  byteEstimateBasis: DataLifecycleByteEstimateBasis;
  recovery: DataLifecycleRecoveryMode;
  createdAt: string;
  lastAccessedAt?: string;
}

export interface DataLifecycleManualCleanupPreview {
  generatedAt: string;
  inventory: DataLifecycleManualCleanupCandidate[];
  inventoryDigest: string;
  candidateCount: number;
  totalBytes: number;
}

export interface DataLifecycleManualCleanupConfirmRequest {
  inventoryDigest: string;
  handles: string[];
  confirmed: true;
}

export interface DataLifecycleManualCleanupConfirmation {
  status: "completed";
  erasedCount: number;
  totalBytes: number;
}

/**
 * Aggregate-only operational view of the local case library. No case text, identifiers,
 * evidence, tags, route decisions, embeddings, or filesystem paths cross this boundary.
 * `recentlyHitCount` counts distinct cases with `recentHitSince <= last_hit_at <= generatedAt`.
 * Quality buckets are negative (< 0), neutral (= 0), and positive (> 0).
 */
export interface CaseLibraryMetrics {
  generatedAt: string;
  recentHitWindowDays: number;
  recentHitSince: string;
  totalCount: number;
  builtinCount: number;
  nonBuiltinCount: number;
  bySource: { builtin: number; auto: number; manual: number };
  byStatus: { active: number; needsReview: number; excluded: number };
  byOutcome: { verified: number; rejected: number; aborted: number; other: number };
  quality: { negative: number; neutral: number; positive: number };
  reviewRequiredCount: number;
  totalHitCount: number;
  recentlyHitCount: number;
  timestamps: {
    oldestCreatedAt: string | null;
    newestCreatedAt: string | null;
    oldestUpdatedAt: string | null;
    newestUpdatedAt: string | null;
    oldestHitAt: string | null;
    newestHitAt: string | null;
  };
}

export interface CaseCleanupInventoryItemView {
  id: string;
  source: "auto" | "manual";
  status: "excluded" | "needs_review";
  updatedAt: string;
}

export interface CaseCleanupPreviewRequest {
  staleDays?: number;
}

export interface CaseCleanupPreviewResponse {
  staleDays: number;
  cutoffAt: string;
  inventory: CaseCleanupInventoryItemView[];
  inventoryDigest: string;
  eligibleCount: number;
}

export interface CaseCleanupPlanView extends CaseCleanupPreviewResponse {
  id: string;
  status: "pending" | "cancelled" | "completed";
  createdAt: string;
  cancelledAt: string | null;
  confirmedAt: string | null;
  deletedIds: string[];
  deletedCount: number;
  lastCheckedAt: string | null;
  lastObservedDigest: string | null;
}

export type CaseCleanupCreateResponse =
  { status: "created"; plan: CaseCleanupPlanView } | { status: "backup_cancelled" };

export interface CaseCleanupConfirmRequest {
  planId: string;
  inventoryDigest: string;
  confirmed: true;
}

export interface CaseCleanupCancelRequest {
  planId: string;
}

export type CaseCleanupConfirmationResponse =
  | {
      planId: string;
      status: "completed" | "already_completed";
      confirmedAt: string;
      deletedIds: string[];
      deletedCount: number;
      inventoryDigest: string;
    }
  | { planId: string; status: "cancelled"; cancelledAt: string }
  | {
      planId: string;
      status: "inventory_changed";
      expectedDigest: string;
      currentDigest: string;
      currentInventory: CaseCleanupInventoryItemView[];
      checkedAt: string;
    };

export type CaseCleanupCancellationResponse =
  | { planId: string; status: "cancelled" | "already_cancelled"; cancelledAt: string }
  | { planId: string; status: "already_completed"; confirmedAt: string; deletedIds: string[] };

export type LogEntryKind = "log" | "span";

export interface LogQueryFilters {
  levels?: string[];
  logger?: string;
  traceId?: string;
  taskId?: string;
  text?: string;
  kinds?: LogEntryKind[];
}

export interface LogQueryRequest {
  filters?: LogQueryFilters;
  range?: { from?: string; to?: string };
  limit?: number;
}

export interface LogEntryView {
  id: string;
  kind: LogEntryKind;
  ts: string;
  level?: string;
  logger?: string;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  taskId?: string;
  message?: string;
  name?: string;
  durationMs?: number;
  status?: string;
  attributes?: Record<string, unknown>;
  sourceFile: string;
}

export interface LogQueryResponse {
  entries: LogEntryView[];
  truncated: boolean;
  scannedFiles: number;
  scannedBytes: number;
  invalidLines: number;
}

export interface RendererLogIngestRequest {
  module: string;
  level: string;
  message: string;
  meta?: Record<string, unknown>;
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  taskId?: string;
}

export interface LogEntryEvent {
  streamIds: string[];
  entry: LogEntryView;
}

export type TaskQueueState = "QUEUED" | "WAITING_LOCK" | "RUNNING" | "PAUSED_BY_USER";

export interface TaskQueueSnapshot {
  paused: boolean;
  maxConcurrentTasks: number;
  queued: string[];
  waitingLock: string[];
}

export type TaskQueueResult =
  | { key: string; ok: true; taskId: string }
  | { key: string; ok: false; error: { code: string; message: string } };

export interface TaskQueueResponse {
  /** Compatibility list retained for existing consumers. */
  queued: string[];
  /** One result per input key, in original order, including duplicates. */
  results: TaskQueueResult[];
}

export const TOPICS = {
  taskStateChanged: "task.state_changed",
  taskNode: "task.node",
  taskWaitingHuman: "task.waiting_human",
  taskProgress: "task.progress",
  taskDone: "task.done",
  taskTimeline: "task.timeline",
  queueChanged: "queue.changed",
  ticketPulled: "ticket.pulled",
  mcpStatusChanged: "mcp.status_changed",
  logsEntry: "logs.entry",
  filterApplied: "filter.applied",
  applicationSkillCatalogChanged: "applicationSkill.catalogChanged",
  taskProviderProfileBoundary: "task.provider_profile.boundary",
  schedulerStatusChanged: "scheduler.status_changed",
  schedulerAlert: "scheduler.alert",
} as const;

export const CHANNEL_NAME_PATTERN = /^[a-z][a-zA-Z0-9_-]*\.[a-zA-Z0-9_.-]+$/;
