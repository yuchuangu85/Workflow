// 类型化 IPC 桥（S15/S16）：ticket / filter 域封装（IPC 契约 §5.3/§5.5）。
import { DEFAULT_REPORT_EXPORT_FORMAT, isIpcEnvelope } from "@jira/shared-ipc";
import type {
  ConversationCreate,
  ConversationList,
  ConversationGet,
  ConversationSend,
  ConversationChange,
  ConversationReceipt,
  ConversationListPage,
  ConversationView,
  FixTaskSummary,
  FixWritePlan, FixWriteExecuteRequest, FixWriteStatus, FixWriteStage,
  FixCancelRequest,
  FixDecisionRequest,
  FixControlReceipt,
  FixSnapshot,
  FixEventPage,
  JiraTaskAnalysisView,
  TaskAiProgress,
  JiraTaskAnalysisResult,
  ReportExportConfig,
  ReportExportFormat,
  TaskAutomationView,
  TaskDeliveryEffect,
  TaskDeliveryPreview,
  TaskDeliveryView,
  TaskExecutionOptions,
  TaskQueueResponse,
  TaskQueueSnapshot,
  TaskQueueState,
  WorkflowReceiptPage,
  ExecutionReceipt,
  BusinessCapabilityIntent,
} from "@jira/shared-ipc";
import type {
  FilterCondition,
  FilterLogic,
  FilterPresetView,
  PullResult,
  SearchResult,
  TicketDetail,
} from "./types";

export interface BridgeInvokeResult {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string; detail?: string };
}

export interface IpcBridge {
  invoke(channel: string, payload: unknown): Promise<BridgeInvokeResult>;
  on(topic: string, handler: (payload: unknown) => void): () => void;
}

interface RawBridge {
  invoke(channel: string, payload: unknown): Promise<unknown>;
  on(topic: string, handler: (payload: unknown) => void): () => void;
}

const electronRaw = (window as unknown as { mxBridge?: RawBridge }).mxBridge;

async function safeInvoke(
  raw: RawBridge,
  channel: string,
  payload: unknown,
): Promise<BridgeInvokeResult> {
  try {
    const data = await raw.invoke(channel, payload);
    if (isIpcEnvelope(data)) {
      if (data.kind === "res" && data.ok) return { ok: true, data: data.data };
      if (data.kind === "err" && !data.ok) return { ok: false, error: data.error };
      return { ok: false, error: { code: "E_INTERNAL", message: "IPC 响应信封无效" } };
    }
    // Web/mock transport compatibility: only Electron production returns envelopes.
    return { ok: true, data };
  } catch (err) {
    const e = err as { code?: string; message?: string;detail?:string };
    return {
      ok: false,
      error: { code: e.code ?? "E_INTERNAL", message: e.message ?? String(err), ...(e.detail ? {detail:e.detail} : {}) },
    };
  }
}

export function createBridge(): IpcBridge {
  if (electronRaw) {
    return {
      invoke: (channel, payload) => safeInvoke(electronRaw, channel, payload),
      on: (topic, handler) => electronRaw.on(topic, handler),
    };
  }
  // 浏览器独立运行不是 v1 发布形态。Vite 仅为嵌入 Electron 的渲染层热更新提供资源；
  // 没有 preload 时必须明确拒绝，而不是把空桥伪装成可用的 Web transport。
  return {
    invoke: async () => ({
      ok: false,
      error: {
        code: "E_CHANNEL_UNKNOWN",
        message: "当前版本仅支持 Electron 传输；浏览器独立运行不是发布目标。",
      },
    }),
    on: () => () => undefined,
  };
}

// —— S16 类型化域封装 ——

async function unwrap<T>(res: Promise<BridgeInvokeResult>): Promise<T> {
  const r = await res;
  if (!r.ok) {
    const err = new Error(r.error?.message ?? "IPC 调用失败");
    Object.assign(err, {code:r.error?.code,detail:r.error?.detail});
    throw err;
  }
  return r.data as T;
}

