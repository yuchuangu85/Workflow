// S17 任务运行时：TaskRegistry + TaskRunner（主设计 §8 N0~N18 编排落地）。
// 真实自动修复主链：工单/日志 → Agent Router → 隔离 patch → 验证 → Git/Jira 门禁。
// 人工门禁 G1~G4 经 GateManager + task.waiting_human 事件 + task.approve 驱动续跑。
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { createHash, randomUUID } from "node:crypto";
import { RepositoryWriteLocks } from "./repository-write-lock";
import { advanceTaskAiProgress, TOPICS, TypedError, type TaskAiProgress } from "@jira/shared-ipc";
import type { ProviderProfileSnapshot, ProviderProfileSnapshotService } from "@jira/core-config";
import type { JiraTaskAnalysisView, TaskAutomationView } from "@jira/shared-ipc";
import type { ReadOnlyAnalysis } from "./task-jira-analysis";
import { createLogger } from "@jira/shared-telemetry";
import { DEFAULT_BUDGET_RULES, evaluateBudget } from "@jira/data-lifecycle";
import { currentAuditActor } from "@jira/core-storage";
import type {
  AuditWriter,
  CaseDao,
  TaskDao,
  TaskSessionRow,
  TicketDao,
} from "@jira/core-storage";
import type { JiraAttachment, JiraRestClient, JiraTicket } from "@jira/jira-client";
import {
  arbitrate,
  approvalPayloadHash,
  createTask,
  describeLogArtifacts,
  isLogIdentity,
  logFileIdentity,
  downloadLogs,
  verifyLogArtifacts,
  Pipeline,
  TaskFSM,
} from "@jira/task-core";
import type {
  ApprovalBinding,
  GateKind,
  GateManager,
  JiraWorkflowService,
  LogArtifactDescriptor,
  PipelineNode,
  TaskPhase,
  TaskState,
  WalkOrderRequest,
} from "@jira/task-core";
import { renderAndValidate, renderCommentTemplate } from "@jira/skill-engine";
import type { RenderContext, SkillStore } from "@jira/skill-engine";
import { validateAgentResult } from "@jira/agent-runtime";
import type { AgentResult, EvidenceBundle } from "@jira/agent-runtime";
import type { AgentExecutionInput, AgentExecutionService } from "./agent-service";
import { mergeRuntimeCheckpoint, runtimeIdentityHash, type BoundAgentRuntimeEvent,
  type RuntimeCheckpoint } from "./agent-runtime-checkpoint";
import type { JiraTicketSource } from "./jira-mcp-source";
import type { JiraDownloadSkillPort } from "./jira-download-skill";
import type {
  PreparedRepairWorkspace,
  RepairCommit,
  RepairDiff,
  RepairWorkspace,
  ValidationCommand,
  ValidationRunner,
} from "./repair-runtime";

import { TaskEffects, type RecordTaskEffectApproval } from "./task-effects";
import type { RecoveryCheckpoint, TaskRecoveryValidator } from "./task-recovery";
import { LOG_ACQUISITION_AGENT_ID, type LogAcquisitionPorts, type LogAcquisitionResult } from "./log-acquisition-agent";
import { savedTaskLogLocation, saveTaskLogFiles } from "./task-log-storage";
import { clearTaskLogFolder, inspectTaskLogFolder } from "./task-log-directory";
import {
  automationFilesAllowed,
  automationRepositoryCurrent,
  captureTaskAutomation,
  parseTaskExecution,
  type TaskAutomationAuthorization,
} from "./task-automation";

const log = createLogger("app.task");

const CASE_RECALL_TOP_K = 3;
const CASE_RECALL_THRESHOLD = 0.6;
const CASE_REDACTED = "[REDACTED]";
const CASE_SAFE_AGENT_ID = /^[a-z][a-z0-9._-]{0,63}$/i;
const CASE_RECALL_FAILURES = [
  "misleading_root_cause",
  "misleading_solution",
  "not_applicable",
] as const;

type CaseRecallFailure = (typeof CASE_RECALL_FAILURES)[number];
type CaseInfluenceMatch = "route_primary" | "category";

interface CaseInfluence {
  caseId: string;
  match: CaseInfluenceMatch;
  score: number;
}

interface RecallRejectionAttribution {
  caseId: string;
  failure: CaseRecallFailure;
}

interface CaseTextSanitization {
  text: string | null;
  redactions: number;
}

interface SanitizedCaseDistillation {
  summary: string;
  rootCause: string;
  solution: string;
  category: string;
  tags: string[];
  routeDecision: { primary: string[] };
  redactions: number;
}

const CASE_REDACTION_PATTERNS: readonly RegExp[] = [
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,255}|github_pat_[A-Za-z0-9_]{20,255}|glpat-[A-Za-z0-9_-]{20,255}|xox[baprs]-[A-Za-z0-9-]{20,255}|sk-[A-Za-z0-9]{20,255})\b/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:AKIA|ASIA|A3T[A-Z0-9])[A-Z0-9]{16}\b/g,
  /\b(?:aws(?:[_ -]?secret)?(?:[_ -]?access)?[_ -]?key|secret[_ -]?access[_ -]?key)\s*[:=]\s*(?:["'][^"']+["']|[^\s,;，；]+)/gi,
  /\b(?:bearer|token|secret|password|passwd|api[-_ ]?key|authorization|credential)\s*[:=]?\s*(?:Bearer\s+)?[A-Za-z0-9._~+/=-]{8,}/gi,
  /https?:\/\/[^\s,;，。；：）】>"']+/gi,
  /\\{2}[^\\/:*?"<>|\s]+\\[^\\/:*?"<>|\s]+(?:\\[^\\/:*?"<>|\s]+)*/g,
  /\b[A-Za-z]:\\(?:[^\\/:*?"<>|\s]+\\)*[^\\/:*?"<>|\s]*/g,
  /\/(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~@%+=,-]+/g,
  /\b(?:user(?:name|[-_ ]?id)?|account(?:[-_ ]?id)?|reporter|assignee|owner|login|uid|identity|principal|email)\s*[:=]\s*(?:["'][^"']*["']|[^\s,;，；]+)/gi,
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi,
  /(?:^|[\s(])@[A-Za-z0-9][A-Za-z0-9._-]{1,63}\b/gm,
];

const CASE_UNSAFE_REMAINDERS: readonly RegExp[] = [
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,255}|github_pat_[A-Za-z0-9_]{20,255}|glpat-[A-Za-z0-9_-]{20,255}|xox[baprs]-[A-Za-z0-9-]{20,255}|sk-[A-Za-z0-9]{20,255})\b/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\b(?:AKIA|ASIA|A3T[A-Z0-9])[A-Z0-9]{16}\b/,
  /\b(?:aws(?:[_ -]?secret)?(?:[_ -]?access)?[_ -]?key|secret[_ -]?access[_ -]?key|bearer|token|secret|password|passwd|api[-_ ]?key|authorization|credential)\s*[:=]/i,
  /https?:\/\//i,
  /\\{2}[^\\/:*?"<>|\s]+\\[^\\/:*?"<>|\s]+/,
  /\b[A-Za-z]:\\/,
  /\/(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~@%+=,-]+/,
  /\b(?:user(?:name|[-_ ]?id)?|account(?:[-_ ]?id)?|reporter|assignee|owner|login|uid|identity|principal|email)\s*[:=]/i,
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i,
  /\b(?=[A-Za-z0-9_-]{32,}\b)(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]+\b/,
];

function sanitizePersistedCaseText(value: unknown, maxLength: number): CaseTextSanitization {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength * 4)
    return { text: null, redactions: 0 };
  let text = [...value.normalize("NFKC")]
    .map((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127 ? " " : character;
    })
    .join("");
  let redactions = 0;
  for (const pattern of CASE_REDACTION_PATTERNS) {
    text = text.replace(pattern, () => {
      redactions += 1;
      return CASE_REDACTED;
    });
  }
  text = text.replace(/\s+/g, " ").trim().slice(0, maxLength);
  if (
    !text ||
    text.replaceAll(CASE_REDACTED, "").trim().length < 3 ||
    CASE_UNSAFE_REMAINDERS.some((pattern) => pattern.test(text))
  ) {
    return { text: null, redactions };
  }
  return { text, redactions };
}

function sanitizeCaseDistillation(
  plan: Record<string, unknown>,
  agentIds: string[],
): SanitizedCaseDistillation | null {
  const summary = sanitizePersistedCaseText(plan.summary, 1_000);
  const rootCause = sanitizePersistedCaseText(plan.rootCause, 4_000);
  const solution = sanitizePersistedCaseText(plan.strategy, 4_000);
  if (!summary.text || !rootCause.text || !solution.text) return null;
  const agents = [...new Set(agentIds.filter((agentId) => CASE_SAFE_AGENT_ID.test(agentId)))].slice(
    0,
    20,
  );
  return {
    summary: summary.text,
    rootCause: rootCause.text,
    solution: solution.text,
    category: agents[0] ?? "general",
    tags: agents,
    routeDecision: { primary: agents },
    redactions: summary.redactions + rootCause.redactions + solution.redactions,
  };
}

function sanitizeRecalledCase(value: unknown): {
  id: string;
  category: string;
  rootCause: string;
  solution: string;
  outcome: string;
  routeDecision: Record<string, unknown>;
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (typeof item.id !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(item.id)) return null;
  const rootCause = sanitizePersistedCaseText(item.rootCause, 4_000);
  const solution = sanitizePersistedCaseText(item.solution, 4_000);
  const outcome = sanitizePersistedCaseText(item.outcome, 1_000);
  if (!rootCause.text || !solution.text || !outcome.text) return null;
  const category =
    typeof item.category === "string" && CASE_SAFE_AGENT_ID.test(item.category)
      ? item.category
      : "general";
  const primary =
    item.routeDecision &&
    typeof item.routeDecision === "object" &&
    !Array.isArray(item.routeDecision)
      ? (item.routeDecision as Record<string, unknown>).primary
      : undefined;
  const routeDecision = {
    primary: Array.isArray(primary)
      ? [
          ...new Set(
            primary.filter(
              (agent): agent is string =>
                typeof agent === "string" && CASE_SAFE_AGENT_ID.test(agent),
            ),
          ),
        ].slice(0, 20)
      : [],
  };
  return {
    id: item.id,
    category,
    rootCause: rootCause.text,
    solution: solution.text,
    outcome: outcome.text,
    routeDecision,
  };
}

function caseInfluenceForAgent(
  item: { id: string; category: string; routeDecision: Record<string, unknown> },
  agentId: string,
): CaseInfluence | null {
  const primary = Array.isArray(item.routeDecision.primary)
    ? item.routeDecision.primary.filter((value): value is string => typeof value === "string")
    : [];
  if (primary.includes(agentId)) return { caseId: item.id, match: "route_primary", score: 1 };
  if (item.category === agentId || agentId.includes(item.category))
    return { caseId: item.id, match: "category", score: 0.7 };
  return null;
}

function parseRecallRejectionAttribution(payload: unknown): {
  provided: boolean;
  attribution: RecallRejectionAttribution | null;
} {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return { provided: false, attribution: null };
  const value = (payload as { recallAttribution?: unknown }).recallAttribution;
  if (value === undefined) return { provided: false, attribution: null };
  if (!value || typeof value !== "object" || Array.isArray(value))
    return { provided: true, attribution: null };
  const caseId = (value as { caseId?: unknown }).caseId;
  const failure = (value as { failure?: unknown }).failure;
  if (
    typeof caseId !== "string" ||
    !caseId.trim() ||
    caseId.trim().length > 200 ||
    typeof failure !== "string" ||
    !CASE_RECALL_FAILURES.includes(failure as CaseRecallFailure)
  ) {
    return { provided: true, attribution: null };
  }
  return {
    provided: true,
    attribution: { caseId: caseId.trim(), failure: failure as CaseRecallFailure },
  };
}

export type TaskEventSink = (topic: string, payload: unknown) => void;

export type QueueState = "QUEUED" | "RUNNING" | "WAITING_LOCK" | "PAUSED_BY_USER";
export const DEFAULT_MAX_CONCURRENT_TASKS = 3;

export interface SourceRepository {
  id: string;
  name?: string;
  path: string;
}

/** 在“是否下载日志”节点展示的、需要人工下载或解压的候选来源。 */
export interface LogDownloadSource {
  kind: "cloud-share" | "description-archive" | "attachment-archive";
  name: string;
  url?: string;
  attachmentId?: string;
  size?: number;
}

const ARCHIVE_FILE_PATTERN = /\.(?:zip|rar|7z|tar|tgz|tar\.gz)(?:[?#].*)?$/i;
const LOG_ATTACHMENT_FILE_PATTERN = /\.(?:log|txt|gz)$/i;
const HTTP_URL_PATTERN = /https?:\/\/[^\s<>"']+/gi;

function logDiscoveryFilesystemError(error: unknown, directory: string): TypedError {
  if (error instanceof TypedError) return error;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  if (code === "ENOENT") {
    return new TypedError("E_NOT_FOUND", `未检测到可分析日志；日志目录不存在: ${directory}`);
  }
  if (code === "EACCES" || code === "EPERM") {
    return new TypedError("E_PERMISSION", `无权读取日志目录: ${directory}`);
  }
  return new TypedError(
    "E_INTERNAL",
    `读取日志目录失败: ${directory}`,
    error instanceof Error ? error.message : String(error),
  );
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

/** Mirrors LogAnalyzer discovery without opening file contents or following symbolic links. */
function discoverManualLogFiles(directory: string): string[] {
  let root: string;
  try {
    const rootStat = fs.lstatSync(directory);
    if (rootStat.isSymbolicLink()) {
      throw new TypedError("E_VALIDATION", "任务日志目录不能是符号链接");
    }
    if (!rootStat.isDirectory()) throw new TypedError("E_VALIDATION", "任务日志路径不是目录");
    root = fs.realpathSync(directory);
  } catch (error) {
    throw logDiscoveryFilesystemError(error, directory);
  }

  const files: string[] = [];
  const walk = (current: string): void => {
    let entries: fs.Dirent[];
    try {
      const currentStat = fs.lstatSync(current);
      const realCurrent = fs.realpathSync(current);
      if (currentStat.isSymbolicLink() || !isPathInside(root, realCurrent)) {
        throw new TypedError("E_VALIDATION", "日志目录通过符号链接越过任务下载目录");
      }
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      throw logDiscoveryFilesystemError(error, current);
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && LOG_ATTACHMENT_FILE_PATTERN.test(entry.name)) files.push(full);
    }
  };
  walk(directory);
  return files.sort((left, right) => left.localeCompare(right));
}

type AttachmentBudgetKey = "attachmentBytes" | "attachmentConfirmationBytes";
type LogAnalysisBudgetLimits = Readonly<{ softLimit?: number; hardLimit?: number }>;
type LogAnalysisBudgetSnapshot = Readonly<{
  logBytes: LogAnalysisBudgetLimits;
  logLines: LogAnalysisBudgetLimits;
}>;
type AttachmentBudgetEvaluation = Readonly<{
  level: "ok" | "soft" | "hard";
  action?: string;
}>;

interface LogAttachmentInventoryEntry {
  attachmentId: string;
  filename: string;
  sizeBytes: number;
  mimeType: string;
  created: string;
}

interface LogDownloadAdmission {
  inventory: LogAttachmentInventoryEntry[];
  totalBytes: number;
  warningCount: number;
  requiresSecondConfirmation: boolean;
}

function isLogAttachment(attachment: JiraAttachment): boolean {
  return (
    LOG_ATTACHMENT_FILE_PATTERN.test(attachment.filename) &&
    !ARCHIVE_FILE_PATTERN.test(attachment.filename)
  );
}

function sameLogAttachmentInventory(
  left: readonly LogAttachmentInventoryEntry[],
  right: readonly LogAttachmentInventoryEntry[],
): boolean {
  return approvalPayloadHash(left) === approvalPayloadHash(right);
}

function logDownloadAdmissionFrom(value: unknown): LogDownloadAdmission | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  const totalBytes = candidate.totalBytes;
  const warningCount = candidate.warningCount;
  const requiresSecondConfirmation = candidate.requiresSecondConfirmation;
  if (
    !Array.isArray(candidate.inventory) ||
    typeof totalBytes !== "number" ||
    !Number.isSafeInteger(totalBytes) ||
    totalBytes < 0
  ) {
    return undefined;
  }
  if (typeof warningCount !== "number" || !Number.isSafeInteger(warningCount) || warningCount < 0) {
    return undefined;
  }
  if (typeof requiresSecondConfirmation !== "boolean") return undefined;
  const inventory: LogAttachmentInventoryEntry[] = [];
  for (const item of candidate.inventory) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
    const entry = item as Record<string, unknown>;
    const sizeBytes = entry.sizeBytes;
    if (
      typeof entry.attachmentId !== "string" ||
      typeof entry.filename !== "string" ||
      typeof sizeBytes !== "number" ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 0 ||
      typeof entry.mimeType !== "string" ||
      typeof entry.created !== "string"
    ) {
      return undefined;
    }
    inventory.push({
      attachmentId: entry.attachmentId,
      filename: entry.filename,
      sizeBytes,
      mimeType: entry.mimeType,
      created: entry.created,
    });
  }
  const ordered = [...inventory].sort((a, b) => a.attachmentId.localeCompare(b.attachmentId));
  if (!sameLogAttachmentInventory(inventory, ordered)) return undefined;
  const summed = ordered.reduce((total, entry) => total + entry.sizeBytes, 0);
  if (!Number.isSafeInteger(summed) || summed !== totalBytes) return undefined;
  return { inventory: ordered, totalBytes, warningCount, requiresSecondConfirmation };
}

function trimUrlPunctuation(value: string): string {
  return value.replace(/[),.;，。；：）】》]+$/u, "");
}

function archiveNameFromUrl(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const file = pathname.split("/").at(-1);
    return file ? decodeURIComponent(file) : url;
  } catch {
    return url;
  }
}

function isArchiveUrl(url: string): boolean {
  try {
    return ARCHIVE_FILE_PATTERN.test(new URL(url).pathname);
  } catch {
    return ARCHIVE_FILE_PATTERN.test(url);
  }
}

/**
 * 从工单描述和 Jira 附件中提取需要人工下载/解压的日志压缩包来源。
 * 云盘分享常见格式为“分享文件：xxx.zip\n云盘链接：https://…”。
 */
export function findLogDownloadSources(
  description: string | null | undefined,
  attachments: JiraAttachment[] = [],
): LogDownloadSource[] {
  const sources: LogDownloadSource[] = [];
  const seen = new Set<string>();
  const add = (source: LogDownloadSource): void => {
    const key = `${source.kind}:${source.attachmentId ?? source.url ?? source.name}`;
    if (!seen.has(key)) {
      seen.add(key);
      sources.push(source);
    }
  };
  const text = description ?? "";
  const sharedFilePattern =
    /(?:分享文件|文件名)[：:]\s*([^\r\n]+?\.(?:zip|rar|7z|tar|tgz|tar\.gz))(?:\s*[\r\n]+|\s+)(?:云盘链接|分享链接|下载链接)[：:]\s*(https?:\/\/[^\s<>"']+)/gi;
  for (const match of text.matchAll(sharedFilePattern)) {
    const name = match[1].trim();
    const url = trimUrlPunctuation(match[2]);
    add({ kind: "cloud-share", name, url });
  }
  for (const rawUrl of text.match(HTTP_URL_PATTERN) ?? []) {
    const url = trimUrlPunctuation(rawUrl);
    if (isArchiveUrl(url)) add({ kind: "description-archive", name: archiveNameFromUrl(url), url });
  }
  for (const attachment of attachments) {
    if (ARCHIVE_FILE_PATTERN.test(attachment.filename)) {
      add({
        kind: "attachment-archive",
        name: attachment.filename,
        attachmentId: attachment.id,
        size: attachment.size,
      });
    }
  }
  return sources;
}

export interface TaskRuntimeDeps {
  tickets: TicketDao;
  tasks: TaskDao;
  /** Redacted long-term case memory used by routing, arbitration, distillation, and governance. */
  cases?: CaseDao;
  audit: AuditWriter;
  gate: GateManager;
  jira?: JiraRestClient;
  /** Host-owned deterministic downloader; configured failures never fall back to REST or an LLM. */
  jiraDownloadSkill?: JiraDownloadSkillPort;
  readOnlyJiraAnalysis?: ReadOnlyAnalysis;
  /**
   * 工单读取兜底源（Jira MCP）：未配置 REST 实例时用它把工单补进本地库，
   * 这样"开始分析"至少能建出任务卡，而不是在第一步就拒绝。
   */
  ticketSource?: Pick<JiraTicketSource, "getIssue">;
  workflow?: JiraWorkflowService;
  downloadRoot: string;
  /** 可选的下载目录动态解析器；设置保存后无需重启即可应用于后续节点。 */
  downloadRootResolver?: () => string;
  /** App-owned root for automatic private attachment artifacts. */
  attachmentArtifactRoot?: string;
  /** Returns the active automatic attachment throughput ceiling, if configured. */
  attachmentDownloadBytesPerSecond?: () => number | undefined;
  /** Returns the active maximum number of cases injected into an agent run. */
  caseRecallTopK?: () => number | undefined;
  /** Evaluates the current configured attachment-size admission budget in the host process. */
  attachmentDownloadBudget?: (
    key: AttachmentBudgetKey,
    observedBytes: number,
  ) => AttachmentBudgetEvaluation;
  /** Resolves host-owned N5 aggregate byte/line limits at the instant analysis begins. */
  logAnalysisBudgetLimits?: () => LogAnalysisBudgetSnapshot;
  /** 返回当前已配置、可供 N5 选择的本地源码目录。 */
  sourceRepositories?: () => SourceRepository[];
  onEvent: TaskEventSink;
  upsertTicket: (t: JiraTicket) => void;
  /** S18：commit/transition skill 渲染（缺失时回退内置格式）。 */
  skillStore?: SkillStore;
  /** Agent Router and analysis service; missing wiring fails closed in the repair chain. */
  agentExecution?: AgentExecutionService;
  /** Controlled isolated workspace and Git boundary for the repair phase. */
  repairWorkspace?: RepairWorkspace;
  /** Configured argv-based verification commands. Empty means the task is blocked. */
  validationCommands?: () => readonly ValidationCommand[];
  validationRunner?: ValidationRunner;
  validationLogRoot?: string;
  /** Captures one immutable Provider/Profile boundary for each task generation. */
  providerProfile?: ProviderProfileSnapshotService;
  /** Re-hashes imported local Codex/Claude sources before a new task generation starts. */
  localAgentSources?: LocalAgentSourcePreflight;
  /** 调度器回调：任务从暂停/排队变为可调度时触发。 */
  onQueueStateChanged?: (taskId: string) => void;
  /** 调度器回调：一次 pipeline 运行轮结束后触发，用于补位。 */
  onTaskRunSettled?: (taskId: string) => void;
  repositoryLockRoot?: string;
  beforeTaskNode?: (runner: TaskRunner) => boolean;
  /** Read-only preflight before an interrupted protocol-v1 checkpoint is admitted again. */
  recoveryValidator?: TaskRecoveryValidator;
}

export interface LocalAgentSourcePreflightResult {
  id: string;
  sourceStatus: "unchanged" | "changed" | "invalid" | "unavailable";
}

export interface LocalAgentSourcePreflight {
  check(): readonly LocalAgentSourcePreflightResult[];
}

function assertLocalAgentSourcesCurrent(
  deps: Pick<TaskRuntimeDeps, "audit" | "localAgentSources">,
  context: { ticketKey: string; taskId?: string },
): void {
  const changed = (deps.localAgentSources?.check() ?? []).filter(
    (source) => source.sourceStatus !== "unchanged",
  );
  if (changed.length === 0) return;
  const sources = changed.map((source) => ({ id: source.id, status: source.sourceStatus }));
  deps.audit.append({
    actor: "system",
    action: "local-agent.source-refresh-required",
    taskId: context.taskId,
    payload: { ticketKey: context.ticketKey, sources },
  });
  throw new TypedError(
    "E_VALIDATION",
    "本地 Codex/Claude 配置来源已变化或不可用，请在本地 Agent 设置中刷新并重新确认",
    sources.map((source) => `${source.id}:${source.status}`).join(","),
  );
}

export interface PendingApproval {
  approvalId: string;
  /** Workflow gates use GateManager; VERIFY is a human verification decision without a TTL record. */
  gate: GateKind | "VERIFY";
  payload: unknown;
  /** Original GateManager authorization window, persisted so recovery never extends its TTL. */
  createdAt?: number;
  expiresAt?: number;
  /** Original approval binding, including the authoritative payload hash. */
  binding?: ApprovalBinding;
}

interface RestoredCheckpoint {
  restored?: boolean;
  output?: Record<string, unknown>;
  pending?: PendingApproval | null;
  queueState?: QueueState;
  automation?: TaskAutomationAuthorization;
}

interface RouteConfirmationCheckpoint {
  approvalId: string;
  generation: number;
  payloadHash: string;
  note?: string;
  auditAction: "route.confirmed" | "route.overridden";
  auditPending: boolean;
  actor?: "human" | "system";
}

const ROUTE_CONFIRM_NODE_INDEX = 3;
const SOURCE_LOCATE_NODE_INDEX = ROUTE_CONFIRM_NODE_INDEX + 1;

const RESTORABLE_GATES = new Set<GateKind | "VERIFY">([
  "LOG_DOWNLOAD_DECISION",
  "LOG_DOWNLOAD_CONFIRMATION",
  "LOG_DOWNLOAD",
  "LOG_ANALYSIS",
  "ROUTE_CONFIRM",
  "SOURCE_CONFIG",
  "SOURCE_SELECT",
  "SOURCE_LOCATE_CONFIRM",
  "G1",
  "G2",
  "G3",
  "G4",
  "VERIFY",
]);

interface PlanConversationMessage {
  role: "assistant" | "human";
  content: string;
  /** assistant 消息对应的方案版本；人工反馈不需要版本号。 */
  revision?: number;
  createdAt: string;
}

// 线性相位表（与 task-core fsm.ts TaskPhase 对齐；FAILED 无节点）。
const LINEAR_PHASES: TaskPhase[] = [
  "QUERYING",
  "FETCHED",
  "LOGS_DOWNLOADED",
  "ANALYZING",
  "ROUTING",
  "LOCATING",
  "PLAN_READY",
  "REVIEWING",
  "FIXING",
  "FIXED",
  "COMMITTED",
  "PUSHED",
  "RESOLVED_LOCAL",
  "VERIFYING",
  "VERIFIED",
  "TRANSITIONING",
  "DONE",
];

function parseOutput(json: string | undefined): Record<string, unknown> {
  if (!json) return {};
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function assertSuspectsInRepository(
  suspects: AgentResult["suspects"],
  repository: SourceRepository,
): void {
  const lexicalRoot = path.resolve(repository.path);
  const realRoot = fs.realpathSync(lexicalRoot);
  for (const suspect of suspects) {
    const full = path.resolve(lexicalRoot, suspect.file);
    const lexicalRelative = path.relative(lexicalRoot, full);
    if (
      lexicalRelative === ".." ||
      lexicalRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(lexicalRelative) ||
      suspect.file === ".git" ||
      suspect.file.startsWith(".git/")
    ) {
      throw new TypedError("E_VALIDATION", `源码嫌疑点越过仓库边界: ${suspect.file}`);
    }
    let stat: fs.Stats;
    let realFile: string;
    try {
      stat = fs.statSync(full);
      realFile = fs.realpathSync(full);
    } catch {
      throw new TypedError("E_NOT_FOUND", `源码嫌疑文件不存在: ${suspect.file}`);
    }
    const realRelative = path.relative(realRoot, realFile);
    if (
      realRelative === ".." ||
      realRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(realRelative)
    ) {
      throw new TypedError("E_VALIDATION", `源码嫌疑点通过符号链接越过仓库边界: ${suspect.file}`);
    }
    if (!stat.isFile()) throw new TypedError("E_VALIDATION", `源码嫌疑点不是文件: ${suspect.file}`);
    const lineCount = fs.readFileSync(realFile, "utf8").split("\n").length;
    if (suspect.line > lineCount)
      throw new TypedError(
        "E_VALIDATION",
        `源码嫌疑行号超出文件范围: ${suspect.file}:${suspect.line}`,
      );
  }
}

function parsePending(json: string | null | undefined): PendingApproval | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const gate = record.gate;
    if (typeof record.approvalId !== "string" || typeof gate !== "string") return null;
    if (!RESTORABLE_GATES.has(gate as GateKind | "VERIFY")) return null;
    const bindingValue = record.binding;
    const binding =
      bindingValue && typeof bindingValue === "object" && !Array.isArray(bindingValue)
        ? (bindingValue as Record<string, unknown>)
        : undefined;
    const parsedBinding =
      binding &&
      typeof binding.taskId === "string" &&
      typeof binding.kind === "string" &&
      typeof binding.payloadHash === "string"
        ? ({
            taskId: binding.taskId,
            kind: binding.kind as GateKind,
            ...(typeof binding.ticketKey === "string" ? { ticketKey: binding.ticketKey } : {}),
            ...(typeof binding.transitionId === "string"
              ? { transitionId: binding.transitionId }
              : {}),
            payloadHash: binding.payloadHash,
          } satisfies ApprovalBinding)
        : undefined;
    return {
      approvalId: record.approvalId,
      gate: gate as GateKind | "VERIFY",
      payload: record.payload,
      ...(typeof record.createdAt === "number" ? { createdAt: record.createdAt } : {}),
      ...(typeof record.expiresAt === "number" ? { expiresAt: record.expiresAt } : {}),
      ...(parsedBinding ? { binding: parsedBinding } : {}),
    };
  } catch {
    return null;
  }
}

function queueStateFromRow(value: string): QueueState | null {
  if (value === "QUEUED") return "QUEUED";
  if (value === "PAUSED_BY_USER" || value === "PAUSED") return "PAUSED_BY_USER";
  if (value === "RUNNING") return "RUNNING";
  if (value === "WAITING_LOCK") return "WAITING_LOCK";
  return null;
}

const PRIVATE_LOG_STAGING_PREFIX = "jira-log-download-";

function privateLogArtifactFrom(value: unknown): LogArtifactDescriptor | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const artifact = value as Partial<LogArtifactDescriptor>;
  if (
    typeof artifact.directory !== "string" ||
    !isLogIdentity(artifact.dev) ||
    !isLogIdentity(artifact.ino) ||
    !Array.isArray(artifact.files)
  ) {
    return null;
  }
  return artifact as LogArtifactDescriptor;
}

function isPrivateLogArtifactDirectory(directory: string, artifactRoot?: string): boolean {
  try {
    const allowedRoots = [fs.realpathSync(os.tmpdir())];
    if (artifactRoot && fs.existsSync(artifactRoot)) allowedRoots.push(fs.realpathSync(artifactRoot));
    return (
      allowedRoots.includes(path.dirname(directory)) &&
      path.basename(directory).startsWith(PRIVATE_LOG_STAGING_PREFIX)
    );
  } catch {
    return false;
  }
}

function taskStateFromRow(row: TaskSessionRow, restoredQueueState?: QueueState): TaskState | null {
  if (row.phase !== "FAILED" && !LINEAR_PHASES.includes(row.phase as TaskPhase)) return null;
  const queueState = restoredQueueState ?? queueStateFromRow(row.queue_state);
  if (!queueState) return null;
  return {
    id: row.id,
    ticketKey: row.ticket_key,
    phase: row.phase as TaskPhase,
    status: queueState === "PAUSED_BY_USER" ? "PAUSED" : "RUNNING",
    nodeIndex: Number.isInteger(row.node_index) && (row.node_index ?? 0) >= 0 ? row.node_index! : 0,
    updatedAt: row.updated_at,
    lastError: row.last_error ?? undefined,
  };
}

export class TaskRunner {
  readonly fsm: TaskFSM;
  readonly output: Record<string, unknown> = {};
  pending: PendingApproval | null = null;
  queueState: QueueState;
  private walkOrder: WalkOrderRequest | null = null;
  private readonly pipeline: Pipeline;
  /** A node retains its flight and scheduler slot until it actually settles. */
  private activeFlight: Promise<TaskState> | null = null;
  /** Cancellation belongs to one concrete active pipeline flight; pause never touches it. */
  private activeRunAbortController: AbortController | null = null;
  private controlRequest: "pause" | "abort" | null = null;
  private abortReason = "用户中止";
  private recoveryQueueState: QueueState | null = null;
  /** Invalidates stale asynchronous recovery-preflight callbacks. */
  private recoveryValidationGeneration = 0;
  private runGeneration = 0;
  private automationAuthorization?: TaskAutomationAuthorization;
  private automaticDecisionFlight: Promise<void> | null = null;
  private lastPhase: string;
  private nodeStartPhase: string;
  private lastRecordedPhase: string;
  private lastRecordedStatus: string;
  private lastRecordedQueueState: QueueState;

  private downloadRoot(): string {
    return this.deps.downloadRootResolver?.() ?? this.deps.downloadRoot;
  }

  get manualLogDirectory(): string {
    return path.resolve(this.downloadRoot(), this.state.ticketKey);
  }

  /** Desktop-only display metadata; never include this location in Agent input or output. */
  get logLocation(): { directory: string; temporary: boolean } | null {
    if (this.output._savedLogArtifact !== undefined) return savedTaskLogLocation(this.output._savedLogArtifact);
    const artifact = privateLogArtifactFrom(this.output._logArtifact);
    if (!artifact || !isPrivateLogArtifactDirectory(artifact.directory, this.deps.attachmentArtifactRoot)) return null;
    try {
      const stat = fs.lstatSync(artifact.directory);
      const identity = logFileIdentity(artifact.directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || identity.dev !== artifact.dev || identity.ino !== artifact.ino) return null;
      return { directory: artifact.directory, temporary: true };
    } catch {
      return null;
    }
  }

  private attachmentBudget(
    key: AttachmentBudgetKey,
    observedBytes: number,
  ): AttachmentBudgetEvaluation {
    return (
      this.deps.attachmentDownloadBudget?.(key, observedBytes) ??
      evaluateBudget(DEFAULT_BUDGET_RULES[key], observedBytes)
    );
  }

  private createLogDownloadAdmission(attachments: JiraAttachment[]): LogDownloadAdmission {
    const seenIds = new Set<string>();
    const inventory = attachments
      .filter(isLogAttachment)
      .map((attachment) => {
        if (!attachment.id || !/^[A-Za-z0-9._-]+$/.test(attachment.id)) {
          throw new TypedError("E_SERVER", "Jira 返回了无效的日志附件标识，已拒绝自动下载");
        }
        if (seenIds.has(attachment.id)) {
          throw new TypedError("E_SERVER", "Jira 返回了重复的日志附件标识，已拒绝自动下载");
        }
        seenIds.add(attachment.id);
        if (!Number.isSafeInteger(attachment.size) || attachment.size < 0) {
          throw new TypedError("E_SERVER", "Jira 日志附件大小无效，已拒绝自动下载");
        }
        return {
          attachmentId: attachment.id,
          filename: attachment.filename,
          sizeBytes: attachment.size,
          mimeType: attachment.mimeType,
          created: attachment.created,
        };
      })
      .sort((left, right) => left.attachmentId.localeCompare(right.attachmentId));
    let totalBytes = 0;
    let warningCount = 0;
    let requiresSecondConfirmation = false;
    for (const entry of inventory) {
      if (totalBytes > Number.MAX_SAFE_INTEGER - entry.sizeBytes) {
        throw new TypedError("E_PAYLOAD_TOO_LARGE", "日志附件总大小超出可安全表示范围");
      }
      totalBytes += entry.sizeBytes;
      const attachmentBudget = this.attachmentBudget("attachmentBytes", entry.sizeBytes);
      if (attachmentBudget.level === "hard") {
        throw new TypedError("E_PAYLOAD_TOO_LARGE", `日志附件 ${entry.filename} 超过下载大小上限`);
      }
      if (attachmentBudget.level === "soft") warningCount += 1;
      const confirmationBudget = this.attachmentBudget(
        "attachmentConfirmationBytes",
        entry.sizeBytes,
      );
      if (confirmationBudget.level === "hard") {
        throw new TypedError("E_PAYLOAD_TOO_LARGE", `日志附件 ${entry.filename} 超过确认大小上限`);
      }
      if (confirmationBudget.level === "soft") requiresSecondConfirmation = true;
    }
    return { inventory, totalBytes, warningCount, requiresSecondConfirmation };
  }

  private publicLogFiles(files: readonly string[], downloadDir: string): string[] {
    const root = fs.realpathSync(downloadDir);
    return files
      .map((file) => {
        const relative = path.relative(root, fs.realpathSync(file)).split(path.sep).join("/");
        if (
          !relative ||
          relative === ".." ||
          relative.startsWith("../") ||
          path.isAbsolute(relative)
        ) {
          throw new TypedError("E_VALIDATION", "日志文件不在任务下载目录内");
        }
        return relative;
      })
      .sort((left, right) => left.localeCompare(right));
  }

  private privateLogArtifactOrThrow(): LogArtifactDescriptor {
    const artifact = privateLogArtifactFrom(this.output._logArtifact);
    if (!artifact || !isPrivateLogArtifactDirectory(artifact.directory, this.deps.attachmentArtifactRoot)) {
      throw new TypedError("E_VALIDATION", "自动下载日志 artifact 快照无效或已失效");
    }
    verifyLogArtifacts(artifact);
    return artifact;
  }