export function fixApi(bridge: IpcBridge) {
  return {
    list: (ticketKey?: string) =>
      unwrap<FixTaskSummary[]>(bridge.invoke("fix.list", ticketKey ? { ticketKey } : {})),
    start: (ticketKey: string, commandId: string, reviewBeforeFetch = false) =>
      unwrap<FixTaskSummary>(bridge.invoke("fix.start", { ticketKey, commandId, ...(reviewBeforeFetch ? {reviewBeforeFetch:true} : {}) })),
    chatCreate: (p: ConversationCreate) => unwrap<ConversationReceipt>(bridge.invoke("conversation.create", p)),
    chatList: (p: ConversationList) => unwrap<ConversationListPage>(bridge.invoke("conversation.list", p)),
    chatGet: (p: ConversationGet) => unwrap<ConversationView>(bridge.invoke("conversation.get", p)),
    chatSend: (p: ConversationSend) => unwrap<ConversationReceipt>(bridge.invoke("conversation.send", p)),
    chatArchive: (p: ConversationChange) => unwrap<ConversationReceipt>(bridge.invoke("conversation.archive", p)),
    writePlan: (taskId:string,stage:FixWriteStage) => unwrap<FixWritePlan>(bridge.invoke("fix.writePlan",{taskId,stage})),
    writeStatus: (taskId:string) => unwrap<FixWriteStatus>(bridge.invoke("fix.writeStatus",{taskId})),
    writeExecute: (request:FixWriteExecuteRequest) => unwrap<FixWriteStatus>(bridge.invoke("fix.writeExecute",request)),
    cancel: (payload: FixCancelRequest) => unwrap<FixControlReceipt>(bridge.invoke("fix.cancel",payload)),
    answer: (payload: FixDecisionRequest) => unwrap<FixControlReceipt>(bridge.invoke("fix.answer",payload)),
    permit: (payload: FixDecisionRequest) => unwrap<FixControlReceipt>(bridge.invoke("fix.permit",payload)),
    snapshot: (taskId: string) => unwrap<FixSnapshot>(bridge.invoke("fix.snapshot", { taskId })),
    events: (taskId: string, after: number) =>
      unwrap<FixEventPage>(bridge.invoke("fix.events", { taskId, after, limit: 100 })),
  };
}

export interface AppApi {
  openPath(path: string, reveal?: boolean): Promise<{ ok: true }>;
}

export function appApi(bridge: IpcBridge): AppApi {
  return {
    openPath: (path, reveal = false) => unwrap(bridge.invoke("app.openPath", { path, reveal })),
  };
}

export interface TicketApi {
  searchLocal(payload: {
    query?: string;
    filter?: { conditions?: FilterCondition[]; logic?: FilterLogic };
  }): Promise<SearchResult[]>;
  searchNaturalLanguage(payload: { query: string; projectName?: string }): Promise<SearchResult[]>;
  searchJira(payload: {
    mode?: string;
    projectName?: string;
    jql?: string;
    conditions?: { text?: string };
  }): Promise<SearchResult[]>;
  get(key: string): Promise<TicketDetail>;
  receipt(idempotencyKey: string): Promise<ExecutionReceipt<BusinessCapabilityIntent> | null>;
  pull(payload: {
    projectName: string;
    jql?: string;
    filterId?: string;
    conditions?: FilterCondition[];
    logic?: FilterLogic;
    cursor?: number;
    pageSize?: number;
    reset?: boolean;
  }): Promise<PullResult>;
  import(keys: string[]): Promise<{ imported: string[]; failed: string[] }>;
  refreshStatus(key: string): Promise<unknown>;
  attachmentDownload(key: string, attachmentId: string): Promise<{ jobId: string }>;
  imageFetch(url: string): Promise<{ mimeType: string; dataUri: string }>;
  transition(payload: unknown): Promise<unknown>;
  comment(payload: {
    key: string;
    body: string;
    idempotencyKey: string;
  }): Promise<{ commentId: string }>;
  clone(payload: {
    sourceKey: string;
    overrides?: Record<string, unknown>;
    idempotencyKey: string;
  }): Promise<unknown>;
  duplicateConfirm(payload: {
    fromKey: string;
    toKey: string;
    relation?: string;
    idempotencyKey: string;
  }): Promise<unknown>;
}