  /**
   * Removes only the exact private staging directory captured after N2. The rename-to-tombstone
   * step prevents an identity swap between validation and recursive deletion from deleting a new
   * path occupant. On any mismatch, retain the unknown directory and clear only hidden state.
   */
  private cleanupPrivateLogArtifacts(reason: string): void {
    const artifact = privateLogArtifactFrom(this.output._logArtifact);
    delete this.output._logArtifact;
    // Legacy checkpoints have a path but no immutable identity. Never recursively remove them.
    delete this.output._logArtifactDirectory;
    if (!artifact) return;

    let outcome: "removed" | "missing" | "identity_mismatch" | "error" = "missing";
    try {
      if (!isPrivateLogArtifactDirectory(artifact.directory, this.deps.attachmentArtifactRoot)) {
        outcome = "identity_mismatch";
      } else {
        const entry = fs.lstatSync(artifact.directory);
        const realPath = fs.realpathSync(artifact.directory);
        const target = fs.statSync(realPath);
        const entryIdentity = logFileIdentity(artifact.directory);
        const targetIdentity = logFileIdentity(realPath);
        if (
          entry.isSymbolicLink() ||
          !entry.isDirectory() ||
          !target.isDirectory() ||
          realPath !== artifact.directory ||
          entryIdentity.dev !== artifact.dev ||
          entryIdentity.ino !== artifact.ino ||
          targetIdentity.dev !== artifact.dev ||
          targetIdentity.ino !== artifact.ino
        ) {
          outcome = "identity_mismatch";
        } else {
          const tombstone = path.join(
            path.dirname(artifact.directory),
            `.${PRIVATE_LOG_STAGING_PREFIX}cleanup-${process.pid}-${randomUUID()}`,
          );
          fs.renameSync(artifact.directory, tombstone);
          const moved = fs.lstatSync(tombstone);
          const movedRealPath = fs.realpathSync(tombstone);
          const movedTarget = fs.statSync(movedRealPath);
          const movedIdentity = logFileIdentity(tombstone);
          const movedTargetIdentity = logFileIdentity(movedRealPath);
          if (
            moved.isSymbolicLink() ||
            !moved.isDirectory() ||
            !movedTarget.isDirectory() ||
            movedRealPath !== tombstone ||
            movedIdentity.dev !== artifact.dev ||
            movedIdentity.ino !== artifact.ino ||
            movedTargetIdentity.dev !== artifact.dev ||
            movedTargetIdentity.ino !== artifact.ino
          ) {
            outcome = "identity_mismatch";
          } else {
            fs.rmSync(tombstone, { recursive: true, force: true });
            outcome = "removed";
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") outcome = "missing";
      else {
        outcome = "error";
        log.warn({ taskId: this.state.id, error }, "清理私有日志 artifact 失败");
      }
    }
    this.deps.audit.append({
      actor: "system",
      action:
        outcome === "removed" || outcome === "missing"
          ? "log.artifact.cleaned"
          : "log.artifact.cleanup_skipped",
      taskId: this.state.id,
      payload: { reason, outcome },
    });
  }

  private validatePendingPrivateLogArtifact(): void {
    if (
      this.pending?.gate === "LOG_ANALYSIS" &&
      this.output.logDownloadMode === "automatic" &&
      ((this.output.logFiles as string[] | undefined)?.length ?? 0) > 0
    ) {
      this.privateLogArtifactOrThrow();
    }
  }

  private markRecoveryBlocked(error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error);
    this.cleanupPrivateLogArtifacts("recovery_blocked");
    this.fsm.fail(`恢复需要人工处理：${reason}`);
    this.recoveryQueueState = null;
    this.queueState = "PAUSED_BY_USER";
    this.output.recovery = {
      state: "manual_required",
      checkedAt: new Date().toISOString(),
      reason,
    };
    this.persist();
    this.deps.audit.append({
      actor: "system",
      action: "recovery.blocked",
      taskId: this.state.id,
      payload: { reason, checkpoint: this.recoveryCheckpoint() },
    });
  }

  /** Validates automatic N2 artifacts before a restored LOG_ANALYSIS gate is exposed to the user. */
  validateRestoredPendingPrivateLogArtifact(): void {
    try {
      this.validatePendingPrivateLogArtifact();
    } catch (error) {
      this.markRecoveryBlocked(error);
    }
  }

  private requestLogDownloadDecision(input: {
    sources: LogDownloadSource[];
    attachmentScanWarning?: string;
    attachmentAdmission?: LogDownloadAdmission;
    reason?: string;
  }): void {
    const { sources, attachmentScanWarning, attachmentAdmission, reason } = input;
    const ticketKey = this.state.ticketKey;
    const existing = inspectTaskLogFolder(this.downloadRoot(), ticketKey);
    const existingLogs = existing ? { entryCount: existing.entryCount, digest: existing.digest } : undefined;
    this.output.logDownloadSources = sources;
    const payload = {
      title: existingLogs ? "是否重新下载日志" : "是否下载日志",
      ...(existingLogs === undefined ? {} : { existingLogs }),
      reason:
        reason ?? (this.isReadOnlyAnalysis
          ? "下载或复用经过核验的 Jira 日志进行只读分析；不选择日志则停止本任务。"
          : "请确认当前问题是否需要下载并分析日志。可根据测试步骤推测原因的问题，可不下载日志并直接进入源码定位。"),
      downloadSources: sources,
      ...(attachmentScanWarning === undefined ? {} : { attachmentScanWarning }),
      ...(attachmentAdmission === undefined ? {} : { attachmentAdmission }),
    };
    this.gateRequest("LOG_DOWNLOAD_DECISION", payload, existingLogs || attachmentAdmission
      ? { ticketKey, ...(existingLogs ? { existingLogs } : {}), ...(attachmentAdmission ? { attachmentAdmission } : {}) }
      : undefined);
  }

  private async scanLogDownloadSources(canReuseExisting = false): Promise<{
    sources: LogDownloadSource[];
    attachmentScanWarning?: string;
    attachmentAdmission?: LogDownloadAdmission;
  }> {
    const ticket = this.output.ticket as JiraTicket | undefined;
    let attachments: JiraAttachment[] = [];
    let attachmentScanWarning: string | undefined;
    if (this.deps.jiraDownloadSkill || this.deps.jira) {
      try {
        attachments = this.deps.jiraDownloadSkill
          ? await this.deps.jiraDownloadSkill.inventory(this.state.ticketKey, this.activeRunAbortController?.signal)
          : await this.deps.jira!.listAttachments(this.state.ticketKey);
      } catch (err) {
        attachmentScanWarning = "未能读取 Jira 附件列表；仍已展示工单描述中识别到的下载链接。";
        log.warn({ taskId: this.state.id, err }, "扫描日志附件失败");
      }
    }
    let attachmentAdmission: LogDownloadAdmission | undefined;
    if (attachmentScanWarning === undefined) {
      try {
        attachmentAdmission = this.createLogDownloadAdmission(attachments);
      } catch (error) {
        if (!canReuseExisting || !(error instanceof TypedError)) throw error;
        // Remote attachment policy may forbid downloading; it must not prevent local reuse.
        attachmentScanWarning = error.message;
      }
    }
    return { sources: findLogDownloadSources(ticket?.descriptionMd, attachments), attachmentScanWarning, attachmentAdmission };
  }

  private recallCases(): Array<{
    id: string;
    category: string;
    rootCause: string;
    solution: string;
    outcome: string;
    routeDecision: Record<string, unknown>;
  }> {
    const cached = this.output.caseMemory;
    if (Array.isArray(cached)) {
      const safe = cached
        .map(sanitizeRecalledCase)
        .filter((item): item is NonNullable<typeof item> => item !== null);
      if (safe.length !== cached.length) {
        this.deps.audit.append({
          actor: "system",
          action: "case.recall_excluded",
          payload: { reason: "unsafe_cached_case" },
        });
        this.output.caseMemory = safe;
      }
      return safe;
    }
    if (!this.deps.cases) return [];
    const ticket = this.output.ticket as JiraTicket | undefined;
    const evidence = this.output.evidence as EvidenceBundle | undefined;
    const query = [
      ticket?.title,
      ticket?.type,
      evidence?.summary,
      ...(evidence?.exceptionType ?? []),
      ...(evidence?.errorCodes ?? []),
      ...(evidence?.keywords ?? []),
    ]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .join(" ")
      .slice(0, 200);
    const recalled: Array<{
      id: string;
      category: string;
      rootCause: string;
      solution: string;
      outcome: string;
      routeDecision: Record<string, unknown>;
    }> = [];
    const configuredTopK = this.deps.caseRecallTopK?.();
    const topK =
      configuredTopK === undefined
        ? CASE_RECALL_TOP_K
        : Math.max(0, Math.min(CASE_RECALL_TOP_K, Math.floor(configuredTopK)));
    if (topK === 0) {
      this.output.caseMemory = [];
      this.deps.audit.append({
        actor: "system",
        action: "case.recall_skipped",
        taskId: this.state.id,
        payload: { reason: "case_injection_budget" },
      });
      return [];
    }
    for (const item of this.deps.cases.searchRanked(query, {
      topK,
      threshold: CASE_RECALL_THRESHOLD,
    })) {
      const safe = sanitizeRecalledCase(item);
      if (!safe) {
        this.deps.cases.markPolluted(item.id);
        this.deps.audit.append({
          actor: "system",
          action: "case.recall_excluded",
          payload: { caseId: item.id, reason: "unsafe_persisted_case" },
        });
        continue;
      }
      recalled.push(safe);
    }
    const now = new Date().toISOString();
    for (const item of recalled) this.deps.cases.recordHit(item.id, now);
    this.output.caseMemory = recalled;
    this.deps.audit.append({
      actor: "system",
      action: "case.recalled",
      taskId: this.state.id,
      payload: {
        queryTerms: query.split(/\s+/).length,
        caseIds: recalled.map((item) => item.id),
        count: recalled.length,
      },
    });
    return recalled;
  }

  private distillCompletedCase(): void {
    if (!this.deps.cases) return;
    const plan = this.output.plan as Record<string, unknown> | undefined;
    const validation = this.output.validation as { passed?: unknown } | undefined;
    if (!plan || validation?.passed !== true) return;

    const route = this.output.route as { agents?: unknown } | undefined;
    const agentIds = Array.isArray(route?.agents)
      ? route.agents.filter((value): value is string => typeof value === "string")
      : [];
    const distilled = sanitizeCaseDistillation(plan, agentIds);
    if (!distilled) {
      this.deps.audit.append({
        actor: "system",
        action: "case.rejected",
        taskId: this.state.id,
        payload: { reason: "unsafe_or_incomplete_completion_summary", source: "auto" },
      });
      return;
    }

    const evidence = this.output.evidence as EvidenceBundle | undefined;
    const signatureParts = [
      ...(evidence?.exceptionType ?? []),
      ...(evidence?.errorCodes ?? []),
      ...(evidence?.source ?? []),
      ...(evidence?.refs ?? []),
    ].slice(0, 20);
    const evidenceSignature = createHash("sha256")
      .update(signatureParts.sort().join("\n") || distilled.summary)
      .digest("hex");
    const id = `case-${createHash("sha256").update(this.state.id).digest("hex").slice(0, 24)}`;
    const createdAt = new Date().toISOString();
    const caseId = this.deps.cases.distill({
      id,
      evidenceSignature,
      category: distilled.category,
      summary: distilled.summary,
      rootCause: distilled.rootCause,
      solution: distilled.solution,
      outcome: "verified",
      tags: distilled.tags,
      routeDecision: distilled.routeDecision,
      createdAt,
    });
    const revision =
      typeof plan.revision === "number" && Number.isSafeInteger(plan.revision) ? plan.revision : 1;
    const qualityDelta = 2 + (revision === 1 ? 1 : 0);
    const stored = this.deps.cases.adjustQuality(caseId, qualityDelta, createdAt);
    if (!stored || stored.quality < 0) {
      this.deps.audit.append({
        actor: "system",
        action: "case.rejected",
        taskId: this.state.id,
        payload: { caseId, reason: "negative_quality", quality: stored?.quality ?? null },
      });
      return;
    }
    this.deps.audit.append({
      actor: "system",
      action: "case.saved",
      taskId: this.state.id,
      payload: {
        caseId,
        quality: stored.quality,
        qualityDelta,
        firstPassG1: revision === 1,
        validationPassed: true,
        redactions: distilled.redactions,
        source: "auto",
        evidenceSignature,
        distilledFromTask: this.state.id,
      },
    });
  }

  private selectedCaseInfluences(): {
    selectedAgentId: string;
    influences: CaseInfluence[];
  } | null {
    const arbitration = this.output.arbitration;
    if (!arbitration || typeof arbitration !== "object" || Array.isArray(arbitration)) return null;
    const selectedAgentId = (arbitration as { selectedAgentId?: unknown }).selectedAgentId;
    const rawInfluences = (arbitration as { selectedCaseInfluences?: unknown })
      .selectedCaseInfluences;
    if (typeof selectedAgentId !== "string" || !Array.isArray(rawInfluences)) return null;
    const influences = rawInfluences.flatMap((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return [];
      const caseId = (value as { caseId?: unknown }).caseId;
      const match = (value as { match?: unknown }).match;
      const score = (value as { score?: unknown }).score;
      if (
        typeof caseId !== "string" ||
        (match !== "route_primary" && match !== "category") ||
        typeof score !== "number" ||
        !Number.isFinite(score) ||
        score <= 0 ||
        score > 1
      ) {
        return [];
      }
      const influence: CaseInfluence = { caseId, match, score };
      return [influence];
    });
    return { selectedAgentId, influences };
  }

  private markCaseNeedsReview(
    caseId: string,
    attribution: RecallRejectionAttribution,
    reason: string,
    now: string,
  ): void {
    const existing = this.deps.cases?.get(caseId);
    if (!existing || existing.status === "excluded" || !this.deps.cases) {
      this.deps.audit.append({
        actor: "system",
        action: "case.attribution.unverified",
        taskId: this.state.id,
        payload: {
          caseId,
          attribution,
          reason: !existing ? "attributed_case_not_found" : "attributed_case_already_excluded",
        },
      });
      return;
    }
    this.deps.cases.upsert({
      ...existing,
      status: "needs_review",
      reviewRequired: true,
      updatedAt: now,
    });
    this.deps.audit.append({
      actor: "system",
      action: "case.needs_review",
      taskId: this.state.id,
      payload: { caseId, quality: existing.quality, attribution, reason },
    });
  }

  private handleVerificationRecallRejection(payload: unknown): void {
    if (!this.deps.cases) return;
    const { provided, attribution } = parseRecallRejectionAttribution(payload);
    const selected = this.selectedCaseInfluences();
    const now = new Date().toISOString();
    if (!attribution) {
      this.deps.audit.append({
        actor: "system",
        action: "case.attribution.unverified",
        taskId: this.state.id,
        payload: {
          reason: provided ? "invalid_structured_attribution" : "no_recall_attribution",
          selectedAgentId: selected?.selectedAgentId ?? null,
        },
      });
      delete this.output.caseMemory;
      return;
    }
    const influence = selected?.influences.find((item) => item.caseId === attribution.caseId);
    if (!influence || !selected) {
      this.markCaseNeedsReview(
        attribution.caseId,
        attribution,
        "no_durable_selected_decision_influence",
        now,
      );
      delete this.output.caseMemory;
      return;
    }

    const stored = this.deps.cases.adjustQuality(attribution.caseId, -2, now);
    if (!stored) {
      this.deps.audit.append({
        actor: "system",
        action: "case.attribution.unverified",
        taskId: this.state.id,
        payload: {
          caseId: attribution.caseId,
          attribution,
          selectedAgentId: selected.selectedAgentId,
          influence,
          reason: "attributed_case_not_found",
        },
      });
      delete this.output.caseMemory;
      return;
    }
    this.deps.audit.append({
      actor: "system",
      action: stored.status === "excluded" ? "case.excluded" : "case.downgraded",
      taskId: this.state.id,
      payload: {
        caseId: attribution.caseId,
        quality: stored.quality,
        delta: -2,
        attribution,
        selectedAgentId: selected.selectedAgentId,
        influence,
      },
    });
    delete this.output.caseMemory;
  }

  /** Every analysis path, including human feedback, uses the same repair boundary. */
  private acceptAgentResults(
    results: AgentResult[],
    sourceRepository: SourceRepository,
  ): AgentResult {
    const rawEvidence = (this.output.evidence ?? {}) as EvidenceBundle;
    const evidence = {
      ...rawEvidence,
      refs: [
        ...new Set([
          ...(rawEvidence.refs ?? []),
          ...(this.deps.agentExecution?.evidenceRefs?.(this.state.id) ?? []),
        ]),
      ],
    };
    const validResults = results.map((result) =>
      validateAgentResult(result, {
        repositoryId: sourceRepository.id,
        evidence,
        ticket: { key: this.state.ticketKey },
      }),
    );
    for (const result of validResults)
      assertSuspectsInRepository(result.suspects, sourceRepository);
    const recalled = this.recallCases();
    const caseSimilarity = new Map<string, number>();
    const influencesByAgent = new Map<string, CaseInfluence[]>();
    for (const result of validResults) {
      const influences = recalled.flatMap(
        (item) => caseInfluenceForAgent(item, result.agentId) ?? [],
      );
      caseSimilarity.set(
        result.agentId,
        influences.reduce((score, influence) => Math.max(score, influence.score), 0),
      );
      influencesByAgent.set(result.agentId, influences);
    }
    const arbitration = arbitrate({ results: validResults, caseSimilarity });
    if (!arbitration.winner) throw new TypedError("E_VALIDATION", "Agent 仲裁没有可用结果");
    this.output.evidence = evidence;
    this.output.arbitration = {
      scores: arbitration.scores,
      reason: arbitration.reason,
      caseIds: recalled.map((item) => item.id),
      selectedAgentId: arbitration.winner.agentId,
      selectedCaseInfluences: influencesByAgent.get(arbitration.winner.agentId) ?? [],
    };
    this.deps.audit.append({
      actor: "system",
      action: "agent.arbitrated",
      taskId: this.state.id,
      payload: this.output.arbitration,
    });
    this.output.agentResults = validResults;
    this.output.agentResult = arbitration.winner;
    this.output.suspects = arbitration.winner.suspects;
    return arbitration.winner;
  }

  private agentInput(
    sourceRepository?: SourceRepository,
    history?: AgentExecutionInput["history"],
  ): AgentExecutionInput {
    const ticket = this.output.ticket as JiraTicket | undefined;
    const baseEvidence = (this.output.evidence ?? {
      summary: "尚未收集到日志证据，依据工单描述进行源码分析。",
    }) as EvidenceBundle;
    const recalled = this.recallCases();
    const memorySummary =
      recalled.length === 0
        ? ""
        : `\n历史案例（仅脱敏摘要）:\n${recalled.map((item) => `- ${item.id}: 根因 ${item.rootCause}; 方案 ${item.solution}; 结果 ${item.outcome}`).join("\n")}`;
    const evidence: EvidenceBundle = {
      ...baseEvidence,
      summary: `${baseEvidence.summary ?? ""}${memorySummary}`.slice(0, 8_000),
    };
    return {
      taskId: this.state.id,
      ticket: {
        key: ticket?.key ?? this.state.ticketKey,
        title: ticket?.title ?? this.state.ticketKey,
        type: ticket?.type,
        description: ticket?.descriptionMd,
        environment: ticket?.environment,
      },
      evidence,
      sourceRepository,
      history,
      runtimeRecoveries: Object.values((this.output.agentRuntimeCheckpoints ?? {}) as Record<string, RuntimeCheckpoint>),
      ...(this.output.providerProfileSnapshot
        ? {
            providerProfileSnapshot: this.output.providerProfileSnapshot as ProviderProfileSnapshot,
          }
        : {}),
      onRuntimeEvent: async (event: BoundAgentRuntimeEvent) => {
        if (event.taskId !== this.state.id)
          throw new TypedError("E_VALIDATION", "Agent Runtime 事件 task 身份不匹配");
        const checkpoints = (this.output.agentRuntimeCheckpoints ?? {}) as Record<string, RuntimeCheckpoint>;
        const key = event.invocation?.callId ?? `legacy:${event.runId}`;
        const previous = checkpoints[key] ?? this.output.agentRuntime as RuntimeCheckpoint | undefined;
        const next = mergeRuntimeCheckpoint(previous, event);
        this.output.agentRuntime = next;
        // Legacy projections remain visible but cannot authorize a thread resume.
        if (event.invocation) this.output.agentRuntimeCheckpoints = { ...checkpoints, [key]: next };
        this.persist();
        this.deps.audit.append({
          actor: "system",
          action: event.type.startsWith("egress.") ? event.type : "agent.runtime.event",
          taskId: this.state.id,
          payload: event,
        });
      },
    };
  }

  private async analyzeAgents(input: AgentExecutionInput, agentIds: string[]): Promise<AgentResult[]> {
    if (!this.deps.agentExecution) throw new TypedError("E_AUTH", "未配置 Agent 分析服务");
    const requestHash = runtimeIdentityHash({ taskId: input.taskId, generation: this.runGeneration,
      phase: this.state.phase, nodeIndex: this.state.nodeIndex, ticket: input.ticket, evidence: input.evidence,
      sourceRepository: input.sourceRepository, history: input.history?.map(({ actor, note }) => ({ actor, note })),
      providerProfileSnapshot: input.providerProfileSnapshot, agentIds });
    const prior = this.output.agentAnalysis as { requestHash?: string; executionId?: string; status?: string } | undefined;
    const executionId = prior?.requestHash === requestHash && prior.status !== "completed" && prior.executionId
      ? prior.executionId : randomUUID();
    this.output.agentAnalysis = { requestHash, executionId, status: "running" };
    this.persist();
    try {
      const results = await this.deps.agentExecution.analyze({ ...input, runtimeExecutionId: executionId }, agentIds);
      this.output.agentAnalysis = { requestHash, executionId, status: "completed" };
      this.persist();
      return results;
    } catch (error) {
      this.output.agentAnalysis = { requestHash, executionId, status: "interrupted" };
      this.persist();
      throw error;
    }
  }

  constructor(
    private readonly deps: TaskRuntimeDeps,
    public readonly state: TaskState,
    checkpoint: RestoredCheckpoint = {},
  ) {
    this.lastPhase = state.phase;
    this.nodeStartPhase = state.phase;
    this.queueState = checkpoint.queueState ?? "RUNNING";
    this.lastRecordedPhase = state.phase;
    this.lastRecordedStatus = state.status;
    this.lastRecordedQueueState = this.queueState;
    Object.assign(this.output, checkpoint.output ?? {});
    if (checkpoint.automation) {
      this.automationAuthorization = structuredClone(checkpoint.automation);
      this.output._automationAuthorization = structuredClone(checkpoint.automation);
      this.output.sourceRepositoryId = checkpoint.automation.policy.repositoryId;
      this.output.automation = {
        mode: "automatic",
        state: "running",
        expiresAt: new Date(checkpoint.automation.expiresAt).toISOString(),
        policy: structuredClone(checkpoint.automation.policy),
      } satisfies TaskAutomationView;
    } else if (checkpoint.restored && this.output._automationAuthorization) {
      // Delegation never silently resumes across a host restart.
      delete this.output._automationAuthorization;
      this.output.automation = {
        ...(this.output.automation as TaskAutomationView),
        mode: "manual", state: "taken-over", reason: "应用已重启，请人工检查后继续；自动授权不跨重启恢复",
      } satisfies TaskAutomationView;
      if (state.phase !== "DONE" && state.phase !== "FAILED" && state.status !== "ABORTED") {
        state.status = "PAUSED";
        this.queueState = "PAUSED_BY_USER";
      }
    }
    if (!checkpoint.restored) {
      this.output.effectProtocolVersion = 1;
      this.output.effectAttempt = 0;
      this.output.runGeneration = 0;
    }
    const restoredGeneration = this.output.runGeneration;
    this.runGeneration =
      typeof restoredGeneration === "number" &&
      Number.isSafeInteger(restoredGeneration) &&
      restoredGeneration >= 0
        ? restoredGeneration
        : 0;
    this.output.runGeneration = this.runGeneration;
    if (
      this.output.controlRequest === "abort" &&
      state.phase !== "DONE" &&
      state.phase !== "FAILED"
    ) {
      state.status = "ABORTED";
      this.queueState = "PAUSED_BY_USER";
    }
    if (
      this.output.controlRequest === "pause" &&
      state.status === "RUNNING" &&
      state.phase !== "DONE" &&
      state.phase !== "FAILED"
    ) {
      state.status = "PAUSED";
      this.queueState = "PAUSED_BY_USER";
    }
    delete this.output.controlRequest;
    const restoredWalkOrder = this.output.walkOrderRequest ?? this.output.walkOrder;
    if (
      restoredWalkOrder &&
      typeof restoredWalkOrder === "object" &&
      !Array.isArray(restoredWalkOrder)
    ) {
      this.walkOrder = restoredWalkOrder as WalkOrderRequest;
    }
    this.pending = checkpoint.pending ?? null;
    if (this.pending && this.pending.gate !== "VERIFY") {
      const binding = this.pending.binding;
      if (binding && (binding.taskId !== state.id || binding.kind !== this.pending.gate)) {
        throw new TypedError("E_GATE_REQUIRED", "恢复的审批检查点绑定与任务不匹配");
      }
      const restoredApproval = this.deps.gate.restorePending({
        approvalId: this.pending.approvalId,
        taskId: state.id,
        kind: this.pending.gate,
        payload: this.pending.payload,
        createdAt: this.pending.createdAt,
        expiresAt: this.pending.expiresAt,
        ticketKey: binding?.ticketKey,
        transitionId: binding?.transitionId,
        payloadHash: binding?.payloadHash,
        requireAuthoritativeMetadata: this.pending.gate === "ROUTE_CONFIRM",
      });
      if (this.pending.gate === "ROUTE_CONFIRM" && restoredApproval.status === "approved") {
        this.reconcileApprovedRouteConfirmation(restoredApproval);
      }
    }
    this.fsm = new TaskFSM(state, this.isReadOnlyAnalysis);
    this.pipeline = new Pipeline(this.fsm, {
      nodes: this.buildNodes(),
      beforeNode: () => {
        const issue = this.automationScopeIssue();
        if (issue) {
          this.handoffAutomation(issue, Date.now() >= (this.automationAuthorization?.expiresAt ?? Infinity) ? "expired" : "waiting-human");
          this.fsm.pause();
          this.queueState = "PAUSED_BY_USER";
          this.persist();
          return false;
        }
        return this.deps.beforeTaskNode?.(this) ?? true;
      },
      isPaused: () => this.controlRequest === "pause",
      isAborted: () => this.controlRequest === "abort",
      events: {
        onNodeStarted: (node) => {
          this.nodeStartPhase = this.state.phase;
          this.output.nodeCheckpoint = { phase: this.state.phase, nodeIndex: this.state.nodeIndex };
          this.persist();
          this.emit("task.node", { taskId: this.state.id, nodeId: node, state: "started" });
          this.deps.audit.append({
            actor: "system",
            action: "node.started",
            taskId: this.state.id,
            payload: { node },
          });
        },
        onNodeFinished: (node, _ctx, durationMs) => {
          this.emit("task.node", {
            taskId: this.state.id,
            nodeId: node,
            state: "finished",
            durationMs,
          });
          this.deps.audit.append({
            actor: "system",
            action: "node.finished",
            taskId: this.state.id,
            payload: { node, durationMs },
          });
          this.persist(this.nodeStartPhase);
        },
        onWaitingHuman: (node) => {
          // 等待门禁时 Pipeline 不会触发 onNodeFinished；此处持久化才能恢复正确的 waiting 节点和审批内容。
          this.persist(this.nodeStartPhase);
          this.deps.audit.append({
            actor: "system",
            action: "waiting.human",
            taskId: this.state.id,
            payload: { node, gate: this.pending?.gate },
          });
          if (this.pending)
            this.emit("task.waiting_human", { taskId: this.state.id, ...this.pending });
          if (this.automationAuthorization) void this.runAutomaticDecision();
        },
      },
    });
  }

  private emit(topic: string, payload: unknown): void {
    try {
      this.deps.onEvent(topic, payload);
    } catch (err) {
      log.warn({ topic, err }, "事件推送失败");
    }
  }

  persist(from?: string): void {
    const transitionFrom = from ?? this.lastPhase;
    const stateChanged =
      transitionFrom !== this.state.phase ||
      this.lastRecordedPhase !== this.state.phase ||
      this.lastRecordedStatus !== this.state.status ||
      this.lastRecordedQueueState !== this.queueState;

    this.deps.tasks.upsert({
      id: this.state.id,
      ticket_key: this.state.ticketKey,
      phase: this.state.phase,
      // 旧表结构将队列态与控制态共用 queue_state；终态中止必须保留 ABORTED，
      // 否则重启后归档行会被误还原成 PAUSED。
      queue_state: this.state.status === "ABORTED" ? "ABORTED" : this.queueState,
      workspace:
        typeof (this.output.repairWorkspace as { workspace?: unknown } | undefined)?.workspace ===
        "string"
          ? (this.output.repairWorkspace as { workspace: string }).workspace
          : null,
      source_repos: JSON.stringify(
        typeof (this.output.sourceRepository as { id?: unknown } | undefined)?.id === "string"
          ? [(this.output.sourceRepository as { id: string }).id]
          : [],
      ),
      branch:
        typeof (this.output.repairWorkspace as { branch?: unknown } | undefined)?.branch ===
        "string"
          ? (this.output.repairWorkspace as { branch: string }).branch
          : null,
      node_index: this.state.nodeIndex,
      output_json: JSON.stringify(this.output),
      pending_json: this.pending ? JSON.stringify(this.pending) : null,
      last_error: this.state.lastError ?? null,
      created_at: this.state.updatedAt,
      updated_at: this.state.updatedAt,
    });
    if (stateChanged) {
      this.deps.audit.append({
        actor: "system",
        action: "state.changed",
        taskId: this.state.id,
        payload: {
          from: transitionFrom,
          to: this.state.phase,
          status: this.state.status,
          queueState: this.queueState,
        },
      });
      this.lastRecordedPhase = this.state.phase;
      this.lastRecordedStatus = this.state.status;
      this.lastRecordedQueueState = this.queueState;
    }
    // IPC 契约 §6：task.state_changed { taskId, from, to, by }（附 phase/status 便于渲染）。
    this.emit("task.state_changed", {
      taskId: this.state.id,
      from: transitionFrom,
      to: this.state.phase,
      by: "system",
      phase: this.state.phase,
      status: this.state.status,
    });
    this.lastPhase = this.state.phase;
  }

  private get effectAttempt(): number {
    const value = this.output.effectAttempt ?? 0;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new TypedError("E_TASK_STATE", "副作用轮次检查点无效");
    }
    return value;
  }

  private effect<T>(
    kind: string,
    request: unknown,
    execute: (key: string, recordApproval: RecordTaskEffectApproval) => Promise<T>,
    reconcile?: (key: string) => Promise<T | null>,
  ): Promise<T> {
    if (this.output.effectProtocolVersion !== 1) {
      return Promise.reject(
        new TypedError(
          "E_TASK_STATE",
          "旧任务缺少持久化副作用协议标记，无法排除历史写入；已阻止自动发送，请人工核对",
        ),
      );
    }
    this.persist();
    const analysis = this.output.agentAnalysis as { executionId?: string } | undefined;
    return new TaskEffects(this.deps.tasks, this.state.id, this.effectAttempt, {
      approvalRecord: id => this.deps.gate.get(id), proposalRef: analysis?.executionId,
    }).run({
      kind,
      request,
      execute,
      reconcile,
      checkpoint: { phase: this.state.phase, nodeIndex: this.state.nodeIndex },
    });
  }

  private automationScopeIssue(): string | undefined {
    const authorization = this.automationAuthorization;
    if (!authorization) return undefined;
    if (Date.now() >= authorization.expiresAt) return "自动执行授权已到期";
    if (!automationRepositoryCurrent(authorization, this.deps.sourceRepositories?.() ?? [])) {
      return "授权的源码仓库已变化或不可用";
    }
    return undefined;
  }

  private handoffAutomation(reason: string, state: "waiting-human" | "expired" | "taken-over" = "waiting-human"): void {
    const authorization = this.automationAuthorization;
    this.automationAuthorization = undefined;
    delete this.output._automationAuthorization;
    this.output.automation = {
      ...(this.output.automation as TaskAutomationView), mode: "manual", state, reason,
    } satisfies TaskAutomationView;
    this.deps.audit.append({
      actor: state === "taken-over" ? "human" : "system",
      action: "automation.handoff", taskId: this.state.id,
      payload: { authorizationId: authorization?.id, gate: this.pending?.gate, reason },
    });
    this.persist();
  }

  takeOver(): void {
    this.requireRecoveryActionable("人工接管");
    this.requireControllable();
    if (!this.automationAuthorization) throw new TypedError("E_TASK_STATE", "当前任务不在自动执行模式");
    this.handoffAutomation("已人工接管，后续节点需要人工确认", "taken-over");
    this.pause();
  }

  private automaticDecision(): { payload?: unknown } | string {
    const authorization = this.automationAuthorization;
    const pending = this.pending;
    if (!authorization || !pending) return "当前任务没有可用的自动授权";
    const issue = this.automationScopeIssue();
    if (issue) return issue;
    const policy = authorization.policy;
    const confidence = (value: unknown): boolean =>
      typeof value === "number" && Number.isFinite(value) && value >= policy.minConfidence;
    const scopedPlan = (): boolean => automationFilesAllowed(policy, (this.output.plan as { files?: unknown } | undefined)?.files);
    if (pending.gate === "LOG_DOWNLOAD_DECISION") {
      const request = pending.payload as { existingLogs?: unknown; attachmentAdmission?: { requiresSecondConfirmation?: boolean } } | undefined;
      if (request?.existingLogs) return "当前 Jira 已有日志，清空或复用必须人工确认";
      const admission = request?.attachmentAdmission;
      if (policy.logMode === "download" && admission?.requiresSecondConfirmation) return "日志附件超过自动下载确认阈值";
      return { payload: { mode: policy.logMode } };
    }
    if (pending.gate === "LOG_ANALYSIS") return { payload: { mode: "analyze" } };
    if (pending.gate === "ROUTE_CONFIRM") {
      return confidence((this.output.route as { confidence?: unknown } | undefined)?.confidence)
        ? {} : "Agent 路由置信度低于授权阈值";
    }
    if (pending.gate === "SOURCE_LOCATE_CONFIRM") {
      return confidence((this.output.agentResult as { confidence?: unknown } | undefined)?.confidence)
        ? {} : "源码定位置信度低于授权阈值";
    }
    if (pending.gate === "G1") {
      const plan = this.output.plan as { patch?: unknown } | undefined;
      if (!scopedPlan()) return "修复方案超出授权文件范围";
      if (typeof plan?.patch !== "string" || !plan.patch.trim()) return "修复方案缺少可验证的 patch";
      return { payload: { action: "confirm" } };
    }
    if (pending.gate === "G2") return policy.allowCommit && scopedPlan() && Boolean(this.deps.validationRunner) ? {} : "未授权自动提交、验证执行器不可用或修复范围已变化";
    if (pending.gate === "G3") {
      const workspace = this.output.repairWorkspace as PreparedRepairWorkspace | undefined;
      return policy.allowPush && workspace?.branch === policy.branch && workspace.remoteUrl === policy.remoteUrl
        ? {} : "未授权自动推送或分支、远程地址已变化";
    }
    if (pending.gate === "VERIFY") {
      return (this.output.validation as { passed?: unknown } | undefined)?.passed === true
        ? {} : "自动验证未通过";
    }
    if (pending.gate === "G4") {
      if (!policy.jira) return "未授权自动 Jira 走单";
      const transitions = (pending.payload as { transitions?: Array<{ id?: string; requiredFields?: string[] }> } | undefined)?.transitions;
      const transition = transitions?.find((item) => item.id === policy.jira!.transitionId);
      if (!transition) return "授权的 Jira transition 当前不可达";
      for (const field of transition.requiredFields ?? []) {
        if (field !== "resolution" && field !== "comment" && field !== "fixVersions") return "Jira transition 包含未授权的必填字段";
        const value = policy.jira[field];
        if (!value || (Array.isArray(value) && value.length === 0)) return "自动 Jira 走单缺少必填字段";
      }
      return { payload: policy.jira };
    }
    return "当前节点需要人工处理";
  }

  private assertAutomaticWriteScope(workspace?: PreparedRepairWorkspace, authorizationId?: string): void {
    const authorization = this.automationAuthorization;
    if (authorizationId && authorization?.id !== authorizationId) {
      const error = new TypedError("E_GATE_REQUIRED", "自动写入授权已撤销；请核对保留的现场后新建任务，禁止直接重发");
      // The write-ahead permit may already be claimed. Do not manufacture a replay permit.
      if (this.controlRequest !== "abort") this.markRecoveryBlocked(error);
      throw error;
    }
    if (!authorization) return;
    if (this.controlRequest || this.state.status !== "RUNNING") {
      throw new TypedError("E_GATE_REQUIRED", "自动写入已暂停或中止");
    }
    const issue = this.automationScopeIssue();
    if (issue) {
      const expired = Date.now() >= authorization.expiresAt;
      this.handoffAutomation(issue, expired ? "expired" : "waiting-human");
      const error = new TypedError("E_PERMISSION", issue);
      if (authorizationId && this.controlRequest !== "abort") this.markRecoveryBlocked(error);
      throw error;
    }
    if (!automationFilesAllowed(authorization.policy, (this.output.plan as { files?: unknown } | undefined)?.files)) {
      throw new TypedError("E_PERMISSION", "修复文件超出自动授权范围");
    }
    if (workspace && (
      workspace.repositoryId !== authorization.policy.repositoryId ||
      workspace.sourcePath !== authorization.sourcePath ||
      workspace.branch !== authorization.policy.branch ||
      workspace.baseHead !== authorization.baseHead ||
      (authorization.policy.allowPush && workspace.remoteUrl !== authorization.policy.remoteUrl)
    )) throw new TypedError("E_PERMISSION", "隔离工作区与自动授权不匹配");
  }

  private approveGate(
    approvalId: string,
    note?: string,
    binding?: Partial<ApprovalBinding> & { payload?: unknown },
    source: "human" | "automation" = "human",
  ) {
    return this.deps.gate.approve(
      approvalId, note, binding, source === "human" ? ((actor) => actor === "desktop" ? "human" : actor ?? source)(currentAuditActor()) : source,
    );
  }

  private runAutomaticDecision(): Promise<void> {
    if (this.automaticDecisionFlight) return this.automaticDecisionFlight;
    const flight = this.applyAutomaticDecision().finally(() => {
      if (this.automaticDecisionFlight === flight) this.automaticDecisionFlight = null;
      if (this.automationAuthorization && this.pending && !this.isTerminal &&
        this.state.status === "RUNNING" && this.queueState === "RUNNING" && !this.controlRequest) {
        queueMicrotask(() => { void this.runAutomaticDecision(); });
      }
    });
    this.automaticDecisionFlight = flight;
    return flight;
  }

  continueAutomationAtCheckpoint(): void {
    if (this.automationAuthorization) void this.runAutomaticDecision();
  }

  private async applyAutomaticDecision(): Promise<void> {
    if (!this.automationAuthorization || !this.pending || this.isTerminal) return;
    if (this.activeFlight) await this.activeFlight;
    if (!this.automationAuthorization || !this.pending || this.isTerminal ||
      this.state.status !== "RUNNING" || this.queueState !== "RUNNING" || this.controlRequest) return;
    const decision = this.automaticDecision();
    if (typeof decision === "string") {
      this.handoffAutomation(decision, Date.now() >= (this.automationAuthorization?.expiresAt ?? Infinity) ? "expired" : "waiting-human");
      return;
    }
    const approvalId = this.pending.approvalId;
    try {
      await this.applyDecision(approvalId, "approve", decision.payload, "自动执行授权", "automation");
    } catch (error) {
      if (this.automationAuthorization) this.handoffAutomation(error instanceof Error ? error.message : String(error), "waiting-human");
    }
  }

  private gateRequest(kind: GateKind, payload: unknown, bindingPayload?: unknown): PendingApproval {
    const rec = this.deps.gate.request(
      this.state.id,
      kind,
      payload,
      bindingPayload === undefined
        ? undefined
        : { taskId: this.state.id, kind: kind, payload: bindingPayload },
    );
    const pending = {
      approvalId: rec.approvalId,
      gate: kind,
      payload,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      binding: {
        taskId: rec.taskId,
        kind: rec.kind,
        ...(rec.ticketKey === undefined ? {} : { ticketKey: rec.ticketKey }),
        ...(rec.transitionId === undefined ? {} : { transitionId: rec.transitionId }),
        payloadHash: rec.payloadHash,
      },
    } satisfies PendingApproval;
    this.pending = pending;
    return pending;
  }

  private rememberApprovedGate(kind: GateKind, approvalId: string, payloadHash: string, source: "human" | "automation" = "human"): void {
    const previous = this.output.approvedGates;
    const approvedGates =
      previous && typeof previous === "object" && !Array.isArray(previous)
        ? (previous as Record<string, unknown>)
        : {};
    this.output.approvedGates = {
      ...approvedGates,
      [kind]: { approvalId, payloadHash, ...(source === "automation" ? { authorizationId: this.automationAuthorization?.id } : {}) },
    };
  }

  private consumeApprovedGate(kind: GateKind, payload: unknown, recordApproval?: RecordTaskEffectApproval): void {
    const approvedGates = this.output.approvedGates;
    const marker =
      approvedGates && typeof approvedGates === "object" && !Array.isArray(approvedGates)
        ? (approvedGates as Record<string, unknown>)[kind]
        : undefined;
    const approvalId =
      marker &&
      typeof marker === "object" &&
      typeof (marker as { approvalId?: unknown }).approvalId === "string"
        ? (marker as { approvalId: string }).approvalId
        : undefined;
    if (!approvalId) {
      this.deps.audit.append({
        actor: "system",
        action: "approval.failed",
        taskId: this.state.id,
        payload: { kind, reason: "missing_approved_marker" },
      });
      throw new TypedError("E_GATE_REQUIRED", `缺少 ${kind} 审批凭证`);
    }
    const authorizationId = (marker as { authorizationId?: string }).authorizationId;
    this.assertAutomaticWriteScope(this.output.repairWorkspace as PreparedRepairWorkspace | undefined, authorizationId);
    const binding = {
      taskId: this.state.id,
      kind,
      payloadHash: approvalPayloadHash(payload),
    };
    this.deps.gate.consume(approvalId, binding);
    recordApproval?.(approvalId, binding, authorizationId);
  }

  private approvedWriteGuard(kind: GateKind, workspace?: PreparedRepairWorkspace): () => void {
    const markers = this.output.approvedGates as Record<string, { authorizationId?: string }> | undefined;
    const authorizationId = markers?.[kind]?.authorizationId;
    return () => this.assertAutomaticWriteScope(workspace, authorizationId);
  }

  private planApprovalPayload(): Record<string, unknown> {
    const plan = this.output.plan as Record<string, unknown> | undefined;
    return {
      gate: "G1",
      title: "修复方案审批",
      route: this.output.route,
      hypotheses: this.output.hypotheses ?? [],
      plan: typeof plan?.summary === "string" ? plan.summary : "待生成修复方案",
      revision: typeof plan?.revision === "number" ? plan.revision : 1,
      conversation: this.planConversation(),
      // Bind the actual write, not merely its human-readable summary.
      repairIntent: { repository: this.output.sourceRepository, files: plan?.files,
        patchSha256: typeof plan?.patch === "string" ? createHash("sha256").update(plan.patch).digest("hex") : null },
    };
  }

  private planConversation(): PlanConversationMessage[] {
    const value = this.output.planConversation;
    if (!Array.isArray(value)) return [];
    return value.filter(
      (message): message is PlanConversationMessage =>
        typeof message === "object" &&
        message !== null &&
        ((message as Record<string, unknown>).role === "assistant" ||
          (message as Record<string, unknown>).role === "human") &&
        typeof (message as Record<string, unknown>).content === "string" &&
        typeof (message as Record<string, unknown>).createdAt === "string",
    );
  }

  private requestPlanApproval(): PendingApproval {
    const payload = this.planApprovalPayload();
    return this.gateRequest("G1", payload, payload);
  }

  /** 任务上下文 → Skill 渲染变量目录（skill-variable-catalog P0-5）。 */
  private skillContext(): RenderContext {
    const key = this.state.ticketKey;
    const ticket = this.output.ticket as JiraTicket | undefined;
    const plan = this.output.plan as Record<string, unknown> | undefined;
    const evidence = this.output.evidence as { summary?: string } | undefined;
    const commit = this.output.commit as Record<string, unknown> | undefined;
    const summary = typeof plan?.summary === "string" ? plan.summary : "修复完成";
    return {
      ticket: ticket ?? { key },
      plan: {
        summary,
        rootCause: typeof plan?.rootCause === "string" ? plan.rootCause : "",
        files: plan?.files ?? [],
      },
      evidence: {
        summary: evidence?.summary ?? "",
        refs: (this.output.evidence as { refs?: unknown } | undefined)?.refs ?? [],
      },
      verify: {
        verifier: "workflow",
        testResult: "",
        passed: Boolean((this.output.validation as { passed?: unknown } | undefined)?.passed),
      },
      commit: commit ?? {},
      runtime: { now: new Date().toISOString(), user: "system", clientVersion: "0.1.0" },
      // 提交规则字段（commit skill rules 引用 subject）
      subject: "fix(" + key + "): " + summary,
    };
  }

  private completeAutomation(state: "completed" | "failed"): void {
    if (!this.automationAuthorization) return;
    this.output.automation = { ...(this.output.automation as TaskAutomationView), mode: "automatic", state };
    delete this.automationAuthorization;
    delete this.output._automationAuthorization;
  }

  private async runAutomaticPreCommitValidation(workspace: PreparedRepairWorkspace): Promise<void> {
    const authorization = this.automationAuthorization;
    if (!authorization) return;
    const runner = this.deps.validationRunner;
    if (!runner) throw new TypedError("E_AUTH", "未配置自动验证执行器");
    this.recordAiProgress("repairProgress", "validatePatch");
    const result = await runner.run({
      taskId: this.state.id,
      cwd: workspace.workspace,
      commands: authorization.validationCommands,
      logRoot: this.deps.validationLogRoot ?? this.downloadRoot(),
    });
    this.output.validation = result;
    this.output.verify = {
      verifier: "configured-command",
      passed: result.passed,
      commands: result.commands,
      testResult: result.commands.map((command) => command.command + " exit=" + command.exitCode).join("; "),
    };
    this.deps.audit.append({
      actor: "system",
      action: "repair.validation.pre_commit_completed",
      taskId: this.state.id,
      payload: { passed: result.passed, commands: result.commands.map((command) => ({ command: command.command, args: command.args, exitCode: command.exitCode, durationMs: command.durationMs, logFile: command.logFile, passed: command.passed })) },
    });
    if (!result.passed) throw new TypedError("E_VALIDATION", "自动提交前验证命令失败");
    this.recordAiProgress("repairProgress", "checksPassed");
  }

  private async acquireTaskLogs(
    jira: JiraRestClient | undefined,
    admission: LogDownloadAdmission,
  ): Promise<{ nextPhase?: TaskPhase; waitingHuman?: boolean }> {
    if (this.output._logArtifact || (this.output.logAgent as { status?: unknown } | undefined)?.status === "downloading") {
      const reason = "日志下载 Agent 的上一轮执行已中断，请确认保留的日志或显式重新授权后重试";
      this.output.logAgent = { ...(this.output.logAgent as Record<string, unknown>), agentId: LOG_ACQUISITION_AGENT_ID, ...(this.deps.jiraDownloadSkill ? { skill: "jira-log-downloader" } : {}), status: "manual_required", reason };
      if (this.automationAuthorization) this.handoffAutomation(reason);
      this.gateRequest("LOG_DOWNLOAD", { title: "确认日志 Agent 恢复", reason, agentDownloaded: Boolean(this.output._logArtifact), agentRetry: true });
      return { waitingHuman: true };
    }
    const service = this.deps.agentExecution;
    const skill = this.deps.jiraDownloadSkill;
    const skillMetadata = skill ? { skill: "jira-log-downloader" } : {};
    const generation = this.runGeneration;
    const signal = this.activeRunAbortController?.signal;
    const marker = (this.output.approvedGates as Record<string, { approvalId?: string; payloadHash?: string; authorizationId?: string }> | undefined)?.LOG_DOWNLOAD_DECISION;
    const authorize = (requestSignal?: AbortSignal): void => {
      if (signal?.aborted || requestSignal?.aborted || this.controlRequest === "abort") throw new DOMException("Log acquisition cancelled", "AbortError");
      if (this.controlRequest === "pause" || this.state.status !== "RUNNING" || generation !== this.runGeneration || this.state.nodeIndex !== 1) {
        throw new TypedError("E_GATE_REQUIRED", "日志下载已暂停或任务上下文已变化");
      }
      const approval = marker?.approvalId ? this.deps.gate.get(marker.approvalId) : undefined;
      if (!approval || approval.status !== "approved" || approval.taskId !== this.state.id ||
        approval.kind !== "LOG_DOWNLOAD_DECISION" || approval.payloadHash !== marker?.payloadHash ||
        this.output.logDownloadDecision !== "download") {
        throw new TypedError("E_GATE_REQUIRED", "日志下载授权已失效，请重新确认");
      }
      if (marker?.authorizationId && this.automationAuthorization?.id !== marker.authorizationId) {
        throw new TypedError("E_PERMISSION", "自动日志下载授权已撤销");
      }
      const issue = this.automationScopeIssue();
      if (issue) throw new TypedError("E_PERMISSION", issue);
    };
    let inventoryChanged = false;
    let folderChanged = false;
    let checkedDownloadFolder = false;
    let replacementRoot: string | undefined;
    let storageFailureReason: string | undefined;
    let incomplete = false;
    const currentAdmission = async (requestSignal?: AbortSignal): Promise<LogDownloadAdmission> => {
      authorize(requestSignal);
      const attachments = skill
        ? await skill.inventory(this.state.ticketKey, requestSignal ?? signal)
        : await jira!.listAttachments(this.state.ticketKey, { signal: requestSignal ?? signal });
      authorize(requestSignal);
      const current = this.createLogDownloadAdmission(attachments);
      if (!sameLogAttachmentInventory(current.inventory, admission.inventory)) {
        inventoryChanged = true;
        throw new TypedError("E_GATE_REQUIRED", "日志附件清单已变化，请重新确认");
      }
      const confirmed = logDownloadAdmissionFrom(this.output.logDownloadConfirmation);
      if (current.requiresSecondConfirmation && (!confirmed || !sameLogAttachmentInventory(confirmed.inventory, current.inventory))) {
        throw new TypedError("E_GATE_REQUIRED", "日志附件需要二次确认");
      }
      return current;
    };
    const ports: LogAcquisitionPorts = {
      list: async (requestSignal) => {
        authorize(requestSignal);
        return { attachments: admission.inventory.map((item) => ({ id: item.attachmentId, filename: item.filename, sizeBytes: item.sizeBytes })) };
      },
      download: async (ids, requestSignal) => {
        const current = await currentAdmission(requestSignal);
        if (!ids.length || ids.length > 100 || new Set(ids).size !== ids.length || ids.some((id) => !current.inventory.some((item) => item.attachmentId === id))) {
          throw new TypedError("E_PERMISSION", "日志下载 Agent 请求了未授权附件");
        }
        if (!checkedDownloadFolder) {
          const downloadRoot = this.downloadRoot();
          const ticketKey = this.state.ticketKey;
          try {
            const existing = inspectTaskLogFolder(downloadRoot, ticketKey);
            if (existing?.digest !== this.output._logFolderDigest) {
              throw new TypedError("E_GATE_REQUIRED", "当前 Jira 日志目录已有变化，请重新确认");
            }
            if (existing) {
              authorize(requestSignal);
              clearTaskLogFolder(downloadRoot, ticketKey, existing.digest);
              replacementRoot = path.dirname(existing.directory);
              delete this.output._logFolderDigest;
              delete this.output._savedLogArtifact;
              this.deps.audit.append({ actor: "system", action: "log_download.folder_cleared", taskId: this.state.id,
                payload: { approvalId: marker?.approvalId, entryCount: existing.entryCount } });
            }
            checkedDownloadFolder = true;
          } catch (error) {
            folderChanged = error instanceof TypedError && error.code === "E_GATE_REQUIRED";
            storageFailureReason = error instanceof TypedError && !folderChanged
              ? error.message
              : "无法清空当前 Jira 的日志目录，未启动下载。请检查目录后重试。";
            throw error;
          }
        }
        this.output.logAgent = { agentId: LOG_ACQUISITION_AGENT_ID, ...skillMetadata, status: "downloading", attachmentCount: ids.length };
        this.persist();
        let files: string[];
        let skillDirectory: string | undefined;
        if (skill) {
          authorize(requestSignal);
          const root = this.deps.attachmentArtifactRoot ?? os.tmpdir();
          fs.mkdirSync(root, { recursive: true, mode: 0o700 });
          if (fs.lstatSync(root).isSymbolicLink()) throw new TypedError("E_VALIDATION", "Skill artifact root must not be a symlink");
          skillDirectory = fs.mkdtempSync(path.join(fs.realpathSync(root), PRIVATE_LOG_STAGING_PREFIX));
          fs.chmodSync(skillDirectory, 0o700);
          // Own staging before the subprocess can write. A failed receipt never authorizes its contents.
          this.output._logArtifact = describeLogArtifacts(skillDirectory);
          this.persist();
          authorize(requestSignal);
          const downloaded = await skill.download({
            outputDir: skillDirectory,
            ticketKey: this.state.ticketKey,
            attachments: current.inventory.filter((item) => ids.includes(item.attachmentId))
              .map(({ attachmentId, filename, sizeBytes }) => ({ attachmentId, filename, sizeBytes })),
            signal: requestSignal ?? signal,
            onProgress: (event) => {
              authorize(requestSignal);
              // Copy only public progress fields; never persist adapter paths or credentials.
              const numeric: Record<string, number> = {};
              for (const key of ["filesCompleted", "totalFiles", "bytesDownloaded", "totalBytes"] as const) {
                if (Number.isFinite(event[key]) && event[key] >= 0) numeric[key] = event[key];
              }
              this.output.logAgent = {
                ...(this.output.logAgent as Record<string, unknown>),
                stage: event.stage, ...numeric,
              };
              this.persist();
            },
          });
          if (downloaded.directory !== skillDirectory) throw new TypedError("E_VALIDATION", "Skill returned a different staging directory");
          files = downloaded.files;
          incomplete = downloaded.unavailable.length > 0;
        } else {
          files = await downloadLogs(this.state.ticketKey, [...ids], {
            jira: jira!,
            destRoot: this.downloadRoot(),
            artifactRoot: this.deps.attachmentArtifactRoot,
            attachmentFileNames: Object.fromEntries(current.inventory.map((item) => [item.attachmentId, item.filename])),
            maxBytesPerSecond: this.deps.attachmentDownloadBytesPerSecond?.(),
            signal: requestSignal ?? signal,
            authorize: () => authorize(requestSignal),
          });
        }
        let directory = files.length > 0 ? path.dirname(files[0]!) : undefined;
        if (!directory || (skill && directory !== skillDirectory) || files.some((file) => path.dirname(file) !== directory)) throw new TypedError("E_VALIDATION", "日志 Agent 下载缺少一致的私有 artifact");
        let artifact = describeLogArtifacts(directory);
        if (skill) {
          const completed = new Set(files.map((file) => path.basename(file)));
          const verified = artifact.files.filter((file) => completed.has(file.relativePath));
          if (completed.size !== files.length || verified.length !== files.length) {
            throw new TypedError("E_VALIDATION", "Skill completed-file receipt does not match verified logs");
          }
          if (artifact.files.length !== verified.length) {
            // Never ingest .partial-* or other unreceipted logs. Keep original staging as evidence.
            authorize(requestSignal);
            if (!isPrivateLogArtifactDirectory(artifact.directory, this.deps.attachmentArtifactRoot)) {
              throw new TypedError("E_VALIDATION", "Skill staging is not a private artifact");
            }
            directory = fs.mkdtempSync(path.join(path.dirname(artifact.directory), PRIVATE_LOG_STAGING_PREFIX));
            fs.chmodSync(directory, 0o700);
            this.output._logArtifact = describeLogArtifacts(directory);
            try {
              for (const file of verified) {
                authorize(requestSignal);
                fs.copyFileSync(path.join(artifact.directory, file.relativePath), path.join(directory, file.relativePath), fs.constants.COPYFILE_EXCL);
              }
              artifact = describeLogArtifacts(directory);
              this.output._logArtifact = artifact;
              if (artifact.files.length !== verified.length || artifact.files.some((file) => !verified.some((source) =>
                source.relativePath === file.relativePath && source.size === file.size && source.sha256 === file.sha256))) {
                throw new TypedError("E_VALIDATION", "Skill completed files changed during isolation");
              }
              files = verified.map((file) => path.join(directory!, file.relativePath));
            } catch (error) {
              this.cleanupPrivateLogArtifacts("log_skill_isolation_failed");
              throw error;
            }
          }
        }
        this.output._logArtifact = artifact;
        try {
          authorize(requestSignal);
          if (artifact.files.length !== files.length) throw new TypedError("E_VALIDATION", "日志 Agent 下载 artifact 不完整");
          try {
            this.output._savedLogArtifact = await saveTaskLogFiles({
              ticketKey: this.state.ticketKey,
              artifact,
              downloadRoot: replacementRoot ?? this.downloadRoot(),
              signal: requestSignal ?? signal,
              authorize: () => authorize(requestSignal),
            });
          } catch (error) {
            if (!(error instanceof TypedError && ["E_ABORTED", "E_GATE_REQUIRED", "E_PERMISSION"].includes(error.code)) && !signal?.aborted && !requestSignal?.aborted) {
              storageFailureReason = "日志已下载，但无法保存到设置中的日志下载目录，请检查目录是否存在且可写后重试";
            }
            throw error;
          }
          authorize(requestSignal);
          this.output.logDownloadStorage = "configured";
          const logicalFiles = this.publicLogFiles(files, directory);
          const receipt = `log-download-${randomUUID()}`;
          this.output.logFiles = logicalFiles;
          this.output.logDownloadMode = "automatic";
          this.output.logDownloadReceipt = { receipt, attachmentIds: [...ids], files: logicalFiles };
          this.persist();
          this.deps.audit.append({ actor: "agent", action: "log.agent.downloaded", taskId: this.state.id, payload: { agentId: LOG_ACQUISITION_AGENT_ID, attachmentIds: [...ids], receipt, fileCount: logicalFiles.length } });
          return { receipt, files: logicalFiles };
        } catch (error) {
          this.cleanupPrivateLogArtifacts("log_agent_cancelled");
          throw error;
        }
      },
    };
    this.output.logAgent = { agentId: LOG_ACQUISITION_AGENT_ID, ...skillMetadata, status: "running" };
    this.persist();
    let result: LogAcquisitionResult | undefined;
    try {
      authorize(signal);
      if (skill) {
        const ids = admission.inventory.map((item) => item.attachmentId);
        const downloaded = await ports.download(ids, signal);
        result = {
          agentId: LOG_ACQUISITION_AGENT_ID, runId: `log-skill-${randomUUID()}`,
          status: incomplete ? "manual_required" : "downloaded",
          attachmentIds: ids, files: [...downloaded.files], receipt: downloaded.receipt,
        };
      } else {
        if (!service?.acquireLogs) throw new TypedError("E_AUTH", "日志下载 Agent 未配置");
        const input = this.agentInput();
        result = await service.acquireLogs({
          taskId: input.taskId, ticket: input.ticket, evidence: input.evidence,
          providerProfileSnapshot: input.providerProfileSnapshot,
          onRuntimeEvent: async (event) => {
            this.output.logAgent = { ...(this.output.logAgent as Record<string, unknown>), runtime: event };
            this.persist();
            this.deps.audit.append({ actor: "agent", action: event.type.startsWith("egress.") ? event.type : "log.agent.runtime", taskId: this.state.id, payload: event });
          },
          onToolLoopEvent: async (event) => {
            this.output.logAgent = { ...(this.output.logAgent as Record<string, unknown>), lastEvent: event };
            this.persist();
            this.deps.audit.append({ actor: "agent", action: "log.agent.tool", taskId: this.state.id, payload: event });
          },
        }, ports, { signal });
      }
      authorize(signal);
      if (signal?.aborted) throw new DOMException("Log acquisition cancelled", "AbortError");
      const receipt = this.output.logDownloadReceipt as { receipt?: unknown } | undefined;
      if (result.status === "downloaded" && result.receipt && result.receipt === receipt?.receipt) {
        this.privateLogArtifactOrThrow();
        this.output.logAgent = { ...(this.output.logAgent as Record<string, unknown>), agentId: result.agentId, runId: result.runId, ...skillMetadata, status: "completed", attachmentCount: result.attachmentIds.length };
        this.persist();
        return { nextPhase: "LOGS_DOWNLOADED" };
      }
    } catch (error) {
      if (signal?.aborted || this.controlRequest === "abort") {
        this.output.logAgent = { ...(this.output.logAgent as Record<string, unknown>), agentId: LOG_ACQUISITION_AGENT_ID, ...skillMetadata, status: "cancelled", reason: "任务已中止，不会继续下载日志" };
        this.persist();
        throw error;
      }
      this.deps.audit.append({ actor: "system", action: "log.agent.failed", taskId: this.state.id, payload: { agentId: LOG_ACQUISITION_AGENT_ID, code: error instanceof TypedError ? error.code : "E_INTERNAL" } });
    }
    const failureMessages: Record<string, string> = {
      E_LOG_ACQUISITION_PROVIDER_FAILED: this.output._logArtifact
        ? "附件已下载并保存，但日志下载 Agent 的模型调用失败，流程尚未确认完成。可使用已下载日志继续（E_LOG_ACQUISITION_PROVIDER_FAILED）"
        : "日志下载 Agent 的模型调用失败，尚未开始附件下载。请检查 Provider/CLI 输出协议后重试（E_LOG_ACQUISITION_PROVIDER_FAILED）",
      E_LOG_ACQUISITION_PROTOCOL_INVALID: "日志下载 Agent 返回了无效的工具调用响应，流程尚未确认完成。请检查模型配置后重试（E_LOG_ACQUISITION_PROTOCOL_INVALID）",
      E_LOG_ACQUISITION_INCOMPLETE: "日志下载 Agent 尚未生成有效下载回执，请重试或手动提供日志（E_LOG_ACQUISITION_INCOMPLETE）",
    };
    const skillFailureReason = skill
      ? incomplete
        ? "日志下载 Skill 仅保存了部分文件；未完成下载，请确认现有文件或显式重试。"
        : "日志下载 Skill 未能完成；请显式重试或手动提供日志。"
      : undefined;
    const reason = storageFailureReason ?? skillFailureReason ?? (result?.reason ? failureMessages[result.reason] ?? result.reason : undefined) ?? "日志下载 Agent 未完成，请重新确认授权或手动提供日志";
    this.output.logAgent = { ...(this.output.logAgent as Record<string, unknown>), agentId: LOG_ACQUISITION_AGENT_ID, ...(this.deps.jiraDownloadSkill ? { skill: "jira-log-downloader" } : {}), status: "manual_required", reason };
    if (this.automationAuthorization) this.handoffAutomation("日志下载 Agent 需要人工处理");
    if (folderChanged || inventoryChanged || !marker?.approvalId || this.deps.gate.get(marker.approvalId)?.status !== "approved") {
      const scan = await this.scanLogDownloadSources(folderChanged || this.output._logFolderDigest !== undefined);
      this.requestLogDownloadDecision({ ...scan, reason: folderChanged
        ? "当前 Jira 日志目录已变化，请重新确认。" : "日志附件清单或下载授权已变化，请重新确认" });
    } else {
      this.gateRequest("LOG_DOWNLOAD", { title: "日志下载 Agent 需要人工处理", reason, logLocation: `任务日志目录：${this.state.ticketKey}`, agentDownloaded: Boolean(this.output._logArtifact), agentRetry: true });
    }
    this.persist();
    return { waitingHuman: true };
  }

  private get isReadOnlyAnalysis(): boolean {
    return (this.output.analysisWorkflow as JiraTaskAnalysisView | undefined)?.version === 1;
  }

  private recordAiProgress(key: "logAnalysisProgress" | "repairProgress", stage: string): void {
    const current = this.output[key] as TaskAiProgress | undefined;
    const next = advanceTaskAiProgress(current, stage);
    if (next === current) return;
    this.output[key] = next;
    this.persist();
    this.emit("task.node", { taskId: this.state.id,
      nodeId: key === "logAnalysisProgress" ? "N3 日志分析" : "Jira Agent 修复", state: "progress" });
  }

  private recordReadOnlyAnalysis(view: Omit<JiraTaskAnalysisView, "version">): void {
    this.output.analysisWorkflow = { version: 1, ...view } satisfies JiraTaskAnalysisView;
    const stage = view.status === "blocked" ? "failed" : view.status === "interrupted" ? "interrupted" : view.stage;
    if (stage) this.output.logAnalysisProgress = advanceTaskAiProgress(this.output.logAnalysisProgress as TaskAiProgress | undefined, stage);
    this.persist();
    this.deps.audit.append({ actor: "system", action: "jira.analysis.progress", taskId: this.state.id,
      payload: { status: view.status, stage: view.stage } });
    if (view.status === "running") this.emit("task.node", { taskId: this.state.id, nodeId: "N3 日志分析", state: "progress" });
  }

  private async runReadOnlyAnalysis(): Promise<{ nextPhase: "DONE" }> {
    const finish = { nextPhase: "DONE" } as const;
    const files = (this.output.logFiles as string[] | undefined) ?? [];
    if (!files.length || this.output.logAnalysisMode !== "analyze") {
      this.recordReadOnlyAnalysis({ status: "blocked", reason: files.length
        ? "用户未授权分析日志；任务已停止，未进入修复。"
        : "没有可分析的已核验日志；任务已停止，未进入修复。" });
      return finish;
    }
    const signal = this.activeRunAbortController!.signal;
    try {
      const { summary, report, categories, evidence, mode } = await this.delegateLogAnalysis(files, signal,
        stage => this.recordReadOnlyAnalysis({ status: "running", stage }));
      signal.throwIfAborted();
      this.recordReadOnlyAnalysis({ status: "completed", stage: "report", result: { summary, report, categories, evidence, mode } });
    } catch (error) {
      if (signal.aborted) {
        this.recordReadOnlyAnalysis({ status: "interrupted", reason: "分析已取消；不会自动重跑。" });
        throw error;
      }
      this.recordReadOnlyAnalysis({ status: "blocked", reason: error instanceof TypedError ? error.message : "只读分析未完成；请检查日志和宿主运行日志。" });
    } finally {
      this.cleanupPrivateLogArtifacts("readonly_analysis_finished");
    }
    return finish;
  }

  private async delegateLogAnalysis(files: string[], signal: AbortSignal, onProgress: (stage: string) => void) {
    if (!this.isReadOnlyAnalysis) this.recordAiProgress("logAnalysisProgress", "stage");
    const strategy = this.deps.readOnlyJiraAnalysis;
    const ticket = this.output.ticket as JiraTicket | undefined;
    if (!strategy || !ticket || ticket.key !== this.state.ticketKey) {
      throw new TypedError("E_AUTH", "未配置日志分析 Agent；Workflow 不会自行读取日志。");
    }
    const artifact = this.output.logDownloadMode === "automatic" ? this.privateLogArtifactOrThrow() : undefined;
    const folder = artifact ? undefined : inspectTaskLogFolder(this.downloadRoot(), this.state.ticketKey);
    if (!artifact && (!folder || files.some(file => !folder.logFiles.includes(file)) ||
        typeof this.output._logFolderDigest !== "string" || folder.digest !== this.output._logFolderDigest)) {
      throw new TypedError("E_VALIDATION", "分析日志目录或文件与审批时的快照不一致。");
    }
    if (artifact && files.some(file => !artifact.files.some(entry => entry.relativePath === file))) {
      throw new TypedError("E_VALIDATION", "所选日志不属于已核验的下载产物。");
    }
    const directory = artifact?.directory ?? folder!.directory;
    const ceiling = this.deps.logAnalysisBudgetLimits?.().logBytes.hardLimit;
    if (ceiling !== undefined && files.reduce((sum, file) => sum + fs.statSync(path.join(directory, file)).size, 0) > ceiling) {
      throw new TypedError("E_PAYLOAD_TOO_LARGE", `日志累计超过硬上限（${ceiling} bytes）`);
    }
    const result = await strategy({ taskId: this.state.id, attempt: this.runGeneration,
      ticket: { key: ticket.key, title: ticket.title, description: ticket.descriptionMd },
      directory, files, artifact, signal, onProgress: stage => {
        if (!this.isReadOnlyAnalysis) this.recordAiProgress("logAnalysisProgress", stage);
        onProgress(stage);
      },
      providerProfileSnapshot: this.output.providerProfileSnapshot as ProviderProfileSnapshot | undefined,
    });
    const routing = result.routingEvidence;
    // Persist the report and file references, not raw log fields returned by an adapter.
    return {
      summary: result.summary,
      report: result.report,
      categories: result.categories,
      mode: result.mode,
      evidence: result.evidence.map(({ id, fileName, sha256, lineCount, line }) => ({
        id, fileName, sha256, lineCount, line,
      })),
      routingEvidence: routing && {
        summary: routing.summary,
        refs: routing.refs,
        exceptionType: routing.exceptionType,
        keywords: routing.keywords,
        errorCodes: routing.errorCodes,
        stackFrames: routing.stackFrames,
        source: routing.source,
      },
    };
  }

  private buildNodes(): PipelineNode[] {
    const jira = (): JiraRestClient => {
      if (!this.deps.jira) throw new TypedError("E_AUTH", "未配置 Jira 实例或凭证");
      return this.deps.jira;
    };
    const key = this.state.ticketKey;
    const nodes: PipelineNode[] = [
      // N1 拉取工单（QUERYING → FETCHED）：REST 优先，未配置时退到 Jira MCP。
      {
        name: "N1 拉取工单",
        run: async (ctx) => {
          const source = this.deps.jira ?? this.deps.ticketSource;
          if (!source) throw new TypedError("E_AUTH", "未配置 Jira 实例或 Jira MCP");
          const t = await source.getIssue(key);
          if (ctx.isCurrentRun && !ctx.isCurrentRun()) return;
          this.deps.upsertTicket(t);
          this.output.ticket = t;
          return { nextPhase: "FETCHED" };
        },
      },
      // N2 下载日志附件（FETCHED → LOGS_DOWNLOADED）：必须先由人工确认是否需要日志。
      {
        name: "N2 下载日志",
        run: async () => {
          const downloadDecision = this.output.logDownloadDecision as string | undefined;
          if (downloadDecision === "skip") return { nextPhase: "LOGS_DOWNLOADED" };
          let existing: ReturnType<typeof inspectTaskLogFolder>;
          try {
            existing = inspectTaskLogFolder(this.downloadRoot(), key);
          } catch (error) {
            const reason = error instanceof TypedError ? error.message : "无法读取当前 Jira 日志目录，未启动下载";
            this.output.logAgent = { agentId: LOG_ACQUISITION_AGENT_ID, status: "manual_required", reason };
            this.gateRequest("LOG_DOWNLOAD", { title: "日志下载处理", reason, agentRetry: true });
            return { waitingHuman: true };
          }
          if (existing && downloadDecision === "reuse" && existing.digest === this.output._logFolderDigest) {
            this.output.logFiles = existing.logFiles;
            this.output.logDownloadMode = "manual";
            delete this.output._savedLogArtifact;
            delete this.output.logAnalysisMode;
            delete this.output.logSkipReason;
            delete this.output.logAgent;
            if (existing.logFiles.length === 0) {
              this.output.logAnalysisMode = "skip";
              this.output.logSkipReason = "保留已有目录；未发现可分析的日志，继续源码定位";
            }
            return { nextPhase: "LOGS_DOWNLOADED" };
          }
          if (downloadDecision !== "download" || existing?.digest !== this.output._logFolderDigest) {
            this.requestLogDownloadDecision(await this.scanLogDownloadSources(existing !== null));
            return { waitingHuman: true };
          }
          // 附件下载只有 REST 能做（MCP 无附件接口）。用户已明确要求日志但无法自动下载时，
          // 仍可手动放入下载目录，或再次明确改为无需日志。
          if (!this.deps.jiraDownloadSkill && !this.deps.jira) {
            this.gateRequest("LOG_DOWNLOAD", {
              title: "日志下载处理",
              reason: "未配置 Jira 实例，未能自动下载日志附件。",
              logLocation: `任务日志目录：${key}`,
              downloadSources: this.output.logDownloadSources ?? [],
            });
            return { waitingHuman: true };
          }
          const atts = this.deps.jiraDownloadSkill
            ? await this.deps.jiraDownloadSkill.inventory(key, this.activeRunAbortController?.signal)
            : await jira().listAttachments(key);
          const attachmentAdmission = this.createLogDownloadAdmission(atts);
          const logIds = attachmentAdmission.inventory.map((attachment) => attachment.attachmentId);
          const sources = findLogDownloadSources(
            (this.output.ticket as JiraTicket | undefined)?.descriptionMd,
            atts,
          );
          this.output.logDownloadSources = sources;
          if (logIds.length === 0) {
            const hasArchives = sources.some((source) => source.kind === "attachment-archive");
            this.gateRequest("LOG_DOWNLOAD", {
              title: "日志下载处理",
              reason: hasArchives
                ? "未发现可自动分析的 .log、.txt 或 .gz 附件；检测到压缩包，请下载并解压后再继续。"
                : "工单中未发现 .log、.txt 或 .gz 日志附件。",
              logLocation: `任务日志目录：${key}`,
              downloadSources: sources,
            });
            return { waitingHuman: true };
          }
          const approvedAdmission = logDownloadAdmissionFrom(this.output.logDownloadAdmission);
          if (
            !approvedAdmission ||
            !sameLogAttachmentInventory(approvedAdmission.inventory, attachmentAdmission.inventory)
          ) {
            this.requestLogDownloadDecision({
              sources, attachmentAdmission,
              reason: "日志附件清单或大小已变化，请重新确认是否下载；主进程会只下载下方列出的精确附件。",
            });
            return { waitingHuman: true };
          }
          const confirmedAdmission = logDownloadAdmissionFrom(this.output.logDownloadConfirmation);
          if (
            attachmentAdmission.requiresSecondConfirmation &&
            (!confirmedAdmission ||
              !sameLogAttachmentInventory(
                confirmedAdmission.inventory,
                attachmentAdmission.inventory,
              ))
          ) {
            this.gateRequest(
              "LOG_DOWNLOAD_CONFIRMATION",
              {
                title: "大附件下载二次确认",
                reason:
                  "至少一个日志附件超过二次确认阈值。请核对精确附件清单和大小后确认自动下载。",
                logLocation: `任务日志目录：${key}`,
                attachmentAdmission,
              },
              { ticketKey: key, attachmentAdmission },
            );
            return { waitingHuman: true };
          }
          return this.acquireTaskLogs(this.deps.jira, attachmentAdmission);
        },
      },
      // N3 日志分析（LOGS_DOWNLOADED → ANALYZING）：有日志也必须由人工确认才分析。
      {
        name: "N3 日志分析",
        run: async () => {
          const files = (this.output.logFiles as string[]) ?? [];
          const analysisMode = this.output.logAnalysisMode as string | undefined;
          if (files.length > 0 && analysisMode !== "analyze" && analysisMode !== "skip") {
            this.gateRequest("LOG_ANALYSIS", {
              title: this.isReadOnlyAnalysis ? "是否开始只读分析" : "是否分析日志",
              reason: this.isReadOnlyAnalysis
                ? "分析已选日志并生成报告，不修改源码或 Jira；选择不分析则结束本任务。"
                : "日志已准备完成。请确认是否使用日志分析；如测试步骤已足以推测原因，可跳过日志分析并直接进行源码定位。",
              logLocation: `任务日志目录：${key}`,
              fileCount: files.length,
            });
            return { waitingHuman: true };
          }
          if (this.isReadOnlyAnalysis) return this.runReadOnlyAnalysis();
          if (files.length > 0 && analysisMode === "analyze") {
            const signal = this.activeRunAbortController!.signal;
            try {
              const { routingEvidence, ...result } = await this.delegateLogAnalysis(files, signal, () => {});
              signal.throwIfAborted();
              this.output.evidence = routingEvidence ?? { summary: result.summary, refs: result.evidence.map(ref => ref.id) };
              this.output.logAnalysisResult = result;
              this.recordAiProgress("logAnalysisProgress", "report");
            } catch (error) {
              this.recordAiProgress("logAnalysisProgress", signal.aborted ? "interrupted" : "failed");
              throw error;
            } finally { this.cleanupPrivateLogArtifacts("analysis_finished"); }
          } else {
            const ticket = this.output.ticket as JiraTicket | undefined;
            const testSteps = ticket?.descriptionMd?.trim();
            const skip = this.output.logSkipReason as string | undefined;
            this.output.evidence = {
              summary:
                skip ??
                (testSteps
                  ? `人工确认不分析日志；根据工单测试步骤/描述推测原因：${testSteps}`
                  : "人工确认不分析日志；根据工单测试步骤和描述进入源码定位。"),
              refs: ["ticket:description"],
            };
          }
          return { nextPhase: "ANALYZING" };
        },
      },
      // N4 路由（ANALYZING → ROUTING）：生产链路必须经过真实 Agent Router。
      {
        name: "N4 路由",
        run: async () => {
          if (!this.deps.agentExecution) {
            throw new TypedError("E_AUTH", "未配置 Agent Router，不能进入自动修复链");
          }
          const decision = await this.deps.agentExecution.route(this.agentInput());
          if (!decision || !decision.primary.length || !decision.evidenceRefs.length) {
            throw new TypedError("E_VALIDATION", "Agent Router 未返回有效目标或证据引用");
          }
          this.output.route = {
            agents: decision.primary,
            parallel: decision.parallel ?? [],
            basis: decision.reason,
            confidence: decision.confidence,
            source: decision.source,
            evidenceRefs: decision.evidenceRefs,
            generation: this.runGeneration,
          };
          delete this.output.routeOverride;
          // The automatic decision must be durable before either audit or human confirmation exists.
          this.persist();
          this.deps.audit.append({
            actor: "system",
            action: "route.decision",
            taskId: this.state.id,
            payload: decision,
          });
          this.gateRequest("ROUTE_CONFIRM", {
            title: "确认 Agent 路由",
            reason: "自动路由已完成。可确认当前 Agent，或在此检查点人工改派后继续源码定位。",
            route: this.output.route,
          });
          // Persist the pending gate in the task row before yielding the N4 checkpoint.
          this.persist();
          return { nextPhase: "ROUTING", waitingHuman: true };
        },
      },
      // N5 源码定位（ROUTING → LOCATING）：先明确当前任务应使用哪一个本地源码目录。
      {
        name: "N5 源码定位",
        run: async () => {
          const candidates = (this.deps.sourceRepositories?.() ?? []).filter((repo) => {
            try {
              return Boolean(repo.id && repo.path && fs.statSync(repo.path).isDirectory());
            } catch {
              return false;
            }
          });
          if (candidates.length === 0) {
            this.gateRequest("SOURCE_CONFIG", {
              title: "配置源码",
              reason: "未配置可用的本地源码路径，无法进行源码定位。",
            });
            return { waitingHuman: true };
          }
          const selectedId = this.output.sourceRepositoryId;
          const selected =
            typeof selectedId === "string"
              ? candidates.find((repo) => repo.id === selectedId)
              : undefined;
          if (candidates.length > 1 && !selected) {
            this.gateRequest("SOURCE_SELECT", {
              title: "选择源码",
              reason: "已配置多个源码路径，请选择与当前工单对应的源码。",
              repositories: candidates,
            });
            return { waitingHuman: true };
          }
          const sourceRepository = selected ?? candidates[0];
          this.output.sourceRepositoryId = sourceRepository.id;
          this.output.sourceRepository = sourceRepository;
          if (!this.deps.agentExecution) {
            throw new TypedError("E_AUTH", "未配置 Agent 分析服务，不能进行源码定位");
          }
          const route = this.output.route as { agents?: string[]; parallel?: string[] } | undefined;
          const agentIds = [...(route?.agents ?? []), ...(route?.parallel ?? [])];
          if (!agentIds.length) throw new TypedError("E_VALIDATION", "路由未返回 Agent");
          this.recordAiProgress("repairProgress", "locateSource");
          const results = await this.analyzeAgents(
            this.agentInput(sourceRepository),
            [...new Set(agentIds)],
          );
          if (results.length === 0)
            throw new TypedError("E_NOT_FOUND", "未找到可执行的已启用 Agent");
          const winner = this.acceptAgentResults(results, sourceRepository);
          const validResults = this.output.agentResults as AgentResult[];
          this.deps.audit.append({
            actor: "system",
            action: "agent.analyzed",
            taskId: this.state.id,
            payload: {
              agentIds: validResults.map((result) => result.agentId),
              confidence: winner.confidence,
              suspectCount: winner.suspects.length,
              evidenceRefs: winner.evidenceRefs,
            },
          });
          // 源码定位结果必须由人工确认后才能进入修复方案，避免 AI 定位误判直接触发后续动作。
          this.gateRequest("SOURCE_LOCATE_CONFIRM", {
            title: "确认源码定位结果",
            reason: "源码定位已完成，请检查候选文件、行号和分析依据；确认合理后再生成修复方案。",
            sourceRepository,
            suspects: this.output.suspects ?? [],
            agentResult: this.output.agentResult ?? null,
          });
          return { nextPhase: "LOCATING", waitingHuman: true };
        },
      },
      // N6 方案（LOCATING → PLAN_READY，G1 门禁）：只接受严格校验后的真实 AgentResult。
      {
        name: "N6 修复方案(G1)",
        run: async () => {
          const sourceRepository = this.output.sourceRepository as SourceRepository | undefined;
          const agentResult = this.output.agentResult as AgentResult | undefined;
          if (!sourceRepository || !agentResult)
            throw new TypedError("E_VALIDATION", "缺少源码仓库或 AgentResult");
          this.recordAiProgress("repairProgress", "reviewPatch");
          const validated = validateAgentResult(agentResult, {
            repositoryId: sourceRepository.id,
            ticket: { key: this.state.ticketKey },
            evidence: (this.output.evidence ?? {}) as EvidenceBundle,
          });
          const planDraft = validated.planDraft!;
          const hypotheses = validated.hypotheses.map((hypothesis) => hypothesis.statement);
          this.output.hypotheses = hypotheses;
          this.output.plan = {
            summary: planDraft.summary,
            rootCause: planDraft.rootCause,
            files: planDraft.files,
            risk: planDraft.risk,
            testPlan: planDraft.testPlan,
            strategy: planDraft.strategy,
            patch: planDraft.patch,
            agentId: validated.agentId,
            evidenceRefs: validated.evidenceRefs,
            revision: 1,
          };
          this.output.planConversation = [
            {
              role: "assistant",
              content: planDraft.summary,
              revision: 1,
              createdAt: new Date().toISOString(),
            } satisfies PlanConversationMessage,
          ];
          this.deps.audit.append({
            actor: "system",
            action: "agent.plan.validated",
            taskId: this.state.id,
            payload: {
              agentId: validated.agentId,
              files: planDraft.files,
              evidenceRefs: validated.evidenceRefs,
            },
          });
          this.recordAiProgress("repairProgress", "awaitPatchApproval");
          this.requestPlanApproval();
          return { nextPhase: "PLAN_READY", waitingHuman: true };
        },
      },
      // N7 方案通过后进入修复（PLAN_READY → REVIEWING）
      {
        name: "N7 进入修复",
        run: async () => ({ nextPhase: "REVIEWING" }),
      },
      // N8 修复执行（REVIEWING → FIXING）：在隔离工作区应用 Agent 真实 patch。
      {
        name: "N8 应用修复",
        run: async () => {
          const repair = this.deps.repairWorkspace;
          const repository = this.output.sourceRepository as SourceRepository | undefined;
          const plan = this.output.plan as { files?: unknown; patch?: unknown } | undefined;
          if (!repair || !repository)
            throw new TypedError("E_AUTH", "未配置隔离修复工作区或源码仓库");
          const files = Array.isArray(plan?.files)
            ? plan.files.filter((file): file is string => typeof file === "string")
            : [];
          if (!files.length || typeof plan?.patch !== "string" || !plan.patch.trim()) {
            throw new TypedError("E_VALIDATION", "修复方案缺少真实文件范围或 patch");
          }
          const patch = plan.patch;
          const { workspace, diff } = await this.effect(
            "repair-patch",
            { repository, files, patch },
            async (_operationKey, recordApproval) => {
              const authorize = this.approvedWriteGuard("G1");
              authorize();
              this.consumeApprovedGate("G1", this.planApprovalPayload(), recordApproval);
              this.recordAiProgress("repairProgress", "preparePatch");
              const workspace = await repair.prepare({
                taskId: this.state.id,
                repository,
                allowedFiles: files,
                ...(this.automationAuthorization ? {
                  branch: this.automationAuthorization.policy.branch,
                  expectedBaseHead: this.automationAuthorization.baseHead,
                } : {}),
                authorize,
              });
              this.output.repairWorkspace = workspace;
              this.persist();
              authorize();
              this.assertAutomaticWriteScope(workspace);
              this.recordAiProgress("repairProgress", "applyPatch");
              const diff = await repair.applyPatch({ workspace, patch, allowedFiles: files, authorize });
              return { workspace, diff };
            },
          );
          this.output.repairWorkspace = workspace;
          this.output.patch = diff;
          this.output.diffStat = diff.stat;
          this.output.fileChanges = diff.files;
          this.deps.audit.append({
            actor: "system",
            action: "repair.patch.applied",
            taskId: this.state.id,
            payload: {
              workspace: workspace.workspace,
              branch: workspace.branch,
              baseHead: workspace.baseHead,
              files: diff.files,
              sha256: diff.sha256,
              stat: diff.stat,
            },
          });
          return { nextPhase: "FIXING" };
        },
      },
      // N9 修复完成（FIXING → FIXED）：必须存在真实 diff 且范围未漂移。
      {
        name: "N9 修复完成",
        run: async () => {
          const repair = this.deps.repairWorkspace;
          const workspace = this.output.repairWorkspace as PreparedRepairWorkspace | undefined;
          const plan = this.output.plan as { files?: unknown } | undefined;
          if (!repair || !workspace) throw new TypedError("E_VALIDATION", "缺少隔离工作区检查点");
          const allowed = Array.isArray(plan?.files)
            ? plan.files.filter((file): file is string => typeof file === "string")
            : [];
          const diff = await repair.diff({ workspace });
          if (!diff.files.length || diff.patch.trim().length === 0)
            throw new TypedError("E_VALIDATION", "修复未产生真实 diff");
          const allowedSet = new Set(allowed);
          if (diff.files.some((file) => !allowedSet.has(file)))
            throw new TypedError("E_VALIDATION", "修复 diff 超出批准文件范围");
          this.output.patch = diff;
          this.output.diffStat = diff.stat;
          this.output.fileChanges = diff.files;
          this.recordAiProgress("repairProgress", "patchApplied");
          return { nextPhase: "FIXED" };
        },
      },
      // N10 确认提交（FIXED → COMMITTED，G2 门禁）。
      {
        name: "N10 确认提交(G2)",
        run: async () => {
          const diff = this.output.patch as RepairDiff | undefined;
          const workspace = this.output.repairWorkspace as PreparedRepairWorkspace | undefined;
          if (!diff?.patch || !diff.files.length || !workspace)
            throw new TypedError("E_VALIDATION", "没有可供 G2 审批的真实 diff");
          if (this.automationAuthorization) {
            await this.runAutomaticPreCommitValidation(workspace);
            const current = await this.deps.repairWorkspace!.diff({ workspace });
            if (current.sha256 !== diff.sha256) {
              throw new TypedError("E_VALIDATION", "验证命令改变了修复 diff，不能自动提交");
            }
          }
          const bindingPayload = {
            gate: "G2",
            taskId: this.state.id,
            repositoryId: workspace.repositoryId,
            workspace: workspace.workspace,
            baseHead: workspace.baseHead,
            branch: workspace.branch,
            files: diff.files,
            patchSha256: diff.sha256,
          };
          this.gateRequest(
            "G2",
            {
              ...bindingPayload,
              title: "确认提交",
              diffStat: diff.stat,
              diffPreview: diff.patch,
              plan: this.output.plan,
            },
            bindingPayload,
          );
          return { nextPhase: "COMMITTED", waitingHuman: true };
        },
      },
      // N11 提交：G2 批准后执行真实 Git commit。
      {
        name: "N11 提交",
        run: async () => {
          const repair = this.deps.repairWorkspace;
          const workspace = this.output.repairWorkspace as PreparedRepairWorkspace | undefined;
          const plan = this.output.plan as { files?: unknown } | undefined;
          if (!repair || !workspace) throw new TypedError("E_VALIDATION", "缺少隔离工作区");
          const files = Array.isArray(plan?.files)
            ? plan.files.filter((file): file is string => typeof file === "string")
            : [];
          const ctx = this.skillContext();
          const skill = this.deps.skillStore?.resolve("n12.commit");
          let message: string;
          if (skill) {
            const rendered = renderAndValidate(skill, ctx, { enforceScope: true });
            this.output.commitSkill = {
              id: skill.id,
              ok: rendered.ok,
              attempts: rendered.attempts,
              errors: rendered.errors,
            };
            if (!rendered.ok)
              throw new TypedError(
                "E_VALIDATION",
                "commit skill 校验失败: " +
                  rendered.errors.map((e) => e.field + ":" + e.message).join("; "),
              );
            message = rendered.output;
          } else {
            const summary =
              typeof (this.output.plan as { summary?: unknown } | undefined)?.summary === "string"
                ? (this.output.plan as { summary: string }).summary
                : "修复";
            message = `fix(${key}): ${summary}`;
          }
          const authorize = this.approvedWriteGuard("G2", workspace);
          authorize();
          const currentDiff = this.output.patch as RepairDiff;
          const commit = await this.effect(
            "commit",
            { workspace, message, files, patchSha256: currentDiff.sha256 },
            async (operationKey, recordApproval) => {
              this.consumeApprovedGate("G2", {
                gate: "G2",
                taskId: this.state.id,
                repositoryId: workspace.repositoryId,
                workspace: workspace.workspace,
                baseHead: workspace.baseHead,
                branch: workspace.branch,
                files: currentDiff.files,
                patchSha256: currentDiff.sha256,
              }, recordApproval);
              return repair.commit({
                workspace, message, allowedFiles: files, operationKey, authorize,
                expectedPatchSha256: currentDiff.sha256,
              });
            },
            (operationKey) =>
              repair.reconcileCommit?.({ workspace, operationKey }) ?? Promise.resolve(null),
          );
          this.output.commit = commit;
          this.deps.audit.append({
            actor: "system",
            action: "repair.commit.created",
            taskId: this.state.id,
            payload: commit,
          });
          return { nextPhase: "PUSHED" };
        },
        retries: 0,
      },
      // N12 确认推送（PUSHED → RESOLVED_LOCAL，G3 门禁）。
      {
        name: "N12 确认推送(G3)",
        run: async () => {
          const commit = this.output.commit as RepairCommit | undefined;
          const workspace = this.output.repairWorkspace as PreparedRepairWorkspace | undefined;
          if (!commit || !/^[0-9a-f]{40}$/.test(commit.hash) || commit.hash.startsWith("dev-"))
            throw new TypedError("E_VALIDATION", "缺少真实 commit，不能请求 G3");
          if (!workspace) throw new TypedError("E_VALIDATION", "缺少隔离工作区，不能请求 G3");
          if (!workspace.remoteUrl)
            throw new TypedError("E_VALIDATION", "隔离工作区缺少持久化 remote URL，不能请求 G3");
          const bindingPayload = {
            gate: "G3",
            taskId: this.state.id,
            commitHash: commit.hash,
            remote: workspace.remote,
            remoteUrl: workspace.remoteUrl,
            branch: workspace.branch,
          };
          this.gateRequest("G3", { ...bindingPayload, title: "确认推送", commit }, bindingPayload);
          return { nextPhase: "RESOLVED_LOCAL", waitingHuman: true };
        },
      },
      // N13 G3 批准后真实 push（RESOLVED_LOCAL → VERIFYING）。
      {
        name: "N13 推送",
        run: async () => {
          const repair = this.deps.repairWorkspace;
          const workspace = this.output.repairWorkspace as PreparedRepairWorkspace | undefined;
          const commit = this.output.commit as RepairCommit | undefined;
          if (!repair || !workspace || !commit)
            throw new TypedError("E_VALIDATION", "缺少推送前置结果");
          if (!workspace.remoteUrl)
            throw new TypedError("E_VALIDATION", "隔离工作区缺少持久化 remote URL，不能推送");
          const authorize = this.approvedWriteGuard("G3", workspace);
          authorize();
          const request = {
            workspace,
            remote: workspace.remote,
            branch: workspace.branch,
            commitHash: commit.hash,
          };
          const pushed = await this.effect(
            "push",
            request,
            async (_operationKey, recordApproval) => {
              this.consumeApprovedGate("G3", {
                gate: "G3",
                taskId: this.state.id,
                commitHash: commit.hash,
                remote: workspace.remote,
                remoteUrl: workspace.remoteUrl,
                branch: workspace.branch,
              }, recordApproval);
              return repair.push({ ...request, authorize });
            },
            () => repair.reconcilePush?.(request) ?? Promise.resolve(null),
          );
          this.output.push = pushed;
          this.deps.audit.append({
            actor: "system",
            action: "repair.push.completed",
            taskId: this.state.id,
            payload: pushed,
          });
          return { nextPhase: "VERIFYING" };
        },
        retries: 0,
      },
      // N14 自动验证后再等待人工确认（VERIFYING → VERIFIED）。
      {
        name: "N14 验证",
        run: async () => {
          const runner = this.deps.validationRunner;
          const workspace = this.output.repairWorkspace as PreparedRepairWorkspace | undefined;
          const commands = this.automationAuthorization?.validationCommands ?? this.deps.validationCommands?.() ?? [];
          if (!runner || !workspace) throw new TypedError("E_AUTH", "未配置验证执行器或隔离工作区");
          this.recordAiProgress("repairProgress", "validatePatch");
          const result = await runner.run({
            taskId: this.state.id,
            cwd: workspace.workspace,
            commands,
            logRoot: this.deps.validationLogRoot ?? this.downloadRoot(),
          });
          this.output.validation = result;
          this.output.verify = {
            verifier: "configured-command",
            passed: result.passed,
            commands: result.commands,
            testResult: result.commands
              .map((command) => `${command.command} exit=${command.exitCode}`)
              .join("; "),
          };
          this.deps.audit.append({
            actor: "system",
            action: "repair.validation.completed",
            taskId: this.state.id,
            payload: {
              passed: result.passed,
              commands: result.commands.map((command) => ({
                command: command.command,
                args: command.args,
                cwd: command.cwd,
                exitCode: command.exitCode,
                durationMs: command.durationMs,
                logFile: command.logFile,
                passed: command.passed,
              })),
            },
          });
          if (!result.passed) throw new TypedError("E_VALIDATION", "自动验证命令失败，不能进入 G4");
          this.recordAiProgress("repairProgress", "awaitValidationReview");
          this.pending = {
            approvalId: "verify_" + this.state.id,
            gate: "VERIFY",
            payload: {
              gate: "VERIFY",
              title: "人工验证",
              automated: result,
              checklist: ["配置验证命令通过", "检查真实 diff 和运行结果"],
            },
          };
          return { nextPhase: "VERIFIED", waitingHuman: true };
        },
      },
      // N15 走单（VERIFIED → TRANSITIONING，G4 门禁；走单 skill 预填表单）
      {
        name: "N15 走单确认(G4)",
        run: async () => {
          const validation = this.output.validation as { passed?: unknown } | undefined;
          const commit = this.output.commit as RepairCommit | undefined;
          const pushed = this.output.push as { commitHash?: unknown } | undefined;
          if (
            validation?.passed !== true ||
            !commit ||
            !pushed ||
            pushed.commitHash !== commit.hash
          ) {
            throw new TypedError(
              "E_GATE_REQUIRED",
              "真实验证、commit 和 push 未全部成功，不能请求 G4",
            );
          }
          const transitions = await jira().getTransitions(key);
          const skill = this.deps.skillStore?.resolve("n16.transition");
          const prefill = skill
            ? {
                skillId: skill.id,
                targetStatus: skill.defaults?.targetStatus,
                resolution: skill.defaults?.resolution ?? "Fixed",
                fixVersionSource: skill.defaults?.fixVersionSource ?? "ticket",
                comment: renderCommentTemplate(skill, this.skillContext(), {
                  enforceScope: true,
                }).text,
              }
            : null;
          this.gateRequest("G4", {
            gate: "G4",
            title: "走单",
            key,
            transitions,
            prefill,
          });
          return { nextPhase: "TRANSITIONING", waitingHuman: true };
        },
      },
      // N16 同步走单（TRANSITIONING → DONE）
      {
        name: "N16 同步走单",
        run: async () => {
          if (!this.walkOrder) throw new TypedError("E_GATE_REQUIRED", "缺少走单参数");
          if (!this.deps.workflow) throw new TypedError("E_AUTH", "未配置 Jira 走单能力");
          const validation = this.output.validation as { passed?: unknown } | undefined;
          const commit = this.output.commit as RepairCommit | undefined;
          const pushed = this.output.push as { commitHash?: unknown } | undefined;
          if (validation?.passed !== true || !commit || pushed?.commitHash !== commit.hash) {
            throw new TypedError("E_GATE_REQUIRED", "走单前置条件未满足");
          }
          const order = this.walkOrder;
          const authorize = this.approvedWriteGuard("G4", this.output.repairWorkspace as PreparedRepairWorkspace | undefined);
          authorize();
          const signal = this.activeRunAbortController?.signal;
          const request = {
            key: order.key,
            transitionId: order.transitionId,
            resolution: order.resolution,
            comment: order.comment,
            fixVersions: order.fixVersions,
          };
          const result = await this.effect(
            "jira-transition",
            request,
            async (idempotencyKey, recordApproval) => {
              const transitioned = await this.deps.workflow!.transition({
                ...order,
                idempotencyKey,
                signal,
                beforeWrite: authorize,
                onApprovalConsumed: (approval, binding) => {
                  const marker = (this.output.approvedGates as Record<string, { authorizationId?: string }> | undefined)?.G4;
                  recordApproval(approval.approvalId, binding, marker?.authorizationId);
                },
              });
              if (signal?.aborted || this.controlRequest === "abort") {
                throw new DOMException("The operation was aborted", "AbortError");
              }
              return transitioned;
            },
            () => this.deps.workflow!.reconcileTransition({ ...order, signal }),
          );
          this.output.walkOrder = result;
          return { nextPhase: "DONE" };
        },
        retries: 0,
      },
    ];
    // The read-only definition never contains any source, Git or Jira write node.
    return this.isReadOnlyAnalysis ? nodes.slice(0, 3) : nodes;
  }

  start(): Promise<TaskState> {
    if (this.activeFlight) return this.activeFlight;
    if (this.isRecoveryChecking || this.isRecoveryBlocked) {
      return Promise.resolve(this.state);
    }
    if (this.queueState !== "RUNNING" || this.state.status !== "RUNNING" || this.isTerminal) {
      return Promise.resolve(this.state);
    }
    // Install the run-scoped controller before invoking nodes or synchronous event callbacks.
    const abortController = new AbortController();
    this.activeRunAbortController = abortController;
    const flight = Promise.resolve()
      .then(async () => {
        try {
          await this.pipeline.run();
          if (this.state.phase === "DONE") {
            this.completeAutomation("completed");
            // Persist the terminal task state before any best-effort secondary side effect can
            // influence future routing or case recall.
            this.persist();
            if (!this.isReadOnlyAnalysis) this.finalizeCompletedRouteState();
          }
          return this.state;
        } finally {
          if (!this.isTerminal) {
            if (this.controlRequest === "abort") this.fsm.abort(this.abortReason);
            else if (this.controlRequest === "pause" && this.state.status !== "PAUSED")
              this.fsm.pause();
          }
          if (this.state.status !== "RUNNING") this.queueState = "PAUSED_BY_USER";
          this.controlRequest = null;
          delete this.output.controlRequest;
          if (this.state.phase === "FAILED") this.completeAutomation("failed");
          if (this.state.status === "ABORTED" && this.automationAuthorization) {
            this.handoffAutomation("任务已中止，自动执行授权已撤销", "taken-over");
          }
          if (this.isReadOnlyAnalysis && this.state.status === "ABORTED" &&
            (this.output.analysisWorkflow as JiraTaskAnalysisView).status !== "interrupted") {
            this.recordReadOnlyAnalysis({ status: "interrupted", reason: "任务已中止。" });
          }
          if (this.isReadOnlyAnalysis && this.state.phase === "FAILED" &&
            (this.output.analysisWorkflow as JiraTaskAnalysisView).status === "pending") {
            this.recordReadOnlyAnalysis({ status: "blocked", reason: "日志准备未完成；请查看任务记录。" });
          }
          if (this.isTerminal) this.cleanupPrivateLogArtifacts("terminal_state");
          this.persist();
        }
      })
      .finally(() => {
        if (this.activeFlight === flight) {
          this.activeFlight = null;
          if (this.activeRunAbortController === abortController)
            this.activeRunAbortController = null;
        }
        this.deps.onTaskRunSettled?.(this.state.id);
      });
    this.activeFlight = flight;
    return flight;
  }

  /**
   * Completion-derived learning is intentionally best-effort and runs only after DONE has been
   * durably checkpointed. It must never turn a completed Jira transition into a failed task.
   */
  private finalizeCompletedRouteState(): void {
    try {
      this.distillCompletedCase();
    } catch (error) {
      log.warn({ taskId: this.state.id, error }, "完成后案例蒸馏失败，保留任务完成状态");
      try {
        this.deps.audit.append({
          actor: "system",
          action: "case.distillation_failed",
          taskId: this.state.id,
          payload: { reason: error instanceof Error ? error.message : String(error) },
        });
      } catch (auditError) {
        log.warn({ taskId: this.state.id, auditError }, "案例蒸馏失败审计未写入");
      }
      return;
    }
    const routeOverride = this.output.routeOverride as
      { agentIds?: unknown; generation?: unknown } | undefined;
    if (
      routeOverride?.generation !== this.runGeneration ||
      !Array.isArray(routeOverride.agentIds) ||
      typeof routeOverride.agentIds[0] !== "string"
    ) {
      return;
    }
    try {
      this.deps.agentExecution?.commitRoutePreference?.(
        this.agentInput(),
        routeOverride.agentIds[0],
      );
    } catch (error) {
      // The current task is already durably complete; retain that truth and expose a redacted
      // recovery signal instead of failing or learning a partial preference.
      log.warn({ taskId: this.state.id, error }, "完成后路由偏好提交失败");
      try {
        this.deps.audit.append({
          actor: "system",
          action: "route.preference_commit_failed",
          taskId: this.state.id,
          payload: { reason: error instanceof Error ? error.message : String(error) },
        });
      } catch (auditError) {
        log.warn({ taskId: this.state.id, auditError }, "路由偏好提交失败审计未写入");
      }
    }
  }

  private get isTerminal(): boolean {
    return (
      this.state.phase === "DONE" ||
      this.state.phase === "FAILED" ||
      this.state.status === "ABORTED"
    );
  }

  private requireControllable(): void {
    if (this.isTerminal) throw new TypedError("E_TASK_STATE", "已结束任务不能暂停、恢复或中止");
  }

  get isTerminalState(): boolean {
    return this.isTerminal;
  }

  get isRunning(): boolean {
    return this.activeFlight !== null;
  }

  async settleForShutdown(): Promise<void> {
    if (!this.isTerminalState && this.state.status !== "PAUSED" && this.controlRequest !== "abort") this.pause();
    await this.activeFlight;
    await this.automaticDecisionFlight;
  }

  get isRecoveryChecking(): boolean {
    return this.recoveryState() === "checking";
  }

  get isRecoveryBlocked(): boolean {
    return this.recoveryState() === "manual_required";
  }

  private recoveryState(): "checking" | "manual_required" | null {
    const recovery = this.output.recovery;
    if (!recovery || typeof recovery !== "object" || Array.isArray(recovery)) return null;
    const state = (recovery as { state?: unknown }).state;
    return state === "checking" || state === "manual_required" ? state : null;
  }

  private requireRecoveryActionable(action: string): void {
    if (this.isRecoveryChecking) {
      throw new TypedError("E_TASK_STATE", `恢复预检尚未完成，不能${action}`);
    }
    if (this.isRecoveryBlocked) {
      throw new TypedError("E_TASK_STATE", `恢复已转人工处理，不能${action}；请人工核对后新建任务`);
    }
  }

  async overrideRoute(agentIds: string[]): Promise<void> {
    this.requireRecoveryActionable("人工改派");
    if (this.isTerminal) throw new TypedError("E_TASK_STATE", "已结束任务不能人工改派");
    if (this.activeFlight) throw new TypedError("E_TASK_STATE", "节点仍在执行，不能人工改派");
    const pending = this.pending;
    if (!pending || pending.gate !== "ROUTE_CONFIRM") {
      throw new TypedError("E_TASK_STATE", "仅可在路由确认检查点人工改派");
    }
    if (!Array.isArray(agentIds) || agentIds.length === 0 || agentIds.length > 16) {
      throw new TypedError("E_VALIDATION", "请选择 1 到 16 个 Agent");
    }
    const selected = [...new Set(agentIds.map((id) => id.trim()))];
    if (selected.some((id) => !CASE_SAFE_AGENT_ID.test(id))) {
      throw new TypedError("E_VALIDATION", "Agent id 格式无效");
    }
    if (!this.deps.agentExecution?.overrideRoute) {
      throw new TypedError("E_AUTH", "Agent Router 不支持人工改派");
    }
    const currentRoute = this.output.route as { generation?: unknown } | undefined;
    if (currentRoute?.generation !== this.runGeneration) {
      throw new TypedError("E_TASK_STATE", "当前路由不属于本轮任务，不能人工改派");
    }
    const requestedAt = new Date().toISOString();
    const reason = "用户人工改派";
    // AgentService performs only validation and decision calculation here; TaskRunner owns effects.
    const decision = this.deps.agentExecution.overrideRoute(this.agentInput(), selected, reason);
    if (
      !decision.primary.length ||
      !decision.evidenceRefs.length ||
      decision.source !== "override"
    ) {
      throw new TypedError("E_VALIDATION", "Agent Router 未返回有效人工改派决定");
    }
    this.output.routeOverride = {
      agentIds: decision.primary,
      requestedAt,
      source: "human",
      reason: decision.reason,
      evidenceRefs: decision.evidenceRefs,
      generation: this.runGeneration,
    };
    this.output.route = {
      agents: decision.primary,
      parallel: decision.parallel ?? [],
      basis: decision.reason,
      confidence: decision.confidence,
      source: decision.source,
      evidenceRefs: decision.evidenceRefs,
      overriddenAt: requestedAt,
      overrideSource: "human",
      generation: this.runGeneration,
    };
    // The generation-bound override must be durable before its canonical human audit row.
    this.persist();
    const approved = this.approveGate(pending.approvalId, reason);
    this.reconcileApprovedRouteConfirmation(approved);
    this.persist();
    this.completeRouteConfirmationReconciliation();
    await this.continuePipeline();
  }

  recoveryCheckpoint(): RecoveryCheckpoint {
    return {
      taskId: this.state.id,
      ticketKey: this.state.ticketKey,
      phase: this.state.phase,
      nodeIndex: this.state.nodeIndex,
      output: this.output,
    };
  }

  beginRecoveryValidation(): number | null {
    if (this.isTerminal) return null;
    const generation = ++this.recoveryValidationGeneration;
    this.recoveryQueueState = this.queueState;
    this.state.status = "PAUSED";
    this.queueState = "PAUSED_BY_USER";
    this.output.recovery = { state: "checking", checkedAt: new Date().toISOString(), generation };
    this.persist();
    return generation;
  }

  completeRecoveryValidation(generation: number): void {
    if (generation !== this.recoveryValidationGeneration || !this.isRecoveryChecking) return;
    if (this.isTerminal) return;
    this.state.status = "RUNNING";
    const automation = this.output.automation as TaskAutomationView | undefined;
    const requiresManualResume = automation?.state === "taken-over";
    const mustQueue =
      this.recoveryQueueState === "QUEUED" ||
      this.recoveryQueueState === "WAITING_LOCK" ||
      (this.pending !== null && this.state.nodeIndex >= 7 && this.state.nodeIndex <= 12);
    if (requiresManualResume) {
      this.state.status = "PAUSED";
      this.queueState = "PAUSED_BY_USER";
    } else {
      this.state.status = "RUNNING";
      this.queueState = mustQueue ? "QUEUED" : "RUNNING";
    }
    this.recoveryQueueState = null;
    delete this.output.recovery;
    this.persist();
    this.deps.audit.append({
      actor: "system",
      action: "recovery.verified",
      taskId: this.state.id,
      payload: this.recoveryCheckpoint(),
    });
    this.deps.onQueueStateChanged?.(this.state.id);
  }

  blockRecovery(error: unknown, generation: number): void {
    if (
      generation !== this.recoveryValidationGeneration ||
      !this.isRecoveryChecking ||
      this.isTerminal
    )
      return;
    this.markRecoveryBlocked(error);
  }

  pause(): void {
    this.requireControllable();
    if (this.controlRequest === "abort")
      throw new TypedError("E_TASK_STATE", "中止正在等待节点完成");
    if (this.activeFlight) {
      this.controlRequest = "pause";
      this.output.controlRequest = "pause";
      this.persist(); // Request accepted, but not PAUSED and no slot release until node boundary.
      return;
    }
    this.fsm.pause();
    this.queueState = "PAUSED_BY_USER";
    this.persist();
    this.deps.onQueueStateChanged?.(this.state.id);
  }

  async resume(): Promise<void> {
    this.requireRecoveryActionable("继续执行");
    this.requireControllable();
    if (this.controlRequest === "abort")
      throw new TypedError("E_TASK_STATE", "中止正在等待节点完成");
    if (this.activeFlight) {
      // Last pause/resume intent wins; never enter another pipeline while a node is alive.
      this.controlRequest = null;
      delete this.output.controlRequest;
      this.persist();
      return;
    }
    if (this.pending) {
      if (this.state.status !== "PAUSED")
        throw new TypedError("E_GATE_REQUIRED", "当前任务正在等待人工处理，请先完成当前节点操作");
      this.fsm.resume();
      this.queueState = "QUEUED";
      this.persist();
      this.deps.onQueueStateChanged?.(this.state.id);
      return;
    }
    if (this.state.status === "PAUSED") this.fsm.resume();
    this.queueState = "QUEUED";
    this.persist();
    this.deps.onQueueStateChanged?.(this.state.id);
  }

  abort(reason: string): void {
    this.requireControllable();
    if (this.automationAuthorization) this.handoffAutomation("任务已中止，自动执行授权已撤销", "taken-over");
    if (this.activeFlight) {
      this.controlRequest = "abort";
      this.abortReason = reason;
      this.output.controlRequest = "abort";
      this.persist();
      this.activeRunAbortController?.abort(reason);
      return;
    }
    this.cleanupPrivateLogArtifacts("abort");
    if (this.isReadOnlyAnalysis) this.recordReadOnlyAnalysis({ status: "interrupted", reason: "任务已中止。" });
    this.fsm.abort(reason);
    this.queueState = "PAUSED_BY_USER";
    this.persist();
    this.deps.onQueueStateChanged?.(this.state.id);
  }

  private async continuePipeline(): Promise<void> {
    this.requireRecoveryActionable("继续执行");
    this.requireControllable();
    if (this.controlRequest) throw new TypedError("E_TASK_STATE", "控制请求正在等待节点完成");
    this.fsm.state.status = "RUNNING";
    // All continuations acquire the same flight through the scheduler, never Pipeline.resume directly.
    this.queueState = "QUEUED";
    this.persist();
    this.deps.onQueueStateChanged?.(this.state.id);
  }

  // 人工审批/验证决定（task.approve → gate 处理 + 续跑）。
  async decide(
    approvalId: string,
    decision: "approve" | "reject",
    payload?: unknown,
    note?: string,
  ): Promise<void> {
    return this.applyDecision(approvalId, decision, payload, note, "human");
  }

  private async applyDecision(
    approvalId: string,
    decision: "approve" | "reject",
    payload: unknown,
    note: string | undefined,
    source: "human" | "automation",
  ): Promise<void> {
    this.requireRecoveryActionable("审批续跑");
    if (this.activeFlight && this.pending) await this.activeFlight;
    this.requireRecoveryActionable("审批续跑");
    this.requireControllable();
    if (this.controlRequest || this.state.status === "PAUSED")
      throw new TypedError("E_TASK_STATE", "暂停或中止期间不能审批续跑");
    if (this.queueState === "WAITING_LOCK" || this.queueState === "QUEUED")
      throw new TypedError("E_TASK_STATE", "等待调度或仓库锁恢复期间不能审批");
    const pending = this.pending;
    if (!pending || pending.approvalId !== approvalId) {
      this.deps.audit.append({
        actor: "human",
        action: "approval.failed",
        taskId: this.state.id,
        payload: { approvalId, reason: "not_pending" },
      });
      throw new TypedError("E_GATE_REQUIRED", "审批凭证不存在或已处理");
    }
    const actor = source === "automation" ? "system" : "human";
    if (source === "human" && this.automationAuthorization) {
      this.handoffAutomation("已人工处理检查点，后续步骤转人工确认", "taken-over");
    }
    if (source === "automation") {
      const automatic = this.automaticDecision();
      if (typeof automatic === "string" || decision !== "approve") {
        throw new TypedError("E_GATE_REQUIRED", typeof automatic === "string" ? automatic : "无效自动决定");
      }
      this.deps.audit.append({
        actor: "system", action: "automation.gate.approved", taskId: this.state.id,
        payload: { authorizationId: this.automationAuthorization?.id, approvalId, gate: pending.gate },
      });
    }
    if (pending.gate === "ROUTE_CONFIRM") {
      if (decision !== "approve") {
        throw new TypedError("E_VALIDATION", "请确认当前 Agent 路由，或使用人工改派后继续");
      }
      const route = this.output.route as { generation?: unknown } | undefined;
      if (route?.generation !== this.runGeneration) {
        throw new TypedError("E_TASK_STATE", "当前路由不属于本轮任务，不能确认");
      }
      const approved = this.approveGate(approvalId, note, undefined, source);
      this.reconcileApprovedRouteConfirmation(approved, actor);
      this.persist();
      this.completeRouteConfirmationReconciliation();
      await this.continuePipeline();
      return;
    }
    if (pending.gate === "SOURCE_LOCATE_CONFIRM") {
      if (decision !== "approve") {
        throw new TypedError("E_VALIDATION", "请确认源码定位结果后继续；如需人工处理可先暂停流程");
      }
      this.approveGate(approvalId, note, undefined, source);
      this.deps.audit.append({
        actor,
        action: "source_location.confirmed",
        taskId: this.state.id,
        payload: { approvalId, note },
      });
      this.pending = null;
      // N5 已完成，推进到 N6；不重跑源码定位。
      this.fsm.state.nodeIndex += 1;
      await this.continuePipeline();
      return;
    }
    if (pending.gate === "SOURCE_CONFIG") {
      if (decision !== "approve" || (payload as { mode?: unknown } | undefined)?.mode !== "retry") {
        throw new TypedError("E_VALIDATION", "请先配置源码路径，再重新检测");
      }
      this.approveGate(approvalId, note, undefined, source);
      this.deps.audit.append({
        actor,
        action: "source_config.retry",
        taskId: this.state.id,
        payload: { approvalId },
      });
      // N5 未完成，保持 nodeIndex 不变并重新读取刚保存的配置。
      this.pending = null;
      await this.continuePipeline();
      return;
    }
    if (pending.gate === "SOURCE_SELECT") {
      if (decision !== "approve") {
        throw new TypedError("E_VALIDATION", "请选择源码后继续");
      }
      const repositoryId = (payload as { repositoryId?: unknown } | undefined)?.repositoryId;
      const repository =
        typeof repositoryId === "string"
          ? (this.deps.sourceRepositories?.() ?? []).find((repo) => {
              try {
                return repo.id === repositoryId && fs.statSync(repo.path).isDirectory();
              } catch {
                return false;
              }
            })
          : undefined;
      if (!repository) throw new TypedError("E_VALIDATION", "请选择有效的源码路径");
      this.output.sourceRepositoryId = repository.id;
      this.output.sourceRepository = repository;
      this.approveGate(approvalId, note, undefined, source);
      this.deps.audit.append({
        actor,
        action: "source_repository.selected",
        taskId: this.state.id,
        payload: { approvalId, repositoryId: repository.id },
      });
      this.pending = null;
      // N5 仍未执行完成：保留 nodeIndex，带着选择结果重跑 N5 后再进入 N6。
      await this.continuePipeline();
      return;
    }
    if (pending.gate === "LOG_DOWNLOAD_DECISION") {
      if (decision !== "approve") {
        throw new TypedError("E_VALIDATION", "请确认是否需要下载日志");
      }
      const mode = (payload as { mode?: unknown } | undefined)?.mode;
      const request = pending.payload as { existingLogs?: { digest?: unknown }; attachmentAdmission?: unknown } | undefined;
      const existing = request?.existingLogs;
      if (existing) {
        if (source === "automation" || (mode !== "redownload" && mode !== "reuse") ||
          typeof existing.digest !== "string" || !/^[a-f0-9]{64}$/.test(existing.digest)) {
          throw new TypedError("E_VALIDATION", "请明确选择重新下载，或保留当前 Jira 的已有日志继续流程");
        }
      } else {
        if (mode !== "download" && mode !== "skip") {
          throw new TypedError("E_VALIDATION", "请选择“下载日志并分析”或“不需要日志，直接源码定位”");
        }
      }
      const approved = this.approveGate(approvalId, note, undefined, source);
      if (typeof existing?.digest === "string") this.output._logFolderDigest = existing.digest;
      else delete this.output._logFolderDigest;
      this.output.logDownloadDecision = mode === "redownload" ? "download" : mode;
      const admission = logDownloadAdmissionFrom(request?.attachmentAdmission);
      if (mode === "download" || mode === "redownload") {
        if (admission) this.output.logDownloadAdmission = admission;
        else delete this.output.logDownloadAdmission;
        delete this.output.logDownloadConfirmation;
      } else {
        this.cleanupPrivateLogArtifacts(mode === "reuse" ? "reuse_local_logs" : "download_skipped");
        delete this.output.logAgent;
        this.output.logFiles = [];
        if (mode === "skip") {
          this.output.logDownloadMode = "skip";
          this.output.logAnalysisMode = "skip";
          this.output.logSkipReason = source === "automation"
            ? "按本任务授权跳过日志；根据测试步骤/描述直接进入源码定位"
            : "人工确认不需要日志；根据测试步骤/描述直接进入源码定位";
        }
        delete this.output.logDownloadAdmission;
        delete this.output.logDownloadConfirmation;
      }
      this.rememberApprovedGate("LOG_DOWNLOAD_DECISION", approvalId, approved.payloadHash, source);
      this.deps.audit.append({
        actor,
        action: "log_download.decided",
        taskId: this.state.id,
        payload: { approvalId, mode },
      });
      this.pending = null;
      await this.continuePipeline();
      return;
    }
    if (pending.gate === "LOG_DOWNLOAD_CONFIRMATION") {
      if (decision !== "approve") {
        throw new TypedError("E_VALIDATION", "请选择确认下载或跳过日志");
      }
      const mode = (payload as { mode?: unknown } | undefined)?.mode;
      if (mode !== "download" && mode !== "skip") {
        throw new TypedError(
          "E_VALIDATION",
          "请选择“确认下载这些附件”或“不需要日志，直接源码定位”",
        );
      }
      const admission = logDownloadAdmissionFrom(
        (pending.payload as { attachmentAdmission?: unknown } | undefined)?.attachmentAdmission,
      );
      if (!admission) throw new TypedError("E_TASK_STATE", "大附件确认缺少主进程附件清单");
      this.approveGate(approvalId, note, undefined, source);
      if (mode === "download") {
        this.output.logDownloadConfirmation = admission;
      } else {
        this.output.logDownloadDecision = "skip";
        delete this.output._logFolderDigest;
        this.cleanupPrivateLogArtifacts("download_confirmation_skipped");
        this.output.logFiles = [];
        this.output.logDownloadMode = "skip";
        this.output.logAnalysisMode = "skip";
        this.output.logSkipReason = "人工确认不下载大日志附件；直接进入源码定位";
        delete this.output.logDownloadAdmission;
        delete this.output.logDownloadConfirmation;
      }
      this.deps.audit.append({
        actor,
        action: "log_download.confirmed",
        taskId: this.state.id,
        payload: {
          approvalId,
          mode,
          attachmentCount: admission.inventory.length,
          totalBytes: admission.totalBytes,
        },
      });
      this.pending = null;
      await this.continuePipeline();
      return;
    }
    if (pending.gate === "LOG_ANALYSIS") {
      if (decision !== "approve") {
        throw new TypedError("E_VALIDATION", "请确认是否分析日志");
      }
      const mode = (payload as { mode?: unknown } | undefined)?.mode;
      if (mode !== "analyze" && mode !== "skip") {
        throw new TypedError("E_VALIDATION", "请选择“分析日志”或“不分析日志，直接源码定位”");
      }
      if (mode === "analyze") {
        this.validatePendingPrivateLogArtifact();
        if (this.output.logDownloadMode !== "automatic") {
          const folder = inspectTaskLogFolder(this.downloadRoot(), this.state.ticketKey);
          if (!folder || (this.output.logDownloadDecision === "reuse" && folder.digest !== this.output._logFolderDigest)) {
            throw new TypedError("E_VALIDATION", "所选日志目录已变化，请重新核对日志。");
          }
          this.output._logFolderDigest = folder.digest;
        }
      } else this.cleanupPrivateLogArtifacts("analysis_skipped");
      this.output.logAnalysisMode = mode;
      if (mode === "skip") {
        this.output.logSkipReason = "人工确认不分析日志；根据测试步骤/描述直接进入源码定位";
      } else {
        delete this.output.logSkipReason;
      }
      this.approveGate(approvalId, note, undefined, source);
      this.deps.audit.append({
        actor,
        action: "log_analysis.decided",
        taskId: this.state.id,
        payload: { approvalId, mode },
      });
      this.pending = null;
      await this.continuePipeline();
      return;
    }
    if (pending.gate === "LOG_DOWNLOAD") {
      if (decision !== "approve") {
        throw new TypedError("E_VALIDATION", "日志下载确认只能选择继续方式");
      }
      const mode = (payload as { mode?: unknown } | undefined)?.mode;
      if (mode === "retry" && (pending.payload as { agentRetry?: unknown } | undefined)?.agentRetry === true) {
        this.approveGate(approvalId, note, undefined, source);
        this.cleanupPrivateLogArtifacts("log_agent_explicit_retry");
        for (const key of ["_logFolderDigest", "logAgent", "logDownloadDecision", "logDownloadAdmission", "logDownloadConfirmation", "logDownloadReceipt", "logFiles"]) delete this.output[key];
        this.pending = null;
        await this.continuePipeline();
        return;
      }
      if (mode !== "manual" && mode !== "skip") {
        throw new TypedError(
          "E_VALIDATION",
          "请选择“已手动下载，进入分析确认”或“不需要日志，直接源码定位”",
        );
      }
      if (mode === "manual") {
        if (this.output._logArtifact) {
          const artifact = this.privateLogArtifactOrThrow();
          this.output.logFiles = artifact.files.map((file) => file.relativePath);
          this.output.logDownloadMode = "automatic";
          this.output.logAgent = { ...(this.output.logAgent as Record<string, unknown>), status: "completed", reason: "已人工确认 Agent 下载的日志产物" };
        } else {
          const downloadDir = path.join(this.downloadRoot(), this.state.ticketKey);
          const files = discoverManualLogFiles(downloadDir);
          if (files.length === 0) {
            throw new TypedError("E_VALIDATION", "未检测到可分析日志，请先下载日志后再继续");
          }
          this.output.logFiles = this.publicLogFiles(files, downloadDir);
          this.cleanupPrivateLogArtifacts("manual_log_selected");
          this.output.logDownloadMode = "manual";
          delete this.output.logAgent;
        }
        delete this.output.logSkipReason;
      } else {
        this.cleanupPrivateLogArtifacts("manual_download_skipped");
        this.output.logFiles = [];
        this.output.logDownloadDecision = "skip";
        this.output.logDownloadMode = "skip";
        this.output.logAnalysisMode = "skip";
        this.output.logSkipReason = "人工确认不需要日志；根据测试步骤/描述直接进入源码定位";
        delete this.output.logAgent;
      }
      this.approveGate(approvalId, note, undefined, source);
      this.deps.audit.append({
        actor,
        action: "log_download.resolved",
        taskId: this.state.id,
        payload: { approvalId, mode },
      });
      this.pending = null;
      // N2 等待期间 nodeIndex 保持在 1；在用户明确选择后才推进到 N3。
      if (this.isReadOnlyAnalysis) this.fsm.transition("LOGS_DOWNLOADED", "日志处理已确认");
      this.fsm.state.nodeIndex += 1;
      await this.continuePipeline();
      return;
    }
    if (pending.gate === "G1" && decision === "approve") {
      const action = (payload as { action?: unknown } | undefined)?.action;
      if (action === "revise") {
        const feedback = (payload as { feedback?: unknown } | undefined)?.feedback;
        if (typeof feedback !== "string" || !feedback.trim()) {
          throw new TypedError("E_VALIDATION", "请填写对修复方案的反馈");
        }
        if (feedback.trim().length > 4000) {
          throw new TypedError("E_VALIDATION", "修复方案反馈不能超过 4000 个字符");
        }
        const currentPlan = (this.output.plan as Record<string, unknown> | undefined) ?? {};
        const revision = (typeof currentPlan.revision === "number" ? currentPlan.revision : 1) + 1;
        const feedbackText = feedback.trim();
        const now = new Date().toISOString();
        const conversation = [
          ...this.planConversation(),
          { role: "human", content: feedbackText, createdAt: now },
        ] satisfies PlanConversationMessage[];
        const sourceRepository = this.output.sourceRepository as SourceRepository | undefined;
        let nextPlan: Record<string, unknown>;
        if (this.deps.agentExecution) {
          const route = this.output.route as { agents?: string[]; parallel?: string[] } | undefined;
          const agentIds = [...(route?.agents ?? ["general"]), ...(route?.parallel ?? [])];
          const results = await this.analyzeAgents(
            this.agentInput(
              sourceRepository,
              conversation.map((message) => ({
                at: message.createdAt,
                actor: message.role === "human" ? "human" : "ai",
                note: message.content,
              })),
            ),
            [...new Set(agentIds)],
          );
          if (results.length === 0)
            throw new TypedError("E_NOT_FOUND", "未找到可执行的已启用 Agent");
          if (!sourceRepository) throw new TypedError("E_VALIDATION", "缺少源码仓库");
          const nextAgentResult = this.acceptAgentResults(results, sourceRepository);
          const draft = nextAgentResult.planDraft!;
          nextPlan = {
            summary: draft.summary,
            rootCause: draft.rootCause,
            files: draft.files,
            risk: draft?.risk,
            testPlan: draft?.testPlan,
            strategy: draft?.strategy,
            patch: draft.patch,
            evidenceRefs: nextAgentResult.evidenceRefs,
            agentId: nextAgentResult.agentId,
            revision,
          };
          this.deps.audit.append({
            actor: "system",
            action: "agent.plan.reanalyzed",
            taskId: this.state.id,
            payload: { agentIds: results.map((result) => result.agentId), revision },
          });
        } else {
          nextPlan = {
            ...currentPlan,
            summary:
              `第 ${revision} 轮待确认方案：已记录人工反馈“${feedbackText}”。` +
              "请依据该反馈复核修复范围、风险和回归测试后，再确认是否开始修复。",
            revision,
          };
        }
        const response =
          typeof nextPlan.summary === "string" ? nextPlan.summary : "Agent 已生成新的修复方案。";
        this.output.plan = nextPlan;
        this.output.planConversation = [
          ...conversation,
          { role: "assistant", content: response, revision, createdAt: new Date().toISOString() },
        ] satisfies PlanConversationMessage[];
        this.approveGate(approvalId, note, undefined, source);
        this.pending = null;
        const nextPending = this.requestPlanApproval();
        this.deps.audit.append({
          actor: "human",
          action: "plan.feedback.submitted",
          taskId: this.state.id,
          payload: { approvalId, revision, feedback: feedback.trim() },
        });
        this.deps.audit.append({
          actor: "system",
          action: "plan.revision.requested",
          taskId: this.state.id,
          payload: { approvalId: nextPending.approvalId, revision },
        });
        this.persist();
        this.emit("task.waiting_human", { taskId: this.state.id, ...nextPending });
        return;
      }
      if (action !== undefined && action !== "confirm") {
        throw new TypedError("E_VALIDATION", "修复方案操作无效");
      }
    }
    if (pending.gate === "G4" && decision === "approve") {
      const p = (payload ?? {}) as {
        transitionId?: unknown;
        resolution?: unknown;
        comment?: unknown;
        fixVersions?: unknown;
      };
      const transitionId = typeof p.transitionId === "string" ? p.transitionId.trim() : "";
      const transitionPayload = {
        key: this.state.ticketKey,
        transitionId,
        resolution: typeof p.resolution === "string" ? p.resolution : undefined,
        comment: typeof p.comment === "string" ? p.comment : undefined,
        fixVersions: Array.isArray(p.fixVersions)
          ? p.fixVersions.filter((item): item is string => typeof item === "string")
          : undefined,
      };
      const pendingTransitions = (pending.payload as { transitions?: unknown } | undefined)
        ?.transitions;
      const selectedTransition = Array.isArray(pendingTransitions)
        ? pendingTransitions.find((item) => {
            if (!item || typeof item !== "object") return false;
            return (item as { id?: unknown }).id === transitionId;
          })
        : undefined;
      if (!transitionId || !selectedTransition) {
        this.deps.audit.append({
          actor: "human",
          action: "approval.failed",
          taskId: this.state.id,
          payload: { approvalId, gate: "G4", reason: "transition_not_reachable", transitionId },
        });
        throw new TypedError("E_GATE_REQUIRED", "G4 只能批准当前 Jira 可达的 transition");
      }
      const requiredFields = Array.isArray(
        (selectedTransition as { requiredFields?: unknown }).requiredFields,
      )
        ? (selectedTransition as { requiredFields: unknown[] }).requiredFields.filter(
            (field): field is string => typeof field === "string",
          )
        : [];
      const unsupportedRequiredFields = requiredFields.filter(
        (field) => field !== "resolution" && field !== "comment" && field !== "fixVersions",
      );
      if (unsupportedRequiredFields.length > 0) {
        this.deps.audit.append({
          actor: "human",
          action: "approval.failed",
          taskId: this.state.id,
          payload: {
            approvalId,
            gate: "G4",
            reason: "unsupported_required_fields",
            transitionId,
            requiredFields: unsupportedRequiredFields,
          },
        });
        throw new TypedError(
          "E_VALIDATION",
          `G4 transition 包含当前客户端不支持的必填字段: ${unsupportedRequiredFields.join(", ")}`,
        );
      }
      const approved = this.approveGate(approvalId, note, {
        taskId: this.state.id,
        kind: "G4",
        ticketKey: this.state.ticketKey,
        transitionId,
        payload: transitionPayload,
      }, source);
      this.rememberApprovedGate("G4", approvalId, approved.payloadHash, source);
      this.walkOrder = {
        taskId: this.state.id,
        ...transitionPayload,
        approvalId,
      };
      this.output.walkOrderRequest = this.walkOrder;
      this.output.walkOrder = this.walkOrder;
    }
    if (decision === "approve" && pending.gate !== "VERIFY" && pending.gate !== "G4") {
      const approved = this.approveGate(approvalId, note, undefined, source);
      this.rememberApprovedGate(pending.gate, approvalId, approved.payloadHash, source);
      this.deps.audit.append({
        actor,
        action: "gate.approved",
        taskId: this.state.id,
        payload: { approvalId, gate: pending.gate },
      });
    }
    if (decision === "reject") {
      if (pending.gate !== "VERIFY") {
        try {
          this.deps.gate.reject(approvalId, note);
        } catch {
          // 已过期/已处理的凭证：仍按驳回处理。
        }
      }
      this.deps.audit.append({
        actor: "human",
        action: "gate.rejected",
        taskId: this.state.id,
        payload: { approvalId, gate: pending.gate },
      });
    }
    this.pending = null;
    if (decision === "reject") {
      // 驳回：验证不通过回 ANALYZING 重新分析（FSM 回退路径），其余门禁驳回置失败。
      if (pending.gate === "VERIFY") {
        this.handleVerificationRecallRejection(payload);
        // An explicit verification rejection authorizes a new repair, unlike retry/resume.
        this.output.effectAttempt = this.effectAttempt + 1;
        delete this.output.nodeCheckpoint;
        this.fsm.state.nodeIndex = 3;
        this.fsm.state.phase = "ANALYZING";
        await this.continuePipeline();
        return;
      }
      this.cleanupPrivateLogArtifacts("gate_rejected");
      this.fsm.fail("审批驳回（" + pending.gate + "）");
      this.persist();
      // 终态驳回释放并发槽，继续调度排队任务。
      this.deps.onTaskRunSettled?.(this.state.id);
      return;
    }
    // 审批通过：推进节点索引，从下一节点继续。先落检查点，避免续跑前进程退出丢失审批结果。
    this.fsm.state.nodeIndex += 1;
    await this.continuePipeline();
  }

  private routeConfirmationCheckpoint(): RouteConfirmationCheckpoint | null {
    const value = this.output.routeConfirmationCheckpoint;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const checkpoint = value as Partial<RouteConfirmationCheckpoint>;
    return typeof checkpoint.approvalId === "string" &&
      typeof checkpoint.generation === "number" &&
      Number.isSafeInteger(checkpoint.generation) &&
      typeof checkpoint.payloadHash === "string" &&
      (checkpoint.auditAction === "route.confirmed" ||
        checkpoint.auditAction === "route.overridden") &&
      typeof checkpoint.auditPending === "boolean"
      ? (checkpoint as RouteConfirmationCheckpoint)
      : null;
  }

  private reconcileApprovedRouteConfirmation(approval: {
    approvalId: string;
    taskId: string;
    kind: GateKind;
    payloadHash: string;
    approverNote?: string;
  }, actor: "human" | "system" = "human"): void {
    const currentApproval = this.deps.gate.get(approval.approvalId);
    if (!currentApproval || currentApproval.status !== "approved") {
      throw new TypedError("E_GATE_REQUIRED", "路由确认审批未通过或已过期");
    }
    const pending = this.pending;
    const route = this.output.route as { generation?: unknown } | undefined;
    if (
      !pending ||
      pending.gate !== "ROUTE_CONFIRM" ||
      currentApproval.taskId !== this.state.id ||
      currentApproval.kind !== "ROUTE_CONFIRM" ||
      currentApproval.payloadHash !== approvalPayloadHash(pending.payload) ||
      route?.generation !== this.runGeneration ||
      this.state.phase !== "ROUTING" ||
      this.state.nodeIndex !== ROUTE_CONFIRM_NODE_INDEX
    ) {
      throw new TypedError("E_TASK_STATE", "已批准的路由确认与任务检查点不匹配");
    }
    const routeOverride = this.output.routeOverride as { generation?: unknown } | undefined;
    this.rememberApprovedGate(
      "ROUTE_CONFIRM",
      currentApproval.approvalId,
      currentApproval.payloadHash,
    );
    this.output.routeConfirmationCheckpoint = {
      approvalId: currentApproval.approvalId,
      generation: this.runGeneration,
      payloadHash: currentApproval.payloadHash,
      note: currentApproval.approverNote,
      auditAction:
        routeOverride?.generation === this.runGeneration ? "route.overridden" : "route.confirmed",
      auditPending: true,
      actor,
    } satisfies RouteConfirmationCheckpoint;
    this.pending = null;
    this.state.nodeIndex = SOURCE_LOCATE_NODE_INDEX;
  }

  completeRouteConfirmationReconciliation(): void {
    const checkpoint = this.routeConfirmationCheckpoint();
    if (!checkpoint?.auditPending) return;
    const alreadyAudited = this.deps.audit
      .query({ taskId: this.state.id, action: checkpoint.auditAction })
      .some((row) => {
        try {
          return (
            (JSON.parse(row.payload) as { approvalId?: unknown }).approvalId ===
            checkpoint.approvalId
          );
        } catch {
          return false;
        }
      });
    if (!alreadyAudited) {
      const routeOverride = this.output.routeOverride as
        | {
            agentIds?: unknown;
            source?: unknown;
            reason?: unknown;
            evidenceRefs?: unknown;
            requestedAt?: unknown;
          }
        | undefined;
      this.deps.audit.append({
        actor: checkpoint.actor ?? "human",
        action: checkpoint.auditAction,
        taskId: this.state.id,
        payload:
          checkpoint.auditAction === "route.overridden"
            ? {
                approvalId: checkpoint.approvalId,
                agentIds: routeOverride?.agentIds,
                source: "override",
                reason: routeOverride?.reason,
                evidenceRefs: routeOverride?.evidenceRefs,
                requestedAt: routeOverride?.requestedAt,
                generation: checkpoint.generation,
              }
            : {
                approvalId: checkpoint.approvalId,
                note: checkpoint.note,
                generation: checkpoint.generation,
              },
      });
    }
    this.output.routeConfirmationCheckpoint = { ...checkpoint, auditPending: false };
    this.persist();
  }

  private clearRouteGenerationState(): void {
    for (const key of [
      "route",
      "routeOverride",
      "routeConfirmationCheckpoint",
      "agentResults",
      "agentResult",
      "arbitration",
      "suspects",
      "caseMemory",
    ]) {
      delete this.output[key];
    }
  }

  retry(): void {
    this.requireRecoveryActionable("重试");
    if (this.isReadOnlyAnalysis) throw new TypedError("E_TASK_STATE", "只读分析不会重放旧尝试；如需重试，请新建只读分析并重新确认日志。");
    assertLocalAgentSourcesCurrent(this.deps, {
      ticketKey: this.state.ticketKey,
      taskId: this.state.id,
    });
    if (this.activeFlight) throw new TypedError("E_TASK_STATE", "节点仍在执行，不能重试");
    const retryable = this.state.phase === "FAILED" || this.state.status === "ABORTED";
    if (!retryable) throw new TypedError("E_TASK_STATE", "仅失败或已中止任务可重试");
    if (this.output.automation) this.handoffAutomation("重试不继承自动执行授权，请人工检查后继续", "taken-over");
    this.cleanupPrivateLogArtifacts("retry");

    const previous = {
      phase: this.state.phase,
      status: this.state.status,
      lastError: this.state.lastError,
    };
    const providerProfileSnapshot = this.deps.providerProfile?.capture();
    // 中止时可能正停在人工门禁；作废旧凭证，避免重试后误操作上一轮审批。
    const pending = this.pending;
    const revoke = (approvalId: string): void => {
      try {
        this.deps.gate.reject(approvalId, "任务已重试");
      } catch {
        // 重启恢复、过期或已处理的旧凭证不应阻止重新分析。
      }
    };
    if (pending && pending.gate !== "VERIFY") revoke(pending.approvalId);
    const approvedGates = this.output.approvedGates;
    if (approvedGates && typeof approvedGates === "object" && !Array.isArray(approvedGates)) {
      for (const marker of Object.values(approvedGates as Record<string, unknown>)) {
        if (
          marker &&
          typeof marker === "object" &&
          typeof (marker as { approvalId?: unknown }).approvalId === "string"
        ) {
          revoke((marker as { approvalId: string }).approvalId);
        }
      }
    }
    delete this.output.approvedGates;
    const effects = this.deps.tasks.effects(this.state.id, this.effectAttempt);
    if (effects.length > 0) {
      const effect = effects.find((entry) => entry.status === "pending");
      const checkpoint = (
        effect ? JSON.parse(effect.checkpoint_json) : this.output.nodeCheckpoint
      ) as { phase: TaskPhase; nodeIndex: number } | undefined;
      if (
        !checkpoint ||
        !LINEAR_PHASES.includes(checkpoint.phase) ||
        !Number.isInteger(checkpoint.nodeIndex) ||
        checkpoint.nodeIndex < 0
      ) {
        throw new TypedError("E_TASK_STATE", "缺少当前轮次恢复检查点，不能跳回历史副作用");
      }
      this.state.phase = checkpoint.phase;
      this.state.nodeIndex = checkpoint.nodeIndex;
      this.state.status = "RUNNING";
      this.state.lastError = undefined;
      this.pending = null;
      this.controlRequest = null;
      delete this.output.controlRequest;
      this.queueState = "QUEUED";
      this.deps.audit.append({
        actor: "human",
        action: "task.retry.reconcile",
        taskId: this.state.id,
        payload: {
          attempt: this.effectAttempt,
          operationKey: effect?.operation_key,
          kind: effect?.kind,
          status: effect?.status,
        },
      });
      this.persist();
      this.deps.onQueueStateChanged?.(this.state.id);
      return;
    }
    this.clearRouteGenerationState();
    delete this.output.walkOrder;
    this.pending = null;
    this.walkOrder = null;
    // Retry starts a new execution generation; never resume a previous provider Thread.
    delete this.output.agentRuntime;
    delete this.output.agentRuntimeCheckpoints;
    delete this.output.agentAnalysis;
    delete this.output.logAnalysisProgress;
    delete this.output.repairProgress;
    if (providerProfileSnapshot) this.output.providerProfileSnapshot = providerProfileSnapshot;
    this.runGeneration += 1;
    this.output.runGeneration = this.runGeneration;
    // 写入新一轮分析分界；审计和流程记录流均保留此前轮次，方便完整追溯。
    this.deps.audit.append({
      actor: "human",
      action: "task.retry.started",
      taskId: this.state.id,
      payload: previous,
    });
    if (providerProfileSnapshot) {
      this.deps.audit.append({
        actor: "system",
        action: "provider.snapshot.captured",
        taskId: this.state.id,
        payload: {
          snapshotId: providerProfileSnapshot.snapshotId,
          profileId: providerProfileSnapshot.profileId,
          profileRevision: providerProfileSnapshot.profileRevision,
          providerName: providerProfileSnapshot.providerName,
          model: providerProfileSnapshot.model,
          transport: providerProfileSnapshot.transport,
          runtime: providerProfileSnapshot.runtime,
          configHash: providerProfileSnapshot.configHash,
          externalDataBoundary: providerProfileSnapshot.externalDataBoundary,
          fallback: providerProfileSnapshot.fallback,
          generation: this.runGeneration,
        },
      });
    }
    this.state.phase = "QUERYING";
    this.state.nodeIndex = 0;
    this.state.status = "RUNNING";
    this.state.lastError = undefined;
    this.state.updatedAt = new Date().toISOString();
    this.queueState = "QUEUED";
    this.persist();
    this.deps.onQueueStateChanged?.(this.state.id);
  }
}

/**
 * 队列计数（IPC 契约 §6 queue.changed，UI §14 N1 队列角标）。
 *
 * `queued` 包含等待并发槽和仓库锁的任务；等待人工/已暂停任务不占执行槽。
 */
export interface QueueCounts {
  queued: number;
  running: number;
  /** 停在门禁等人工决定的任务数；不占执行并发槽位。 */
  waitingHuman: number;
  paused: number;
}

export interface TaskRegistryOptions {
  /** 全局并发槽数量，设计默认 3，允许配置范围 1~5。 */
  maxConcurrentTasks?: number;
}

function normalizeMaxConcurrentTasks(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_MAX_CONCURRENT_TASKS;
  return Math.min(5, Math.max(1, Math.trunc(value as number)));
}

export class TaskRegistry {
  private closing = false;
  private readonly recoveryFlights = new Set<Promise<void>>();
  private readonly runners = new Map<string, TaskRunner>();
  private readonly creatingTickets = new Set<string>();
  private readonly queuedIds: string[] = [];
  private readonly maxConcurrentTasks: number;
  private scheduling = false;
  private queuePaused: boolean;
  private readonly repositoryLocks: RepositoryWriteLocks;
  private readonly heldLocks = new Map<string, { key: string; release(): boolean }>();
  private lockPoll?: ReturnType<typeof setTimeout>;
  /** runner 用的 deps：事件先原样转发，再补一条 queue.changed。 */
  private readonly runnerDeps: TaskRuntimeDeps;