/** 任务中心分组（UI §2 进行中/待验证/已完成/失败）。 */
export type TaskGroup = "active" | "human" | "done" | "failed";

export interface RepairWorkflowView {
  status: "planning" | "planned" | "applying" | "verified" | "failed" | "interrupted";
  progress?: TaskAiProgress;
  plan?: {
    id: string;
    repositoryId: string;
    baseHead: string;
    paths: string[];
    patch: string;
    patchSha256: string;
    summary: string;
    validationCommands: string[];
  };
  verification?: { passed: boolean; checks: Array<{ label: string; passed: boolean }> };
  reason?: string;
}

export interface TaskView {
  taskId: string;
  ticketKey: string;
  phase: string;
  status: string;
  queueState?: TaskQueueState;
  nodeIndex: number;
  updatedAt: string;
  lastError?: string;
  logLocation?: { directory: string; temporary: boolean } | null;
  output: Record<string, unknown> & {
    automation?: TaskAutomationView;
    repairWorkflow?: RepairWorkflowView;
    deliveryWorkflow?: TaskDeliveryView;
    analysisWorkflow?: JiraTaskAnalysisView;
    logAnalysisResult?: JiraTaskAnalysisResult;
    logAnalysisProgress?: TaskAiProgress;
    repairProgress?: TaskAiProgress;
  };
  pending: { approvalId: string; gate: string; payload: unknown } | null;
  group: TaskGroup;
  /** false = 只剩归档行（主进程重启后），仅可查看，不能暂停/恢复/中止/审批。 */
  live: boolean;
  ticketTitle?: string;
  jiraStatus?: string;
}

/** queue.changed 事件与 task.queueCounts 的载荷（IPC 契约 §6）。 */
export interface QueueCounts {
  queued: number;
  running: number;
  waitingHuman: number;
  paused: number;
}

export interface TaskRecordView {
  id: number;
  ts: string;
  actor: string;
  text: string;
}

export interface TaskTimelinePage {
  items: TaskRecordView[];
  nextCursor: number;
  highWatermark: number;
}

export interface TaskApi {
  create(key: string, execution?: TaskExecutionOptions): Promise<{ taskId: string }>;
  takeOver(taskId: string): Promise<{ ok: true }>;
  queue(keys: string[]): Promise<TaskQueueResponse>;
  moveToFront(taskId: string): Promise<{ ok: true }>;
  removeFromQueue(taskId: string): Promise<{ ok: true }>;
  pauseInQueue(taskId: string): Promise<{ ok: true }>;
  pauseQueue(): Promise<{ ok: true }>;
  resumeQueue(): Promise<{ ok: true }>;
  queueSnapshot(): Promise<TaskQueueSnapshot>;
  list(filter?: { group?: string; ticketKey?: string }): Promise<TaskView[]>;
  queueCounts(): Promise<QueueCounts>;
  get(taskId: string): Promise<TaskView>;
  repairPlan(payload: { taskId: string; repositoryId: string; paths: string[]; commandId: string }): Promise<unknown>;
  repairApply(payload: { taskId: string; planId: string; commandId: string }): Promise<unknown>;
  deliveryPreview(payload: { taskId: string; planId: string; effect: TaskDeliveryEffect; template?: "current-project" }): Promise<TaskDeliveryPreview>;
  deliveryExecute(payload: { taskId: string; planId: string; effect: TaskDeliveryEffect; intentHash: string; commandId: string }): Promise<{ approved: boolean }>;
  deliveryReconcile(payload: { taskId: string; planId: string; effect: TaskDeliveryEffect }): Promise<TaskDeliveryView>;
  receipts(taskId: string, options?: { cursor?: number; limit?: number }): Promise<WorkflowReceiptPage>;
  records(taskId: string): Promise<TaskRecordView[]>;
  timeline(taskId: string, options?: { afterId?: number; limit?: number }): Promise<TaskTimelinePage>;
  pause(taskId: string): Promise<{ ok: true }>;
  abort(taskId: string, reason?: string): Promise<{ ok: true }>;
  resume(taskId: string): Promise<{ ok: true }>;
  approve(payload: {
    taskId: string;
    approvalId: string;
    decision: "approve" | "reject";
    payload?: unknown;
    note?: string;
  }): Promise<{ ok: true }>;
  retry(taskId: string): Promise<{ ok: true }>;
  overrideRoute(taskId: string, agentIds: string[]): Promise<{ ok: true }>;
}