  constructor(
    private readonly deps: TaskRuntimeDeps,
    options: TaskRegistryOptions = {},
  ) {
    this.maxConcurrentTasks = normalizeMaxConcurrentTasks(options.maxConcurrentTasks);
    this.queuePaused = deps.tasks.getQueuePaused();
    this.repositoryLocks = new RepositoryWriteLocks(
      deps.repositoryLockRoot ?? path.join(os.tmpdir(), "jira-agent-repository-locks"),
    );
    this.runnerDeps = {
      ...deps,
      onEvent: (topic, payload) => {
        deps.onEvent(topic, payload);
        // 任务状态/门禁一变，角标计数就可能变；只在这几个主题后补发，避免刷屏。
        if (topic === "task.state_changed" || topic === "task.waiting_human") {
          deps.onEvent("queue.changed", this.queueCounts());
        }
      },
      onQueueStateChanged: (taskId) => this.onQueueStateChanged(taskId),
      beforeTaskNode: (runner) => this.beforeNode(runner),
      onTaskRunSettled: (taskId) => {
        const runner = this.runners.get(taskId);
        if (runner) {
          if (
            runner.state.status !== "RUNNING" ||
            runner.state.phase === "DONE" ||
            runner.state.phase === "FAILED"
          )
            this.releaseLock(taskId);
          if (runner.queueState === "WAITING_LOCK") this.enqueue(runner);
        }
        this.schedule();
      },
    };
  }

  /** 当前队列计数快照（顶栏角标与任务中心汇总都用它）。 */
  queueCounts(): QueueCounts {
    let running = 0;
    let waitingHuman = 0;
    let paused = 0;
    for (const r of this.runners.values()) {
      if (
        r.queueState === "QUEUED" ||
        r.queueState === "WAITING_LOCK" ||
        r.state.status === "ABORTED"
      )
        continue;
      if (r.state.status === "PAUSED" || r.queueState === "PAUSED_BY_USER") paused += 1;
      else if (r.pending) waitingHuman += 1;
      else if (this.occupiesSlot(r)) running += 1;
    }
    return { queued: this.queuedIds.length, running, waitingHuman, paused };
  }

  private occupiesSlot(runner: TaskRunner): boolean {
    return (
      runner.isRunning ||
      (runner.queueState === "RUNNING" &&
        runner.state.status === "RUNNING" &&
        runner.pending === null &&
        runner.state.phase !== "DONE" &&
        runner.state.phase !== "FAILED")
    );
  }

  private activeCount(): number {
    let count = 0;
    for (const runner of this.runners.values()) if (this.occupiesSlot(runner)) count += 1;
    return count;
  }

  private removeFromQueue(taskId: string): void {
    let index = this.queuedIds.indexOf(taskId);
    while (index >= 0) {
      this.queuedIds.splice(index, 1);
      index = this.queuedIds.indexOf(taskId);
    }
  }