export function taskApi(bridge: IpcBridge): TaskApi {
  return {
    create: (key, execution) => {
      const commandId = execution?.mode === "analysis-only" && execution.commandId === undefined
        ? globalThis.crypto?.randomUUID?.()
        : undefined;
      const options = commandId ? { ...execution, commandId } : execution;
      return unwrap(bridge.invoke("task.create", { key, ...(options ? { execution: options } : {}) }));
    },
    takeOver: (taskId) => unwrap(bridge.invoke("task.takeOver", { taskId })),
    queue: (keys) => unwrap(bridge.invoke("task.queue", { keys })),
    moveToFront: (taskId) => unwrap(bridge.invoke("task.moveToFront", { taskId })),
    removeFromQueue: (taskId) => unwrap(bridge.invoke("task.removeFromQueue", { taskId })),
    pauseInQueue: (taskId) => unwrap(bridge.invoke("task.pauseInQueue", { taskId })),
    pauseQueue: () => unwrap(bridge.invoke("task.pauseQueue", {})),
    resumeQueue: () => unwrap(bridge.invoke("task.resumeQueue", {})),
    queueSnapshot: () => unwrap(bridge.invoke("task.queueSnapshot", {})),
    list: (filter) => unwrap(bridge.invoke("task.list", filter ? { filter } : {})),
    queueCounts: () => unwrap(bridge.invoke("task.queueCounts", {})),
    get: (taskId) => unwrap(bridge.invoke("task.get", { taskId })),
    repairPlan: (payload) => unwrap(bridge.invoke("task.repairPlan", payload)),
    repairApply: (payload) => unwrap(bridge.invoke("task.repairApply", payload)),
    deliveryPreview: (payload) => unwrap(bridge.invoke("task.deliveryPreview", payload)),
    deliveryExecute: (payload) => unwrap(bridge.invoke("task.deliveryExecute", payload)),
    deliveryReconcile: (payload) => unwrap(bridge.invoke("task.deliveryReconcile", payload)),
    receipts: (taskId, options) => unwrap(bridge.invoke("task.receipts", { taskId, ...options })),
    records: (taskId) => unwrap(bridge.invoke("task.records", { taskId })),
    timeline: (taskId, options) =>
      unwrap(bridge.invoke("task.timeline.get", { taskId, ...(options ?? {}) })),
    pause: (taskId) => unwrap(bridge.invoke("task.pause", { taskId })),
    abort: (taskId, reason) => unwrap(bridge.invoke("task.abort", { taskId, reason })),
    resume: (taskId) => unwrap(bridge.invoke("task.resume", { taskId })),
    approve: (payload) => unwrap(bridge.invoke("task.approve", payload)),
    retry: (taskId) => unwrap(bridge.invoke("task.retry", { taskId })),
    overrideRoute: (taskId, agentIds) =>
      unwrap(bridge.invoke("task.overrideRoute", { taskId, agentIds })),
  };
}

export interface RepositoryView {
  id: string;
  name?: string;
  kind?: "local" | "remote";
  path?: string;
  url?: string;
  branch?: string;
  enabled: boolean;
}

export function repoApi(bridge: IpcBridge): { list(): Promise<RepositoryView[]> } {
  return { list: () => unwrap(bridge.invoke("repo.list", {})) };
}

export interface SkillEntryView {
  id: string;
  name: string;
  bindTo: string;
  version: string;
  level: SkillLevel;
  status: "enabled" | "disabled" | "trashed";
  isDefault: boolean;
  effective: boolean;
  manifest: {
    skillManifest: 1;
    id: string;
    name: string;
    version: string;
    bindTo: string;
    prompt?: string;
    variables?: Record<string, string>;
    rules?: Array<{
      field: string;
      pattern?: string;
      required?: boolean;
      in?: string[];
      maxLen?: number;
      error?: string;
    }>;
    defaults?: { targetStatus?: string; resolution?: string; fixVersionSource?: string };
    commentTemplate?: string;
    requiresApproval?: boolean;
  };
}