  private waiting(runner: TaskRunner): boolean {
    return (
      !runner.isRecoveryChecking &&
      !runner.isRecoveryBlocked &&
      (runner.queueState === "QUEUED" || runner.queueState === "WAITING_LOCK") &&
      runner.state.status === "RUNNING" &&
      runner.state.phase !== "DONE" &&
      runner.state.phase !== "FAILED"
    );
  }

  private enqueue(runner: TaskRunner): void {
    if (!this.waiting(runner)) return;
    if (!this.queuedIds.includes(runner.state.id)) {
      this.queuedIds.push(runner.state.id);
      this.auditQueue("queue.enqueue", runner.state.id);
      const previous = this.deps.tasks.queueMetadata(runner.state.id);
      this.deps.tasks.setQueueMetadata(runner.state.id, {
        order: previous?.order ?? this.deps.tasks.nextQueueOrder(),
        queuedAt: previous?.queuedAt ?? new Date().toISOString(),
        waitingResource: previous?.waitingResource ?? null,
      });
    }
  }

  private auditQueue(action: string, taskId?: string, payload?: Record<string, unknown>): void {
    this.deps.audit.append({
      actor: "system",
      action,
      ...(taskId ? { taskId } : {}),
      payload: payload ?? {},
    });
  }

  queueSnapshot(): {
    paused: boolean;
    maxConcurrentTasks: number;
    queued: string[];
    waitingLock: string[];
  } {
    return {
      paused: this.queuePaused,
      maxConcurrentTasks: this.maxConcurrentTasks,
      queued: [...this.queuedIds],
      waitingLock: this.queuedIds.filter(
        (id) => this.runners.get(id)?.queueState === "WAITING_LOCK",
      ),
    };
  }

  /** Periodic Scheduler hook; queue ownership and admission remain in TaskRegistry. */
  tick(): void {
    this.schedule();
  }

  pauseForResourcePressure(reason: string): string[] {
    const paused: string[] = [];
    for (const runner of this.runners.values()) {
      if (runner.isTerminalState || runner.state.status === "PAUSED") continue;
      try {
        runner.pause();
        paused.push(runner.state.id);
        this.auditQueue("queue.resource_pause", runner.state.id, { reason });
      } catch (error) {
        log.warn({ taskId: runner.state.id, reason, error }, "资源压力暂停任务失败");
      }
    }
    return paused;
  }

  pauseQueue(): void {
    this.deps.tasks.setQueuePaused(true);
    this.queuePaused = true;
    this.auditQueue("queue.pause");
    this.deps.onEvent("queue.changed", this.queueCounts());
  }

  resumeQueue(): void {
    this.deps.tasks.setQueuePaused(false);
    this.queuePaused = false;
    this.auditQueue("queue.resume");
    this.schedule();
  }

  private requireWaiting(taskId: string): TaskRunner {
    const runner = this.runners.get(taskId);
    if (!runner || !this.waiting(runner) || runner.isRunning)
      throw new TypedError("E_TASK_STATE", "任务不在等待队列");
    return runner;
  }