export interface TestRenderResult {
  schemaIssues: Array<{ path: string; message: string }>;
  output: string;
  warnings: string[];
  ruleResults: Array<{ field: string; message: string }>;
  ok: boolean;
  comment?: string;
}

export type SkillLevel = "builtin" | "user" | "project";
export type SkillBindTo =
  "n2.log-download" | "n3.log-analysis" | "n8.code-fix" | "n12.commit" | "n16.transition";

export interface SkillApi {
  list(): Promise<SkillEntryView[]>;
  save(payload: { manifest: unknown; level: SkillLevel }): Promise<{ id: string }>;
  rebind(
    id: string,
    bindTo: SkillBindTo,
    level: SkillLevel,
  ): Promise<{ id: string; bindTo: SkillBindTo }>;
  delete(id: string, level: SkillLevel): Promise<{ ok: true }>;
  restore(id: string, level: SkillLevel): Promise<{ ok: true }>;
  purge(id: string, level: SkillLevel): Promise<{ ok: true }>;
  setDefault(bindTo: SkillBindTo, id: string, level: SkillLevel): Promise<{ ok: true }>;
  setEnabled(id: string, enabled: boolean, level: SkillLevel): Promise<{ ok: true }>;
  export(id: string, level: SkillLevel): Promise<string>;
  import(content: string): Promise<{ imported: number; conflicts: Array<{ id: string }> }>;
  importDirectory(bindTo: SkillBindTo): Promise<{
    canceled: boolean;
    imported: number;
    conflicts: Array<{ id: string }>;
    sourcePath?: string;
    id?: string;
    bindTo?: SkillBindTo;
    scriptCount?: number;
  }>;
  testRender(payload: {
    manifest: unknown;
    context?: Record<string, unknown>;
  }): Promise<TestRenderResult>;
}

export function skillApi(bridge: IpcBridge): SkillApi {
  return {
    list: () => unwrap(bridge.invoke("skill.list", {})),
    save: (payload) => unwrap(bridge.invoke("skill.save", payload)),
    rebind: (id, bindTo, level) => unwrap(bridge.invoke("skill.rebind", { id, bindTo, level })),
    delete: (id, level) => unwrap(bridge.invoke("skill.delete", { id, level })),
    restore: (id, level) => unwrap(bridge.invoke("skill.restore", { id, level })),
    purge: (id, level) => unwrap(bridge.invoke("skill.purge", { id, level })),
    setDefault: (bindTo, id, level) =>
      unwrap(bridge.invoke("skill.setDefault", { bindTo, id, level })),
    setEnabled: (id, enabled, level) =>
      unwrap(bridge.invoke("skill.setEnabled", { id, enabled, level })),
    export: (id, level) => unwrap(bridge.invoke("skill.export", { id, level })),
    import: (content) => unwrap(bridge.invoke("skill.import", { content })),
    importDirectory: (bindTo) => unwrap(bridge.invoke("skill.importDirectory", { bindTo })),
    testRender: (payload) => unwrap(bridge.invoke("skill.testRender", payload)),
  };
}

export interface AgentSkillBinding {
  mode: "pinned" | "automatic" | "none";
  pinnedSkillId?: string;
}

export interface AgentEntryView {
  id: string;
  name: string;
  version: string;
  category: string[];
  description: string;
  level: "builtin" | "user";
  status: "enabled" | "disabled" | "trashed";
  binding: AgentSkillBinding;
  manifest: Record<string, unknown>;
}

export interface AgentApi {
  list(): Promise<AgentEntryView[]>;
  save(manifest: unknown): Promise<{ id: string }>;
  delete(id: string): Promise<{ ok: true }>;
  restore(id: string): Promise<{ ok: true }>;
  purge(id: string): Promise<{ ok: true }>;
  setEnabled(id: string, enabled: boolean): Promise<{ ok: true }>;
  setSkillBinding(id: string, binding: AgentSkillBinding): Promise<{ ok: true }>;
  export(id: string): Promise<string>;
  import(content: string): Promise<{ imported: number; conflicts: Array<{ id: string }> }>;
  importDirectory(): Promise<{
    canceled: boolean;
    imported: number;
    conflicts: Array<{ id: string }>;
    sourcePath?: string;
    id?: string;
  }>;
}