  moveToFront(taskId: string): void {
    this.requireWaiting(taskId);
    const reordered = [taskId, ...this.queuedIds.filter((id) => id !== taskId)];
    this.deps.tasks.reorderQueue(reordered);
    this.queuedIds.splice(0, this.queuedIds.length, ...reordered);
    this.auditQueue("queue.move", taskId, { position: 0 });
    this.schedule();
  }

  removeQueued(taskId: string): void {
    this.requireWaiting(taskId).abort("从队列移除");
    this.auditQueue("queue.remove", taskId);
  }
  pauseInQueue(taskId: string): void {
    this.requireWaiting(taskId).pause();
  }

  private releaseLock(taskId: string): boolean {
    const lease = this.heldLocks.get(taskId);
    if (!lease) return true;
    try {
      if (!lease.release()) return false;
    } catch (err) {
      log.warn({ taskId, err }, "仓库锁释放未确认，将重试");
      return false;
    }
    this.heldLocks.delete(taskId);
    this.auditQueue("lock.release", taskId, { resource: lease.key });
    return true;
  }

  private shouldRelease(runner: TaskRunner): boolean {
    return (
      !runner.isRunning &&
      (runner.state.status !== "RUNNING" ||
        runner.state.phase === "DONE" ||
        runner.state.phase === "FAILED" ||
        !this.repositoryPath(runner))
    );
  }

  private parkForLock(runner: TaskRunner, resource: string): false {
    if (runner.queueState !== "WAITING_LOCK")
      this.auditQueue("lock.wait", runner.state.id, { resource });
    runner.queueState = "WAITING_LOCK";
    runner.persist();
    this.enqueue(runner);
    const metadata = this.deps.tasks.queueMetadata(runner.state.id)!;
    this.deps.tasks.setQueueMetadata(runner.state.id, { ...metadata, waitingResource: resource });
    return false;
  }

  /** Actual write interval is N8 through N13, including commit/push approval checkpoints. */
  private repositoryPath(runner: TaskRunner): string | undefined {
    if (runner.state.nodeIndex < 7 || runner.state.nodeIndex > 12) return undefined;
    const repo = runner.output.sourceRepository as SourceRepository | undefined;
    const workspace = runner.output.repairWorkspace as PreparedRepairWorkspace | undefined;
    return typeof repo?.path === "string" && repo.path
      ? repo.path
      : typeof workspace?.sourcePath === "string" && workspace.sourcePath
        ? workspace.sourcePath
        : undefined;
  }

  private admitRepository(runner: TaskRunner): boolean {
    const repository = this.repositoryPath(runner);
    if (!repository && runner.state.nodeIndex >= 7 && runner.state.nodeIndex <= 12) {
      throw new TypedError("E_TASK_STATE", "写检查点缺少仓库身份，不能绕过仓库锁");
    }
    if (!repository) {
      const lease = this.heldLocks.get(runner.state.id);
      return this.releaseLock(runner.state.id) || this.parkForLock(runner, lease!.key);
    }
    const key = this.repositoryLocks.keyFor(repository);
    const held = this.heldLocks.get(runner.state.id);
    if (held?.key === key) return true;
    if (held && !this.releaseLock(runner.state.id)) return this.parkForLock(runner, held.key);
    // A newly arriving writer may not jump an earlier waiter for the same repository.
    const position = this.queuedIds.indexOf(runner.state.id);
    const earlier = position < 0 ? this.queuedIds : this.queuedIds.slice(0, position);
    const blockedByEarlier = earlier.some((id) => {
      const other = this.runners.get(id);
      const otherPath = other && this.waiting(other) ? this.repositoryPath(other) : undefined;
      return otherPath !== undefined && this.repositoryLocks.keyFor(otherPath) === key;
    });
    const lease = blockedByEarlier
      ? null
      : this.repositoryLocks.tryAcquire(repository, runner.state.id);
    if (lease) {
      this.heldLocks.set(runner.state.id, lease);
      this.auditQueue("lock.acquire", runner.state.id, { resource: key });
      return true;
    }
    return this.parkForLock(runner, key);
  }

  private beforeNode(runner: TaskRunner): boolean {
    return this.admitRepository(runner);
  }

  private onQueueStateChanged(taskId: string): void {
    const runner = this.runners.get(taskId);
    if (!runner) return;
    if (!runner.isRunning && runner.state.status !== "RUNNING") this.releaseLock(taskId);
    if (this.waiting(runner)) this.enqueue(runner);
    else {
      this.removeFromQueue(taskId);
      this.deps.tasks.setQueueMetadata(taskId, {
        order: null,
        queuedAt: null,
        waitingResource: null,
      });
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.scheduling || this.closing) return;
    this.scheduling = true;
    try {
      for (const id of this.heldLocks.keys()) {
        const runner = this.runners.get(id);
        if (!runner || this.shouldRelease(runner)) this.releaseLock(id);
      }
      let active = this.activeCount();
      if (!this.queuePaused)
        for (const taskId of [...this.queuedIds]) {
          const runner = this.runners.get(taskId);
          if (!runner || !this.waiting(runner)) {
            this.removeFromQueue(taskId);
            continue;
          }
          if (runner.isRunning || (!runner.pending && active >= this.maxConcurrentTasks)) continue;
          try {
            if (!this.admitRepository(runner)) continue;
            this.removeFromQueue(taskId);
            this.deps.tasks.setQueueMetadata(taskId, {
              order: null,
              queuedAt: null,
              waitingResource: null,
            });
            runner.queueState = "RUNNING";
            runner.persist();
            this.auditQueue("queue.schedule", taskId);
            // Lock-only admission preserves the existing human gate and never re-executes it.
            if (runner.pending) {
              queueMicrotask(() => runner.continueAutomationAtCheckpoint());
              continue;
            }
            active += 1;
            void runner.start().catch((err) => {
              log.error({ taskId, err }, "任务运行失败");
              runner.fsm.fail(err instanceof Error ? err.message : String(err));
              runner.persist();
              this.releaseLock(taskId);
              this.schedule();
            });
          } catch (err) {
            this.removeFromQueue(taskId);
            this.releaseLock(taskId);
            runner.fsm.fail(err instanceof Error ? err.message : String(err));
            runner.persist();
          }
        }
    } finally {
      this.scheduling = false;
      this.deps.onEvent("queue.changed", this.queueCounts());
      if (this.lockPoll) clearTimeout(this.lockPoll);
      this.lockPoll = undefined;
      const pendingRelease = [...this.heldLocks.keys()].some((id) => {
        const runner = this.runners.get(id);
        return !runner || this.shouldRelease(runner);
      });
      if (
        pendingRelease ||
        (!this.queuePaused &&
          this.queuedIds.some((id) => this.runners.get(id)?.queueState === "WAITING_LOCK"))
      ) {
        this.lockPoll = setTimeout(() => {
          this.lockPoll = undefined;
          this.schedule();
        }, 100);
        this.lockPoll.unref();
      }
    }
  }

  /**
   * 主进程启动时恢复未结束任务。带 pending 的任务保留人工检查点；
   * 协议 v1 的 RUNNING 检查点重新排队续跑；旧协议保持人工确认，未知副作用由 TaskEffects 拒绝重发。
   * 已中止和失败任务恢复为不自动执行的 live runner，流程页可继续提供“重试”操作。
   * 已持久化的 QUEUED 任务仍按 FIFO 重新占用并发槽。
   */
  restorePersisted(): void {
    for (const row of this.deps.tasks.listRecoverable()) {
      if (this.runners.has(row.id)) continue;
      if (row.phase === "DONE") continue;
      const isAborted = row.queue_state === "ABORTED";
      const isRetryableFailure = row.phase === "FAILED";
      const queueState = queueStateFromRow(row.queue_state);
      const pending = parsePending(row.pending_json);
      // 失败/中止任务不自动重跑，但恢复为暂停 runner，让流程页可以点击“重试”重新开始分析。
      if (!queueState && !isRetryableFailure && !isAborted) continue;
      const output = parseOutput(row.output_json);
      const needsManualContinue =
        !isRetryableFailure &&
        !isAborted &&
        (queueState === "RUNNING" || queueState === "WAITING_LOCK") &&
        !pending &&
        output.effectProtocolVersion !== 1;
      const restoredQueueState: QueueState =
        isRetryableFailure || isAborted
          ? "PAUSED_BY_USER"
          : needsManualContinue
            ? "PAUSED_BY_USER"
            : queueState === "RUNNING" &&
                (!pending || ((row.node_index ?? 0) >= 7 && (row.node_index ?? 0) <= 12))
              ? "QUEUED"
              : queueState!;
      const state = taskStateFromRow(row, restoredQueueState);
      if (!state) continue;
      if (isAborted) state.status = "ABORTED";
      const analysis = output.analysisWorkflow as JiraTaskAnalysisView | undefined;
      // Do not replay an admitted download or model call after owner failure. Persisted
      // pending approvals are safe to redisplay; N1 has no log/file or model effects.
      if (analysis?.version === 1 && !pending && !isAborted && !isRetryableFailure && state.nodeIndex >= 1) {
        if (state.nodeIndex === 2 && (analysis.status === "completed" || analysis.status === "blocked")) {
          state.phase = "DONE";
        } else {
          output.analysisWorkflow = { version: 1, status: "interrupted", reason: "宿主重启；没有可安全续跑的检查点，未重新下载或调用模型。" } satisfies JiraTaskAnalysisView;
          state.phase = "FAILED";
          state.status = "PAUSED";
        }
      }
      const runner = new TaskRunner(this.runnerDeps, state, {
        restored: true,
        output,
        pending,
        queueState: state.status === "PAUSED" ? "PAUSED_BY_USER" : restoredQueueState,
      });
      this.runners.set(state.id, runner);
      if (pending?.gate === "ROUTE_CONFIRM" && runner.pending === null && runner.state.status === "RUNNING") {
        runner.queueState = "QUEUED";
      }
      runner.persist();
      runner.completeRouteConfirmationReconciliation();
      runner.validateRestoredPendingPrivateLogArtifact();
      const requiresPreflight =
        analysis?.version !== 1 &&
        Boolean(this.runnerDeps.recoveryValidator) &&
        output.effectProtocolVersion === 1 &&
        (queueState === "QUEUED" || queueState === "RUNNING" || queueState === "WAITING_LOCK") &&
        !isRetryableFailure &&
        !isAborted &&
        !runner.isTerminalState;
      if (requiresPreflight) {
        const recoveryGeneration = runner.beginRecoveryValidation();
        if (recoveryGeneration !== null)
          this.trackRecovery(this.validateRecoveredRunner(runner, recoveryGeneration));
      } else if (this.waiting(runner)) {
        this.enqueue(runner);
      }
    }
    this.schedule();
  }

  private async validateRecoveredRunner(
    runner: TaskRunner,
    recoveryGeneration: number,
  ): Promise<void> {
    try {
      await this.runnerDeps.recoveryValidator?.verify(runner.recoveryCheckpoint());
      runner.completeRecoveryValidation(recoveryGeneration);
    } catch (error) {
      log.warn({ taskId: runner.state.id, error }, "任务恢复预检未通过");
      runner.blockRecovery(error, recoveryGeneration);
    } finally {
      this.schedule();
    }
  }

  private trackRecovery(flight: Promise<void>): void {
    this.recoveryFlights.add(flight);
    void flight.then(() => this.recoveryFlights.delete(flight), () => this.recoveryFlights.delete(flight));
  }

  // 创建任务前确保本地库已有该单（task_session 外键约束；缺失时远程兜底拉取）。
  async create(ticketKey: string, execution?: unknown): Promise<TaskRunner> {
    if (this.closing) throw new TypedError("E_TASK_STATE", "宿主正在安全关闭，不能创建任务");
    if (typeof ticketKey !== "string" || !ticketKey.trim() || ticketKey.length > 256) {
      throw new TypedError("E_VALIDATION", "无效工单 key");
    }
    if (this.creatingTickets.has(ticketKey)) throw new TypedError("E_CONFLICT", "工单任务正在创建，请勿重复启动");
    this.creatingTickets.add(ticketKey);
    try {
      return await this.createTask(ticketKey, execution);
    } finally {
      this.creatingTickets.delete(ticketKey);
    }
  }

  private async createTask(ticketKey: string, execution?: unknown): Promise<TaskRunner> {
    const executionOptions = parseTaskExecution(execution);
    const readOnly = executionOptions.mode === "analysis-only";
    let stableId: string | undefined;
    if (readOnly && executionOptions.commandId) {
      stableId = `analysis_${createHash("sha256").update(JSON.stringify([ticketKey, executionOptions.commandId])).digest("hex")}`;
      const live = this.runners.get(stableId);
      if (live) return live;
      const row = this.deps.tasks.get(stableId);
      const persisted = row && taskStateFromRow(row, row.queue_state === "ABORTED" ? "PAUSED_BY_USER" : undefined);
      if (row && persisted) {
        if (row.queue_state === "ABORTED") persisted.status = "ABORTED";
        return new TaskRunner(this.runnerDeps, persisted, { restored: true, output: parseOutput(row.output_json) });
      }
    }
    if (readOnly) {
      if (!/^[A-Z][A-Z0-9_]*-[1-9][0-9]*$/.test(ticketKey) || ticketKey.length > 120)
        throw new TypedError("E_VALIDATION", "无效的 Jira 工单号");
      if (!this.runnerDeps.readOnlyJiraAnalysis || !this.runnerDeps.jiraDownloadSkill) {
        throw new TypedError("E_TASK_STATE", "当前宿主未启用 Jira Agent 只读分析；未启动原任务流程。");
      }
    } else assertLocalAgentSourcesCurrent(this.runnerDeps, { ticketKey });
    if (!this.deps.tickets.get(ticketKey)) {
      // REST 实例优先；没配时退到 Jira MCP 取单，避免"只配了 MCP 就无法开始分析"。
      const source = this.deps.jira ?? this.deps.ticketSource;
      if (!source) {
        throw new TypedError(
          "E_NOT_FOUND",
          `本地无工单 ${ticketKey}，且未配置 Jira 实例或 Jira MCP：请先在“工单中心”导入该单，或到“设置”配置 Jira`,
        );
      }
      const t = await source.getIssue(ticketKey);
      if (this.closing) throw new TypedError("E_TASK_STATE", "宿主正在关闭，任务未创建");
      this.deps.upsertTicket(t);
    }
    const existing = this.byTicket(ticketKey);
    if (
      existing &&
      existing.state.phase !== "FAILED" &&
      existing.state.phase !== "DONE" &&
      existing.state.status !== "ABORTED"
    ) {
      throw new TypedError("E_CONFLICT", "工单已有任务在队列或运行中: " + existing.state.id);
    }
    if (existing?.isRunning)
      throw new TypedError("E_CONFLICT", "旧任务仍在等待节点结束: " + existing.state.id);
    const state = createTask(ticketKey);
    if (stableId) state.id = stableId;
    const automation = executionOptions.mode === "automatic" ? await captureTaskAutomation(
      state.id,
      executionOptions,
      this.runnerDeps.sourceRepositories?.() ?? [],
      this.runnerDeps.validationCommands?.() ?? [],
    ) : undefined;
    if (this.closing) throw new TypedError("E_TASK_STATE", "宿主正在关闭，任务未创建");
    if (existing) this.runners.delete(existing.state.id);
    const providerProfileSnapshot = readOnly ? undefined : this.runnerDeps.providerProfile?.capture();
    const runner = new TaskRunner(this.runnerDeps, state, {
      queueState: "QUEUED",
      ...(automation ? { automation } : {}),
      ...(readOnly ? { output: { analysisWorkflow: { version: 1, status: "pending" } satisfies JiraTaskAnalysisView } }
        : providerProfileSnapshot ? { output: { providerProfileSnapshot } } : {}),
    });
    this.runners.set(state.id, runner);
    if (providerProfileSnapshot) {
      const auditPayload = {
        taskId: state.id,
        snapshotId: providerProfileSnapshot.snapshotId,
        profileId: providerProfileSnapshot.profileId,
        profileRevision: providerProfileSnapshot.profileRevision,
        providerName: providerProfileSnapshot.providerName,
        model: providerProfileSnapshot.model,
        transport: providerProfileSnapshot.transport,
        runtime: providerProfileSnapshot.runtime,
        configHash: providerProfileSnapshot.configHash,
        externalDataBoundary: providerProfileSnapshot.externalDataBoundary,
        fallback: providerProfileSnapshot.fallback,
      };
      this.deps.audit.append({
        actor: "system",
        action: "provider.snapshot.captured",
        taskId: state.id,
        payload: auditPayload,
      });
      this.deps.onEvent(TOPICS.taskProviderProfileBoundary, auditPayload);
    }
    runner.persist();
    if (automation) {
      this.deps.audit.append({
        actor: "human", action: "automation.authorized", taskId: state.id,
        payload: { authorizationId: automation.id, policyHash: approvalPayloadHash(automation.policy), expiresAt: automation.expiresAt },
      });
    }
    this.enqueue(runner);
    this.schedule();
    return runner;
  }

  get(taskId: string): TaskRunner | undefined {
    return this.runners.get(taskId);
  }

  byTicket(key: string): TaskRunner | undefined {
    for (const r of this.runners.values()) {
      if (r.state.ticketKey === key) return r;
    }
    return undefined;
  }

  list(): TaskRunner[] {
    return [...this.runners.values()];
  }

  /** Stop admission first, then wait for in-flight nodes before releasing ownership. */
  async close(): Promise<void> {
    this.closing = true;
    if (this.lockPoll) clearTimeout(this.lockPoll);
    await Promise.all([...this.recoveryFlights]);
    await Promise.all([...this.runners.values()].map((runner) => runner.settleForShutdown()));
    for (const id of this.heldLocks.keys()) this.releaseLock(id);
  }
}

export function phaseIndexOf(phase: string): number {
  const i = LINEAR_PHASES.indexOf(phase as TaskPhase);
  return i >= 0 ? i : -1;
}