export function agentApi(bridge: IpcBridge): AgentApi {
  return {
    list: () => unwrap(bridge.invoke("agent.list", {})),
    save: (manifest) => unwrap(bridge.invoke("agent.save", { manifest })),
    delete: (id) => unwrap(bridge.invoke("agent.delete", { id })),
    restore: (id) => unwrap(bridge.invoke("agent.restore", { id })),
    purge: (id) => unwrap(bridge.invoke("agent.purge", { id })),
    setEnabled: (id, enabled) => unwrap(bridge.invoke("agent.setEnabled", { id, enabled })),
    setSkillBinding: (id, binding) =>
      unwrap(bridge.invoke("agent.setSkillBinding", { id, binding })),
    export: (id) => unwrap(bridge.invoke("agent.export", { id })),
    import: (content) => unwrap(bridge.invoke("agent.import", { content })),
    importDirectory: () => unwrap(bridge.invoke("agent.importDirectory", {})),
  };
}

export interface DupGroupView {
  id: string;
  representative: string;
  members: string[];
  confidence: number;
}

export interface DupDecisionView {
  a: string;
  b: string;
  relation: "duplicate" | "related" | "unrelated";
  confidence: number;
  reason: string;
  differences: string[];
}

export interface DupResultView {
  groups: DupGroupView[];
  decisions: DupDecisionView[];
  candidates: Array<{
    base: string;
    items: Array<{
      key: string;
      similarity: number;
      ruleBonus: number;
      totalScore: number;
      reasons: string[];
    }>;
  }>;
}

export interface DuplicateApi {
  find(payload: {
    mode: string;
    key?: string;
    conditions?: Array<{ id: string; field: string; op: string; value: string | string[] }>;
    logic?: string;
  }): Promise<{ jobId: string }>;
  result(jobId: string): Promise<DupResultView | null>;
  confirm(payload: {
    groupId: string;
    action: string;
    params?: { sourceKey?: string; overrides?: Record<string, unknown> };
    idempotencyKey: string;
  }): Promise<{ ok: true; newKey?: string }>;
}

export function duplicateApi(bridge: IpcBridge): DuplicateApi {
  return {
    find: (payload) => unwrap(bridge.invoke("ticket.duplicate.find", payload)),
    result: (jobId) => unwrap(bridge.invoke("ticket.duplicate.result", { jobId })),
    confirm: (payload) => unwrap(bridge.invoke("ticket.duplicate.confirm", payload)),
  };
}

export interface ReportApi {
  getConfig(): Promise<ReportExportConfig>;
  saveConfig(payload: { root?: string; format?: ReportExportFormat }): Promise<ReportExportConfig>;
  preview(taskId: string): Promise<{ markdown: string }>;
  export(payload: {
    taskId: string;
    format: ReportExportFormat;
    fileName?: string;
    destDir?: string;
  }): Promise<{ path: string; fileName: string }>;
}

function normalizeReportConfig(config: ReportExportConfig): ReportExportConfig {
  return { ...config, format: config?.format === "md" ? "md" : DEFAULT_REPORT_EXPORT_FORMAT };
}

export function reportApi(bridge: IpcBridge): ReportApi {
  return {
    getConfig: () => unwrap<ReportExportConfig>(bridge.invoke("report.getConfig", {})).then(normalizeReportConfig),
    saveConfig: (payload) => unwrap<ReportExportConfig>(bridge.invoke("report.saveConfig", payload)).then(normalizeReportConfig),
    preview: (taskId) => unwrap(bridge.invoke("report.preview", { taskId })),
    export: (payload) => unwrap(bridge.invoke("report.export", payload)),
  };
}

export interface ArchiveItem {
  id: string;
  kind: "task" | "report";
  taskId?: string;
  ticketKey: string;
  title?: string;
  status: string;
  phase?: string;
  updatedAt: string;
  live: false;
  reportFormat?: "md" | "html";
  reportPath?: string;
}

export interface ArchiveDetail extends ArchiveItem {
  timeline: Array<{ ts: string; action: string; text: string }>;
  reportContent?: string;
}

export interface ArchiveApi {
  list(payload?: { query?: string; kind?: "all" | "task" | "report" }): Promise<ArchiveItem[]>;
  get(id: string): Promise<ArchiveDetail>;
}

export function archiveApi(bridge: IpcBridge): ArchiveApi {
  return {
    list: (payload) => unwrap(bridge.invoke("archive.list", payload ?? {})),
    get: (id) => unwrap(bridge.invoke("archive.get", { id })),
  };
}

export interface FilterApi {
  save(payload: {
    name: string;
    conditions: FilterCondition[];
    logic: FilterLogic;
  }): Promise<{ filterId: string }>;
  list(): Promise<FilterPresetView[]>;
  delete(filterId: string): Promise<{ ok: true }>;
  export(filterIds?: string[]): Promise<string>;
  import(content: string): Promise<{ imported: number; conflicts: Array<{ name: string }> }>;
}

export function ticketApi(bridge: IpcBridge): TicketApi {
  return {
    receipt: (idempotencyKey) => unwrap(bridge.invoke("ticket.receipt", { idempotencyKey })),
    searchLocal: (payload) => unwrap(bridge.invoke("ticket.searchLocal", payload)),
    searchNaturalLanguage: (payload) =>
      unwrap(bridge.invoke("ticket.searchNaturalLanguage", payload)),
    searchJira: (payload) => unwrap(bridge.invoke("ticket.searchJira", payload)),
    get: (key) => unwrap(bridge.invoke("ticket.get", { key })),
    pull: (payload) => unwrap(bridge.invoke("ticket.pull", payload)),
    import: (keys) => unwrap(bridge.invoke("ticket.import", { keys })),
    refreshStatus: (key) => unwrap(bridge.invoke("ticket.refreshStatus", { key })),
    attachmentDownload: (key, attachmentId) =>
      unwrap(bridge.invoke("ticket.attachment.download", { key, attachmentId })),
    imageFetch: (url) => unwrap(bridge.invoke("ticket.image.fetch", { url })),
    transition: (payload) => unwrap(bridge.invoke("ticket.transition", payload)),
    comment: (payload) => unwrap(bridge.invoke("ticket.comment", payload)),
    clone: (payload) => unwrap(bridge.invoke("ticket.clone", payload)),
    duplicateConfirm: (payload) => unwrap(bridge.invoke("ticket.duplicateConfirm", payload)),
  };
}

export function filterApi(bridge: IpcBridge): FilterApi {
  return {
    save: (payload) => unwrap(bridge.invoke("filter.save", payload)),
    list: () => unwrap(bridge.invoke("filter.list", {})),
    delete: (filterId) => unwrap(bridge.invoke("filter.delete", { filterId })),
    export: (filterIds) => unwrap(bridge.invoke("filter.export", { filterIds })),
    import: (content) => unwrap(bridge.invoke("filter.import", { content })),
  };
}


export type SchedulerResultKind = "success" | "skipped" | "failed" | "aborted";

export interface SchedulerJobStatus {
  id: string;
  intervalMs: number;
  enabled: boolean;
  running: boolean;
  catchUp: boolean;
  retryPolicy: "exponential" | "never";
  maxRetries: number;
  budgetMs?: number;
  lastRunAt: number | null;
  lastDurationMs: number | null;
  failures: number;
  skipCount: number;
  nextRunAt: number | null;
  lastResult: SchedulerResultKind | null;
  lastReason: string | null;
}

export interface SchedulerApi {
  status(): Promise<SchedulerJobStatus[]>;
  setEnabled(jobId: string, enabled: boolean): Promise<SchedulerJobStatus>;
}

export function schedulerApi(bridge: IpcBridge): SchedulerApi {
  return {
    status: () => unwrap(bridge.invoke("scheduler.status", {})),
    setEnabled: (jobId, enabled) => unwrap(bridge.invoke("scheduler.setEnabled", { jobId, enabled })),
  };
}
