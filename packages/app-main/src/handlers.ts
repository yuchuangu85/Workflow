import {
  createJiraRestProvider,
  createMcpToolAuthorizer,
  JIRA_REST_READ_TOOLS,
  SqliteMcpQuotaStore,
  type ConfirmMcpTool,
} from "./mcp-runtime";
// IPC handlers（S15/S14）：ticket.searchLocal / ticket.searchJira / app.getState + ticket 业务闭环。
// electron 注册为薄封装；纯函数 create*Handlers 供单测。
import { createHash, randomUUID } from "crypto";
import type { IpcMainHandlePort } from "./ipc-security";
import type { LocalAgentSourcePreflight } from "./task-runner";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  agentHome,
  ensureWorkspace,
  FileVault,
  SkillRootStore,
  workspacePaths,
  projectConfigFile,
} from "@jira/core-config";
import type {
  ProviderProfileSnapshotService,
  RepositoryConfig,
  Vault,
  VaultKeyProtector,
} from "@jira/core-config";
import {
  ApprovalDao,
  AuditWriter,
  CaseDao,
  decodeJson,
  encodeJson,
  FilterDao,
  localStatusPhases,
  openDatabase,
  PullStateDao,
  TaskDao,
  TaskLogDao,
  TicketDao,
  TicketSearch,
} from "@jira/core-storage";
import type {
  AuditRow,
  CaseCleanupCancellationResult,
  CaseCleanupConfirmationResult,
  CaseCleanupPlan,
  CaseCleanupPreview,
  FilterPresetRow,
  TaskSessionRow,
  TicketRow,
} from "@jira/core-storage";
import { JiraRestClient } from "@jira/jira-client";
import { compileJql } from "@jira/jira-client";
import type { JiraAttachment, JiraComment, JiraTicket } from "@jira/jira-client";
import {
  BUILTIN_SERVER_PRESETS,
  builtinPreset,
  endpointKey,
  isBuiltinServerId,
  McpConfigStore,
  McpManager,
  migrateHeaderSecrets,
  missingEndpoints,
  parseVaultRef,
  vaultEntriesOf,
} from "@jira/mcp-client";
import type {
  BuiltinEndpointField,
  BuiltinSecretField,
  McpConfig,
  McpMessageLogItem,
  McpServerConfig,
  TestConnectionResult,
} from "@jira/mcp-client";
import {
  filterFingerprint,
  toIpcError,
  TOPICS,
  TypedError,
  type FixWritePlan,
  type AgentInteraction,
} from "@jira/shared-ipc";
import { DEFAULT_REPORT_EXPORT_FORMAT, type ReportExportConfig, type ReportExportFormat } from "@jira/shared-ipc";
import type {
  CaseLibraryMetrics,
  DataLifecycleManualCleanupConfirmRequest,
  DataLifecycleManualCleanupKind,
  FilterCondition,
  FilterLogic,
  TaskQueueResponse,
  TaskQueueSnapshot,
  WorkflowReceiptPage,
  ExecutionReceipt,
  BusinessCapabilityIntent,
} from "@jira/shared-ipc";
import { createTransferThrottle, GateManager, JiraWorkflowService } from "@jira/task-core";
import type {
  ApprovalRecord,
  ApprovalStore,
  GateAuditRecord,
  PullPageResult,
  WalkOrderResult,
} from "@jira/task-core";
import { phaseIndexOf, TaskRegistry } from "./task-runner";
import { RuntimeTaskRecoveryValidator } from "./task-recovery";
import { createLogDownloadHandlers, readConfiguredDownloadRoot } from "./log-download-handlers";
import { createDataBackupHandlers } from "./data-backup-handlers";
import type { BackupExportResult } from "./data-backup-handlers";
import { bootstrapBuiltinCaseLibrary } from "./case-library";
import {
  createSourceIndexHandlers,
  registerSourceIndexIpcHandlers,
  type SourceIndexHandlers,
} from "./source-index-handlers";
import { RepoManager, SourceIndexService } from "@jira/source-index";
import { createToolboxSourceAndGitPorts } from "./toolbox-source-port";
import {
  createCaseToolboxStore,
  createTaskLogToolboxStore,
  createToolboxRuntime,
} from "./toolbox-runtime";
import { createApplicationScheduler } from "./scheduler-runtime";
import {
  composeLifecycleHosts,
  createAttachmentLifecycleAdapter,
  createAuditLifecycleAdapter,
  createCasesLifecycleAdapter,
  createDataLifecycleRuntime,
  createFileLifecycleHost,
  createPreferencesLifecycleAdapter,
  createSourceIndexLifecycleAdapter,
  createTicketLifecycleAdapter,
} from "./data-lifecycle-runtime";
import { loadAppConfig, readAppConfig, updateAppConfig } from "./app-config-store";
import { createConfigHandlers } from "./config-handlers";
import { writeStoredZip } from "./diagnostic-archive";
import {
  createUpgradeIpcHandlers,
  createUpgradeRuntime,
  type AuthorizeUpgrade,
  type PackageActivationPort,
} from "./upgrade-runtime";
import { createSchedulerIpcHandlers } from "./scheduler-ipc";
import { LogObservabilityService } from "./log-observability";
import { Aria2Downloader } from "./aria2-downloader";
import type { QueueCounts, QueueState, TaskRunner } from "./task-runner";
import { renderHtml, renderMarkdown } from "@jira/report-engine";
import { defaultReportFileName } from "@jira/report-engine";
import type { ReportData } from "@jira/report-engine";
import {
  defaultEmbedding,
  extractFeature,
  findDuplicates,
  findDuplicatesBatch,
} from "@jira/duplicate-detector";
import type { FindResult, TicketFeature } from "@jira/duplicate-detector";
import { redactObject, redactText } from "@jira/shared-telemetry";
import type { FileSink } from "@jira/shared-telemetry";
import {
  SkillStore,
  assertValidManifest,
  renderAndValidate,
  renderCommentTemplate,
  validateManifest,
  semanticValidate,
} from "@jira/skill-engine";
import type {
  RenderContext,
  SkillBindTo,
  SkillEntry,
  SkillLevel,
  SkillManifest,
} from "@jira/skill-engine";
import {
  JiraMcpConfigStore,
  JiraMcpTicketSource,
  type JiraMcpConfig,
  type JiraTicketSource,
} from "./jira-mcp-source";
import { AgentService } from "./agent-service";
import { AgentRunService, type AgentAdapter } from "./agent-run-service";
import { registerAgentRunHandlers } from "./agent-run-ipc";
import { createJiraFixEvidenceLoader } from "./jira-fix-evidence";
import { JiraFixConversationService } from "./jira-fix-conversation-service";
import {
  createJiraFixConversationAnswer,
  type ConversationModelApproval,
} from "./jira-fix-conversation-answer";
import {
  registerConversationHandlers,
  registerJiraFixHandlers,
  registerJiraFixWriteHandlers,
} from "./jira-fix-ipc";
import { loadWritePolicy, type BoundPolicy } from "./jira-fix-write-policy";
import { createJiraFixWriteRuntime } from "./jira-fix-write-runtime";
import { JiraFixWriteService } from "./jira-fix-write-service";
import { TaskJiraDelivery, type TaskDeliveryApproval } from "./task-jira-delivery";
import { createTaskReleaseRuntime } from "./task-release";
import { createTaskDeliveryAdapters, loadTaskDeliveryPolicy } from "./task-delivery-adapters";
import { createJiraFixLocalModel } from "./jira-fix-model";
import { activeJiraFixProfile, createJiraFixAdapter, JiraFixService } from "./jira-fix-service";
import { createDelegatedLogAnalysis, logAnalysisRuntime, selectLogAnalysisProfile } from "./task-jira-analysis";
import { TaskJiraRepair, type TaskRepairApproval, type TaskRepairView } from "./task-jira-repair";
import { createLegacyAgentPort } from "./legacy-agent-port";
import { projectTaskEffectReceipts } from "./legacy-effect-receipts";
import { createProductionAgentAdapters } from "./production-agent-adapters";
import { createManagerAgentAdapter, createProductionToolAgent } from "./production-tool-agent";
import { currentExternalOperationAuthority } from "./external-operations";
import { savedTaskLogLocation } from "./task-log-storage";
import {
  AgentSkillLoaderMcpProvider,
  LocalFirstSkillCatalogProvider,
  LocalSkillRootProvider,
} from "./agent-skill-catalog";
import {
  createConfiguredAgentToolLoop,
  createConfiguredAgentToolLoopFromFile,
  type ConfiguredAgentNativeTools,
} from "./configured-agent-tool-loop";
import { AiSettingsService, registerAiSettingsHandlers } from "./ai-settings";
import { TicketChatService, registerTicketChatHandlers } from "./ticket-chat";
import { JiraDownloadSkill } from "./jira-download-skill";
import { AppMainWorkflowGatewayRuntime } from "./workflow-gateway-runtime";
import { ensureBuiltinApplicationSkills } from "./builtin-application-skills";
import { createApplicationSkillServices } from "./application-skill-services";
import { ApplicationSkillImporter } from "./application-skill-import";
import {
  ApplicationSkillExecutionService,
  registerApplicationSkillExecutionHandlers,
} from "./application-skill-execution";
import {
  applicationSkillProviderStore,
  createApplicationSkillSdkProvider,
  saveApplicationSkillProvider,
} from "./application-skill-provider";
import { ExecValidationRunner, GitRepairWorkspace } from "./repair-runtime";
import type { AgentExecutionService, AgentToolLoopOptions } from "./agent-service";
import type { RepairWorkspace, ValidationCommand, ValidationRunner } from "./repair-runtime";

export interface SelectedAgentToolLoopResolution {
  currentSelectedId(): string | null;
  ownsProfile(id: unknown): id is string;
  create(profileId: string, configHash?: string): AgentToolLoopOptions | undefined;
}

/**
 * Resolve the host-owned Agent Tool Loop without weakening profile authority.
 * A persisted task snapshot wins; only a missing snapshot may consult the
 * current selected AI connection. Non-Workflow profiles retain the legacy
 * configured loop (if any) instead of borrowing their credentials.
 */
export function resolveSelectedAgentToolLoop(
  profile: { profileId: string; configHash?: string } | undefined,
  configuredToolLoop: AgentToolLoopOptions | undefined,
  resolution: SelectedAgentToolLoopResolution,
): AgentToolLoopOptions | undefined {
  if (profile && !resolution.ownsProfile(profile.profileId)) return configuredToolLoop;
  const profileId = profile?.profileId ?? resolution.currentSelectedId();
  if (!profileId) return configuredToolLoop;
  const loop = resolution.create(profileId, profile?.configHash);
  if (!loop) throw new TypedError("E_AUTH", "无法加载任务选定的 AI 连接");
  return loop;
}

export interface CaseLibraryHandlersDeps {
  cases: Pick<CaseDao, "metrics">;
  now?: () => string;
}

export function createCaseLibraryHandlers(deps: CaseLibraryHandlersDeps) {
  const now = deps.now ?? (() => new Date().toISOString());
  return {
    metrics(): CaseLibraryMetrics {
      return deps.cases.metrics(now());
    },
  };
}

export interface CaseCleanupHandlersDeps {
  cases: CaseDao;
  audit: Pick<AuditWriter, "append">;
  dataBackup: { export(): Promise<BackupExportResult> };
  createPlanId?: () => string;
  now?: () => string;
}

export type CaseCleanupCreateResult =
  { status: "created"; plan: CaseCleanupPlan } | { status: "backup_cancelled" };

function cleanupPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypedError("E_VALIDATION", "案例清理载荷必须是对象");
  }
  return payload as Record<string, unknown>;
}

function cleanupStaleDays(payload: unknown): number {
  const value = cleanupPayload(payload).staleDays;
  if (value === undefined) return 180;
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 3650) {
    throw new TypedError("E_VALIDATION", "案例清理 staleDays 必须是 1 到 3650 的整数");
  }
  return value as number;
}

function cleanupPlanId(payload: unknown): string {
  const value = cleanupPayload(payload).planId;
  if (typeof value !== "string" || !value.trim() || value.length > 200) {
    throw new TypedError("E_VALIDATION", "案例清理 planId 无效");
  }
  return value;
}

function cleanupError(error: unknown): { code: string; message: string } {
  const ipcError = toIpcError(error);
  return { code: ipcError.code, message: ipcError.message };
}

export function createCaseCleanupHandlers(deps: CaseCleanupHandlersDeps) {
  const now = deps.now ?? (() => new Date().toISOString());
  const createPlanId = deps.createPlanId ?? (() => `case-cleanup-${randomUUID()}`);
  const requirePlan = (planId: string): CaseCleanupPlan => {
    const plan = deps.cases.getCleanupPlan(planId);
    if (!plan) throw new TypedError("E_NOT_FOUND", "案例清理计划不存在: " + planId);
    return plan;
  };

  return {
    preview(payload: unknown): CaseCleanupPreview {
      try {
        const staleDays = cleanupStaleDays(payload);
        const preview = deps.cases.previewCleanup(now(), staleDays);
        deps.audit.append({
          actor: "ui",
          action: "case.cleanup.preview",
          payload: { staleDays },
          result: {
            status: "previewed",
            eligibleCount: preview.eligibleCount,
            inventoryDigest: preview.inventoryDigest,
          },
        });
        return preview;
      } catch (error) {
        deps.audit.append({
          actor: "ui",
          action: "case.cleanup.preview",
          result: { status: "failed", error: cleanupError(error) },
        });
        throw error;
      }
    },

    pending(): CaseCleanupPlan | null {
      return deps.cases.getPendingCleanupPlan() ?? null;
    },

    async create(payload: unknown): Promise<CaseCleanupCreateResult> {
      let staleDays: number | undefined;
      let backupPath: string | undefined;
      try {
        staleDays = cleanupStaleDays(payload);
        const backup = await deps.dataBackup.export();
        if (backup.canceled) {
          deps.audit.append({
            actor: "ui",
            action: "case.cleanup.create",
            payload: { staleDays },
            result: { status: "backup_cancelled" },
          });
          return { status: "backup_cancelled" };
        }
        if (typeof backup.path !== "string" || !backup.path.trim()) {
          throw new TypedError("E_INTERNAL", "完整数据备份未返回有效路径");
        }
        backupPath = backup.path;
        const plan = deps.cases.createCleanupPlan({ id: createPlanId(), now: now(), staleDays });
        deps.audit.append({
          actor: "ui",
          action: "case.cleanup.create",
          payload: { staleDays },
          result: {
            status: "created",
            planId: plan.id,
            eligibleCount: plan.eligibleCount,
            inventoryDigest: plan.inventoryDigest,
            backup: { location: backupPath },
          },
        });
        return { status: "created", plan };
      } catch (error) {
        deps.audit.append({
          actor: "ui",
          action: "case.cleanup.create",
          payload: { ...(staleDays === undefined ? {} : { staleDays }) },
          result: {
            status: "failed",
            error: cleanupError(error),
            ...(backupPath === undefined ? {} : { backup: { location: backupPath } }),
          },
        });
        throw error;
      }
    },

    confirm(payload: unknown): CaseCleanupConfirmationResult {
      let planId: string | undefined;
      try {
        const value = cleanupPayload(payload);
        planId = cleanupPlanId(value);
        if (value.confirmed !== true) {
          throw new TypedError("E_VALIDATION", "案例清理必须显式确认");
        }
        if (
          typeof value.inventoryDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(value.inventoryDigest)
        ) {
          throw new TypedError("E_VALIDATION", "案例清理 inventoryDigest 无效");
        }
        const plan = requirePlan(planId);
        if (value.inventoryDigest !== plan.inventoryDigest) {
          throw new TypedError("E_CONFLICT", "案例清理确认与待处理计划不匹配");
        }
        const result = deps.cases.confirmCleanupPlan(planId, now());
        deps.audit.append({
          actor: "ui",
          action: "case.cleanup.confirm",
          payload: { planId, inventoryDigest: value.inventoryDigest },
          result,
        });
        return result;
      } catch (error) {
        deps.audit.append({
          actor: "ui",
          action: "case.cleanup.confirm",
          payload: { ...(planId === undefined ? {} : { planId }) },
          result: { status: "failed", error: cleanupError(error) },
        });
        throw error;
      }
    },

    cancel(payload: unknown): CaseCleanupCancellationResult {
      let planId: string | undefined;
      try {
        planId = cleanupPlanId(payload);
        requirePlan(planId);
        const result = deps.cases.cancelCleanupPlan(planId, now());
        deps.audit.append({
          actor: "ui",
          action: "case.cleanup.cancel",
          payload: { planId },
          result,
        });
        return result;
      } catch (error) {
        deps.audit.append({
          actor: "ui",
          action: "case.cleanup.cancel",
          payload: { ...(planId === undefined ? {} : { planId }) },
          result: { status: "failed", error: cleanupError(error) },
        });
        throw error;
      }
    },
  };
}

export interface SearchResult {
  key: string;
  title: string;
  status: string | null;
  source: "local" | "jira";
  type?: string | null;
  priority?: string | null;
  assignee?: string | null;
  /** 供列表分组的规范本地任务分组，不承载展示文字。 */
  localStatus?: "active" | "human" | "done" | "failed" | null;
  /** 供本地状态徽标展示的精确任务相位/控制状态。 */
  localPhase?: string;
  localTaskStatus?: string;
  localQueueState?: string;
  updatedAt?: string;
}

export interface TicketTaskProjection {
  phase: string;
  status: string;
  queueState?: string;
  group: "active" | "human" | "done" | "failed";
}

export interface SearchHandlersDeps {
  search: TicketSearch;
  tickets: TicketDao;
  jiraMcp?: JiraTicketSource;
  /** 运行时/持久化任务状态的只读投影；工单查询不得改变队列或任务。 */
  taskByTicket?: (ticketKey: string) => TicketTaskProjection | undefined;
}

function quoteJqlValue(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function requiredProjectName(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypedError("E_VALIDATION", "拉取 Jira 工单必须输入模块名称");
  }
  return value.trim();
}

function optionalProjectName(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  return requiredProjectName(value);
}

function splitJqlOrder(jql: string): { core: string; order: string } {
  const match = /\s+ORDER\s+BY\s+[\s\S]+$/i.exec(jql.trim());
  if (!match || match.index === undefined) return { core: jql.trim(), order: "" };
  return {
    core: jql.trim().slice(0, match.index).trim(),
    order: match[0].trim(),
  };
}

function scopeJqlToProject(projectName: string | null, jql: string, defaultOrder: boolean): string {
  const { core, order } = splitJqlOrder(jql);
  if (!projectName) {
    const finalOrder = order || (defaultOrder ? "ORDER BY updated DESC" : "");
    return finalOrder ? `${core} ${finalOrder}`.trim() : core;
  }
  const projectClause = `project = ${quoteJqlValue(projectName)}`;
  const scoped = core.includes(projectClause)
    ? core
    : core
      ? `${projectClause} AND (${core})`
      : projectClause;
  const finalOrder = order || (defaultOrder ? "ORDER BY updated DESC" : "");
  return finalOrder ? `${scoped} ${finalOrder}` : scoped;
}

function appendJqlClause(jql: string, clause: string): string {
  const { core, order } = splitJqlOrder(jql);
  const next = core ? `(${core}) AND ${clause}` : clause;
  return order ? `${next} ${order}` : next;
}

function withLocalTaskStatus<
  T extends Omit<
    SearchResult,
    "localStatus" | "localPhase" | "localTaskStatus" | "localQueueState"
  >,
>(result: T, deps: SearchHandlersDeps): SearchResult {
  const task = deps.taskByTicket?.(result.key);
  if (!task) return result;
  return {
    ...result,
    localStatus: task.group,
    localPhase: task.phase,
    localTaskStatus: task.status,
    ...(task.queueState ? { localQueueState: task.queueState } : {}),
  };
}

export function createSearchHandlers(deps: SearchHandlersDeps) {
  return {
    /** 本地查询（IPC 契约 §5.3）：FTS 关键词 + 结构化条件过滤（S16 多条件筛选）。 */
    async searchLocal(payload: unknown): Promise<SearchResult[]> {
      const p = (payload ?? {}) as {
        query?: string;
        filter?: { conditions?: FilterCondition[]; logic?: FilterLogic };
      };
      const conditions = Array.isArray(p.filter?.conditions) ? p.filter.conditions : [];
      const logic: FilterLogic = p.filter?.logic === "OR" ? "OR" : "AND";
      let rows: TicketRow[];
      if (conditions.length > 0) {
        rows = deps.tickets.filter(conditions, logic, { limit: 500 }).rows;
      } else {
        rows = deps.tickets.list(500);
      }
      let keys: Set<string> | null = null;
      if (p.query) {
        keys = new Set(deps.search.search(p.query, 50).map((r) => r.key));
      }
      return rows
        .filter((r) => (keys ? keys.has(r.key) : true))
        .map((r) =>
          withLocalTaskStatus(
            {
              key: r.key,
              title: r.title,
              status: r.status,
              source: "local" as const,
              type: r.type,
              priority: r.priority,
              assignee: r.assignee,
              updatedAt: r.updated_at,
            },
            deps,
          ),
        );
    },
    async searchNaturalLanguage(payload: unknown): Promise<SearchResult[]> {
      const p = (payload ?? {}) as { query?: string; projectName?: string };
      if (!deps.jiraMcp) throw new TypedError("E_VALIDATION", "必须先在设置 > Jira MCP 完成配置");
      const query = p.query?.trim();
      if (!query) throw new TypedError("E_VALIDATION", "自然语言查询不能为空");
      const tickets = await deps.jiraMcp.searchNaturalLanguage(query, {
        projectKey: optionalProjectName(p.projectName) ?? undefined,
      });
      return tickets.map((t) =>
        withLocalTaskStatus(
          {
            key: t.key,
            title: t.title,
            status: t.status,
            source: "jira" as const,
            type: t.type,
            priority: t.priority,
            assignee: t.assignee,
            updatedAt: t.updatedAt,
          },
          deps,
        ),
      );
    },
    async searchJira(payload: unknown): Promise<SearchResult[]> {
      const p = (payload ?? {}) as {
        mode?: string;
        projectName?: string;
        jql?: string;
        conditions?: { text?: string };
      };
      if (!deps.jiraMcp) throw new TypedError("E_VALIDATION", "必须先在设置 > Jira MCP 完成配置");
      let tickets: JiraTicket[];
      if (p.mode === "jql") {
        const projectName = optionalProjectName(p.projectName);
        tickets = await deps.jiraMcp.search(scopeJqlToProject(projectName, p.jql ?? "", true));
      } else {
        const text = p.conditions?.text ?? "";
        tickets = await deps.jiraMcp.search('text ~ "' + text + '" ORDER BY updated DESC');
      }
      return tickets.map((t) =>
        withLocalTaskStatus(
          {
            key: t.key,
            title: t.title,
            status: t.status,
            source: "jira" as const,
            type: t.type,
            priority: t.priority,
            assignee: t.assignee,
            updatedAt: t.updatedAt,
          },
          deps,
        ),
      );
    },
  };
}

// —— S14 ticket 业务闭环 handlers（纯函数，供单测；electron 薄封装）——

function ticketToRow(t: JiraTicket): TicketRow {
  return {
    key: t.key,
    title: t.title,
    type: t.type,
    status: t.status,
    priority: t.priority,
    assignee: t.assignee,
    reporter: t.reporter,
    project: t.project,
    components: encodeJson(t.components),
    labels: encodeJson(t.labels),
    fix_versions: encodeJson(t.fixVersions),
    affects_versions: encodeJson(t.affectsVersions),
    description_md: t.descriptionMd,
    environment: t.environment,
    url: t.url,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
  };
}

export interface TicketHandlersDeps {
  tickets: TicketDao;
  /** 直接写操作拒绝也必须进入审计。 */
  audit?: AuditWriter;
  jiraMcp?: JiraTicketSource;
  jira?: JiraRestClient;
  workflow?: JiraWorkflowService;
  /** 读取 Jira 图片并返回给渲染进程的 data URI。 */
  imageFetch?: (url: string) => Promise<{ mimeType: string; bytes: Buffer }>;
  /** S16：增量拉取状态（条件指纹 → 游标/进度）。 */
  pullState?: PullStateDao;
  /** S16：收藏筛选器存储。 */
  filters?: FilterDao;
  /** S16：附件下载落盘根目录（ADR-014 默认 ~/Downloads/<JIRA-KEY>/）。 */
  downloadRoot?: string;
  /** 设置保存后的目录动态解析器。 */
  downloadRootResolver?: () => string;
  /** 大文件下载器（aria2 分片/续传）；缺省或二进制不可用时回退 Jira 流式下载。 */
  aria2?: AttachmentDownloader;
  /** Host-owned throughput ceiling shared by all attachment download paths. */
  attachmentDownloadBytesPerSecond?: () => number | undefined;
  /** 事件推送（ticket.pulled / task.progress）。 */
  onEvent?: (topic: string, payload: unknown) => void;
  /** Host-owned sanitized direct attachment target audit. */
  onEgress?: (event: {
    type: "download.egress";
    target: string;
    method: "GET";
    path: string;
  }) => void;
}

/** aria2 下载器最小契约（供 handler 依赖注入与单测替身）。 */
export interface AttachmentDownloader {
  isAvailable(): Promise<boolean>;
  download(req: {
    url: string;
    headers?: Record<string, string>;
    dir: string;
    filename: string;
    onProgress?: (p: { percent: number }) => void;
    maxBytesPerSecond?: number;
  }): Promise<{ path: string }>;
}

/** 设置页下载引擎状态（只读）：aria2 可用则分片/续传，不可用回退内存下载。 */
export interface DownloadEngineStatus {
  engine: "aria2" | "builtin";
  aria2Available: boolean;
  description: string;
}

export interface DownloadHandlersDeps {
  aria2?: AttachmentDownloader;
  /** 下载落盘根目录解析器（缺省 ~/Downloads）。 */
  downloadRootResolver?: () => string;
  /** Host-owned throughput ceiling shared by aria2 and builtin streaming downloads. */
  maxBytesPerSecond?: () => number | undefined;
  /** 进度事件推送（task.progress）。 */
  onEvent?: (topic: string, payload: unknown) => void;
  /** Host-owned sanitized direct-download target audit. */
  onEgress?: (event: {
    type: "download.egress";
    target: string;
    method: "GET";
    path: string;
  }) => void;
}

/** URL 文件名推断：取路径末段并做 basename 防穿越；空则回退到时间戳名。 */
function filenameFromUrl(rawUrl: string): string {
  try {
    const pathname = new URL(rawUrl).pathname;
    const last = decodeURIComponent(pathname.split("/").filter(Boolean).pop() ?? "");
    const safe = path.basename(last);
    if (safe && safe !== "." && safe !== "..") return safe;
  } catch {
    // 非法 URL 在 start 里已拦截，这里只兜底文件名。
  }
  return "download-" + Date.now().toString(36);
}

export function createDownloadHandlers(deps: DownloadHandlersDeps) {
  return {
    async engineStatus(): Promise<DownloadEngineStatus> {
      const aria2Available = deps.aria2 ? await deps.aria2.isAvailable().catch(() => false) : false;
      return aria2Available
        ? {
            engine: "aria2",
            aria2Available: true,
            description: "aria2 多连接分片下载，支持断点续传",
          }
        : {
            engine: "builtin",
            aria2Available: false,
            description: "内置有界流式下载（aria2 二进制不可用时仍按主机速率和大小上限落盘）",
          };
    },
    /**
     * 通用下载：直接吃任意 http(s) URL（如解析出的 log 地址），返回 jobId。
     * 进度经 task.progress 事件推送（phase: downloading/done/failed，percent 0~100，
     * done 时 message 为落盘绝对路径）。aria2 可用走分片/续传，否则回退有界流式下载。
     */
    start(payload: unknown): { jobId: string } {
      const p = (payload ?? {}) as {
        url?: unknown;
        filename?: unknown;
        dir?: unknown;
        headers?: unknown;
      };
      if (typeof p.url !== "string" || !p.url.trim()) {
        throw new TypedError("E_VALIDATION", "缺少下载 URL");
      }
      const url = p.url.trim();
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new TypedError("E_VALIDATION", "下载 URL 格式非法");
      }
      // 只允许 http(s)，挡掉 file:// 等本地路径注入。
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new TypedError("E_VALIDATION", "只支持 http/https 下载地址");
      }
      deps.onEgress?.({
        type: "download.egress",
        target: parsed.origin,
        method: "GET",
        path: parsed.pathname,
      });
      const filename =
        typeof p.filename === "string" && p.filename.trim()
          ? path.basename(p.filename.trim())
          : filenameFromUrl(url);
      const root =
        typeof p.dir === "string" && p.dir.trim()
          ? path.resolve(p.dir.trim())
          : (deps.downloadRootResolver?.() ?? path.join(os.homedir(), "Downloads"));
      const headers =
        p.headers && typeof p.headers === "object" && !Array.isArray(p.headers)
          ? (p.headers as Record<string, string>)
          : undefined;
      const aria2 = deps.aria2;
      const jobId = "dl_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
      const emit = (phase: string, percent: number, message: string): void =>
        deps.onEvent?.("task.progress", { jobId, phase, percent, message });

      void (async () => {
        try {
          emit("downloading", 0, "下载中");
          fs.mkdirSync(root, { recursive: true });
          const saved = path.join(root, filename);
          const maxBytesPerSecond = deps.maxBytesPerSecond?.();
          if (aria2 && (await aria2.isAvailable())) {
            await aria2.download({
              url,
              headers,
              dir: root,
              filename,
              ...(maxBytesPerSecond === undefined ? {} : { maxBytesPerSecond }),
              onProgress: ({ percent }) => emit("downloading", percent, "下载中"),
            });
          } else {
            const maxBytes = 2 * 1024 * 1024 * 1024;
            const resp = await fetch(url, headers ? { headers } : undefined);
            if (!resp.ok || !resp.body) {
              await resp.body?.cancel().catch(() => undefined);
              throw new TypedError("E_SERVER", "下载响应无效 HTTP " + resp.status);
            }
            const declaredLength = Number(resp.headers.get("content-length") ?? "");
            if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
              await resp.body.cancel().catch(() => undefined);
              throw new TypedError("E_PAYLOAD_TOO_LARGE", "下载超过 2 GiB 大小上限");
            }
            const temporary = path.join(root, `.download-${process.pid}-${randomUUID()}.part`);
            const writer = fs.createWriteStream(temporary, { flags: "wx", mode: 0o600 });
            const reader = resp.body.getReader();
            const throttle = createTransferThrottle({ maxBytesPerSecond });
            let total = 0;
            try {
              for (;;) {
                const chunk = await reader.read();
                if (chunk.done) break;
                total += chunk.value.byteLength;
                if (total > maxBytes) {
                  await reader.cancel();
                  throw new TypedError("E_PAYLOAD_TOO_LARGE", "下载超过 2 GiB 大小上限");
                }
                await throttle(chunk.value.byteLength);
                if (!writer.write(Buffer.from(chunk.value))) {
                  await new Promise<void>((resolve, reject) => {
                    writer.once("drain", resolve);
                    writer.once("error", reject);
                  });
                }
                const percent =
                  Number.isFinite(declaredLength) && declaredLength > 0
                    ? Math.min(100, Math.floor((total / declaredLength) * 100))
                    : 0;
                emit("downloading", percent, "下载中");
              }
              await new Promise<void>((resolve, reject) => {
                writer.once("error", reject);
                writer.end(resolve);
              });
              fs.renameSync(temporary, saved);
            } catch (error) {
              writer.destroy();
              fs.rmSync(temporary, { force: true });
              throw error;
            } finally {
              reader.releaseLock();
            }
          }
          emit("done", 100, saved);
        } catch (err) {
          emit("failed", 0, err instanceof Error ? err.message : String(err));
        }
      })();
      return { jobId };
    },
  };
}

/** IPC 契约 §5.3 ticket.get 的 TicketDetail（工单 + 附件元数据 + 评论）。 */
export interface TicketDetail extends JiraTicket {
  attachments: JiraAttachment[];
  comments: JiraComment[];
}

/** ticket.pull 响应：分页 + 拉取状态（UI §5.2 列表底部进度）。 */
export interface PullResult extends PullPageResult {
  stats: {
    fingerprint: string;
    totalFetched: number;
    finished: boolean;
  };
}

function requireMutationKey(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 512)
    throw new TypedError("E_VALIDATION", "Jira 写操作必须提供持久化的 idempotencyKey");
  return value;
}

const TICKET_ATTACHMENT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const JIRA_TICKET_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-[1-9][0-9]*$/;
const ATTACHMENT_STAGING_DIRECTORY = ".jira-attachment-staging";
const ATTACHMENT_PART_PREFIX = "download-";
const ATTACHMENT_PART_SUFFIX = ".part";
const ATTACHMENT_PART_STALE_MS = 60 * 60 * 1000;
const ATTACHMENT_PART_CLEANUP_LIMIT = 32;
const ATTACHMENT_PART_SCAN_LIMIT = 64;

type FileIdentity = Pick<fs.Stats, "dev" | "ino">;

interface TrustedAttachmentDestination {
  root: string;
  rootIdentity: FileIdentity;
  ticketDirectory: string;
  ticketDirectoryIdentity: FileIdentity;
  stagingDirectory: string;
  stagingDirectoryIdentity: FileIdentity;
  destination: string;
  staging: string;
}

function sameFileIdentity(actual: fs.Stats, expected: FileIdentity): boolean {
  return actual.dev === expected.dev && actual.ino === expected.ino;
}

function lstatIfExists(candidate: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function assertContained(root: string, candidate: string, label: string): void {
  const relative = path.relative(root, candidate);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new TypedError("E_VALIDATION", `${label}不在可信下载目录内`);
  }
}

function assertStableDirectory(directory: string, identity: FileIdentity, label: string): void {
  const stat = fs.lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory() || !sameFileIdentity(stat, identity)) {
    throw new TypedError("E_VALIDATION", `${label}不是可信的固定目录`);
  }
}

function canonicalAttachmentFilename(value: unknown): string {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new TypedError("E_VALIDATION", "Jira 附件文件名非法");
  }
  const filename = path.posix.basename(path.win32.basename(value));
  if (!filename || filename === "." || filename === ".." || Buffer.byteLength(filename) > 255) {
    throw new TypedError("E_VALIDATION", "Jira 附件文件名非法");
  }
  return filename;
}

function attachmentMetadataSize(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new TypedError("E_SERVER", "Jira 附件大小元数据无效，无法安全执行下载预算检查");
  }
  const size = value as number;
  if (size > TICKET_ATTACHMENT_MAX_BYTES) {
    throw new TypedError("E_PAYLOAD_TOO_LARGE", "Jira 附件超过 2 GiB 下载上限");
  }
  return size;
}

function removeStagingFile(destination: TrustedAttachmentDestination): void {
  try {
    assertStableDirectory(
      destination.stagingDirectory,
      destination.stagingDirectoryIdentity,
      "附件临时目录",
    );
    assertContained(destination.stagingDirectory, destination.staging, "附件临时路径");
    const stat = fs.lstatSync(destination.staging);
    if (stat.isFile() || stat.isSymbolicLink()) fs.rmSync(destination.staging, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
}

function cleanupStaleAttachmentParts(stagingDirectory: string, now = Date.now()): void {
  const directory = fs.opendirSync(stagingDirectory);
  let inspected = 0;
  let removed = 0;
  try {
    for (;;) {
      const entry = directory.readSync();
      if (
        !entry ||
        inspected >= ATTACHMENT_PART_SCAN_LIMIT ||
        removed >= ATTACHMENT_PART_CLEANUP_LIMIT
      ) {
        break;
      }
      inspected += 1;
      if (
        !entry.name.startsWith(ATTACHMENT_PART_PREFIX) ||
        !entry.name.endsWith(ATTACHMENT_PART_SUFFIX)
      ) {
        continue;
      }
      const candidate = path.join(stagingDirectory, entry.name);
      const stat = fs.lstatSync(candidate);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        now - stat.mtimeMs < ATTACHMENT_PART_STALE_MS
      ) {
        continue;
      }
      fs.rmSync(candidate, { force: true });
      removed += 1;
    }
  } finally {
    directory.closeSync();
  }
}

function prepareAttachmentDestination(
  configuredRoot: string,
  ticketKey: string,
  filename: string,
  jobId: string,
): TrustedAttachmentDestination {
  const lexicalRoot = path.resolve(configuredRoot);
  fs.mkdirSync(lexicalRoot, { recursive: true, mode: 0o700 });
  const lexicalRootStat = fs.lstatSync(lexicalRoot);
  if (lexicalRootStat.isSymbolicLink() || !lexicalRootStat.isDirectory()) {
    throw new TypedError("E_VALIDATION", "附件下载根目录必须是真实目录，不能是符号链接");
  }
  const root = fs.realpathSync.native(lexicalRoot);
  const rootStat = fs.lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new TypedError("E_VALIDATION", "附件下载根目录必须是真实目录，不能是符号链接");
  }

  const ticketDirectory = path.resolve(root, ticketKey);
  assertContained(root, ticketDirectory, "工单附件目录");
  const existingTicketDirectory = lstatIfExists(ticketDirectory);
  if (existingTicketDirectory) {
    if (existingTicketDirectory.isSymbolicLink() || !existingTicketDirectory.isDirectory()) {
      throw new TypedError("E_VALIDATION", "工单附件目录必须是真实目录，不能是符号链接");
    }
  } else {
    fs.mkdirSync(ticketDirectory, { mode: 0o700 });
  }
  const canonicalTicketDirectory = fs.realpathSync.native(ticketDirectory);
  assertContained(root, canonicalTicketDirectory, "工单附件目录");
  const ticketDirectoryStat = fs.lstatSync(canonicalTicketDirectory);
  if (ticketDirectoryStat.isSymbolicLink() || !ticketDirectoryStat.isDirectory()) {
    throw new TypedError("E_VALIDATION", "工单附件目录必须是真实目录，不能是符号链接");
  }

  const destination = path.resolve(canonicalTicketDirectory, filename);
  assertContained(canonicalTicketDirectory, destination, "附件目标路径");
  const existingDestination = lstatIfExists(destination);
  if (
    existingDestination &&
    (existingDestination.isSymbolicLink() || !existingDestination.isFile())
  ) {
    throw new TypedError("E_VALIDATION", "附件目标路径必须是普通文件，不能是符号链接");
  }

  const stagingDirectory = path.resolve(root, ATTACHMENT_STAGING_DIRECTORY);
  assertContained(root, stagingDirectory, "附件临时目录");
  const existingStagingDirectory = lstatIfExists(stagingDirectory);
  if (
    existingStagingDirectory &&
    (existingStagingDirectory.isSymbolicLink() || !existingStagingDirectory.isDirectory())
  ) {
    throw new TypedError("E_VALIDATION", "附件临时目录必须是真实目录，不能是符号链接");
  }
  if (!existingStagingDirectory) fs.mkdirSync(stagingDirectory, { mode: 0o700 });
  const canonicalStagingDirectory = fs.realpathSync.native(stagingDirectory);
  assertContained(root, canonicalStagingDirectory, "附件临时目录");
  const stagingDirectoryStat = fs.lstatSync(canonicalStagingDirectory);
  if (stagingDirectoryStat.isSymbolicLink() || !stagingDirectoryStat.isDirectory()) {
    throw new TypedError("E_VALIDATION", "附件临时目录必须是真实目录，不能是符号链接");
  }
  fs.chmodSync(canonicalStagingDirectory, 0o700);

  cleanupStaleAttachmentParts(canonicalStagingDirectory);
  const staging = path.join(
    canonicalStagingDirectory,
    `${ATTACHMENT_PART_PREFIX}${jobId}-${randomUUID()}${ATTACHMENT_PART_SUFFIX}`,
  );
  assertContained(canonicalStagingDirectory, staging, "附件临时路径");
  return {
    root,
    rootIdentity: rootStat,
    ticketDirectory: canonicalTicketDirectory,
    ticketDirectoryIdentity: ticketDirectoryStat,
    stagingDirectory: canonicalStagingDirectory,
    stagingDirectoryIdentity: stagingDirectoryStat,
    destination,
    staging,
  };
}

function publishAttachment(destination: TrustedAttachmentDestination): void {
  assertStableDirectory(destination.root, destination.rootIdentity, "附件下载根目录");
  assertStableDirectory(
    destination.ticketDirectory,
    destination.ticketDirectoryIdentity,
    "工单附件目录",
  );
  assertStableDirectory(
    destination.stagingDirectory,
    destination.stagingDirectoryIdentity,
    "附件临时目录",
  );
  const stagingStat = fs.lstatSync(destination.staging);
  if (stagingStat.isSymbolicLink() || !stagingStat.isFile()) {
    throw new TypedError("E_VALIDATION", "附件临时文件不是可信普通文件");
  }
  if (stagingStat.size > TICKET_ATTACHMENT_MAX_BYTES) {
    throw new TypedError("E_PAYLOAD_TOO_LARGE", "Jira 附件超过 2 GiB 下载上限");
  }
  const canonicalStaging = fs.realpathSync.native(destination.staging);
  assertContained(destination.stagingDirectory, canonicalStaging, "附件临时路径");
  const existingDestination = lstatIfExists(destination.destination);
  if (
    existingDestination &&
    (existingDestination.isSymbolicLink() || !existingDestination.isFile())
  ) {
    throw new TypedError("E_VALIDATION", "附件目标路径必须是普通文件，不能是符号链接");
  }
  fs.chmodSync(destination.staging, 0o600);
  fs.renameSync(destination.staging, destination.destination);
}

async function streamTicketAttachmentToStaging(
  jira: JiraRestClient,
  attachmentId: string,
  staging: string,
  maxBytesPerSecond?: number,
): Promise<void> {
  const downloadAttachmentStream = jira.downloadAttachmentStream;
  if (typeof downloadAttachmentStream !== "function") {
    throw new TypedError("E_SERVER", "Jira 客户端不支持附件流式下载");
  }

  const response = await downloadAttachmentStream.call(jira, attachmentId, {
    maxBytes: TICKET_ATTACHMENT_MAX_BYTES,
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    throw new TypedError("E_SERVER", `Jira 附件流响应无效（HTTP ${response.status}）`);
  }
  const declaredLength = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredLength) && declaredLength > TICKET_ATTACHMENT_MAX_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw new TypedError("E_PAYLOAD_TOO_LARGE", "Jira 附件超过 2 GiB 下载上限");
  }

  const reader = response.body.getReader();
  const writer = fs.createWriteStream(staging, { flags: "wx", mode: 0o600 });
  const throttle = createTransferThrottle({ maxBytesPerSecond });
  const writerFailed = new Promise<never>((_resolve, reject) => writer.once("error", reject));
  let total = 0;
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), writerFailed]);
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > TICKET_ATTACHMENT_MAX_BYTES) {
        throw new TypedError("E_PAYLOAD_TOO_LARGE", "Jira 附件超过 2 GiB 下载上限");
      }
      await throttle(chunk.value.byteLength);
      if (!writer.write(Buffer.from(chunk.value))) {
        await Promise.race([
          new Promise<void>((resolve) => writer.once("drain", resolve)),
          writerFailed,
        ]);
      }
    }
    await Promise.race([new Promise<void>((resolve) => writer.end(resolve)), writerFailed]);
    if (!writer.closed) {
      await Promise.race([
        new Promise<void>((resolve) => writer.once("close", resolve)),
        writerFailed,
      ]);
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    writer.destroy();
    if (!writer.closed) {
      await new Promise<void>((resolve) => writer.once("close", resolve));
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
}

export function createTicketHandlers(deps: TicketHandlersDeps) {
  const requireWorkflow = (): JiraWorkflowService => {
    if (!deps.workflow) throw new TypedError("E_AUTH", "未配置 Jira 实例或凭证");
    return deps.workflow;
  };
  return {
    receipt(payload: unknown): ExecutionReceipt<BusinessCapabilityIntent> | null {
      if (!payload || typeof payload !== "object" || Array.isArray(payload))
        throw new TypedError("E_VALIDATION", "Jira 回执查询载荷必须是对象");
      const p = payload as Record<string, unknown>;
      if (
        Object.keys(p).some((key) => key !== "idempotencyKey") ||
        typeof p.idempotencyKey !== "string" ||
        !p.idempotencyKey.trim() ||
        p.idempotencyKey.length > 1024
      )
        throw new TypedError("E_VALIDATION", "Jira 回执查询只接受有效 idempotencyKey");
      return requireWorkflow().operationReceipt(p.idempotencyKey);
    },
    async imageFetch(payload: unknown): Promise<{ mimeType: string; dataUri: string }> {
      const p = (payload ?? {}) as { url?: unknown };
      if (typeof p.url !== "string" || !p.url.trim()) {
        throw new TypedError("E_VALIDATION", "缺少图片地址");
      }
      if (!deps.imageFetch) throw new TypedError("E_AUTH", "未配置 Jira 图片访问");
      const image = await deps.imageFetch(p.url.trim());
      return {
        mimeType: image.mimeType,
        dataUri: `data:${image.mimeType};base64,${image.bytes.toString("base64")}`,
      };
    },
    /** 工单详情（IPC 契约 §5.3）：本地字段 + 远程附件元数据/评论 enrich。 */
    async get(payload: unknown): Promise<TicketDetail> {
      const p = (payload ?? {}) as { key?: string };
      if (!p.key) throw new TypedError("E_VALIDATION", "缺少工单 key");
      const local = deps.tickets.get(p.key);
      if (local) {
        const base: JiraTicket = {
          key: local.key,
          title: local.title,
          type: local.type,
          status: local.status,
          priority: local.priority,
          assignee: local.assignee,
          reporter: local.reporter,
          project: local.project,
          components: decodeJson<string[]>(local.components),
          labels: decodeJson<string[]>(local.labels),
          fixVersions: decodeJson<string[]>(local.fix_versions),
          affectsVersions: decodeJson<string[]>(local.affects_versions),
          descriptionMd: local.description_md ?? "",
          environment: local.environment,
          url: local.url ?? "",
          createdAt: local.created_at,
          updatedAt: local.updated_at,
        };
        if (!deps.jiraMcp && !deps.jira) return { ...base, attachments: [], comments: [] };
        // 远程 enrich（附件元数据/评论；单条失败不阻断详情）。
        const [remote, attachments, comments] = await Promise.all([
          deps.jiraMcp?.getIssue(p.key).catch(() => null) ?? Promise.resolve(null),
          deps.jira?.listAttachments(p.key).catch(() => []) ?? Promise.resolve([]),
          deps.jira?.listComments(p.key).catch(() => []) ?? Promise.resolve([]),
        ]);
        if (remote) deps.tickets.upsert(ticketToRow(remote));
        return { ...(remote ?? base), attachments, comments };
      }
      if (!deps.jiraMcp) throw new TypedError("E_VALIDATION", "必须先在设置 > Jira MCP 完成配置");
      const [remote, attachments, comments] = await Promise.all([
        deps.jiraMcp.getIssue(p.key),
        deps.jira?.listAttachments(p.key).catch(() => []) ?? Promise.resolve([]),
        deps.jira?.listComments(p.key).catch(() => []) ?? Promise.resolve([]),
      ]);
      deps.tickets.upsert(ticketToRow(remote));
      return { ...remote, attachments, comments };
    },
    /** 增量拉取（UI §5.2）：条件/筛选器 → JQL → 单页游标 → 本地库 + 游标状态持久化。 */
    async pull(payload: unknown): Promise<PullResult> {
      const p = (payload ?? {}) as {
        projectName?: string;
        jql?: string;
        filterId?: string;
        conditions?: FilterCondition[];
        logic?: FilterLogic;
        cursor?: number;
        pageSize?: number;
        reset?: boolean;
      };
      if (!deps.jiraMcp) throw new TypedError("E_VALIDATION", "必须先在设置 > Jira MCP 完成配置");
      const projectName = requiredProjectName(p.projectName);
      let conditions = Array.isArray(p.conditions) ? p.conditions : [];
      const logic: FilterLogic = p.logic === "OR" ? "OR" : "AND";
      if (p.filterId) {
        if (!deps.filters) throw new TypedError("E_VALIDATION", "筛选器存储未初始化");
        const preset = deps.filters.get(p.filterId);
        if (!preset) throw new TypedError("E_NOT_FOUND", "筛选器不存在: " + p.filterId);
        conditions = decodeJson<FilterCondition[]>(preset.conditions);
      }
      const fingerprint = `${projectName}:${p.filterId ?? filterFingerprint(conditions, logic)}`;
      let jql = p.jql;
      if (!jql) {
        const compiled = compileJql(conditions, logic);
        jql = compiled.jql ?? ""; // 全条件本地专属时全量拉取
      }
      jql = scopeJqlToProject(projectName, jql, false);
      let state = deps.pullState?.get(fingerprint);
      if (p.reset) {
        deps.pullState?.delete(fingerprint);
        state = undefined;
      }
      let cursor = p.cursor;
      if (cursor === undefined) {
        if (state && !state.finished) {
          cursor = state.cursor; // 未完成：接上次游标（验收：二次拉取接上次游标）
        } else {
          cursor = 0;
          // 已完成的历史条件集：增量拉取变更单（updated >= 上次完成时间）。
          if (state?.last_updated_at) {
            jql = appendJqlClause(jql, `updated >= "${state.last_updated_at}"`);
          }
        }
      }
      const pageSize = Math.min(p.pageSize ?? 50, 50);
      const page = await deps.jiraMcp.searchPage(jql, { startAt: cursor, maxResults: pageSize });
      for (const t of page.issues) deps.tickets.upsert(ticketToRow(t));
      const finished = page.isLast;
      const nextCursor = finished ? null : page.startAt + page.issues.length;
      const totalFetched = (state?.total_fetched ?? 0) + page.issues.length;
      deps.pullState?.upsert({
        fingerprint,
        cursor: nextCursor ?? 0,
        last_updated_at: finished ? new Date().toISOString() : (state?.last_updated_at ?? null),
        total_fetched: totalFetched,
        finished: finished ? 1 : 0,
      });
      deps.onEvent?.("ticket.pulled", { cursor: nextCursor, count: page.issues.length });
      return {
        issues: page.issues,
        nextCursor,
        total: page.total,
        stats: { fingerprint, totalFetched, finished },
      };
    },
    /** 导入指定单号到本地库（ticket.import）。 */
    async import(payload: unknown): Promise<{ imported: string[]; failed: string[] }> {
      const p = (payload ?? {}) as { keys?: string[] };
      if (!deps.jiraMcp) throw new TypedError("E_VALIDATION", "必须先在设置 > Jira MCP 完成配置");
      const keys = Array.isArray(p.keys)
        ? p.keys.filter((k): k is string => typeof k === "string")
        : [];
      const imported: string[] = [];
      const failed: string[] = [];
      for (const key of keys) {
        try {
          const t = await deps.jiraMcp.getIssue(key);
          deps.tickets.upsert(ticketToRow(t));
          imported.push(key);
        } catch {
          failed.push(key);
        }
      }
      return { imported, failed };
    },
    /** 附件下载长任务（IPC 契约 §5.3）：jobId + task.progress 进度事件。 */
    async attachmentDownload(payload: unknown): Promise<{ jobId: string }> {
      const p = (payload ?? {}) as { key?: unknown; attachmentId?: unknown };
      if (typeof p.key !== "string" || typeof p.attachmentId !== "string") {
        throw new TypedError("E_VALIDATION", "缺少工单 key 或附件 id");
      }
      const ticketKey = p.key;
      const attachmentId = p.attachmentId;
      if (!JIRA_TICKET_KEY_PATTERN.test(ticketKey)) {
        throw new TypedError("E_VALIDATION", "工单 key 必须是 canonical Jira key");
      }
      if (!attachmentId.trim()) {
        throw new TypedError("E_VALIDATION", "缺少工单 key 或附件 id");
      }
      if (!deps.jira) throw new TypedError("E_AUTH", "未配置 Jira 实例或凭证");
      const jobId = "dl_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
      const configuredRoot =
        deps.downloadRootResolver?.() ?? deps.downloadRoot ?? path.join(os.homedir(), "Downloads");
      const jira = deps.jira;
      const aria2 = deps.aria2;
      void (async () => {
        let trustedDestination: TrustedAttachmentDestination | undefined;
        try {
          deps.onEvent?.("task.progress", {
            jobId,
            phase: "downloading",
            percent: 0,
            message: "下载附件中",
          });
          const attachments = await jira.listAttachments(ticketKey);
          const attachment = attachments.find((candidate) => candidate.id === attachmentId);
          if (!attachment) {
            throw new TypedError("E_VALIDATION", "附件 id 不属于所请求的 Jira 工单");
          }
          attachmentMetadataSize(attachment.size);
          const filename = canonicalAttachmentFilename(attachment.filename);
          trustedDestination = prepareAttachmentDestination(
            configuredRoot,
            ticketKey,
            filename,
            jobId,
          );
          const maxBytesPerSecond = deps.attachmentDownloadBytesPerSecond?.();

          if (aria2 && (await aria2.isAvailable())) {
            const stagingHandle = fs.openSync(trustedDestination.staging, "wx", 0o600);
            fs.closeSync(stagingHandle);
            const { url, headers } = await jira.attachmentDownloadDescriptor(attachmentId);
            try {
              const parsed = new URL(url);
              deps.onEgress?.({
                type: "download.egress",
                target: parsed.origin,
                method: "GET",
                path: parsed.pathname,
              });
            } catch {
              throw new TypedError("E_VALIDATION", "附件下载地址无效");
            }
            await aria2.download({
              url,
              headers,
              dir: trustedDestination.stagingDirectory,
              filename: path.basename(trustedDestination.staging),
              ...(maxBytesPerSecond === undefined ? {} : { maxBytesPerSecond }),
              onProgress: ({ percent }) =>
                deps.onEvent?.("task.progress", {
                  jobId,
                  phase: "downloading",
                  percent,
                  message: "下载附件中",
                }),
            });
          } else {
            await streamTicketAttachmentToStaging(
              jira,
              attachmentId,
              trustedDestination.staging,
              maxBytesPerSecond,
            );
          }
          publishAttachment(trustedDestination);
          deps.onEvent?.("task.progress", {
            jobId,
            phase: "done",
            percent: 100,
            message: trustedDestination.destination,
          });
        } catch (err) {
          if (trustedDestination) removeStagingFile(trustedDestination);
          deps.onEvent?.("task.progress", {
            jobId,
            phase: "failed",
            percent: 0,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      return { jobId };
    },
    /** 刷新单条状态：远程回查并更新本地。 */
    async refreshStatus(payload: unknown): Promise<JiraTicket> {
      const p = (payload ?? {}) as { key?: string };
      if (!p.key) throw new TypedError("E_VALIDATION", "缺少工单 key");
      if (!deps.jiraMcp) throw new TypedError("E_VALIDATION", "必须先在设置 > Jira MCP 完成配置");
      const remote = await deps.jiraMcp.getIssue(p.key);
      deps.tickets.upsert(ticketToRow(remote));
      return remote;
    },
    /**
     * 走单只能由 TaskRunner 的 N16 在当前任务上下文中执行。
     * 保留 channel 仅为兼容旧 Renderer，任何直接 IPC 调用均 fail-closed。
     */
    async transition(payload: unknown): Promise<WalkOrderResult> {
      void payload;
      deps.audit?.append({
        actor: "ipc",
        action: "approval.failed",
        payload: { reason: "direct_transition_ipc_bypass" },
      });
      throw new TypedError("E_GATE_REQUIRED", "Jira transition 必须通过任务审批门禁执行");
    },
    /** 评论回写（只增）。 */
    async comment(payload: unknown): Promise<{ commentId: string }> {
      const p = (payload ?? {}) as { key?: string; body?: string; idempotencyKey?: string };
      if (!p.key || typeof p.body !== "string") {
        throw new TypedError("E_VALIDATION", "缺少工单 key 或评论内容");
      }
      return requireWorkflow().comment(p.key, p.body, {
        idempotencyKey: requireMutationKey(p.idempotencyKey),
      });
    },
    /** 克隆创建新单（create_issue 兜底）。 */
    async clone(payload: unknown): Promise<{ key: string; sourceKey: string }> {
      const p = (payload ?? {}) as {
        sourceKey?: string;
        overrides?: Record<string, unknown>;
        idempotencyKey?: string;
      };
      if (!p.sourceKey) throw new TypedError("E_VALIDATION", "缺少源工单 key");
      return requireWorkflow().clone(p.sourceKey, p.overrides ?? {}, {
        idempotencyKey: requireMutationKey(p.idempotencyKey),
      });
    },
    /** 重复确认/关联：relation=duplicate 时 fromKey duplicates toKey。 */
    async duplicateConfirm(payload: unknown): Promise<{ ok: true }> {
      const p = (payload ?? {}) as {
        fromKey?: string;
        toKey?: string;
        relation?: string;
        idempotencyKey?: string;
      };
      if (!p.fromKey || !p.toKey) throw new TypedError("E_VALIDATION", "缺少链接两端工单 key");
      const wf = requireWorkflow();
      const opts = { idempotencyKey: requireMutationKey(p.idempotencyKey) };
      if (p.relation === "relates") return wf.relate(p.fromKey, p.toKey, opts);
      if (p.relation === "duplicate") return wf.markDuplicate(p.fromKey, p.toKey, opts);
      // 默认重复（渠道契约 duplicateConfirm 主语义）。
      return wf.markDuplicate(p.fromKey, p.toKey, opts);
    },
  };
}

// —— S16 收藏筛选器 handlers（IPC 契约 §5.5 filter.*）——
export interface FilterHandlersDeps {
  filters: FilterDao;
}

interface FilterPresetJson {
  id?: string;
  name?: string;
  logic?: string;
  conditions?: FilterCondition[];
}

export function createFilterHandlers(deps: FilterHandlersDeps) {
  return {
    save(payload: unknown): { filterId: string } {
      const p = (payload ?? {}) as {
        name?: string;
        conditions?: FilterCondition[];
        logic?: FilterLogic;
      };
      if (!p.name) throw new TypedError("E_VALIDATION", "缺少筛选器名称");
      if (!Array.isArray(p.conditions)) throw new TypedError("E_VALIDATION", "缺少条件列表");
      const existing = deps.filters.list().find((f) => f.name === p.name);
      const id =
        existing?.id ??
        "flt_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
      deps.filters.upsert({
        id,
        name: p.name,
        logic: p.logic === "OR" ? "OR" : "AND",
        conditions: encodeJson(p.conditions),
        updated_at: new Date().toISOString(),
      });
      return { filterId: id };
    },
    list(): FilterPresetRow[] {
      return deps.filters.list();
    },
    delete(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { filterId?: string };
      if (!p.filterId) throw new TypedError("E_VALIDATION", "缺少筛选器 id");
      deps.filters.delete(p.filterId);
      return { ok: true };
    },
    /** 导出备份（全部或指定 id，JSON）。 */
    export(payload: unknown): string {
      const p = (payload ?? {}) as { filterIds?: string[] };
      const rows = deps.filters.list();
      const selected =
        p.filterIds && p.filterIds.length > 0
          ? rows.filter((r) => p.filterIds?.includes(r.id))
          : rows;
      return JSON.stringify(
        { version: 1, exportedAt: new Date().toISOString(), filters: selected },
        null,
        2,
      );
    },
    /** 导入恢复：同名/同 id 冲突逐项列冲突清单（跳过，不覆盖）。 */
    import(payload: unknown): { imported: number; conflicts: Array<{ name: string }> } {
      const p = (payload ?? {}) as { content?: string };
      if (!p.content) throw new TypedError("E_VALIDATION", "缺少备份内容");
      let parsed: { filters?: FilterPresetJson[] };
      try {
        parsed = JSON.parse(p.content) as { filters?: FilterPresetJson[] };
      } catch {
        throw new TypedError("E_VALIDATION", "筛选器备份格式无效");
      }
      const incoming = Array.isArray(parsed.filters) ? parsed.filters : [];
      const existing = deps.filters.list();
      let imported = 0;
      const conflicts: Array<{ name: string }> = [];
      for (const f of incoming) {
        const name = typeof f.name === "string" ? f.name : "";
        // conditions 兼容两种形态：本工具导出的 JSON 字符串 / 外部备份的条件数组。
        let conds: FilterCondition[];
        if (typeof f.conditions === "string") {
          try {
            conds = decodeJson<FilterCondition[]>(f.conditions);
          } catch {
            continue;
          }
        } else if (Array.isArray(f.conditions)) {
          conds = f.conditions;
        } else {
          continue;
        }
        if (!name || !Array.isArray(conds)) continue;
        const clash = existing.some((x) => x.name === name || (f.id && x.id === f.id));
        if (clash) {
          conflicts.push({ name });
          continue;
        }
        deps.filters.upsert({
          id:
            typeof f.id === "string" && f.id
              ? f.id
              : "flt_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8),
          name,
          logic: f.logic === "OR" ? "OR" : "AND",
          conditions: encodeJson(conds),
          updated_at: new Date().toISOString(),
        });
        imported += 1;
      }
      return { imported, conflicts };
    },
  };
}

// —— S17 任务域 handlers（IPC 契约 §5.4 task.*）——
export interface TaskHandlersDeps {
  registry: TaskRegistry;
  tasks: TaskDao;
  audit: AuditWriter;
  /** 任务中心列表要显示工单标题与 Jira 状态（UI §8.1 双徽标）。 */
  tickets?: TicketDao;
}

export interface TaskRecordView {
  id: number;
  ts: string;
  actor: string;
  text: string;
}

/** Durable audit-event page used by the task detail timeline. */
export interface TaskTimelinePage {
  items: TaskRecordView[];
  nextCursor: number;
  highWatermark: number;
}

export interface TaskView {
  taskId: string;
  ticketKey: string;
  phase: string;
  status: string;
  /** 调度状态：QUEUED/RUNNING/PAUSED_BY_USER；兼容旧归档行。 */
  queueState?: QueueState;
  nodeIndex: number;
  updatedAt: string;
  lastError?: string;
  /** Desktop IPC only; omitted from external task projections and Agent evidence. */
  logLocation?: { directory: string; temporary: boolean } | null;
  output: Record<string, unknown>;
  pending: { approvalId: string; gate: string; payload: unknown } | null;
  /** 任务中心分组（UI §5 分组 / §8.1 徽标）：active/human/done/failed。 */
  group: TaskGroup;
  /**
   * 是否有可操作的内存 runner。主进程重启后可安全恢复的任务（包括失败/中止任务）为 true。
   */
  live: boolean;
  /** 工单标题与 Jira 状态（有 TicketDao 时补齐，缺失不影响列表渲染）。 */
  ticketTitle?: string;
  jiraStatus?: string;
}

/** 任务中心分组标签，与 core-storage 的 localStatusPhases 同源。 */
export type TaskGroup = "active" | "human" | "done" | "failed";

/**
 * 相位 → 分组。localStatusPhases 是列表页本地状态筛选的既有映射，
 * 这里复用它，避免任务中心和工单列表对同一个相位给出不同分组。
 */
export function taskGroupOf(phase: string, status?: string, hasPending = false): TaskGroup {
  // 终态优先：旧归档数据即使残留 pending，也不能从“已完成/失败”倒退回待人工。
  if (status === "ABORTED" || phase === "DONE") return "done";
  if (phase === "FAILED") return "failed";
  // 任何待人工门禁都应进入“待人工”，即使流程相位仍停在 FETCHED。
  if (hasPending) return "human";
  for (const group of ["active", "human", "done", "failed"] as const) {
    if ((localStatusPhases(group) ?? []).includes(phase)) return group;
  }
  return "active";
}

function auditRecordText(row: AuditRow): string {
  if (row.action === "task.retry.started") return "重新开始分析（保留此前记录）";
  try {
    const payload = JSON.parse(row.payload) as {
      node?: unknown;
      gate?: unknown;
      reason?: unknown;
      mode?: unknown;
      decision?: unknown;
    };
    if (typeof payload.node === "string") {
      if (row.action === "node.started") return `${payload.node} 开始`;
      if (row.action === "node.finished") return `${payload.node} 完成`;
      if (row.action === "jira.analysis.progress") {
        const analysis = payload as { stage?: string; status?: string };
        return `Jira Agent ${analysis.stage ?? analysis.status ?? "analysis"}`;
      }
      return payload.node;
    }
    if (typeof payload.gate === "string") return `${row.action}：${payload.gate}`;
    if (typeof payload.reason === "string") return payload.reason;
    if (typeof payload.mode === "string") return `${row.action}：${payload.mode}`;
    if (typeof payload.decision === "string") return `${row.action}：${payload.decision}`;
  } catch {
    // 损坏的审计 payload 仍回退到动作名，保证记录流可读。
  }
  return row.action;
}

export function taskRecordView(row: AuditRow): TaskRecordView {
  return { id: row.id, ts: row.ts, actor: row.actor, text: auditRecordText(row) };
}

function taskRecords(audit: AuditWriter, taskId: string): TaskRecordView[] {
  // Compatibility endpoint: records remain chronological while the cursor API powers live replay.
  return audit.query({ taskId, limit: 500 }).reverse().map(taskRecordView);
}

export function taskTimeline(
  audit: AuditWriter,
  taskId: string,
  options: { afterId?: number; limit?: number } = {},
): TaskTimelinePage {
  const page = audit.timeline(taskId, options);
  return {
    items: page.rows.map(taskRecordView),
    nextCursor: page.nextCursor,
    highWatermark: page.highWatermark,
  };
}

/** Broadcast only rows that are already durable, preserving audit id as the replay cursor. */
export function publishTaskTimeline(
  audit: AuditWriter,
  broadcast: (topic: string, payload: unknown) => void,
): () => void {
  return audit.onAppended((row) => {
    if (!row.task_id) return;
    broadcast(TOPICS.taskTimeline, {
      taskId: row.task_id,
      record: taskRecordView(row),
      cursor: row.id,
    });
  });
}

const REDACTED_TASK_PATH = "[REDACTED_PATH]";

/** Renderer/report task errors may contain host-only paths from trusted main-process operations. */
function publicTaskError(error: string | undefined): string | undefined {
  if (error === undefined) return undefined;
  return redactText(error)
    .replace(/(?:\\\\\?\\)?[A-Za-z]:\\(?:[^\\/:*?"<>|\s]+\\)*[^\\/:*?"<>|\s]*/g, REDACTED_TASK_PATH)
    .replace(/\\\\[^\\/:*?"<>|\s]+\\[^\\/:*?"<>|\s]+(?:\\[^\\/:*?"<>|\s]+)*/g, REDACTED_TASK_PATH)
    .replace(/(^|[\s:(])\/(?:[^\s/]+\/)*[^\s,;，；。:：）)\]}>'"]+/g, `$1${REDACTED_TASK_PATH}`);
}

function publicTaskOutput(output: Record<string, unknown>): Record<string, unknown> {
  const publicOutput = { ...output };
  delete publicOutput._agentToolLoopRecovery;
  delete publicOutput._logArtifactDirectory;
  delete publicOutput._logArtifact;
  delete publicOutput._savedLogArtifact;
  delete publicOutput._logFolderDigest;
  delete publicOutput._jiraRepair;
  delete publicOutput._automationAuthorization;
  // Shared output contains stable artifact names only. Desktop locations use a separate trusted
  // projection, including checkpoints from older versions that stored absolute log filenames.
  if (Array.isArray(publicOutput.logFiles)) {
    publicOutput.logFiles = publicOutput.logFiles.flatMap((value) =>
      typeof value === "string" && value.length > 0 ? [path.basename(value)] : [],
    );
  }
  return publicOutput;
}

function publicPendingPayload(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const safe = { ...(payload as Record<string, unknown>) };
  delete safe.downloadDir;
  if (safe.existingLogs && typeof safe.existingLogs === "object") {
    safe.existingLogs = { entryCount: (safe.existingLogs as { entryCount?: unknown }).entryCount };
  }
  return safe;
}

function toView(r: TaskRunner, tickets?: TicketDao): TaskView {
  const ticket = tickets?.get(r.state.ticketKey);
  return {
    taskId: r.state.id,
    ticketKey: r.state.ticketKey,
    phase: r.state.phase,
    status: r.state.status,
    queueState: r.queueState,
    nodeIndex: r.state.nodeIndex,
    updatedAt: r.state.updatedAt,
    lastError: publicTaskError(r.state.lastError),
    output: publicTaskOutput(r.output),
    pending: r.pending
      ? {
          approvalId: r.pending.approvalId,
          gate: r.pending.gate,
          payload: publicPendingPayload(r.pending.payload),
        }
      : null,
    group: taskGroupOf(r.state.phase, r.state.status, r.pending !== null),
    live: true,
    ticketTitle: ticket?.title ?? undefined,
    jiraStatus: ticket?.status ?? undefined,
  };
}

function decodeCheckpointObject(json: string | undefined): Record<string, unknown> {
  if (!json) return {};
  try {
    const value = decodeJson<unknown>(json);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function decodePendingApproval(json: string | null | undefined): TaskView["pending"] {
  if (!json) return null;
  try {
    const value = decodeJson<unknown>(json);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const pending = value as Record<string, unknown>;
    return typeof pending.approvalId === "string" && typeof pending.gate === "string"
      ? { approvalId: pending.approvalId, gate: pending.gate, payload: pending.payload }
      : null;
  } catch {
    return null;
  }
}

/** 归档行 → TaskView：还原精确检查点；只有未被恢复为 runner 的任务保持只读。 */
function rowToView(row: TaskSessionRow, tickets?: TicketDao): TaskView {
  const ticket = tickets?.get(row.ticket_key);
  const pending = decodePendingApproval(row.pending_json);
  const queueState: QueueState =
    row.queue_state === "QUEUED"
      ? "QUEUED"
      : row.queue_state === "PAUSED" || row.queue_state === "PAUSED_BY_USER"
        ? "PAUSED_BY_USER"
        : "RUNNING";
  const status =
    row.queue_state === "ABORTED"
      ? "ABORTED"
      : queueState === "PAUSED_BY_USER"
        ? "PAUSED"
        : "RUNNING";
  return {
    taskId: row.id,
    ticketKey: row.ticket_key,
    phase: row.phase,
    status,
    queueState,
    nodeIndex:
      typeof row.node_index === "number" && Number.isInteger(row.node_index) && row.node_index >= 0
        ? row.node_index
        : phaseIndexOf(row.phase),
    updatedAt: row.updated_at,
    lastError: publicTaskError(row.last_error ?? undefined),
    output: publicTaskOutput(decodeCheckpointObject(row.output_json)),
    pending,
    group: taskGroupOf(row.phase, status, pending !== null),
    live: false,
    ticketTitle: ticket?.title ?? undefined,
    jiraStatus: ticket?.status ?? undefined,
  };
}

export interface SourceRepositoryView {
  id: string;
  name?: string;
  path: string;
  enabled: boolean;
}

function readRepositoryConfig(configFile: string): RepositoryConfig[] {
  return readAppConfig(configFile).repositories ?? [];
}

function writeRepositoryConfig(configFile: string, repositories: RepositoryConfig[]): void {
  updateAppConfig(configFile, (config) => ({ ...config, repositories }));
}

export function readConfiguredSourceRepositories(configFile: string): SourceRepositoryView[] {
  return readRepositoryConfig(configFile)
    .filter(
      (repo) =>
        repo.kind === "local" &&
        repo.enabled !== false &&
        typeof repo.id === "string" &&
        typeof repo.path === "string",
    )
    .map((repo) => ({
      id: repo.id,
      name: repo.name,
      path: repo.path!,
      enabled: repo.enabled !== false,
    }));
}

/** 设置页的本地源码路径配置。复用 AppConfig.repositories，不把业务源码混入 workspace.root。 */
export function createRepoHandlers(deps: {
  configFile: string;
  sourceIndex?: Pick<SourceIndexHandlers, "list">;
}) {
  return {
    list() {
      return deps.sourceIndex?.list() ?? readConfiguredSourceRepositories(deps.configFile);
    },
    add(payload: unknown): SourceRepositoryView {
      const p = (payload ?? {}) as { path?: unknown; name?: unknown };
      if (typeof p.path !== "string" || !p.path.trim()) {
        throw new TypedError("E_VALIDATION", "请输入源码路径");
      }
      const sourcePath = path.resolve(p.path.trim());
      let stat: fs.Stats;
      try {
        stat = fs.statSync(sourcePath);
      } catch {
        throw new TypedError("E_NOT_FOUND", "源码路径不存在: " + sourcePath);
      }
      if (!stat.isDirectory())
        throw new TypedError("E_VALIDATION", "源码路径必须是目录: " + sourcePath);
      const repositories = readRepositoryConfig(deps.configFile);
      const existing = repositories.find(
        (repo) => repo.kind === "local" && repo.path === sourcePath,
      );
      const id = existing?.id ?? "local-" + Date.now().toString(36);
      const repository: RepositoryConfig = {
        id,
        name:
          typeof p.name === "string" && p.name.trim() ? p.name.trim() : path.basename(sourcePath),
        kind: "local",
        path: sourcePath,
        enabled: true,
      };
      const next = existing
        ? repositories.map((repo) => (repo.id === existing.id ? repository : repo))
        : [...repositories, repository];
      writeRepositoryConfig(deps.configFile, next);
      deps.sourceIndex?.list();
      return { id: repository.id, name: repository.name, path: sourcePath, enabled: true };
    },
    remove(payload: unknown): { ok: true } {
      const id = (payload as { id?: unknown } | undefined)?.id;
      if (typeof id !== "string" || !id) throw new TypedError("E_VALIDATION", "缺少源码 id");
      const repositories = readRepositoryConfig(deps.configFile);
      if (!repositories.some((repo) => repo.id === id))
        throw new TypedError("E_NOT_FOUND", "源码不存在: " + id);
      writeRepositoryConfig(
        deps.configFile,
        repositories.filter((repo) => repo.id !== id),
      );
      deps.sourceIndex?.list();
      return { ok: true };
    },
  };
}

type TaskQueueRegistry = TaskRegistry & {
  moveToFront(taskId: string): void;
  removeQueued(taskId: string): void;
  pauseInQueue(taskId: string): void;
  pauseQueue(): void;
  resumeQueue(): void;
  queueSnapshot(): TaskQueueSnapshot;
};

export function createTaskHandlers(
  deps: TaskHandlersDeps & {
    repairView?: TaskJiraRepair["view"];
    deliveryView?: TaskJiraDelivery["view"];
  },
) {
  const withRepairView = (taskId: string, view: TaskView) => {
    const current = view.output.repairWorkflow as TaskRepairView | undefined;
    if (current && deps.repairView) view.output.repairWorkflow = deps.repairView(taskId, current);
    const delivery = deps.deliveryView?.(taskId);
    if (delivery) view.output.deliveryWorkflow = delivery;
    return view;
  };
  const queueRegistry = deps.registry as TaskQueueRegistry;
  const requireRunner = (taskId: string): TaskRunner => {
    const r = deps.registry.get(taskId);
    if (!r) throw new TypedError("E_NOT_FOUND", "任务不存在: " + taskId);
    return r;
  };
  return {
    /** 开始分析（N0 创建任务并异步驱动）。 */
    async create(payload: unknown): Promise<{ taskId: string }> {
      const p = (payload ?? {}) as { key?: string; execution?: unknown };
      if (!p.key) throw new TypedError("E_VALIDATION", "缺少工单 key");
      const runner = await deps.registry.create(p.key, p.execution);
      if (
        !runner.output.analysisWorkflow ||
        !deps.audit.query({ taskId: runner.state.id, action: "task.created", limit: 1 }).length
      ) {
        deps.audit.append({
          actor: "human",
          action: "task.created",
          taskId: runner.state.id,
          payload: { ticket: p.key },
        });
      }
      return { taskId: runner.state.id };
    },
    /** 批量入队：逐项返回结果，保留输入顺序与重复项。 */
    async queue(payload: unknown): Promise<TaskQueueResponse> {
      const value = payload as { keys?: unknown } | null | undefined;
      if (!Array.isArray(value?.keys) || value.keys.length === 0 || value.keys.length > 100) {
        throw new TypedError("E_VALIDATION", "工单 key 列表必须包含 1 到 100 项");
      }
      const keys = value.keys.map((key) => {
        if (typeof key !== "string" || !key.trim() || key.length > 256) {
          throw new TypedError("E_VALIDATION", "工单 key 必须是 1 到 256 字符的字符串");
        }
        return key;
      });
      const queued: string[] = [];
      const results: TaskQueueResponse["results"] = [];
      for (const key of keys) {
        try {
          const taskId = (await deps.registry.create(key)).state.id;
          queued.push(taskId);
          results.push({ key, ok: true, taskId });
        } catch (error) {
          const ipcError = toIpcError(error);
          results.push({
            key,
            ok: false,
            error: { code: ipcError.code, message: ipcError.message },
          });
        }
      }
      return { queued, results };
    },
    moveToFront(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { taskId?: unknown };
      if (typeof p.taskId !== "string" || !p.taskId)
        throw new TypedError("E_VALIDATION", "缺少任务 id");
      queueRegistry.moveToFront(p.taskId);
      return { ok: true };
    },
    removeFromQueue(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { taskId?: unknown };
      if (typeof p.taskId !== "string" || !p.taskId)
        throw new TypedError("E_VALIDATION", "缺少任务 id");
      queueRegistry.removeQueued(p.taskId);
      return { ok: true };
    },
    pauseInQueue(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { taskId?: unknown };
      if (typeof p.taskId !== "string" || !p.taskId)
        throw new TypedError("E_VALIDATION", "缺少任务 id");
      queueRegistry.pauseInQueue(p.taskId);
      return { ok: true };
    },
    pauseQueue(): { ok: true } {
      queueRegistry.pauseQueue();
      return { ok: true };
    },
    resumeQueue(): { ok: true } {
      queueRegistry.resumeQueue();
      return { ok: true };
    },
    queueSnapshot(): TaskQueueSnapshot {
      return queueRegistry.queueSnapshot();
    },
    /**
     * 任务中心列表（IPC 契约 §5.4 task.list { filter? }）。
     * 内存 runner 与 task_session 归档行按 taskId 合并：runner 优先（带 output/pending）。
     * 主进程启动时会恢复未结束任务：带人工 pending 的保留审批检查点，无 pending 的 RUNNING 检查点转为可继续状态；FAILED 检查点恢复为可重试 runner；其余历史行保持 live=false。
     */
    list(payload?: unknown): TaskView[] {
      const p = (payload ?? {}) as { filter?: { group?: string; ticketKey?: string } };
      const views = new Map<string, TaskView>();
      for (const row of deps.tasks.list(200)) {
        views.set(row.id, rowToView(row, deps.tickets));
      }
      for (const runner of deps.registry.list()) {
        views.set(runner.state.id, toView(runner, deps.tickets));
      }
      const group = p.filter?.group;
      const ticketKey = p.filter?.ticketKey;
      return [...views.values()]
        .filter((v) => (group && group !== "all" ? v.group === group : true))
        .filter((v) => (ticketKey ? v.ticketKey === ticketKey : true))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    /**
     * 单个任务详情。与 list 一致：registry 优先，退到 task_session 归档行。
     * 重启恢复的人工 pending 和 FAILED 检查点由 registry 返回 live=true；DONE/ABORTED 或不可恢复行仍可查看但只读。
     */
    get(payload: unknown, options?: { includeLogLocation?: boolean }): TaskView {
      const p = (payload ?? {}) as { taskId?: string };
      if (!p.taskId) throw new TypedError("E_VALIDATION", "缺少任务 id");
      const runner = deps.registry.get(p.taskId);
      if (runner) {
        const view = withRepairView(p.taskId, toView(runner, deps.tickets));
        if (options?.includeLogLocation) {
          view.logLocation = runner.logLocation;
          if (
            view.pending?.gate === "LOG_DOWNLOAD" &&
            view.pending.payload &&
            typeof view.pending.payload === "object" &&
            !Array.isArray(view.pending.payload)
          ) {
            view.pending = {
              ...view.pending,
              payload: { ...view.pending.payload, downloadDir: runner.manualLogDirectory },
            };
          }
        }
        return view;
      }
      const row = deps.tasks.get(p.taskId);
      if (!row) throw new TypedError("E_NOT_FOUND", "任务不存在: " + p.taskId);
      const view = withRepairView(p.taskId, rowToView(row, deps.tickets));
      if (options?.includeLogLocation)
        view.logLocation = savedTaskLogLocation(
          decodeCheckpointObject(row.output_json)._savedLogArtifact,
        );
      return view;
    },
    /** Read-only public projection, including tasks that never called an Agent. */
    receipts(payload: unknown): WorkflowReceiptPage {
      if (!payload || typeof payload !== "object" || Array.isArray(payload))
        throw new TypedError("E_VALIDATION", "回执查询载荷必须是对象");
      const p = payload as Record<string, unknown>;
      if (
        Object.keys(p).some((key) => !["taskId", "cursor", "limit"].includes(key)) ||
        typeof p.taskId !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(p.taskId) ||
        (p.cursor !== undefined && (!Number.isSafeInteger(p.cursor) || (p.cursor as number) < 0)) ||
        (p.limit !== undefined &&
          (!Number.isInteger(p.limit) || (p.limit as number) < 1 || (p.limit as number) > 100))
      )
        throw new TypedError(
          "E_VALIDATION",
          "回执查询只接受有效任务 id、非负安全整数 cursor 与 1 到 100 的 limit",
        );
      if (!deps.tasks.get(p.taskId)) throw new TypedError("E_NOT_FOUND", "任务不存在: " + p.taskId);
      const page = deps.tasks.effectPage(
        p.taskId,
        p.cursor as number | undefined,
        p.limit as number | undefined,
      );
      return {
        receipts: projectTaskEffectReceipts({ businessTaskId: p.taskId, effects: page.effects }),
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      };
    },
    /** 兼容记录流：新页面应使用带 durable cursor 的 timeline。 */
    records(payload: unknown): TaskRecordView[] {
      const p = (payload ?? {}) as { taskId?: string };
      if (!p.taskId) throw new TypedError("E_VALIDATION", "缺少任务 id");
      if (!deps.registry.get(p.taskId) && !deps.tasks.get(p.taskId)) {
        throw new TypedError("E_NOT_FOUND", "任务不存在: " + p.taskId);
      }
      return taskRecords(deps.audit, p.taskId);
    },
    /** 首次读取高水位，随后按 audit_event.id 回放；同一 cursor 永不重放旧记录。 */
    timeline(payload: unknown): TaskTimelinePage {
      const p = (payload ?? {}) as { taskId?: string; afterId?: unknown; limit?: unknown };
      if (!p.taskId) throw new TypedError("E_VALIDATION", "缺少任务 id");
      if (!deps.registry.get(p.taskId) && !deps.tasks.get(p.taskId)) {
        throw new TypedError("E_NOT_FOUND", "任务不存在: " + p.taskId);
      }
      if (p.afterId !== undefined && (!Number.isInteger(p.afterId) || (p.afterId as number) < 0)) {
        throw new TypedError("E_VALIDATION", "afterId 必须是非负整数");
      }
      if (
        p.limit !== undefined &&
        (!Number.isInteger(p.limit) || (p.limit as number) < 1 || (p.limit as number) > 500)
      ) {
        throw new TypedError("E_VALIDATION", "limit 必须在 1 到 500 之间");
      }
      return taskTimeline(deps.audit, p.taskId, {
        ...(p.afterId === undefined ? {} : { afterId: p.afterId as number }),
        ...(p.limit === undefined ? {} : { limit: p.limit as number }),
      });
    },
    pause(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { taskId?: string };
      if (!p.taskId) throw new TypedError("E_VALIDATION", "缺少任务 id");
      requireRunner(p.taskId).pause();
      return { ok: true };
    },
    abort(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { taskId?: string; reason?: string };
      if (!p.taskId) throw new TypedError("E_VALIDATION", "缺少任务 id");
      requireRunner(p.taskId).abort(p.reason ?? "用户中止");
      return { ok: true };
    },
    takeOver(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { taskId?: string };
      if (!p.taskId) throw new TypedError("E_VALIDATION", "缺少任务 id");
      requireRunner(p.taskId).takeOver();
      return { ok: true };
    },
    async resume(payload: unknown): Promise<{ ok: true }> {
      const p = (payload ?? {}) as { taskId?: string };
      if (!p.taskId) throw new TypedError("E_VALIDATION", "缺少任务 id");
      await requireRunner(p.taskId).resume();
      return { ok: true };
    },
    /** G1~G4 统一审批（+ 人工验证）：approve/reject 驱动续跑。 */
    async approve(payload: unknown): Promise<{ ok: true }> {
      const p = (payload ?? {}) as {
        taskId?: string;
        approvalId?: string;
        decision?: string;
        payload?: unknown;
        note?: string;
      };
      if (!p.taskId || !p.approvalId || (p.decision !== "approve" && p.decision !== "reject")) {
        throw new TypedError("E_VALIDATION", "缺少任务 id/审批凭证/决定");
      }
      await requireRunner(p.taskId).decide(p.approvalId, p.decision, p.payload, p.note);
      return { ok: true };
    },
    /** 失败重试：回 QUERYING 重跑。 */
    retry(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { taskId?: string };
      if (!p.taskId) throw new TypedError("E_VALIDATION", "缺少任务 id");
      requireRunner(p.taskId).retry();
      return { ok: true };
    },
    /** 队列计数快照（顶栏角标首次渲染用；后续走 queue.changed 事件）。 */
    queueCounts(): QueueCounts {
      return deps.registry.queueCounts();
    },
    /** 在 N5 Agent 分析开始前持久化并应用人工改派。 */
    async overrideRoute(payload: unknown): Promise<{ ok: true }> {
      const p = (payload ?? {}) as { taskId?: unknown; agentIds?: unknown };
      if (typeof p.taskId !== "string" || !p.taskId) {
        throw new TypedError("E_VALIDATION", "缺少任务 id");
      }
      if (!Array.isArray(p.agentIds) || p.agentIds.some((id) => typeof id !== "string")) {
        throw new TypedError("E_VALIDATION", "Agent 列表格式无效");
      }
      await requireRunner(p.taskId).overrideRoute(p.agentIds);
      return { ok: true };
    },
  };
}

// —— S18 Skill handlers（IPC 契约 §5.6 skill.*，UI §10 管理页）——
export interface SkillHandlersDeps {
  store: SkillStore;
  providerIds?: () => readonly string[];
  /** 由 Electron 主进程提供；目录路径不会暴露给渲染进程。 */
  selectDirectory?: () => Promise<string | null>;
}

const SKILL_DIRECTORY_MANIFESTS = ["skill.json", "skill-manifest.json"];
const MAX_SKILL_FILE_BYTES = 1024 * 1024;

function asSkillBindTo(value: unknown): SkillBindTo {
  if (
    value === "n2.log-download" ||
    value === "n3.log-analysis" ||
    value === "n8.code-fix" ||
    value === "n12.commit" ||
    value === "n16.transition"
  ) {
    return value;
  }
  throw new TypedError("E_VALIDATION", "请选择 Skill 绑定节点");
}

function readSmallTextFile(file: string): string {
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new TypedError("E_VALIDATION", `不是文件：${path.basename(file)}`);
  if (stat.size > MAX_SKILL_FILE_BYTES) {
    throw new TypedError("E_VALIDATION", `${path.basename(file)} 不能超过 1 MB`);
  }
  return fs.readFileSync(file, "utf8");
}

function folderSkillId(directory: string): string {
  const source = path.basename(path.resolve(directory));
  const normalized = source
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `folder.${normalized || "imported-skill"}`;
}

function collectPythonSkillScripts(directory: string): NonNullable<SkillManifest["scripts"]> {
  const scripts: NonNullable<SkillManifest["scripts"]> = [];
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const candidate = path.join(current, entry.name);
      if (entry.isDirectory()) {
        visit(candidate);
        continue;
      }
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".py")) continue;
      if (scripts.length >= 32)
        throw new TypedError("E_VALIDATION", "Skill 文件夹最多保留 32 个 Python 脚本");
      const relative = path.relative(directory, candidate).split(path.sep).join("/");
      const content = readSmallTextFile(candidate);
      const size = Buffer.byteLength(content, "utf8");
      if (size > 256 * 1024) throw new TypedError("E_VALIDATION", `${relative} 不能超过 256 KB`);
      scripts.push({
        path: relative,
        language: "python",
        content,
        sha256: createHash("sha256").update(content).digest("hex"),
        size,
      });
    }
  };
  visit(directory);
  return scripts.sort((a, b) => a.path.localeCompare(b.path));
}

function markdownSkillManifest(
  content: string,
  directory: string,
  bindTo: SkillBindTo,
): SkillManifest {
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const metadata = new Map<string, string>();
  if (frontmatter) {
    for (const line of frontmatter[1].split(/\r?\n/)) {
      const match = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.+?)\s*$/);
      if (!match) continue;
      const raw = match[2];
      metadata.set(match[1], raw.replace(/^(["'])(.*)\1$/, "$2"));
    }
  }
  const prompt = content.slice(frontmatter?.[0].length ?? 0).trim();
  if (!prompt) throw new TypedError("E_VALIDATION", "SKILL.md 没有可导入的内容");
  const directoryName = path.basename(path.resolve(directory));
  const name = metadata.get("name") || directoryName;
  const scripts = collectPythonSkillScripts(directory);
  return {
    skillManifest: 1,
    id: folderSkillId(directory),
    name,
    version: metadata.get("version") || "1.0.0",
    bindTo,
    prompt,
    ...(scripts.length > 0 ? { scripts } : {}),
    ...(bindTo === "n16.transition"
      ? {
          defaults: { targetStatus: metadata.get("targetStatus") || "Done" },
          commentTemplate: metadata.get("commentTemplate") || `已按 Skill「${name}」完成走单。`,
        }
      : {}),
    requiresApproval: true,
  };
}

function readSkillDirectoryManifest(directory: string, fallbackBindTo: SkillBindTo): SkillManifest {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(directory);
  } catch {
    throw new TypedError("E_NOT_FOUND", "选择的 Skill 文件夹不存在");
  }
  if (!stat.isDirectory()) throw new TypedError("E_VALIDATION", "请选择 Skill 文件夹");

  for (const fileName of SKILL_DIRECTORY_MANIFESTS) {
    const candidate = path.join(directory, fileName);
    if (!fs.existsSync(candidate)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readSmallTextFile(candidate));
    } catch {
      throw new TypedError("E_VALIDATION", `${fileName} 不是有效的 skillManifest JSON`);
    }
    assertValidManifest(parsed);
    return parsed as SkillManifest;
  }

  const skillMarkdown = path.join(directory, "SKILL.md");
  if (!fs.existsSync(skillMarkdown)) {
    throw new TypedError(
      "E_NOT_FOUND",
      "Skill 文件夹必须包含 SKILL.md、skill.json 或 skill-manifest.json",
    );
  }
  return markdownSkillManifest(readSmallTextFile(skillMarkdown), directory, fallbackBindTo);
}

export function readConfiguredSkillProviderIds(configFile: string): string[] {
  return (readAppConfig(configFile).llm?.providers ?? []).map((provider) => provider.id);
}

function optionalSkillLevel(payload: unknown): SkillLevel | undefined {
  const level =
    payload && typeof payload === "object" ? (payload as { level?: unknown }).level : undefined;
  if (level === undefined) return undefined;
  if (level !== "builtin" && level !== "user" && level !== "project")
    throw new TypedError("E_VALIDATION", "无效 Skill level");
  return level;
}

export function createSkillHandlers(deps: SkillHandlersDeps) {
  return {
    list(): SkillEntry[] {
      return deps.store.list();
    },
    save(payload: unknown): { id: string } {
      const p = (payload ?? {}) as { manifest?: SkillManifest; level?: SkillLevel };
      if (!p.manifest || !p.level) throw new TypedError("E_VALIDATION", "缺少 manifest 或 level");
      return deps.store.save(p.manifest, p.level);
    },
    rebind(payload: unknown): { id: string; bindTo: SkillBindTo } {
      const p = (payload ?? {}) as { id?: string; bindTo?: unknown };
      if (!p.id) throw new TypedError("E_VALIDATION", "缺少 skill id");
      return deps.store.rebind(p.id, asSkillBindTo(p.bindTo), optionalSkillLevel(payload));
    },
    delete(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { id?: string };
      if (!p.id) throw new TypedError("E_VALIDATION", "缺少 skill id");
      deps.store.delete(p.id, optionalSkillLevel(payload));
      return { ok: true };
    },
    restore(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { id?: string };
      if (!p.id) throw new TypedError("E_VALIDATION", "缺少 skill id");
      deps.store.restore(p.id, optionalSkillLevel(payload));
      return { ok: true };
    },
    purge(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { id?: string };
      if (!p.id) throw new TypedError("E_VALIDATION", "缺少 skill id");
      deps.store.purge(p.id, optionalSkillLevel(payload));
      return { ok: true };
    },
    setDefault(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { bindTo?: string; id?: string };
      if (!p.bindTo || !p.id) throw new TypedError("E_VALIDATION", "缺少节点或 skill id");
      deps.store.setDefault(p.bindTo, p.id, optionalSkillLevel(payload));
      return { ok: true };
    },
    setEnabled(payload: unknown): { ok: true } {
      const p = (payload ?? {}) as { id?: string; enabled?: boolean };
      if (!p.id || typeof p.enabled !== "boolean") {
        throw new TypedError("E_VALIDATION", "缺少 skill id 或启用状态");
      }
      deps.store.setEnabled(p.id, p.enabled, optionalSkillLevel(payload));
      return { ok: true };
    },
    export(payload: unknown): string {
      const p = (payload ?? {}) as { id?: string };
      if (!p.id) throw new TypedError("E_VALIDATION", "缺少 skill id");
      return deps.store.export(p.id, optionalSkillLevel(payload));
    },
    import(payload: unknown): { imported: number; conflicts: Array<{ id: string }> } {
      const p = (payload ?? {}) as { content?: string };
      if (!p.content) throw new TypedError("E_VALIDATION", "缺少导入内容");
      return deps.store.import(p.content);
    },
    async importDirectory(payload: unknown): Promise<{
      canceled: boolean;
      imported: number;
      conflicts: Array<{ id: string }>;
      sourcePath?: string;
      id?: string;
      bindTo?: SkillBindTo;
      scriptCount?: number;
    }> {
      const p = (payload ?? {}) as { bindTo?: unknown };
      const bindTo = asSkillBindTo(p.bindTo);
      if (!deps.selectDirectory) {
        throw new TypedError("E_INTERNAL", "当前运行环境不支持选择 Skill 文件夹");
      }
      const directory = await deps.selectDirectory();
      if (!directory) return { canceled: true, imported: 0, conflicts: [] };
      const manifest = readSkillDirectoryManifest(directory, bindTo);
      const result = deps.store.import(JSON.stringify(manifest));
      return {
        canceled: false,
        ...result,
        sourcePath: directory,
        id: manifest.id,
        bindTo: manifest.bindTo,
        scriptCount: manifest.scripts?.length ?? 0,
      };
    },
    /** 测试渲染（UI §10.2）：样例上下文渲染 prompt + rules + 走单评论，逐字段定位。 */
    testRender(payload: unknown): {
      schemaIssues: Array<{ path: string; message: string }>;
      output: string;
      warnings: string[];
      ruleResults: Array<{ field: string; message: string }>;
      ok: boolean;
      comment?: string;
    } {
      const p = (payload ?? {}) as { manifest?: SkillManifest; context?: RenderContext };
      if (!p.manifest) throw new TypedError("E_VALIDATION", "缺少 manifest");
      const schemaIssues = validateManifest(p.manifest);
      if (schemaIssues.length === 0)
        schemaIssues.push(
          ...semanticValidate(p.manifest, {
            providerIds: deps.providerIds ? [...deps.providerIds()] : [],
          }),
        );
      if (schemaIssues.length)
        return { schemaIssues, output: "", warnings: [], ruleResults: [], ok: false };
      const ctx = p.context ?? {};
      const rendered = renderAndValidate(p.manifest, ctx, { enforceScope: true });
      const comment = p.manifest.commentTemplate
        ? renderCommentTemplate(p.manifest, ctx, { enforceScope: true }).text
        : undefined;
      return {
        schemaIssues,
        output: rendered.output,
        warnings: rendered.warnings,
        ruleResults: rendered.errors.map((e) => ({ field: e.field, message: e.message })),
        ok: schemaIssues.length === 0 && rendered.ok,
        comment,
      };
    },
  };
}

// —— S19 报告导出 handlers（IPC 契约 §5.6 report.export，主设计 N18/UI §7.5）——
export type ReportConfigView = ReportExportConfig;

export interface ReportHandlersDeps {
  registry: Pick<TaskRegistry, "get">;
  repairView?: TaskJiraRepair["view"];
  audit: AuditWriter;
  tasks?: TaskDao;
  tickets?: TicketDao;
  /** 默认报告目录（~/.mx-jira-agent/reports/）。 */
  reportsRoot: string;
  /** 用户配置文件；测试和 CLI 可省略，继续使用 reportsRoot。 */
  configFile?: string;
  selectDirectory?: () => Promise<string | null>;
}

function reportConfigView(configFile: string | undefined, defaultRoot: string): ReportConfigView {
  const settings = configFile ? readAppConfig(configFile).workspace?.reports : undefined;
  const root = settings?.root?.trim();
  return {
    root: root ? path.resolve(root) : defaultRoot,
    configured: Boolean(root),
    format: settings?.format ?? DEFAULT_REPORT_EXPORT_FORMAT,
  };
}

export function readConfiguredReportRoot(configFile: string, defaultRoot: string): string {
  return reportConfigView(configFile, defaultRoot).root;
}

export function readConfiguredReportFormat(configFile: string): ReportExportFormat {
  return reportConfigView(configFile, "").format;
}

export function resolveReportFormat(value: unknown, fallback: ReportExportFormat): ReportExportFormat {
  if (value === undefined) return fallback;
  if (value === "md" || value === "html") return value;
  throw new TypedError("E_VALIDATION", "报告格式仅支持 Markdown 或 HTML");
}

function validateReportRoot(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypedError("E_VALIDATION", "请输入报告导出路径");
  }
  const root = path.resolve(value.trim());
  let stat: fs.Stats;
  try {
    stat = fs.statSync(root);
  } catch {
    throw new TypedError("E_NOT_FOUND", "报告导出路径不存在: " + root);
  }
  if (!stat.isDirectory()) {
    throw new TypedError("E_VALIDATION", "报告导出路径必须是目录: " + root);
  }
  return root;
}

export function buildReportData(runner: TaskRunner, audit: AuditWriter): ReportData {
  const o = runner.output;
  const rows = audit.query({ taskId: runner.state.id, limit: 200 });
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.action, (counts.get(r.action) ?? 0) + 1);
  return {
    ticketKey: runner.state.ticketKey,
    generatedAt: new Date().toISOString(),
    task: {
      id: runner.state.id,
      phase: runner.state.phase,
      status: runner.state.status,
      updatedAt: runner.state.updatedAt,
      lastError: publicTaskError(runner.state.lastError),
    },
    ticket: o.ticket as Record<string, unknown> | undefined,
    readOnlyAnalysis: o.analysisWorkflow as ReportData["readOnlyAnalysis"],
    evidence: o.evidence as Record<string, unknown> | undefined,
    hypotheses: (o.hypotheses as string[] | undefined) ?? [],
    suspects: o.suspects as unknown[] | undefined,
    plan: o.plan as Record<string, unknown> | undefined,
    fileChanges: o.fileChanges as unknown[] | undefined,
    diffStat: o.diffStat as string | undefined,
    verification: o.verify as Record<string, unknown> | undefined,
    commit: o.commit as Record<string, unknown> | undefined,
    walkOrder: o.walkOrder as Record<string, unknown> | undefined,
    route: o.route as Record<string, unknown> | undefined,
    timeline: rows.map((r) => ({
      ts: r.ts,
      action: r.action,
      text: JSON.parse(r.payload)["node"] ?? r.action,
    })),
    auditSummary: {
      total: rows.length,
      actions: [...counts.entries()].map(([action, count]) => ({ action, count })),
    },
  };
}

/** 从持久化层组装报告（CLI 独立进程无内存 registry 时用）。 */
export function buildReportDataFromDb(
  taskId: string,
  tasks: TaskDao,
  tickets: TicketDao,
  audit: AuditWriter,
): ReportData | null {
  const taskRow = tasks.get(taskId);
  if (!taskRow) return null;
  const ticketRow = tickets.get(taskRow.ticket_key);
  const rows = audit.query({ taskId, limit: 200 });
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.action, (counts.get(r.action) ?? 0) + 1);
  return {
    ticketKey: taskRow.ticket_key,
    generatedAt: new Date().toISOString(),
    task: {
      id: taskRow.id,
      phase: taskRow.phase,
      status: taskRow.queue_state,
      updatedAt: taskRow.updated_at,
    },
    ticket: ticketRow
      ? {
          key: ticketRow.key,
          title: ticketRow.title,
          type: ticketRow.type,
          status: ticketRow.status,
          priority: ticketRow.priority,
          project: ticketRow.project,
          assignee: ticketRow.assignee,
          reporter: ticketRow.reporter,
        }
      : undefined,
    readOnlyAnalysis: decodeCheckpointObject(taskRow.output_json)
      .analysisWorkflow as ReportData["readOnlyAnalysis"],
    hypotheses: [],
    timeline: rows.map((r) => ({
      ts: r.ts,
      action: r.action,
      text: r.action,
    })),
    auditSummary: {
      total: rows.length,
      actions: [...counts.entries()].map(([action, count]) => ({ action, count })),
    },
  };
}

function sanitizeFileName(name: string, fallback: string): string {
  const clean = name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/\.\./g, "_");
  const base = clean || fallback;
  return base;
}

function isContainedPath(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
  );
}

function assertReportPathComponents(root: string, candidate: string): void {
  const relative = path.relative(root, candidate);
  if (!isContainedPath(root, candidate)) {
    throw new TypedError("E_VALIDATION", "报告导出路径超出允许目录");
  }
  let current = root;
  for (const segment of relative ? relative.split(path.sep) : []) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) throw new TypedError("E_VALIDATION", "报告路径不能经过符号链接");
    if (!isContainedPath(root, fs.realpathSync(current))) {
      throw new TypedError("E_VALIDATION", "报告路径符号链接越界");
    }
  }
}

function assertReportCreationParent(root: string, candidate: string): void {
  const realRoot = fs.realpathSync(root);
  let current = candidate;
  while (!fs.lstatSync(current, { throwIfNoEntry: false })) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const existing = fs.realpathSync(current);
  if (!isContainedPath(realRoot, existing)) {
    throw new TypedError("E_VALIDATION", "报告导出目录的现有父级越界");
  }
}

function atomicWriteReport(file: string, content: string, root: string): void {
  assertReportPathComponents(root, path.dirname(file));
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) {
    throw new TypedError("E_VALIDATION", "禁止覆盖符号链接报告");
  }
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    const fd = fs.openSync(
      temporary,
      fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      fs.writeFileSync(fd, content, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    assertReportPathComponents(root, path.dirname(file));
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) {
      throw new TypedError("E_VALIDATION", "禁止覆盖符号链接报告");
    }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

// —— S22 诊断包（IPC 契约 §5.6 diag.export；日志分册 §9 崩溃诊断联调）——
export interface DiagHandlersDeps {
  audit: AuditWriter;
  homeRoot: string;
  dbPath: string;
  logsDir: string;
  diagDir: string;
  crashDir?: string;
  actor?: "human" | "cli";
}

export interface DiagnosticMissingItem {
  component: "config" | "database" | "logs" | "crashDumps";
  reason: string;
}

export interface DiagnosticExportResult {
  path: string;
  format: "zip";
  manifestEntry: "manifest.json";
  missing: DiagnosticMissingItem[];
}

const DIAG_TABLES = [
  "ticket",
  "task_session",
  "analysis_report",
  "fix_plan",
  "commit_record",
  "verification",
  "approval",
  "audit_event",
] as const;

function diagnosticStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function writeDiagnosticJson(file: string, value: unknown): void {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}

function readRedactedLogTail(file: string): string[] {
  const stat = fs.statSync(file);
  const maxBytes = 512 * 1024;
  const readBytes = Math.min(stat.size, maxBytes);
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(readBytes);
    fs.readSync(fd, buffer, 0, readBytes, stat.size - readBytes);
    const content = buffer.toString("utf8");
    const complete = stat.size > readBytes ? content.slice(content.indexOf("\n") + 1) : content;
    return complete
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-200)
      .map((line) => redactText(line));
  } finally {
    fs.closeSync(fd);
  }
}

export function createDiagHandlers(deps: DiagHandlersDeps) {
  return {
    /**
     * Local-only structured diagnostic package. Binary crash dumps are inventoried rather than
     * copied because they cannot be reliably redacted without an external symbol/minidump tool.
     */
    export(): DiagnosticExportResult {
      fs.mkdirSync(deps.diagDir, { recursive: true });
      const dir = fs.mkdtempSync(path.join(deps.diagDir, `diag-${diagnosticStamp()}-`));
      fs.chmodSync(dir, 0o700);
      const included: Array<{ component: string; path: string }> = [];
      const missing: DiagnosticMissingItem[] = [];

      const configFile = path.join(deps.homeRoot, "config.json");
      try {
        if (!fs.existsSync(configFile)) throw new Error("config_not_found");
        const loaded = readAppConfig(configFile);
        writeDiagnosticJson(path.join(dir, "config.redacted.json"), redactObject(loaded));
        included.push({ component: "config", path: "config.redacted.json" });
      } catch (error) {
        missing.push({
          component: "config",
          reason: fs.existsSync(configFile) ? "config_unreadable_or_invalid" : "config_not_found",
        });
        void error;
      }

      if (!fs.existsSync(deps.dbPath)) {
        missing.push({ component: "database", reason: "database_not_found" });
      } else {
        let database: ReturnType<typeof openDatabase> | undefined;
        try {
          database = openDatabase(deps.dbPath);
          const tables: Record<string, number> = {};
          for (const table of DIAG_TABLES) {
            const row = database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
              n: number;
            };
            tables[table] = Number(row.n ?? 0);
          }
          writeDiagnosticJson(path.join(dir, "database-summary.json"), { tables });
          included.push({ component: "database", path: "database-summary.json" });
        } catch {
          missing.push({ component: "database", reason: "database_summary_failed" });
        } finally {
          database?.close();
        }
      }

      const exportedLogs: string[] = [];
      try {
        const logFiles = fs
          .readdirSync(deps.logsDir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith(".log"))
          .map((entry) => entry.name)
          .sort()
          .slice(0, 20);
        if (logFiles.length === 0) {
          missing.push({ component: "logs", reason: "log_files_not_found" });
        } else {
          const outputDir = path.join(dir, "logs");
          fs.mkdirSync(outputDir, { mode: 0o700 });
          for (const name of logFiles) {
            const outputName = path.basename(name);
            fs.writeFileSync(
              path.join(outputDir, outputName),
              readRedactedLogTail(path.join(deps.logsDir, name)).join("\n") + "\n",
              { mode: 0o600 },
            );
            exportedLogs.push(path.posix.join("logs", outputName));
          }
          included.push(
            ...exportedLogs.map((logPath) => ({ component: "logTail", path: logPath })),
          );
        }
      } catch {
        missing.push({ component: "logs", reason: "log_export_failed" });
      }

      if (!deps.crashDir || !fs.existsSync(deps.crashDir)) {
        missing.push({ component: "crashDumps", reason: "crash_dump_directory_not_found" });
      } else {
        try {
          const dumps = fs
            .readdirSync(deps.crashDir, { withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => {
              const stat = fs.statSync(path.join(deps.crashDir!, entry.name));
              return {
                name: redactText(entry.name),
                size: stat.size,
                modifiedAt: stat.mtime.toISOString(),
              };
            })
            .sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt))
            .slice(0, 20);
          writeDiagnosticJson(path.join(dir, "crash-inventory.json"), {
            dumps,
            rawDumpsIncluded: false,
            omissionReason: "binary_minidumps_cannot_be_safely_redacted",
          });
          included.push({ component: "crashInventory", path: "crash-inventory.json" });
          if (dumps.length === 0) {
            missing.push({ component: "crashDumps", reason: "crash_dumps_not_found" });
          }
        } catch {
          missing.push({ component: "crashDumps", reason: "crash_inventory_failed" });
        }
      }

      writeDiagnosticJson(path.join(dir, "environment.json"), {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        versions: process.versions,
      });
      included.push({ component: "environment", path: "environment.json" });

      const manifest = {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        format: "zip",
        redaction: "@jira/shared-telemetry",
        remoteUpload: { enabled: false, policy: "local_export_only" },
        included,
        missing,
      };
      const manifestEntry = "manifest.json" as const;
      writeDiagnosticJson(path.join(dir, manifestEntry), manifest);
      const archivePath = `${dir}.zip`;
      try {
        writeStoredZip(dir, archivePath);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
      deps.audit.append({
        actor: deps.actor ?? "human",
        action: "diag.exported",
        payload: {
          path: archivePath,
          format: "zip",
          missing: missing.map((item) => item.component),
        },
      });
      return { path: archivePath, format: "zip", manifestEntry, missing };
    },
  };
}

export function createReportHandlers(deps: ReportHandlersDeps) {
  const reportDataForTask = (taskId: string): ReportData => {
    const runner = deps.registry.get(taskId);
    const data = runner
      ? buildReportData(runner, deps.audit)
      : deps.tasks && deps.tickets
        ? buildReportDataFromDb(taskId, deps.tasks, deps.tickets, deps.audit)
        : null;
    if (!data) throw new TypedError("E_NOT_FOUND", "任务不存在: " + taskId);
    if (data.readOnlyAnalysis && deps.repairView) {
      const stored = (
        runner?.output ?? decodeCheckpointObject(deps.tasks?.get(taskId)?.output_json)
      ).repairWorkflow as TaskRepairView | undefined;
      data.repairValidation = deps.repairView(taskId, stored);
    }
    return data;
  };

  return {
    preview(payload: unknown): { markdown: string } {
      const { taskId } = (payload ?? {}) as { taskId?: unknown };
      if (typeof taskId !== "string" || !taskId.trim()) {
        throw new TypedError("E_VALIDATION", "缺少任务 id");
      }
      return { markdown: renderMarkdown(reportDataForTask(taskId)) };
    },
    getConfig(): ReportConfigView {
      return reportConfigView(deps.configFile, deps.reportsRoot);
    },
    async selectDirectory(): Promise<string | null> {
      return deps.selectDirectory ? await deps.selectDirectory() : null;
    },
    saveConfig(payload: unknown): ReportConfigView {
      if (!deps.configFile) {
        throw new TypedError("E_INTERNAL", "当前运行环境不支持保存报告设置");
      }
      const p = payload as { root?: unknown; format?: unknown } | undefined;
      if (p?.root === undefined && p?.format === undefined) {
        throw new TypedError("E_VALIDATION", "请提供报告导出路径或格式");
      }
      const nextRoot = p.root === undefined ? undefined : validateReportRoot(p.root);
      const nextFormat = p.format === undefined ? undefined : resolveReportFormat(p.format, DEFAULT_REPORT_EXPORT_FORMAT);
      updateAppConfig(deps.configFile, (config) => ({
        ...config,
        workspace: {
          ...config.workspace,
          reports: {
            ...config.workspace?.reports,
            ...(nextRoot !== undefined ? { root: nextRoot } : {}),
            ...(nextFormat !== undefined ? { format: nextFormat } : {}),
          },
        },
      }));
      return reportConfigView(deps.configFile, deps.reportsRoot);
    },
    /** 导出报告（UI §7.5）：格式单选、文件名默认 <JIRA-KEY>、默认目录 reports/<key>/。 */
    export(payload: unknown): { path: string; fileName: string } {
      const p = (payload ?? {}) as {
        taskId?: string;
        format?: string;
        fileName?: string;
        destDir?: string;
      };
      if (!p.taskId) throw new TypedError("E_VALIDATION", "缺少任务 id");
      const settings = reportConfigView(deps.configFile, deps.reportsRoot);
      const format = resolveReportFormat(p.format, settings.format);
      const data = reportDataForTask(p.taskId);
      const fileName = sanitizeFileName(
        p.fileName ?? "",
        defaultReportFileName(data.ticketKey, format),
      );
      const lexicalRoot = path.resolve(settings.root);
      let allowedRoot = lexicalRoot;
      try {
        allowedRoot = fs.realpathSync(lexicalRoot);
      } catch {
        // 默认 reports 目录可以在首次导出时创建；父目录仍会经过边界检查。
      }
      const requestedDir =
        p.destDir === undefined
          ? path.join(lexicalRoot, data.ticketKey)
          : (() => {
              if (typeof p.destDir !== "string" || !p.destDir.trim()) {
                throw new TypedError("E_VALIDATION", "报告导出目录无效");
              }
              return path.resolve(p.destDir.trim());
            })();
      if (!isContainedPath(lexicalRoot, requestedDir)) {
        throw new TypedError("E_VALIDATION", "报告导出目录必须位于允许的报告根目录内");
      }
      if (fs.existsSync(lexicalRoot)) assertReportCreationParent(lexicalRoot, requestedDir);
      fs.mkdirSync(requestedDir, { recursive: true });
      const realAllowedRoot = fs.realpathSync(allowedRoot);
      const realDestDir = fs.realpathSync(requestedDir);
      if (!isContainedPath(realAllowedRoot, realDestDir)) {
        throw new TypedError("E_VALIDATION", "报告导出目录符号链接越界");
      }
      assertReportPathComponents(realAllowedRoot, realDestDir);
      const content = format === "html" ? renderHtml(data) : renderMarkdown(data);
      const full = path.join(realDestDir, fileName);
      const reportedPath = path.join(requestedDir, fileName);
      atomicWriteReport(full, content, realAllowedRoot);
      deps.audit.append({
        actor: "human",
        action: "report.exported",
        taskId: data.task.id,
        payload: { format, path: reportedPath },
      });
      return { path: reportedPath, fileName };
    },
  };
}

// —— S23 历史归档 handlers（UI §2：归档任务 / 复盘报告）——
export type ArchiveItemKind = "task" | "report";

export interface ArchiveItem {
  id: string;
  kind: ArchiveItemKind;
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

export interface ArchiveHandlersDeps {
  tasks: TaskDao;
  tickets: TicketDao;
  audit: AuditWriter;
  reportsRoot: string | (() => string);
}

function resolveArchiveReportsRoot(value: string | (() => string)): string {
  return typeof value === "function" ? value() : value;
}

function reportFormatOf(fileName: string): "md" | "html" | null {
  if (fileName.toLowerCase().endsWith(".md")) return "md";
  if (fileName.toLowerCase().endsWith(".html")) return "html";
  return null;
}

function isArchivedTask(row: TaskSessionRow): boolean {
  return row.phase === "DONE" || row.phase === "FAILED" || row.queue_state === "ABORTED";
}

function archiveReportPath(root: string, ticketKey: string, fileName: string): string {
  const rootPath = path.resolve(root);
  const candidate = path.resolve(rootPath, ticketKey, fileName);
  if (candidate !== rootPath && !candidate.startsWith(rootPath + path.sep)) {
    throw new TypedError("E_VALIDATION", "报告路径无效");
  }
  return candidate;
}

export function createArchiveHandlers(deps: ArchiveHandlersDeps) {
  const reportItems = (): ArchiveItem[] => {
    const root = path.resolve(resolveArchiveReportsRoot(deps.reportsRoot));
    if (!fs.existsSync(root)) return [];
    const items: ArchiveItem[] = [];
    for (const ticketEntry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!ticketEntry.isDirectory()) continue;
      const ticketKey = ticketEntry.name;
      for (const fileEntry of fs.readdirSync(path.join(root, ticketKey), { withFileTypes: true })) {
        if (!fileEntry.isFile()) continue;
        const format = reportFormatOf(fileEntry.name);
        if (!format) continue;
        const fullPath = archiveReportPath(root, ticketKey, fileEntry.name);
        const stat = fs.statSync(fullPath);
        const ticket = deps.tickets.get(ticketKey);
        items.push({
          id: `report:${ticketKey}:${fileEntry.name}`,
          kind: "report",
          ticketKey,
          title: ticket?.title,
          status: ticket?.status ?? "ARCHIVED",
          updatedAt: stat.mtime.toISOString(),
          live: false,
          reportFormat: format,
          reportPath: path.relative(root, fullPath),
        });
      }
    }
    return items;
  };

  const taskItems = (): ArchiveItem[] =>
    deps.tasks
      .list(1000)
      .filter(isArchivedTask)
      .map((row) => ({
        id: `task:${row.id}`,
        kind: "task" as const,
        taskId: row.id,
        ticketKey: row.ticket_key,
        title: deps.tickets.get(row.ticket_key)?.title,
        status: row.queue_state,
        phase: row.phase,
        updatedAt: row.updated_at,
        live: false as const,
      }));

  const allItems = (): ArchiveItem[] =>
    [...taskItems(), ...reportItems()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return {
    list(payload?: unknown): ArchiveItem[] {
      const p = (payload ?? {}) as { query?: string; kind?: string };
      const query = p.query?.trim().toLocaleLowerCase();
      return allItems().filter((item) => {
        if (p.kind && p.kind !== "all" && item.kind !== p.kind) return false;
        if (!query) return true;
        return [item.ticketKey, item.title, item.status, item.phase, item.reportFormat]
          .filter(Boolean)
          .some((value) => String(value).toLocaleLowerCase().includes(query));
      });
    },
    get(payload: unknown): ArchiveDetail {
      const p = (payload ?? {}) as { id?: string };
      if (!p.id) throw new TypedError("E_VALIDATION", "缺少归档条目 id");
      const item = allItems().find((candidate) => candidate.id === p.id);
      if (!item) throw new TypedError("E_NOT_FOUND", "归档条目不存在: " + p.id);
      if (item.kind === "report") {
        const parts = p.id.slice("report:".length).split(":");
        const fileName = parts.pop() ?? "";
        const ticketKey = parts.join(":");
        const reportPath = archiveReportPath(
          resolveArchiveReportsRoot(deps.reportsRoot),
          ticketKey,
          fileName,
        );
        return { ...item, reportContent: fs.readFileSync(reportPath, "utf8"), timeline: [] };
      }
      const taskId = item.taskId ?? "";
      const rows = deps.audit.query({ taskId, limit: 500 });
      return {
        ...item,
        timeline: rows.map((row) => {
          let text = row.action;
          try {
            const payload = JSON.parse(row.payload) as { node?: string; reason?: string };
            text = payload.node ?? payload.reason ?? row.action;
          } catch {
            // 审计 payload 损坏时仍返回可读的动作名。
          }
          return { ts: row.ts, action: row.action, text };
        }),
      };
    },
  };
}

// —— S20 重复问题 handlers（IPC 契约 §5.3 duplicate.*，UI §5.3）——
export interface DuplicateHandlersDeps {
  tickets: TicketDao;
  workflow?: JiraWorkflowService;
  audit: AuditWriter;
  onEvent?: (topic: string, payload: unknown) => void;
}

export function createDuplicateHandlers(deps: DuplicateHandlersDeps) {
  const jobs = new Map<string, FindResult>();
  const requireWorkflow = (): JiraWorkflowService => {
    if (!deps.workflow) throw new TypedError("E_AUTH", "未配置 Jira 实例或凭证");
    return deps.workflow;
  };
  return {
    /** 重复查找（异步 AI 判定 → jobId；结果经 duplicate.result 查询，进度经 task.progress）。 */
    find(payload: unknown): { jobId: string } {
      const p = (payload ?? {}) as {
        mode?: string;
        key?: string;
        conditions?: FilterCondition[];
        logic?: FilterLogic;
      };
      const rows =
        Array.isArray(p.conditions) && p.conditions.length > 0
          ? deps.tickets.filter(p.conditions, p.logic ?? "AND", { limit: 500 }).rows
          : deps.tickets.list(500);
      const jobId = "dup_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8);
      void (async () => {
        try {
          const raw = rows.map((r) => ({
            key: r.key,
            title: r.title,
            descriptionMd: r.description_md,
            components: decodeJson<string[]>(r.components),
            labels: decodeJson<string[]>(r.labels),
          }));
          const emb = defaultEmbedding();
          const features = raw.map((r) => extractFeature(r));
          const vectors = await emb.embed(features.map((f) => f.title + "\n" + f.description));
          const pool: TicketFeature[] = features.map((f, i) => ({
            ...f,
            vector: vectors[i] ?? [],
          }));
          let result: FindResult;
          if (p.mode === "byKey" && p.key) {
            const base = pool.find((f) => f.key === p.key);
            if (!base) throw new TypedError("E_NOT_FOUND", "本地库无该单: " + p.key);
            result = await findDuplicates(base, pool);
          } else {
            result = await findDuplicatesBatch(pool);
          }
          jobs.set(jobId, result);
          deps.audit.append({
            actor: "system",
            action: "dup.find",
            payload: { jobId, mode: p.mode ?? "batch", groups: result.groups.length },
          });
          deps.onEvent?.("task.progress", {
            jobId,
            phase: "done",
            percent: 100,
            message: "重复查找完成：" + result.groups.length + " 组",
          });
        } catch (err) {
          deps.onEvent?.("task.progress", {
            jobId,
            phase: "failed",
            percent: 0,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      })();
      return { jobId };
    },
    /** 异步结果查询（S20 增补 channel）。 */
    result(payload: unknown): FindResult | null {
      const p = (payload ?? {}) as { jobId?: string };
      if (!p.jobId) throw new TypedError("E_VALIDATION", "缺少 jobId");
      return jobs.get(p.jobId) ?? null;
    },
    /** 人工确认（UI §5.3）：link 写 duplicate 链接 / unrelated 负反馈 / clone 创建新单。 */
    async confirm(payload: unknown): Promise<{ ok: true; newKey?: string }> {
      const p = (payload ?? {}) as {
        groupId?: string;
        idempotencyKey?: string;
        action?: string;
        params?: { sourceKey?: string; overrides?: Record<string, unknown> };
      };
      if (!p.groupId || !p.action) throw new TypedError("E_VALIDATION", "缺少组 id 或动作");
      const wf = requireWorkflow();
      const members = p.groupId.split("_").slice(1);
      if (p.action === "link") {
        const operationKey = requireMutationKey(p.idempotencyKey);
        // 成员 duplicates 代表单（重复链接方向，S14 markDuplicate）。
        const rep = members[0];
        for (const m of members.slice(1)) {
          await wf.markDuplicate(m, rep, {
            idempotencyKey:
              operationKey +
              ":" +
              createHash("sha256")
                .update(JSON.stringify([m, rep]))
                .digest("hex"),
          });
        }
        deps.audit.append({
          actor: "human",
          action: "dup.confirmed",
          payload: { groupId: p.groupId, action: "link" },
        });
        return { ok: true };
      }
      if (p.action === "unrelated") {
        // 负反馈入审计（偏好学习数据源，主设计 D13）。
        deps.audit.append({
          actor: "human",
          action: "dup.unrelated",
          payload: { groupId: p.groupId, members },
        });
        return { ok: true };
      }
      if (p.action === "clone") {
        if (!p.params?.sourceKey) throw new TypedError("E_VALIDATION", "克隆缺少源单号");
        const res = await wf.clone(p.params.sourceKey, p.params.overrides ?? {}, {
          idempotencyKey: requireMutationKey(p.idempotencyKey),
        });
        deps.audit.append({
          actor: "human",
          action: "dup.clone",
          payload: { sourceKey: p.params.sourceKey, newKey: res.key },
        });
        return { ok: true, newKey: res.key };
      }
      throw new TypedError("E_VALIDATION", "未知动作: " + p.action);
    },
  };
}

// MCP 管理 handlers（纯函数，供单测；electron 薄封装）。
export interface McpHandlersDeps {
  store: McpConfigStore;
  manager: McpManager;
  exportRoot: string;
  selectExportPath?: (suggestedFileName: string) => Promise<string | null>;
  /** 凭证保管：headers 的 vault:// 引用只在此读写，配置文件与 IPC 响应都不带明文。 */
  /** Stdio MCP starts child processes and must be explicitly enabled by the host. */
  allowStdio?: boolean;
  vault?: {
    set(entry: string, value: string): Promise<void>;
    get(entry: string): Promise<string>;
    delete(entry: string): Promise<void>;
    list(): Promise<string[]>;
  };
}

/** 可视化编辑用的服务器详情（含 headers；vault 引用保持引用形态，不解析明文）。 */
export interface McpServerDetail {
  server: McpServerConfig;
  builtin: boolean;
  /**
   * 内置服务器需要填写的凭证位；configured 标注是否已填过 Token，
   * preview 是尾部掩码（如 ****ab12），只为让用户辨认，不回传完整明文。
   */
  secrets: Array<BuiltinSecretField & { configured: boolean; preview?: string }>;
  /**
   * 内置模板要用户手填的地址位（应用不内置任何服务地址）。
   * value 是当前已填的值，空串表示还没填；UI 按此渲染必填地址输入框。
   */
  endpoints: Array<BuiltinEndpointField & { key: string; value: string }>;
  description?: string;
}

/** 凭证掩码：只保留末 4 位，短值全遮。绝不返回完整明文（主设计 §2 D8）。 */
export function maskSecret(value: string): string {
  if (value.length === 0) return "";
  if (value.length <= 4) return "*".repeat(value.length);
  return `****${value.slice(-4)}`;
}

export interface McpListItem {
  id: string;
  name?: string;
  state: string;
  toolsCount: number;
  lastError?: string;
}

async function listVaultEntries(vault: McpHandlersDeps["vault"]): Promise<string[]> {
  if (!vault) return [];
  try {
    return await vault.list();
  } catch {
    return [];
  }
}

/**
 * 启动时迁移内置服务器 headers 里的遗留明文 Token：搬进 vault，配置换成 vault:// 引用。
 * 旧版本与手工编辑会把 Token 直接写在 headers 里，此时编辑弹窗只看 vault 会误显示「未配置」。
 * 受控读取原文件并原子替换；失败由装配层报告，不回写空 fallback。返回条目名而非凭证值。
 */
export async function migrateBuiltinHeaderSecrets(
  store: McpConfigStore,
  vault: McpHandlersDeps["vault"],
): Promise<string[]> {
  if (!vault) return [];
  const entries = await listVaultEntries(vault);
  const done: string[] = [];
  const changed = await store.migrateLegacySecrets(async (raw) => {
    // The store validates legacy shape and permits only literal-to-Vault substitutions on commit.
    const snapshot = raw as McpConfig;
    const servers: McpServerConfig[] = [];
    for (const server of snapshot.servers) {
      const preset = builtinPreset(server.id);
      if (!preset) {
        servers.push(server);
        continue;
      }
      const { config, migrated } = await migrateHeaderSecrets(
        server,
        preset.secrets,
        (entry, value) => vault.set(entry, value),
        entries,
      );
      servers.push(config);
      for (const item of migrated) {
        entries.push(item.entry);
        done.push(`${item.serverId}:${item.header}→vault://${item.entry}`);
      }
    }
    return { ...snapshot, servers };
  });
  if (!changed) return [];
  return done;
}

async function buildServerDetail(
  server: McpServerConfig,
  vault: McpHandlersDeps["vault"],
): Promise<McpServerDetail> {
  const preset = builtinPreset(server.id);
  const entries = await listVaultEntries(vault);
  // 内置服务器按预设声明凭证位；自定义服务器按 headers 里实际出现的 vault:// 引用推断。
  const fields: BuiltinSecretField[] =
    preset?.secrets ??
    vaultEntriesOf(server).map((entry) => ({
      header:
        Object.entries(server.headers ?? {}).find(([, v]) => v === `vault://${entry}`)?.[0] ??
        entry,
      entry,
      label: entry,
    }));
  const headers = server.headers ?? {};
  // 回给渲染层的 headers 一律用引用形态：遗留明文还没迁移完时也不能把值送出主进程。
  const safeHeaders: Record<string, string> = { ...headers };
  const secrets: McpServerDetail["secrets"] = [];
  for (const field of fields) {
    const raw = headers[field.header];
    // 已配置 = vault 里有条目，或 headers 里还留着未迁移的明文值（两者都算「填过 Token」）。
    const inlineValue = typeof raw === "string" && raw.length > 0 && parseVaultRef(raw) === null;
    const configured = entries.includes(field.entry) || inlineValue;
    let preview: string | undefined;
    if (configured) {
      // 只回尾部掩码，供用户辨认存的是哪个 Token；完整明文不出 main 进程。
      const value = inlineValue
        ? (raw as string)
        : ((await vault?.get(field.entry).catch(() => "")) ?? "");
      preview = maskSecret(value);
    }
    if (inlineValue) safeHeaders[field.header] = `vault://${field.entry}`;
    secrets.push({ ...field, configured, preview });
  }
  // 地址位当前值：url 取 server.url，请求头取对应头值；空串代表用户还没填。
  const endpoints = (preset?.endpoints ?? []).map((field) => {
    const key = endpointKey(field);
    return { ...field, key, value: (field.kind === "url" ? server.url : headers[key]) ?? "" };
  });
  return {
    server: { ...server, ...(server.headers ? { headers: safeHeaders } : {}) },
    builtin: preset !== undefined,
    description: preset?.description,
    secrets,
    endpoints,
  };
}

/** Token 变更后重连引用该条目且已连接的服务器（失败不抛：UI 会展示服务器状态）。 */
async function reconnectServersUsingEntry(deps: McpHandlersDeps, entry: string): Promise<void> {
  const affected = deps.store
    .load()
    .config.servers.filter((server) => server.enabled && vaultEntriesOf(server).includes(entry));
  const states = new Map(deps.manager.listServers().map((s) => [s.id, s.state]));
  for (const server of affected) {
    const state = states.get(server.id);
    if (state === undefined || state === "DISABLED") continue;
    await deps.manager.restart(server.id).catch(() => undefined);
  }
}

export function createMcpHandlers(deps: McpHandlersDeps) {
  const syncManager = (): void => {
    const failed = (): void => {
      deps.manager.emit("syncFailed", new Error("MCP configuration synchronization failed"));
    };
    try {
      void Promise.resolve(deps.manager.sync()).catch(failed);
    } catch {
      failed();
    }
  };
  const assertStdioAllowed = (server: unknown): void => {
    if (
      server &&
      typeof server === "object" &&
      (server as { transport?: unknown }).transport === "stdio" &&
      deps.allowStdio === false
    ) {
      throw new TypedError("E_PERMISSION", "MCP stdio 子进程未获明确授权");
    }
  };
  return {
    list(): McpListItem[] {
      const status = deps.manager.listServers();
      const cfg = deps.store.load().config;
      return status.map((s) => {
        const server = cfg.servers.find((x) => x.id === s.id);
        return {
          id: s.id,
          name: server?.name,
          state: s.state,
          toolsCount: s.toolsCount,
          lastError: s.lastError,
        };
      });
    },
    tools(): Array<{
      tool: string;
      qualifiedName: string;
      serverId: string;
      description?: string;
      enabled: boolean;
      source: string;
    }> {
      return deps.manager.listTools().map((t) => ({
        tool: t.tool,
        qualifiedName: t.qualifiedName,
        serverId: t.serverId,
        description: t.description,
        enabled: t.enabled,
        source: t.source,
      }));
    },
    add(payload: unknown): { id: string } {
      const p = payload as McpServerConfig;
      assertStdioAllowed(p);
      // 内置模板不带地址，用户没填就直接拦下，报出缺哪几项而不是抛 schema 报错。
      const preset = builtinPreset(p.id);
      if (preset) {
        const values: Record<string, string | undefined> = {
          url: p.url,
          ...(p.headers ?? {}),
        };
        const missing = missingEndpoints(preset, values);
        if (missing.length > 0) {
          throw new TypedError("E_VALIDATION", `请先填写：${missing.join("、")}`);
        }
      }
      deps.store.upsertServer(p);
      // 用户手动加回内置 id：解除删除记录，后续播种恢复正常。
      if (isBuiltinServerId(p.id)) deps.store.clearBuiltinRemoved(p.id);
      syncManager();
      return { id: p.id };
    },
    /** 单个服务器详情（可视化编辑弹窗数据源；headers 只回引用不回明文）。 */
    async get(payload: unknown): Promise<McpServerDetail> {
      const p = (payload ?? {}) as { id?: string };
      const id = p.id?.trim();
      if (!id) throw new TypedError("E_VALIDATION", "缺少 MCP 服务器 id");
      const server = deps.store.load().config.servers.find((s) => s.id === id);
      if (!server) throw new TypedError("E_NOT_FOUND", `MCP 服务器不存在: ${id}`);
      return buildServerDetail(server, deps.vault);
    },
    /**
     * 内置模板清单（未添加的也返回，供 UI 提供“按模板添加”入口）。
     * 模板不带地址：endpoints 里的 value 恒为空串，由用户在 UI 填写后回传给 mcp.add。
     */
    async builtins(): Promise<Array<McpServerDetail & { present: boolean }>> {
      const present = new Set(deps.store.load().config.servers.map((s) => s.id));
      const entries = await listVaultEntries(deps.vault);
      return BUILTIN_SERVER_PRESETS.map((preset) => ({
        server: { ...preset.server, headers: { ...preset.server.headers } },
        builtin: true,
        description: preset.description,
        secrets: preset.secrets.map((field) => ({
          ...field,
          configured: entries.includes(field.entry),
        })) as McpServerDetail["secrets"],
        endpoints: preset.endpoints.map((field) => ({
          ...field,
          key: endpointKey(field),
          value: "",
        })),
        present: present.has(preset.server.id),
      }));
    },
    async update(payload: unknown): Promise<{ id: string }> {
      const p = (payload ?? {}) as Partial<McpServerConfig> & { id?: string };
      const id = p.id?.trim();
      if (!id) throw new TypedError("E_VALIDATION", "缺少 MCP 服务器 id");
      const current = deps.store.load().config.servers.find((s) => s.id === id);
      if (!current) throw new TypedError("E_NOT_FOUND", `MCP 服务器不存在: ${id}`);
      // 内置服务器的 headers 允许改地址类字段，但 vault:// 引用位不能被明文覆盖。
      const next = { ...current, ...p, id } as McpServerConfig;
      assertStdioAllowed(next);
      const preset = builtinPreset(id);
      if (preset) {
        const headers = { ...(next.headers ?? {}) };
        const entries = await listVaultEntries(deps.vault);
        for (const field of preset.secrets) {
          // 遗留明文尚未迁移且 vault 里也没有条目时先搬进 vault，别把用户已填的 Token 抹掉。
          const raw = headers[field.header];
          if (
            deps.vault &&
            typeof raw === "string" &&
            raw.length > 0 &&
            parseVaultRef(raw) === null &&
            !entries.includes(field.entry)
          ) {
            await deps.vault.set(field.entry, raw).catch(() => undefined);
          }
          headers[field.header] = `vault://${field.entry}`;
        }
        next.headers = headers;
        // 地址位是内置模板的必填项：编辑时清空要明确报错，别让服务器留着连不上的空地址。
        const missing = missingEndpoints(preset, { url: next.url, ...headers });
        if (missing.length > 0) {
          throw new TypedError("E_VALIDATION", `请先填写：${missing.join("、")}`);
        }
      }
      try {
        deps.store.upsertServer(next);
      } catch (error) {
        throw new TypedError(
          "E_VALIDATION",
          error instanceof Error ? error.message : "MCP 服务器配置校验失败",
        );
      }
      syncManager();
      return { id };
    },
    /** 写入服务器凭证到 vault（值只进 vault，不进配置文件，也不回显）。 */
    async setSecret(payload: unknown): Promise<{ entry: string; configured: boolean }> {
      const p = (payload ?? {}) as { entry?: string; value?: string };
      const entry = p.entry?.trim();
      if (!entry) throw new TypedError("E_VALIDATION", "缺少 vault 条目名");
      if (!deps.vault) throw new TypedError("E_VALIDATION", "当前没有可用的凭证保管后端");
      const value = typeof p.value === "string" ? p.value.trim() : "";
      if (!value) {
        await deps.vault.delete(entry).catch(() => undefined);
        syncManager();
        return { entry, configured: false };
      }
      await deps.vault.set(entry, value);
      // 改完 Token 立即重连受影响服务器，用户不必重启应用。
      await reconnectServersUsingEntry(deps, entry);
      return { entry, configured: true };
    },
    importConfig(payload: unknown): {
      imported: number;
      updated: number;
      total: number;
      ids: string[];
    } {
      const p = payload as Partial<McpConfig>;
      if (p.version !== 1 || !Array.isArray(p.servers) || p.servers.length === 0) {
        throw new TypedError("E_VALIDATION", "MCP JSON 配置必须包含 version: 1 和非空 servers");
      }
      const current = deps.store.load().config;
      const byId = new Map(current.servers.map((server) => [server.id, server]));
      const incomingIds = new Set<string>();
      let imported = 0;
      let updated = 0;
      for (const server of p.servers) {
        assertStdioAllowed(server);
        if (!server || typeof server.id !== "string" || server.id.length === 0) {
          throw new TypedError("E_VALIDATION", "MCP JSON 配置包含无效服务器 id");
        }
        if (incomingIds.has(server.id)) {
          throw new TypedError("E_VALIDATION", `MCP JSON 配置包含重复服务器 id: ${server.id}`);
        }
        incomingIds.add(server.id);
        if (byId.has(server.id)) updated += 1;
        else imported += 1;
        byId.set(server.id, server);
      }
      try {
        const patch: Partial<McpConfig> = { servers: [...byId.values()] };
        if (p.defaults !== undefined) patch.defaults = p.defaults;
        deps.store.save(patch);
      } catch (error) {
        throw new TypedError(
          "E_VALIDATION",
          error instanceof Error ? error.message : "MCP JSON 配置校验失败",
        );
      }
      syncManager();
      return {
        imported,
        updated,
        total: byId.size,
        ids: p.servers.map((server) => server.id),
      };
    },
    async exportConfig(): Promise<{
      content: string;
      path: string;
      fileName: string;
      count: number;
      canceled: boolean;
    }> {
      const loaded = deps.store.load();
      if (loaded.source === "fallback") {
        throw new TypedError("E_VALIDATION", "当前 MCP 配置无效，不能导出回退配置");
      }
      const content = JSON.stringify(loaded.config, null, 2);
      const stamp = new Date()
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d{3}Z$/, "Z");
      const fileName = `mcp-servers-${stamp}.json`;
      const selectedPath = deps.selectExportPath
        ? await deps.selectExportPath(fileName)
        : path.join(deps.exportRoot, fileName);
      if (!selectedPath) {
        return { content, path: "", fileName, count: loaded.config.servers.length, canceled: true };
      }
      const fullPath = selectedPath.toLowerCase().endsWith(".json")
        ? selectedPath
        : selectedPath + ".json";
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content + "\n", "utf8");
      return {
        content,
        path: fullPath,
        fileName: path.basename(fullPath),
        count: loaded.config.servers.length,
        canceled: false,
      };
    },
    remove(payload: unknown): { id: string } {
      const p = payload as { id: string };
      deps.store.removeServer(p.id);
      // 内置服务器被删掉后记账，避免下次启动播种又塞回来。
      if (isBuiltinServerId(p.id)) deps.store.markBuiltinRemoved(p.id);
      syncManager();
      return { id: p.id };
    },
    async test(payload: unknown): Promise<TestConnectionResult> {
      const server = payload as McpServerConfig;
      assertStdioAllowed(server);
      if (vaultEntriesOf(server).length > 0) {
        // Draft endpoint/command must not rebind an existing Vault capability. Resolve the stored
        // snapshot only; new endpoints must first be configured through the trusted config path.
        const stored = deps.store.load().config.servers.find((item) => item.id === server.id);
        const binding = (item: McpServerConfig): string =>
          JSON.stringify({
            transport: item.transport,
            url: item.url,
            command: item.command,
            args: item.args ?? [],
            env: item.env ?? {},
            headers: item.headers ?? {},
            auth: item.auth,
          });
        if (!stored || binding(stored) !== binding(server)) {
          throw new TypedError(
            "E_PERMISSION",
            "草稿测试不能将 Vault 凭证绑定到新地址或命令；请使用已保存配置",
          );
        }
        return deps.manager.test(structuredClone(stored));
      }
      return deps.manager.test(server);
    },
    async reconnect(payload: unknown): Promise<McpListItem> {
      const p = (payload ?? {}) as { id?: string };
      const id = p.id?.trim();
      if (!id) throw new TypedError("E_VALIDATION", "缺少 MCP 服务器 id");
      const status = deps.manager.listServers().find((server) => server.id === id);
      if (!status) throw new TypedError("E_NOT_FOUND", `MCP 服务器不存在或未启用: ${id}`);
      if (status.state !== "FAILED") {
        throw new TypedError(
          "E_VALIDATION",
          `只有 FAILED 状态的 MCP 服务器可以重连，当前状态: ${status.state}`,
        );
      }
      return deps.manager.reconnect(id);
    },
    enableTool(payload: unknown): { ok: true } {
      const p = payload as { tool: string };
      deps.manager.setToolEnabled(p.tool, true);
      return { ok: true };
    },
    disableTool(payload: unknown): { ok: true } {
      const p = payload as { tool: string };
      deps.manager.setToolEnabled(p.tool, false);
      return { ok: true };
    },
    /** 工具试用（工具试用面板）：指定服务器直连调用，不走业务路由。 */
    async callTool(
      payload: unknown,
    ): Promise<{ ok: boolean; data?: unknown; latencyMs: number; error?: string }> {
      const p = (payload ?? {}) as { serverId?: string; tool?: string; args?: unknown };
      if (!p.serverId || !p.tool) throw new TypedError("E_VALIDATION", "缺少服务器 id 或工具名");
      let args: unknown = {};
      if (p.args !== undefined) {
        try {
          args = typeof p.args === "string" ? (JSON.parse(p.args) as unknown) : p.args;
        } catch {
          throw new TypedError("E_VALIDATION", "工具参数不是合法 JSON");
        }
      }
      const result = await deps.manager.call({ serverId: p.serverId, tool: p.tool, args });
      return {
        ok: result.ok,
        data: result.data,
        latencyMs: result.latencyMs,
        error: result.error?.message,
      };
    },
    /** 最近调用消息流（工具试用面板，脱敏）。 */
    messages(): McpMessageLogItem[] {
      return deps.manager.messages();
    },
  };
}

export function createJiraMcpHandlers(deps: {
  store: JiraMcpConfigStore;
  source: JiraTicketSource;
  mcpStore: McpConfigStore;
  onChanged?: () => void;
}) {
  return {
    getConfig(): {
      configured: boolean;
      config: (JiraMcpConfig & { siteUrl: string }) | null;
    } {
      const binding = deps.store.load();
      const server = binding
        ? deps.mcpStore.load().config.servers.find((item) => item.id === binding.serverId)
        : undefined;
      return {
        configured: binding !== null && server !== undefined,
        config: binding
          ? { ...binding, siteUrl: server?.headers?.["X-JIRA-URL"]?.trim() ?? "" }
          : null,
      };
    },
    saveConfig(payload: unknown): { ok: true; config: JiraMcpConfig } {
      const draft = (payload ?? {}) as Partial<JiraMcpConfig> & { siteUrl?: unknown };
      if (draft.version !== 1 || typeof draft.serverId !== "string" || !draft.serverId.trim()) {
        throw new TypedError("E_VALIDATION", "Jira MCP 配置无效");
      }
      const serverId = draft.serverId.trim();
      const snapshot = deps.mcpStore.load();
      if (snapshot.source === "fallback") {
        throw new TypedError("E_VALIDATION", "不能修改回退配置；请先修复 MCP 配置文件");
      }
      const server = snapshot.config.servers.find((item) => item.id === serverId);
      if (!server) throw new TypedError("E_VALIDATION", "所选 Jira MCP 服务器不存在");

      const hasSiteUrl = Object.prototype.hasOwnProperty.call(draft, "siteUrl");
      let siteUrl: string | undefined;
      if (hasSiteUrl) {
        if (typeof draft.siteUrl !== "string" || !draft.siteUrl.trim()) {
          throw new TypedError("E_VALIDATION", "Jira 站点地址不能为空");
        }
        siteUrl = draft.siteUrl.trim();
        let site: URL;
        try {
          site = new URL(siteUrl);
        } catch {
          throw new TypedError("E_VALIDATION", "Jira 站点地址必须是有效的 HTTPS 地址");
        }
        if (
          !/^https:\/\//i.test(siteUrl) ||
          /[\s\\?#]/.test(siteUrl) ||
          siteUrl.split("/")[2]?.includes("@") ||
          site.protocol !== "https:" ||
          !site.hostname ||
          site.username ||
          site.password ||
          site.search ||
          site.hash
        ) {
          throw new TypedError(
            "E_VALIDATION",
            "Jira 站点地址必须是无用户信息、查询参数或片段的 HTTPS 地址",
          );
        }
        let transportUrl: URL | undefined;
        try {
          transportUrl = server.url ? new URL(server.url) : undefined;
        } catch {
          // A non-URL transport cannot be the HTTPS site URL.
        }
        if (transportUrl && site.href.replace(/\/$/, "") === transportUrl.href.replace(/\/$/, "")) {
          throw new TypedError("E_VALIDATION", "Jira 站点地址不能等于 MCP 传输地址");
        }
      }

      if (siteUrl !== undefined) {
        deps.mcpStore.upsertServer({
          ...server,
          headers: { ...server.headers, "X-JIRA-URL": siteUrl },
        });
      }
      let config: JiraMcpConfig;
      try {
        config = deps.store.save({ version: 1, serverId: server.id });
      } catch (error) {
        if (siteUrl !== undefined) {
          try {
            deps.mcpStore.upsertServer(server);
          } catch {
            throw new TypedError(
              "E_SERVER",
              "保存 Jira MCP 配置失败，且站点地址回滚失败；请检查配置文件",
            );
          }
        }
        throw error;
      }
      deps.onChanged?.();
      return { ok: true, config };
    },
    async test(): Promise<{ ok: true; count: number; total: number }> {
      const page = await deps.source.searchPage("ORDER BY updated DESC", {
        startAt: 0,
        maxResults: 1,
      });
      return { ok: true, count: page.issues.length, total: page.total };
    },
  };
}

type JiraEgressAudit = (event: {
  type: "jira.egress";
  target: string;
  method: string;
  path: string;
}) => void;

export function createMcpJiraRestClient(
  configStore: JiraMcpConfigStore,
  mcpStore: McpConfigStore,
  vault: Vault,
  idempotencyDir: string,
  onEgress?: JiraEgressAudit,
): JiraRestClient | undefined {
  const jiraConfig = configStore.load();
  if (!jiraConfig) return undefined;
  const server = mcpStore.load().config.servers.find((item) => item.id === jiraConfig.serverId);
  const baseUrl = server?.headers?.["X-JIRA-URL"]?.trim();
  const tokenRef = server?.headers?.["X-JIRA-TOKEN"];
  const entry = tokenRef ? parseVaultRef(tokenRef) : null;
  if (!baseUrl) return undefined;
  const clientOptions = {
    baseUrl: baseUrl.replace(/\/$/, ""),
    idempotencyDir,
    deployment: "auto" as const,
    auth: { type: "bearer" as const },
    onEgress,
    tokenProvider: async () => {
      try {
        return await vault.get(entry ?? "mcp-jira-token");
      } catch {
        throw new TypedError("E_AUTH", "Jira MCP Token 未配置");
      }
    },
  };
  return new JiraRestClient(clientOptions);
}

export function createConfiguredJiraRestClient(
  configFile: string,
  vaultSource: string | Vault,
  idempotencyDir: string,
  onEgress?: JiraEgressAudit,
): JiraRestClient | undefined {
  const cfg = readAppConfig(configFile);
  if (!cfg.jira?.instanceUrl) return undefined;
  const vault = typeof vaultSource === "string" ? new FileVault(vaultSource) : vaultSource;
  const clientOptions = {
    baseUrl: cfg.jira.instanceUrl.replace(/\/$/, ""),
    idempotencyDir,
    deployment: cfg.jira.deployment ?? "auto",
    auth: cfg.jira.auth ?? { type: "bearer" as const },
    onEgress,
    tokenProvider: async () => {
      try {
        return await vault.get("jira-pat");
      } catch {
        throw new TypedError("E_AUTH", "Jira PAT 未配置（设置页 vault 向导写入条目 jira-pat）");
      }
    },
  };
  return new JiraRestClient(clientOptions);
}

// Electron 组装：工作区 DB + 配置里的 Jira 实例（凭证经 vault 解析，S15 无凭证时返回 E_AUTH 提示）。
export interface ManualCleanupConfirmationAggregate {
  kind: DataLifecycleManualCleanupKind;
  count: number;
  estimatedBytes: number;
  unknownSizeCount: number;
  recovery: "backup" | "rebuildable";
}

export interface ManualCleanupConfirmationSummary {
  inventoryDigest: string;
  selectedCount: number;
  estimatedBytes: number;
  unknownSizeCount: number;
  backupRequiredCount: number;
  backupExemptCount: number;
  byKind: readonly ManualCleanupConfirmationAggregate[];
}

export type ConfirmManualCleanup = (summary: ManualCleanupConfirmationSummary) => Promise<boolean>;

export interface IpcRegistrationOptions {
  /** Passive hosts expose persisted data without recovery, scheduled jobs or MCP subprocesses. */
  background?: boolean;
  /** Trusted transport wiring; never supplied by an IPC caller. */
  onAuditReady?: (audit: AuditWriter) => void;
  /** Host-owned renderer guard for local-only task download paths. */
  isTrustedDesktopTaskRead?: (event: unknown) => boolean;
  /** Host-native approval only; no renderer-supplied confirmation boolean. */
  confirmMcpTool?: ConfirmMcpTool;
  confirmConversationModel?: (approval: ConversationModelApproval) => Promise<boolean>;
  confirmFixWrite?: (plan: FixWritePlan) => Promise<boolean>;
  confirmFixPermission?: (pending: AgentInteraction, decision: boolean) => Promise<boolean>;
  confirmTaskJiraRepair?: (approval: TaskRepairApproval) => Promise<boolean>;
  confirmTaskJiraDelivery?: (approval: TaskDeliveryApproval) => Promise<boolean>;
  /** Host-native approval for destructive manual cleanup; absent hosts fail closed. */
  confirmManualCleanup?: ConfirmManualCleanup;
  selectMcpExportPath?: (suggestedFileName: string) => Promise<string | null>;
  selectDataBackupExportDirectory?: (suggestedName: string) => Promise<string | null>;
  selectDataBackupImportDirectory?: () => Promise<string | null>;
  selectSkillDirectory?: () => Promise<string | null>;
  selectAgentDirectory?: () => Promise<string | null>;
  selectReportDirectory?: () => Promise<string | null>;
  jiraMcpSource?: JiraTicketSource;
  /** Injectable task runtime boundary for isolated integration tests and controlled hosts. */
  agentExecution?: AgentExecutionService;
  repairWorkspace?: RepairWorkspace;
  validationCommands?: () => readonly ValidationCommand[];
  validationRunner?: ValidationRunner;
  /** Host-native authorization; renderer payloads cannot approve upgrade mutations. */
  authorizeUpgrade?: AuthorizeUpgrade;
  /** Real local installer boundary. Omit to keep package activation disabled. */
  packageActivation?: PackageActivationPort;
  /** Desktop OS keychain/safeStorage boundary for the vault master key. */
  vaultKeyProtector?: VaultKeyProtector;
  /** Current-state hash check for imported local Codex/Claude configuration. */
  localAgentSourcePreflight?: LocalAgentSourcePreflight;
  /** Main-process structured log sink shared with query/stream/renderer ingest. */
  fileSink?: FileSink;
  /** Host-owned process memory snapshot; renderer cannot supply measurements. */
  processMemoryUsage?: () =>
    | Promise<{ mainRssBytes: number; rendererRssBytes: number | null }>
    | { mainRssBytes: number; rendererRssBytes: number | null };
  /** Local-only diagnostic capture on a new main-process soft/hard memory level. */
  captureMemoryReport?: (snapshot: {
    mainRssBytes: number;
    rendererRssBytes: number | null;
    level: "soft" | "hard";
  }) => void;
}

function readAllowMcpStdio(configFile: string): boolean {
  try {
    const config = readAppConfig(configFile);
    return config.security?.mcp?.allowStdio === true;
  } catch {
    return false;
  }
}

function readConfiguredMcpSkillCatalogServerId(configFile: string): string | undefined {
  try {
    const config = readAppConfig(configFile);
    const serverId = config.skills?.catalogProviders?.mcpSkillLoader?.serverId;
    return typeof serverId === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(serverId)
      ? serverId
      : undefined;
  } catch {
    return undefined;
  }
}

const WORKFLOW_PROFILE_SCOPE = {
  permissions: ["read"],
  // Dynamic Skills are separately snapshotted by ApplicationSkillActivationService.
  mcpTools: [
    "source.read",
    "source.search",
    "source.list",
    "jira.getIssue",
    "jira.search",
    "jira.getAttachment",
    "jira.listLogAttachments",
    "jira.downloadLogs",
  ],
  skillIds: [],
  externalDataBoundary: { jira: true, logs: true, source: true, network: false },
};

function createProviderProfileSnapshotService(
  configFile: string,
  profilesFile: string,
): ProviderProfileSnapshotService | undefined {
  try {
    const config = readAppConfig(configFile);
    const llm = config.llm;
    if (!llm?.default || !Array.isArray(llm.providers)) return undefined;
    const store = applicationSkillProviderStore(profilesFile, llm);
    if (!store.get(llm.default)) return undefined;
    return {
      capture: () =>
        store.createSnapshot(llm.default, {
          ...WORKFLOW_PROFILE_SCOPE,
          fallback: llm.fallback,
        }),
    };
  } catch {
    return undefined;
  }
}

function readConfiguredValidationCommands(configFile: string): ValidationCommand[] {
  return readAppConfig(configFile).workspace?.validation?.commands ?? [];
}

function readMaxConcurrentTasks(configFile: string): number {
  try {
    const cfg = readAppConfig(configFile);
    const value = cfg.taskQueue?.maxConcurrentTasks;
    if (typeof value === "number" && Number.isFinite(value))
      return Math.min(5, Math.max(1, Math.trunc(value)));
  } catch {
    // 配置缺失或损坏时使用设计默认值。
  }
  return 3;
}

/** Validates the renderer payload before it can select any lifecycle-erasure target. */
export function validateManualCleanupConfirmPayload(
  payload: unknown,
): DataLifecycleManualCleanupConfirmRequest {
  const value = payload as { inventoryDigest?: unknown; handles?: unknown; confirmed?: unknown };
  const handles = Array.isArray(value?.handles) ? value.handles : null;
  if (
    typeof value?.inventoryDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.inventoryDigest) ||
    !handles ||
    handles.length === 0 ||
    !handles.every((handle) => typeof handle === "string" && /^[a-f0-9]{64}$/.test(handle)) ||
    new Set(handles).size !== handles.length ||
    value.confirmed !== true
  ) {
    throw new TypedError("E_VALIDATION", "手动清理确认载荷无效");
  }
  return {
    inventoryDigest: value.inventoryDigest,
    handles: handles as string[],
    confirmed: true,
  };
}

export function registerIpcHandlers(
  ipcMain: IpcMainHandlePort,
  broadcast: (topic: string, payload: unknown) => void,
  options: IpcRegistrationOptions = {},
): { close(): Promise<void>; suspend(): void; resume(): void } {
  const home = agentHome();
  const paths = workspacePaths(home);
  ensureWorkspace(paths);
  const databaseFile = path.join(paths.root, "storage.db");
  const upgradeRuntime = createUpgradeRuntime({
    root: paths.root,
    configFile: paths.userConfigFile,
    databaseFile,
    packageActivation: options.packageActivation,
  });
  const upgrade = createUpgradeIpcHandlers(upgradeRuntime, options.authorizeUpgrade);
  ensureBuiltinApplicationSkills(paths.root, paths.userConfigFile);
  const db = openDatabase(databaseFile);
  // MCP 先于工单域初始化：工单数据读取必须通过独立 Jira MCP 配置。
  const mcpStore = new McpConfigStore(path.join(paths.root, "mcp-servers.json"));
  // 内置模板不带服务地址，因此不能在启动时播种（http 缺 url 过不了 schema）。
  // 用户在「MCP 管理 > 内置模板」填好地址后由 mcp.add 落盘。
  const mcpVault = new FileVault(paths.vaultDir, { keyProtector: options.vaultKeyProtector });
  const allowStdio = readAllowMcpStdio(paths.userConfigFile);
  const audit = new AuditWriter(db);
  const profilesFile = path.join(paths.root, "provider-profiles.json");
  const aiSettings = new AiSettingsService({
    profilesFile,
    selectionFile: path.join(paths.root, "ai-selection.json"),
    vault: mcpVault,
    allowedOrigins: () => {
      const configured = readAppConfig(paths.userConfigFile).llm?.allowedExternalOrigins;
      return configured ?? undefined;
    },
    onLlmAudit: (event) => audit.append({ actor: "system", action: event.type, payload: event }),
    onLlmUsage: (event) => audit.append({ actor: "system", action: "llm.usage", payload: event }),
  });
  registerAiSettingsHandlers(ipcMain, aiSettings);
  const ticketChat = new TicketChatService({
    file: path.join(paths.root, "ticket-chat", "history.sqlite"),
    models: () => {
      const { profiles, selectedId } = aiSettings.get();
      return {
        selectedId,
        models: profiles.map(({ id, name, agent, model }) => ({ id, name, agent, model })),
      };
    },
    resolve: (id, override) => {
      const profile = aiSettings.get().profiles.find((item) => item.id === id);
      if (!profile) throw new TypedError("E_NOT_FOUND", "所选 AI 连接已删除或不可用");
      const model = override ?? profile.model;
      const client = aiSettings.client(id, { model, timeoutMs: 90_000 });
      return {
        model,
        agent: profile.agent,
        connectionName: profile.name,
        generate: async ({ messages, signal, requestId, onDelta }) =>
          (await client.streamChat(messages, { signal, requestId, onDelta })).content,
      };
    },
  });
  registerTicketChatHandlers(ipcMain, ticketChat);
  const agentRunHost: { service?: AgentRunService } = {};
  const mcpApprovalAdapter: AgentAdapter = {
    id: "workflow-mcp-permission",
    version: "1",
    capabilities: { cancel: true, input: true, permission: true, resume: false, steer: false },
    inputSchema: {
      type: "object",
      required: ["serverId", "tool", "argumentsJson", "payloadHash"],
      additionalProperties: false,
      properties: {
        serverId: { type: "string" },
        tool: { type: "string" },
        argumentsJson: { type: "string" },
        payloadHash: { type: "string" },
      },
    },
    outputSchema: {
      type: "object",
      required: ["approved"],
      additionalProperties: false,
      properties: { approved: { type: "boolean" } },
    },
    execute: async (request, context) => {
      const input = request.input as {
        serverId: string;
        tool: string;
        argumentsJson: string;
        payloadHash: string;
      };
      const pending = context.requestInput({
        kind: "permission",
        humanOnly: true,
        prompt: `MCP ${input.serverId} / ${input.tool}\n${input.argumentsJson}`,
        schema: { type: "boolean" },
        intentHash: input.payloadHash,
      });
      if (options.confirmMcpTool && agentRunHost.service) {
        const responder = {
          id: "workflow-local-user",
          capabilities: ["read", "approve"],
          human: true,
        };
        const interaction = agentRunHost.service
          .interactions(responder)
          .find((item) => item.agentRunId === context.agentRunId);
        if (interaction)
          void options
            .confirmMcpTool(input)
            .then((approved) => {
              agentRunHost.service!.provideInput(
                {
                  agentRunId: context.agentRunId,
                  requestId: interaction.id,
                  revision: interaction.revision,
                  commandId: `native-${interaction.id}`,
                  value: approved,
                },
                responder,
              );
            })
            .catch(() => undefined); // A closed/consumed dialog never grants permission or replays the call.
      }
      const approved = await pending;
      return { approved: approved === true };
    },
  };
  options.onAuditReady?.(audit);
  const config = createConfigHandlers({
    configFile: paths.userConfigFile,
    projectFile: () => {
      const root = readAppConfig(paths.userConfigFile).workspace?.root;
      return root ? projectConfigFile(root) : undefined;
    },
    audit: (action, payload) => audit.append({ actor: "human", action, payload }),
  });
  const auditDownloadEgress = (event: {
    type: "download.egress";
    target: string;
    method: "GET";
    path: string;
  }) => audit.append({ actor: "system", action: event.type, payload: event });
  const mcpManager = new McpManager(mcpStore, {
    resolveSecret: (entry) => mcpVault.get(entry),
    allowStdio,
    quotaStore: new SqliteMcpQuotaStore(db),
    onEgress: (event) => audit.append({ actor: "system", action: event.type, payload: event }),
    authorizeToolCall: createMcpToolAuthorizer(
      async (request) => {
        const durableAgents = agentRunHost.service;
        if (!durableAgents) return false;
        const actor = {
          id: "workflow-local-user",
          capabilities: ["read", "control"],
          human: false,
        };
        const run = durableAgents.start(
          {
            schemaVersion: 1,
            commandId: `mcp-permission-${randomUUID()}`,
            goal: "Approve the exact upstream MCP invocation",
            definition: { id: mcpApprovalAdapter.id, version: "1" },
            profile: { id: "host-policy", revision: 1, configHash: "mcp-permission-v1" },
            inputSchemaVersion: 1,
            outputSchemaVersion: 1,
            input: request,
            budget: { maxCalls: 1, maxDepth: 0, maxParallel: 1, timeoutMs: 300_000 },
          },
          actor,
        );
        const result = await durableAgents.wait(run.agentRunId, actor);
        return (
          result.status === "completed" &&
          (result.result as { approved?: boolean })?.approved === true
        );
      },
      ({ action, record }) => {
        audit.append({
          actor:
            action === "approval.approved" || action === "approval.rejected" ? "human" : "system",
          action,
          payload: {
            approvalId: record?.approvalId,
            kind: record?.kind,
            payloadHash: record?.payloadHash,
            status: record?.status,
          },
        });
      },
    ),
  });
  mcpManager.on("syncFailed", () => {
    broadcast("mcp.status_changed", { state: "FAILED", reason: "config_sync_failed" });
    audit.append({ actor: "system", action: "mcp.config_sync_failed", payload: {} });
  });
  const syncMcp = (): void => {
    void mcpManager
      .sync()
      .catch(() =>
        broadcast("mcp.status_changed", { state: "FAILED", reason: "config_sync_failed" }),
      );
  };
  // Health is owned by the unified Scheduler; retain only config watching here.
  if (options.background !== false)
    void mcpManager
      .startWatching()
      .catch(() =>
        broadcast("mcp.status_changed", { state: "FAILED", reason: "config_watch_failed" }),
      );
  // 遗留明文 Token 迁移进 vault（异步不阻塞装配；迁移写盘后 sync 会按 diff 重建受影响连接）。
  if (options.background !== false)
    void migrateBuiltinHeaderSecrets(mcpStore, mcpVault)
      .then((done) => {
        if (done.length > 0) syncMcp();
      })
      .catch(() =>
        broadcast("mcp.status_changed", { state: "FAILED", reason: "credential_migration_failed" }),
      );
  if (options.background !== false) syncMcp();
  const jiraMcpStore = new JiraMcpConfigStore(path.join(paths.root, "jira-mcp.json"));
  const jiraMcpSource = options.jiraMcpSource ?? new JiraMcpTicketSource(jiraMcpStore, mcpManager);
  const deps: SearchHandlersDeps = {
    search: new TicketSearch(db),
    tickets: new TicketDao(db),
    jiraMcp: jiraMcpSource,
  };
  const configFile = paths.userConfigFile;
  const jiraEffectsDir = path.join(paths.root, "jira-effects");
  // 优先使用显式 REST 配置；否则复用 Jira MCP 选中的站点地址和 vault Token。
  const auditJiraEgress: JiraEgressAudit = (event) =>
    audit.append({ actor: "system", action: event.type, payload: event });
  const jira = createConfiguredJiraRestClient(
    configFile,
    mcpVault,
    jiraEffectsDir,
    auditJiraEgress,
  );
  const effectiveJira =
    jira ??
    createMcpJiraRestClient(jiraMcpStore, mcpStore, mcpVault, jiraEffectsDir, auditJiraEgress);
  // Resolve configuration afresh at dispatch: rotated/removed endpoints never keep a stale credential route.
  mcpManager.registerRestProvider(
    createJiraRestProvider(
      () =>
        createConfiguredJiraRestClient(configFile, mcpVault, jiraEffectsDir, auditJiraEgress) ??
        createMcpJiraRestClient(jiraMcpStore, mcpStore, mcpVault, jiraEffectsDir, auditJiraEgress),
    ),
    JIRA_REST_READ_TOOLS,
  );
  const imageFetch = async (url: string): Promise<{ mimeType: string; bytes: Buffer }> => {
    if (!effectiveJira) throw new TypedError("E_AUTH", "未配置 Jira 图片访问");
    return effectiveJira.fetchImage(url);
  };
  // One source manager/index generation is shared by Settings IPC and Agent Toolbox reads.
  // This prevents a Toolbox call from observing a different repository snapshot than the UI.
  const sourceManager = new RepoManager({ reposRoot: paths.repos });
  const sourceContextLinesBudget = () => dataLifecycle.budgetLimits("sourceContextLines").hardLimit;
  const sourceService = new SourceIndexService({
    manager: sourceManager,
    indexRoot: path.join(paths.root, "index"),
  });
  const sourceIndex = createSourceIndexHandlers({
    configFile,
    reposRoot: paths.repos,
    indexRoot: path.join(paths.root, "index"),
    manager: sourceManager,
    service: sourceService,
  });
  const sourceAndGit = createToolboxSourceAndGitPorts({
    manager: sourceManager,
    service: sourceService,
    // status() refreshes config and rejects a disabled/unconfigured repository before every read.
    allowRepository: (repoId) => {
      sourceIndex.status({ repoId });
    },
    // Registry carries this host-only scope; direct port calls remain denied by default.
    canReadDiff: (_input, context) => context.approvedTools?.includes("git.diff") === true,
    maxSourceContextLines: sourceContextLinesBudget,
  });
  const repo = createRepoHandlers({
    configFile,
    sourceIndex,
  });
  const defaultDownloadRoot = path.join(os.homedir(), "Downloads");
  const logDownload = createLogDownloadHandlers({ configFile, defaultRoot: defaultDownloadRoot });
  const downloadRootResolver = () => readConfiguredDownloadRoot(configFile, defaultDownloadRoot);
  // aria2 大文件下载器（守护进程懒启动；二进制不可用时 handler 自动回退内存下载）。
  const aria2 = new Aria2Downloader();

  // S14 业务闭环：GateManager（G4）+ 审计写入（先脱敏）+ workflow 装配。
  const taskLogs = new TaskLogDao(db);
  const cases = new CaseDao(db);
  bootstrapBuiltinCaseLibrary(cases, audit);
  const toolbox = createToolboxRuntime({
    jiraMcp: jiraMcpSource,
    jira: effectiveJira,
    sourceAndGit,
    logs: createTaskLogToolboxStore(taskLogs),
    cases: createCaseToolboxStore(cases),
    audit,
    resultRoot: paths.root,
  });
  publishTaskTimeline(audit, broadcast);
  const approvalDao = new ApprovalDao(db);
  const approvalStore: ApprovalStore = {
    upsert(record: ApprovalRecord): void {
      approvalDao.upsert({
        id: record.approvalId,
        task_id: record.taskId,
        kind: record.kind,
        status: record.status,
        approver_note: record.approverNote ?? null,
        created_at: String(record.createdAt),
        decided_at: record.decidedAt === undefined ? null : String(record.decidedAt),
        payload_json: JSON.stringify(record.payload),
        payload_hash: record.payloadHash,
        ticket_key: record.ticketKey ?? null,
        transition_id: record.transitionId ?? null,
        expires_at: String(record.expiresAt),
        consumed_at: record.consumedAt === undefined ? null : String(record.consumedAt),
      });
    },
    get(approvalId: string): ApprovalRecord | undefined {
      const row = approvalDao.get(approvalId);
      if (!row) return undefined;
      let payload: unknown = {};
      try {
        payload = row.payload_json ? JSON.parse(row.payload_json) : {};
      } catch {
        payload = {};
      }
      return {
        approvalId: row.id,
        taskId: row.task_id,
        kind: row.kind as ApprovalRecord["kind"],
        payload,
        status: row.status as ApprovalRecord["status"],
        approverNote: row.approver_note ?? undefined,
        createdAt: Number(row.created_at),
        decidedAt: row.decided_at ? Number(row.decided_at) : undefined,
        expiresAt: row.expires_at ? Number(row.expires_at) : 0,
        consumedAt: row.consumed_at ? Number(row.consumed_at) : undefined,
        payloadHash: row.payload_hash ?? "",
        ticketKey: row.ticket_key ?? undefined,
        transitionId: row.transition_id ?? undefined,
      };
    },
    consume(approvalId, expected, now): boolean {
      return approvalDao.consume(approvalId, expected, now);
    },
  };
  const gate = new GateManager({
    store: approvalStore,
    audit: ({ action, record, detail }: GateAuditRecord) =>
      audit.append({
        actor:
          action === "approval.approved" && detail?.decisionSource === "automation"
            ? "system"
            : action === "approval.approved" || action === "approval.rejected"
              ? "human"
              : "system",
        action,
        taskId: record?.taskId,
        payload: {
          approvalId: record?.approvalId,
          kind: record?.kind,
          ticketKey: record?.ticketKey,
          transitionId: record?.transitionId,
          payloadHash: record?.payloadHash,
          status: record?.status,
          expiresAt: record?.expiresAt,
          decidedAt: record?.decidedAt,
          consumedAt: record?.consumedAt,
          ...detail,
        },
      }),
  });
  const workflow = effectiveJira
    ? new JiraWorkflowService({
        jira: effectiveJira,
        gate,
        audit: (event, payload) => audit.append({ actor: "ui", action: event, payload }),
      })
    : undefined;
  const ticket = createTicketHandlers({
    tickets: deps.tickets,
    audit,
    jiraMcp: jiraMcpSource,
    // 附件详情与手动下载也复用 MCP fallback，避免 UI 与任务流水线对 Jira 能力判断不一致。
    jira: effectiveJira,
    workflow,
    imageFetch,
    pullState: new PullStateDao(db),
    filters: new FilterDao(db),
    downloadRoot: defaultDownloadRoot,
    downloadRootResolver,
    aria2,
    attachmentDownloadBytesPerSecond: () =>
      dataLifecycle.budgetLimits("attachmentBytesPerSecond").softLimit,
    onEvent: broadcast,
    onEgress: auditDownloadEgress,
  });
  const filter = createFilterHandlers({ filters: new FilterDao(db) });

  // S18 SkillStore（三级覆盖 + 热加载；用户级目录 = 工作区 skills/）。
  const skillStore = new SkillStore({
    userDir: paths.skills,
    stateFile: path.join(paths.root, "skills-state.json"),
    providerIds: () => readConfiguredSkillProviderIds(configFile),
  });
  const skill = createSkillHandlers({
    providerIds: () => readConfiguredSkillProviderIds(configFile),
    store: skillStore,
    selectDirectory: options.selectSkillDirectory,
  });
  const legacyProviderProfile = createProviderProfileSnapshotService(configFile, profilesFile);
  const providerProfile: ProviderProfileSnapshotService = {
    capture: () => {
      const id = aiSettings.selectedId();
      if (!id) return legacyProviderProfile?.capture();
      aiSettings.llm(id); // Fail closed if the selected connection or its egress authorization is gone.
      return applicationSkillProviderStore(profilesFile).createSnapshot(id, WORKFLOW_PROFILE_SCOPE);
    },
  };
  const toolResultTokensBudget = { get: undefined as (() => number | undefined) | undefined };
  const applicationSkills = createApplicationSkillServices(configFile, paths.workspaces);
  const jiraDownloadSkill = new JiraDownloadSkill({
    jira: () =>
      createConfiguredJiraRestClient(configFile, mcpVault, jiraEffectsDir, auditJiraEgress) ??
      createMcpJiraRestClient(jiraMcpStore, mcpStore, mcpVault, jiraEffectsDir, auditJiraEgress),
    credentials: async () => {
      const current = readAppConfig(configFile);
      if (current.jira?.instanceUrl) {
        return {
          baseUrl: current.jira.instanceUrl,
          token: await mcpVault.get("jira-pat"),
          ...(current.jira.auth?.type === "basic" ? { username: current.jira.auth.email } : {}),
        };
      }
      const binding = jiraMcpStore.load();
      const server = mcpStore.load().config.servers.find((item) => item.id === binding?.serverId);
      const baseUrl = server?.headers?.["X-JIRA-URL"];
      const tokenRef = server?.headers?.["X-JIRA-TOKEN"];
      const entry = tokenRef ? parseVaultRef(tokenRef) : null;
      if (!baseUrl || !entry) throw new TypedError("E_AUTH", "请先在设置中配置 Jira 站点和 Token");
      return { baseUrl, token: await mcpVault.get(entry) };
    },
    downloadRoot: downloadRootResolver,
    artifactRoot: path.join(paths.root, "attachments"),
    limits: () => ({
      maxFileBytes: dataLifecycle.budgetLimits("attachmentBytes").hardLimit ?? 2 * 1024 ** 3,
      maxTotalBytes: dataLifecycle.budgetLimits("attachmentBytes").hardLimit ?? 2 * 1024 ** 3,
      timeoutMs: 300_000,
    }),
  });
  const applicationSkillNativeJiraDownloader = jiraDownloadSkill;
  const nativeTools: ConfiguredAgentNativeTools = {
    applicationSkills,
    onLlmAudit: (event) => audit.append({ actor: "system", action: event.type, payload: event }),
    onLlmUsage: (event) => audit.append({ actor: "system", action: "llm.usage", payload: event }),
    maxToolResultTokens: () => toolResultTokensBudget.get?.(),
    jiraLogDownloader: applicationSkillNativeJiraDownloader,
    toolbox,
  };
  // Keep legacy config assembly defensive at startup. Settings-managed profiles are
  // resolved lazily below, so a stale selectedId cannot prevent the host from starting.
  const configuredToolLoop = createConfiguredAgentToolLoopFromFile(
    configFile,
    mcpVault,
    paths.workspaces,
    nativeTools,
  );
  const localSkillCatalog = new LocalSkillRootProvider(new SkillRootStore(configFile), {
    snapshotsRoot: paths.workspaces,
  });
  const mcpSkillCatalogServerId = readConfiguredMcpSkillCatalogServerId(configFile);
  const skillCatalog = new LocalFirstSkillCatalogProvider(
    localSkillCatalog,
    mcpSkillCatalogServerId
      ? [new AgentSkillLoaderMcpProvider(mcpManager, { serverId: mcpSkillCatalogServerId })]
      : [],
  );
  const workflowGatewayRuntime =
    configuredToolLoop?.workflowGatewayRuntime ??
    new AppMainWorkflowGatewayRuntime({
      toolbox: toolbox.ports,
      skills: applicationSkills.activation,
      python: applicationSkills.runner,
    });
  const agents = new AgentService(paths.agents, path.join(paths.root, "agents-state.json"), {
    applicationSkills,
    applicationSkillNativeJiraDownloader,
    applicationSkillProviderProfile: (input) => {
      const llm = readAppConfig(configFile).llm;
      const selected = input.profileId ?? aiSettings.selectedId() ?? llm?.default;
      if (!selected) return undefined;
      const store = applicationSkillProviderStore(
        path.join(paths.root, "provider-profiles.json"),
        llm,
      );
      const profile = store.get(selected);
      if (!profile) throw new TypedError("E_NOT_FOUND", "Agent Profile 不存在");
      if (
        (input.profileRevision !== undefined && input.profileRevision !== profile.revision) ||
        (input.profileConfigHash && input.profileConfigHash !== profile.configHash)
      )
        throw new TypedError("E_CONFLICT", "Agent Profile 在任务排队后已变化");
      return store.createSnapshot(selected, {
        permissions: ["read"],
        mcpTools: [
          "skill.catalog",
          "skill.load",
          "skill.read",
          "python.run",
          "jira.downloadSkillLogs",
        ],
        skillIds: [input.skillId],
        externalDataBoundary: { jira: true, logs: true, source: false, network: false },
        fallback: { enabled: false, providerIds: [], requireExplicitApproval: true },
      });
    },
    applicationSkillRuntimeProvider: async (snapshot) => {
      const llm = readAppConfig(configFile).llm;
      const store = applicationSkillProviderStore(
        path.join(paths.root, "provider-profiles.json"),
        llm,
      );
      const profile = store.get(snapshot.profileId);
      if (!profile) throw new TypedError("E_NOT_FOUND", "Agent Profile 不存在");
      return createApplicationSkillSdkProvider(profile, snapshot, mcpVault, paths.root);
    },
    onAgentEvent: (event) =>
      audit.append({
        actor: "system",
        action: event.type,
        taskId: "taskId" in event ? event.taskId : undefined,
        payload: event,
      }),
    // Local Roots always work independently; an MCP catalog is explicit and read-only.
    skillCatalog,
    onSkillActivation: (event) =>
      audit.append({
        actor: "system",
        action: "skill.activation",
        taskId: event.taskId,
        payload: event,
      }),
    ...(configuredToolLoop ? { toolLoop: configuredToolLoop } : {}),
    resolveToolLoop: (profile) =>
      resolveSelectedAgentToolLoop(profile, configuredToolLoop, {
        currentSelectedId: () => aiSettings.selectedId(),
        ownsProfile: aiSettings.owns.bind(aiSettings),
        create: (profileId, configHash) => {
          const llm = aiSettings.llm(profileId, configHash);
          return createConfiguredAgentToolLoop(
            { ...readAppConfig(configFile), llm },
            configFile,
            mcpVault,
            paths.workspaces,
            nativeTools,
          );
        },
      }),
    workflowGatewayRuntime,
  });
  const taskDao = new TaskDao(db);
  const legacyAgents = createLegacyAgentPort({
    execution: options.agentExecution ?? agents,
    descriptors: () => agents.list(),
    businessEffectAttempt: (input) => {
      const task = taskDao.get(input.taskId);
      if (!task?.output_json) return undefined;
      const output = JSON.parse(task.output_json) as Record<string, unknown>;
      if (output.effectProtocolVersion !== 1) return undefined;
      const attempt = output.effectAttempt ?? 0;
      if (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 0)
        throw new TypedError("E_TASK_STATE", "副作用轮次检查点无效");
      return attempt;
    },
    profile: (input) =>
      input.providerProfileSnapshot
        ? {
            id: input.providerProfileSnapshot.profileId,
            revision: input.providerProfileSnapshot.profileRevision,
            configHash: input.providerProfileSnapshot.configHash,
          }
        : { id: "legacy-host", revision: 1, configHash: "legacy-host-bound" },
  });
  const resolveAgentProfile = (id: string) => {
    const store = applicationSkillProviderStore(
      path.join(paths.root, "provider-profiles.json"),
      readAppConfig(configFile).llm,
    );
    const profile = store.get(id);
    if (!profile?.enabled)
      throw new TypedError("E_PERMISSION", "Explicit Agent Profile is unavailable");
    return {
      profile,
      snapshot: store.createSnapshot(id, {
        permissions: ["read"],
        mcpTools: ["jira.getIssue", "jira.search", "jira.getAttachment"],
        skillIds: [],
        externalDataBoundary: { jira: true, logs: false, source: false, network: false },
        fallback: { enabled: false, providerIds: [], requireExplicitApproval: true },
      }),
    };
  };
  const productionAdapters = createProductionAgentAdapters({
    agents: () => agents.list(),
    resolveProfile: resolveAgentProfile,
    createProvider: (profile, snapshot) =>
      createApplicationSkillSdkProvider(profile, snapshot, mcpVault, paths.root),
    workflowGatewayRuntime,
  });
  const skillToolAgent = createProductionToolAgent(applicationSkills);
  const jiraFixModel = () => createJiraFixLocalModel(configFile, audit, mcpVault);
  const budgetForEvidence = () =>
    Math.min(
      dataLifecycle.budgetLimits("attachmentBytes").hardLimit ?? Infinity,
      dataLifecycle.budgetLimits("attachmentConfirmationBytes").softLimit ?? Infinity,
      dataLifecycle.budgetLimits("attachmentBytes").softLimit ?? Infinity,
    );
  const defaultEvidence = createJiraFixEvidenceLoader(
    () =>
      createConfiguredJiraRestClient(configFile, mcpVault, jiraEffectsDir, auditJiraEgress) ??
      createMcpJiraRestClient(jiraMcpStore, mcpStore, mcpVault, jiraEffectsDir, auditJiraEgress),
    budgetForEvidence,
  );
  function checkFixSite(b: BoundPolicy) {
    const cfg = loadAppConfig(configFile);
    if (
      cfg.source !== "loaded" ||
      cfg.warnings.length ||
      cfg.config.jira?.instanceUrl?.replace(/\/$/, "") !== b.p.site ||
      cfg.config.jira?.deployment !== "cloud"
    )
      throw new TypedError("E_PERMISSION", "M3 需要显式配置并固定到同一 Jira Cloud 站点");
    return cfg.config.jira;
  }
  function pinnedJira(
    b: BoundPolicy,
    entry: "jira-pat" | "jira-fix-write-token",
    readPolicy = loadWritePolicy,
  ) {
    const config = checkFixSite(b);
    let credentialHash: string | undefined;
    return new JiraRestClient({
      baseUrl: b.p.site,
      deployment: "cloud",
      auth: config.auth ?? { type: "bearer" },
      onEgress: auditJiraEgress,
      idempotencyDir: jiraEffectsDir,
      tokenProvider: async () => {
        if (
          readPolicy().binding !== b.binding ||
          JSON.stringify(checkFixSite(b).auth) !== JSON.stringify(config.auth)
        )
          throw new TypedError("E_PERMISSION", "Jira 写策略或身份已变化");
        const token = await mcpVault.get(entry);
        const hash = createHash("sha256").update(token).digest("hex");
        if (credentialHash && hash !== credentialHash)
          throw new TypedError("E_PERMISSION", "本次核验期间凭证已轮换");
        credentialHash = hash;
        return token;
      },
    });
  }
  const jiraFixAdapter = createJiraFixAdapter({
    model: jiraFixModel,
    workRoot: path.join(paths.root, "jira-fix-staging"),
    loadEvidence: (ticket, signal, binding) => {
      if (!binding) return defaultEvidence(ticket, signal);
      const b = loadWritePolicy();
      if (b.binding !== binding || b.p.ticketKey !== ticket)
        throw new TypedError("E_PERMISSION", "M3 任务的证据来源已变化");
      return createJiraFixEvidenceLoader(() => pinnedJira(b, "jira-pat"), budgetForEvidence)(
        ticket,
        signal,
      );
    },
  });
  const durableAgents = new AgentRunService({
    file: path.join(paths.root, "agent-runs.sqlite"),
    adapters: [
      jiraFixAdapter,
      mcpApprovalAdapter,
      skillToolAgent.adapter,
      createManagerAgentAdapter(),
      ...legacyAgents.adapters,
      ...productionAdapters,
    ],
    capabilityHandlers: skillToolAgent.handlers,
    businessReceipts: ({ agentRunId, businessRunId, attempt }) =>
      projectTaskEffectReceipts({
        agentRunId,
        businessTaskId: businessRunId,
        effects: taskDao.effects(businessRunId, attempt),
      }),
    authorizeCapability: (intent) => skillToolAgent.authorize(intent),
    authorize: (request) => {
      // Neither the request's goal nor its input supplies execution authority.
      // The legacy adapter separately requires an exact, live host-only binding.
      if (request.definition.id === jiraFixAdapter.id)
        return { profile: activeJiraFixProfile(jiraFixModel), capabilities: ["read"] };
      if (request.definition.id === mcpApprovalAdapter.id && request.profile.id === "host-policy")
        return {
          profile: { id: "host-policy", revision: 1, configHash: "mcp-permission-v1" },
          capabilities: ["read"],
        };
      if (request.profile.id === "legacy-host")
        return {
          profile: { id: "legacy-host", revision: 1, configHash: "legacy-host-bound" },
          capabilities: ["read"],
        };
      if (
        request.definition.id === skillToolAgent.adapter.id &&
        request.profile.id === "host-skill-policy"
      )
        return {
          profile: { id: "host-skill-policy", revision: 1, configHash: "declared-skill-v1" },
          capabilities: ["read", "skill.runTool"],
        };
      const snapshot = resolveAgentProfile(request.profile.id).snapshot;
      if (!snapshot) throw new TypedError("E_PERMISSION", "No host-approved Agent Profile");
      return {
        profile: {
          id: snapshot.profileId,
          revision: snapshot.profileRevision,
          configHash: snapshot.configHash,
        },
        capabilities: ["read"],
      };
    },
  });
  agentRunHost.service = durableAgents;
  const productionDefinitions = new Set(
    productionAdapters.map((adapter) => `${adapter.id}@${adapter.version}`),
  );
  const refreshProductionAgents = () => {
    for (const adapter of createProductionAgentAdapters({
      agents: () => agents.list(),
      resolveProfile: resolveAgentProfile,
      createProvider: (profile, snapshot) =>
        createApplicationSkillSdkProvider(profile, snapshot, mcpVault, paths.root),
      workflowGatewayRuntime,
    })) {
      const key = `${adapter.id}@${adapter.version}`;
      if (!productionDefinitions.has(key)) {
        durableAgents.registerAdapter(adapter);
        productionDefinitions.add(key);
      }
    }
  };
  const getLocalAgentActor = () => {
    const external = currentExternalOperationAuthority();
    return {
      id: "workflow-local-user",
      capabilities: external?.grants ?? ["read", "control", "approve"],
      human: false,
    };
  };
  const fixes = new JiraFixService(
    durableAgents,
    jiraFixModel,
    options.confirmFixPermission,
    (ticket) => {
      // A missing, invalid, or revoked opt-in never upgrades an analysis (including historical M1/M2 runs).
      try {
        const b = loadWritePolicy();
        checkFixSite(b);
        return b.p.ticketKey === ticket ? b.binding : undefined;
      } catch {
        return undefined;
      }
    },
  );
  registerJiraFixHandlers(ipcMain, fixes, getLocalAgentActor);
  const conversations = new JiraFixConversationService({
    file: path.join(paths.root, "jira-fix-conversations.sqlite"),
    snapshot: (taskId, actor) => fixes.snapshot({ taskId }, actor),
    ...createJiraFixConversationAnswer({
      configFile,
      audit,
      vault: mcpVault,
      confirm: options.confirmConversationModel,
    }),
  });
  registerConversationHandlers(ipcMain, conversations, getLocalAgentActor);
  const writeLedger = path.join(paths.root, "jira-fix-writes.sqlite");
  const fixWrites = new JiraFixWriteService({
    file: writeLedger,
    snapshot: (taskId, actor) => fixes.snapshot({ taskId }, actor),
    confirm: options.confirmFixWrite,
    port: createJiraFixWriteRuntime({
      home: fs.realpathSync.native(paths.root),
      checkSite: checkFixSite,
      jira: (b) => pinnedJira(b, "jira-fix-write-token"),
    }),
  });
  registerJiraFixWriteHandlers(ipcMain, fixWrites, getLocalAgentActor);
  registerAgentRunHandlers(
    ipcMain,
    {
      catalog: () => {
        refreshProductionAgents();
        return durableAgents.catalog();
      },
      start: (request, actor) => {
        refreshProductionAgents();
        return durableAgents.start(request, actor);
      },
      list: (actor) => durableAgents.list(actor),
      get: (id, actor) => durableAgents.get(id, actor),
      events: (id, cursor, actor) => durableAgents.events(id, cursor, actor),
      cancel: (id, actor) => durableAgents.cancel(id, actor),
      interactions: (actor) => durableAgents.interactions(actor),
      provideInput: (reply, actor) => durableAgents.provideInput(reply, actor),
      artifact: (id, handle, actor) => durableAgents.artifact(id, handle, actor),
    },
    {
      actor: getLocalAgentActor,
      ...(options.confirmMcpTool
        ? {
            confirmPermission: async (interaction, reply) =>
              options.confirmMcpTool!({
                serverId: "workflow-agent",
                tool: interaction.id,
                argumentsJson: JSON.stringify({
                  prompt: interaction.prompt,
                  response: reply.value,
                  runId: interaction.agentRunId,
                }),
                payloadHash: interaction.intentHash,
              }),
          }
        : {}),
    },
  );
  const taskAgentExecution = options.agentExecution ?? legacyAgents.wrap(durableAgents);
  const skillExecutions = new ApplicationSkillExecutionService({
    directory: path.join(paths.root, "application-skill-runs"),
    runtime: applicationSkills.runtime,
    runner: applicationSkills.runner,
    artifactsRoot: path.join(paths.root, "task-artifacts"),
    invocationCapabilities: (skillId) => {
      const entry = applicationSkills.activation.listSkills().find((skill) => skill.id === skillId);
      return [
        ...new Set(
          entry?.tools.flatMap(
            (tool) =>
              tool.capabilities ?? [
                tool.runtime && tool.runtime !== "python"
                  ? ("externalProcess" as const)
                  : ("python" as const),
              ],
          ) ?? [],
        ),
      ];
    },
    providers: () => {
      const llm = readAppConfig(configFile).llm;
      const store = applicationSkillProviderStore(
        path.join(paths.root, "provider-profiles.json"),
        llm,
      );
      const defaultId = aiSettings.selectedId() ?? llm?.default;
      return {
        ...(defaultId ? { defaultId } : {}),
        providers: store
          .list()
          .map(({ id, name, runtime, enabled }) => ({ id, name, runtime, enabled })),
      };
    },
    selectProvider: (requested) => {
      const llm = readAppConfig(configFile).llm;
      const id = requested ?? aiSettings.selectedId() ?? llm?.default;
      if (!id) return undefined;
      return applicationSkillProviderStore(
        path.join(paths.root, "provider-profiles.json"),
        llm,
      ).resolveActive(id);
    },
    saveProvider: (input) =>
      saveApplicationSkillProvider(
        path.join(paths.root, "provider-profiles.json"),
        mcpVault,
        input,
      ),
    importer: new ApplicationSkillImporter(
      configFile,
      path.join(paths.root, "imported-application-skills"),
    ),
    invoke: (input) => agents.invokeApplicationSkill(input),
    audit: (event) =>
      audit.append({ actor: "system", action: event.action, taskId: event.runId, payload: event }),
  });
  registerApplicationSkillExecutionHandlers(ipcMain, skillExecutions);

  // S17 任务运行时：TaskRegistry（18 相位流水线 + G1~G4 门禁 + 事件推送）。
  const dataBackup = createDataBackupHandlers({
    workspaceRoot: paths.root,
    backupsRoot: paths.backups,
    db,
    selectExportDirectory: options.selectDataBackupExportDirectory,
    selectImportDirectory: options.selectDataBackupImportDirectory,
    onImported: () => {
      deps.tickets.invalidateLifecycleInventory();
      audit.invalidateLifecycleInventory();
      syncMcp();
    },
  });
  const dataLifecycleHost = createFileLifecycleHost({
    root: paths.root,
    roots: {
      logs: paths.logs,
      workspaces: paths.workspaces,
      "repository-clones": paths.repos,
      reports: paths.reports,
      backups: paths.backups,
      diagnostics: path.join(paths.root, "diagnostics"),
    },
    tasks: taskDao,
    audit,
  });
  const caseLifecycleReceiptRoot = path.join(paths.root, "lifecycle-idempotency", "cases");
  const casesLifecycle = createCasesLifecycleAdapter({
    inventory: (now, staleDays) => cases.lifecycleInventory(now, staleDays),
    backup: {
      async createBackup(_plan, idempotencyKey): Promise<void> {
        const receipt = path.join(
          caseLifecycleReceiptRoot,
          `${createHash("sha256").update(idempotencyKey).digest("hex")}.backup.json`,
        );
        if (fs.existsSync(receipt)) return;
        const result = await dataBackup.export();
        if (result.canceled || !result.path) throw new Error("case lifecycle backup was cancelled");
        fs.mkdirSync(caseLifecycleReceiptRoot, { recursive: true });
        fs.writeFileSync(receipt, JSON.stringify({ idempotencyKey, backupPath: result.path }), {
          mode: 0o600,
        });
      },
    },
    erasure: {
      async assertErasable(targets): Promise<void> {
        if (targets.some((target) => target.metadata?.protection !== "cleanup-eligible")) {
          throw new Error("generic case erasure may only target cleanup-eligible cases");
        }
      },
      async erase(target, idempotencyKey): Promise<void> {
        const inventory = cases.lifecycleInventory();
        const eligible = inventory.groups.find((group) => group.protection === "cleanup-eligible");
        if (
          !eligible ||
          target.metadata?.lifecycleGeneration !== inventory.generationDigest ||
          target.metadata?.lifecycleFingerprint !== eligible.generationDigest
        )
          throw new Error("case lifecycle inventory changed");
        const planId = `case-lifecycle-${createHash("sha256").update(idempotencyKey).digest("hex")}`;
        const plan = cases.getCleanupPlan(planId) ?? cases.createCleanupPlan({ id: planId });
        const result = cases.confirmCleanupPlan(plan.id);
        if (result.status !== "completed" && result.status !== "already_completed") {
          throw new Error(`case lifecycle cleanup did not complete: ${result.status}`);
        }
      },
    },
  });
  const attachmentRoot = path.join(paths.root, "attachments");
  const attachmentLifecycle = createAttachmentLifecycleAdapter({
    root: attachmentRoot,
    receiptRoot: path.join(paths.root, "lifecycle-idempotency", "attachments"),
    protectedDirectories: () => {
      const protectedDirectories = new Set<string>();
      const protectAll = (): void => {
        if (!fs.existsSync(attachmentRoot)) return;
        for (const name of fs.readdirSync(attachmentRoot)) {
          const candidate = path.join(attachmentRoot, name);
          try {
            const stat = fs.lstatSync(candidate);
            if (!stat.isSymbolicLink() && stat.isDirectory())
              protectedDirectories.add(fs.realpathSync(candidate));
          } catch {
            // Unreadable entries remain unavailable to cleanup inventory.
          }
        }
      };
      for (const row of taskDao.lifecycleArtifactOutputs()) {
        // A terminal task has already passed the TaskRunner cleanup boundary. If a crash
        // happened after its terminal checkpoint was persisted, the leftover private artifact
        // is orphaned and must not remain protected forever. Running/paused/queued tasks still
        // need their exact artifact directory protected for recovery.
        const terminal =
          row.phase === "DONE" || row.phase === "FAILED" || row.queue_state === "ABORTED";
        if (terminal) continue;
        try {
          const output = JSON.parse(row.output_json ?? "{}") as {
            _logArtifact?: { directory?: unknown };
          };
          if (typeof output._logArtifact?.directory === "string") {
            const candidate = path.resolve(output._logArtifact.directory);
            try {
              const stat = fs.lstatSync(candidate);
              if (stat.isSymbolicLink() || !stat.isDirectory()) {
                protectAll();
              } else {
                // Canonicalize the persisted path before comparing it with the adapter scan.
                // On macOS, for example, /var may resolve to /private/var; comparing only
                // path.resolve() would silently turn a live task artifact into an orphan.
                protectedDirectories.add(fs.realpathSync(candidate));
              }
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT") protectAll();
            }
          } else if (output._logArtifact !== undefined) protectAll();
        } catch {
          protectAll();
        }
      }
      return protectedDirectories;
    },
  });
  const ticketLifecycleReceiptRoot = path.join(paths.root, "lifecycle-idempotency", "tickets");
  const ticketLifecycle = createTicketLifecycleAdapter({
    inventory: (now, retentionDays) => deps.tickets.lifecycleCleanupInventory(now, retentionDays),
    retentionDays: () => readAppConfig(configFile).dataLifecycle?.ticketRetentionDays ?? 0,
    backup: {
      async createBackup(_plan, idempotencyKey): Promise<void> {
        const receipt = path.join(
          ticketLifecycleReceiptRoot,
          `${createHash("sha256").update(idempotencyKey).digest("hex")}.backup.json`,
        );
        if (fs.existsSync(receipt)) return;
        const result = await dataBackup.export();
        if (result.canceled || !result.path)
          throw new Error("ticket lifecycle backup was cancelled");
        fs.mkdirSync(ticketLifecycleReceiptRoot, { recursive: true });
        fs.writeFileSync(receipt, JSON.stringify({ idempotencyKey, backupPath: result.path }), {
          mode: 0o600,
        });
      },
    },
    erasure: {
      async assertErasable(targets): Promise<void> {
        if (targets.some((target) => target.metadata?.protection !== "cleanup-eligible"))
          throw new Error("generic ticket erasure may only target cleanup-eligible tickets");
      },
      async erase(target, idempotencyKey): Promise<void> {
        const keys = JSON.parse(target.metadata?.lifecycleInventory ?? "[]") as unknown;
        if (!Array.isArray(keys) || !keys.every((key) => typeof key === "string"))
          throw new Error("ticket lifecycle inventory is invalid");
        deps.tickets.deleteLifecycleInventory({
          keys,
          inventoryDigest: target.metadata?.lifecycleFingerprint ?? "",
          cutoffAt: target.metadata?.lifecycleCutoffAt ?? "",
          idempotencyKey,
        });
      },
    },
  });
  const auditLifecycleReceiptRoot = path.join(paths.root, "lifecycle-idempotency", "audit");
  const auditLifecycle = createAuditLifecycleAdapter({
    inventory: () => audit.lifecycleArchiveSnapshot(),
    backup: {
      async createBackup(_plan, idempotencyKey): Promise<void> {
        const receipt = path.join(
          auditLifecycleReceiptRoot,
          `${createHash("sha256").update(idempotencyKey).digest("hex")}.backup.json`,
        );
        if (fs.existsSync(receipt)) return;
        const result = await dataBackup.export();
        if (result.canceled || !result.path)
          throw new Error("audit lifecycle backup was cancelled");
        fs.mkdirSync(auditLifecycleReceiptRoot, { recursive: true });
        fs.writeFileSync(receipt, JSON.stringify({ idempotencyKey, backupPath: result.path }), {
          mode: 0o600,
        });
      },
    },
    erasure: {
      async assertErasable(targets): Promise<void> {
        if (targets.some((target) => target.kind !== "audit"))
          throw new Error("audit lifecycle target is invalid");
      },
      async erase(target, idempotencyKey): Promise<void> {
        const highWatermark = Number(target.metadata?.lifecycleHighWatermark);
        audit.archiveLifecycleInventory({
          highWatermark,
          inventoryDigest: target.metadata?.lifecycleFingerprint ?? "",
          archiveRoot: path.join(paths.root, "audit-archives"),
          idempotencyKey,
        });
      },
    },
  });
  const preferencesLifecycle = createPreferencesLifecycleAdapter({
    root: paths.root,
    relativeFiles: ["config.json", "mcp-servers.json", "jira-mcp.json", "skills-state.json"],
    receiptRoot: path.join(paths.root, "lifecycle-idempotency", "preferences"),
    backup: {
      async createBackup(_plan, idempotencyKey): Promise<void> {
        const receipt = path.join(
          paths.root,
          "lifecycle-idempotency",
          "preferences",
          `${createHash("sha256").update(idempotencyKey).digest("hex")}.backup.json`,
        );
        if (fs.existsSync(receipt)) return;
        const result = await dataBackup.export();
        if (result.canceled || !result.path)
          throw new Error("preferences lifecycle backup was cancelled");
        fs.mkdirSync(path.dirname(receipt), { recursive: true });
        fs.writeFileSync(receipt, JSON.stringify({ idempotencyKey, backupPath: result.path }), {
          mode: 0o600,
        });
      },
    },
  });
  const sourceIndexLifecycle = createSourceIndexLifecycleAdapter({
    listCurrent: () =>
      sourceIndex.list().map((repository) => ({
        repoId: repository.id,
        sourceIdentity: sourceManager.sourceIdentity(repository.id),
        generationToken: sourceService.expectedGeneration(repository.id)?.generationToken ?? null,
        status: sourceService.status(repository.id),
      })),
    clear: (repoId, expected) => sourceService.clear(repoId, expected),
    receiptRoot: path.join(paths.root, "lifecycle-idempotency", "source-index"),
  });
  const dataLifecycle = createDataLifecycleRuntime({
    configFile,
    ...composeLifecycleHosts(dataLifecycleHost, [
      casesLifecycle,
      attachmentLifecycle,
      ticketLifecycle,
      auditLifecycle,
      preferencesLifecycle,
      sourceIndexLifecycle,
    ]),
  });
  toolResultTokensBudget.get = () => dataLifecycle.budgetLimits("toolResultTokens").hardLimit;
  const repairWorkspace =
    options.repairWorkspace ?? new GitRepairWorkspace(path.join(paths.workspaces, "repairs"));
  const registry = new TaskRegistry(
    {
      tickets: deps.tickets,
      tasks: taskDao,
      cases,
      audit,
      gate,
      // 显式 REST 优先；没有 REST 时复用 Jira MCP 的站点和 Vault Token，
      // 让 N1 取单与 N2 日志附件下载使用同一个有效 Jira 客户端。
      jira: effectiveJira,
      jiraDownloadSkill,
      readOnlyJiraAnalysis: createDelegatedLogAnalysis({
        workRoot: path.join(paths.workspaces, "jira-log-analysis"),
        target: input => {
          const store = applicationSkillProviderStore(profilesFile);
          const profile = selectLogAnalysisProfile(store.list(), aiSettings.selectedId() ?? readAppConfig(configFile).llm?.default,
            input.providerProfileSnapshot);
          const runtime = logAnalysisRuntime(profile);
          if (runtime === "codex-sdk") {
            if (!aiSettings.owns(profile.id) || profile.transport !== "openai-responses") {
              throw new TypedError("E_AUTH", "Codex 日志分析需要在 AI 设置中配置支持工具调用的 OpenAI Responses 连接。");
            }
            return { id: profile.id,
              createCodexClient: () => aiSettings.client(profile.id, { timeoutMs: 45_000, expectedHash: profile.configHash }),
            };
          }
          if (profile.runtime === "none") {
            if (!aiSettings.owns(profile.id) || profile.transport !== "anthropic" || profile.metadata?.credentialScheme === "bearer") {
              throw new TypedError("E_AUTH", "所选 Claude API 连接与当前 Claude Agent SDK 的协议或认证方式不兼容。");
            }
            aiSettings.llm(profile.id, profile.configHash);
          }
          const snapshot = store.createSnapshot(profile.id, {
            permissions: ["read"], mcpTools: [], skillIds: [],
            externalDataBoundary: { jira: true, logs: true, source: false, network: false },
            fallback: { enabled: false, providerIds: [], requireExplicitApproval: true },
          });
          return { id: profile.id,
            create: async () => {
              const current = applicationSkillProviderStore(profilesFile).get(profile.id);
              if (!current || current.configHash !== profile.configHash) throw new TypedError("E_CONFLICT", "日志分析连接已变化，请重新开始分析。");
              if (current.runtime === "none") aiSettings.llm(current.id, current.configHash);
              // Bind the SDK to this exact compatible connection without changing its stored transport profile.
              return createApplicationSkillSdkProvider({ ...current, runtime }, snapshot, mcpVault, paths.root);
            },
          };
        },
      }),
      // 仍保留 Jira MCP 取单兜底（例如 MCP 提供了非 REST 的取单能力）。
      ticketSource: jiraMcpSource,
      workflow,
      downloadRoot: defaultDownloadRoot,
      downloadRootResolver,
      attachmentArtifactRoot: attachmentRoot,
      attachmentDownloadBytesPerSecond: () =>
        dataLifecycle.budgetLimits("attachmentBytesPerSecond").softLimit,
      caseRecallTopK: () => dataLifecycle.budgetLimits("caseInjectionCount").hardLimit,
      attachmentDownloadBudget: (key, observedBytes) =>
        dataLifecycle.evaluateBudget(key, observedBytes),
      logAnalysisBudgetLimits: () => ({
        logBytes: dataLifecycle.budgetLimits("logBytes"),
        logLines: dataLifecycle.budgetLimits("logLines"),
      }),
      sourceRepositories: () => readConfiguredSourceRepositories(configFile),
      agentExecution: taskAgentExecution,
      repairWorkspace,
      validationCommands:
        options.validationCommands ?? (() => readConfiguredValidationCommands(configFile)),
      validationRunner: options.validationRunner ?? new ExecValidationRunner(),
      validationLogRoot: path.join(paths.workspaces, "validation-logs"),
      repositoryLockRoot: path.join(paths.root, "repository-locks"),
      recoveryValidator: new RuntimeTaskRecoveryValidator({
        tasks: taskDao,
        ticketSource: effectiveJira ?? jiraMcpSource,
        repairWorkspace,
        workflow,
      }),
      providerProfile,
      ...(options.localAgentSourcePreflight
        ? { localAgentSources: options.localAgentSourcePreflight }
        : {}),
      onEvent: broadcast,
      upsertTicket: (t) => deps.tickets.upsert(ticketToRow(t)),
      skillStore,
    },
    { maxConcurrentTasks: readMaxConcurrentTasks(configFile) },
  );
  // 主进程重启后恢复未结束检查点：人工审批仍停在原节点，无 pending 的 RUNNING 任务转为暂停，等待流程页点击继续执行。
  if (options.background !== false) registry.restorePersisted();
  const taskRepair: TaskJiraRepair = new TaskJiraRepair({
    tasks: taskDao,
    audit,
    workRoot: path.join(paths.workspaces, "reviewed-repairs"),
    repositories: () => readConfiguredSourceRepositories(configFile),
    commands: () => options.validationCommands?.() ?? readConfiguredValidationCommands(configFile),
    model: jiraFixModel,
    confirm: options.confirmTaskJiraRepair,
    deliveryStarted: (taskId): boolean => taskDelivery.started(taskId),
    onChanged: (taskId) =>
      broadcast("task.node", { taskId, nodeId: "Jira Agent 隔离验证", state: "progress" }),
    updateLive: (taskId, checkpoint) => {
      const runner = registry.get(taskId);
      if (runner) {
        runner.output._jiraRepair = checkpoint;
        runner.output.repairWorkflow = checkpoint.view;
      }
    },
  });
  const taskDelivery: TaskJiraDelivery = new TaskJiraDelivery({
    file: writeLedger,
    source: taskRepair.deliverySource.bind(taskRepair),
    adapters: createTaskDeliveryAdapters({
      home: fs.realpathSync.native(paths.root),
      policy: loadTaskDeliveryPolicy,
      checkSite: checkFixSite,
      jira: (b) => pinnedJira(b, "jira-fix-write-token", loadTaskDeliveryPolicy),
    }),
    release: createTaskReleaseRuntime({
      checkSite: checkFixSite,
      jira: b => pinnedJira(b, "jira-fix-write-token", loadTaskDeliveryPolicy),
    }),
    confirm: options.confirmTaskJiraDelivery,
    onChanged: (taskId) =>
      broadcast("task.node", { taskId, nodeId: "Jira Agent 第四期交付", state: "progress" }),
  });
  const requireDeliveryOwner = (event: unknown) => {
    if (
      currentExternalOperationAuthority() !== undefined ||
      options.isTrustedDesktopTaskRead?.(event) !== true
    ) {
      throw new TypedError("E_PERMISSION", "第四期仅在桌面 owner 的可信窗口中操作");
    }
  };
  const task = createTaskHandlers({
    repairView: taskRepair.view.bind(taskRepair),
    deliveryView: taskDelivery.view.bind(taskDelivery),
    registry,
    tasks: taskDao,
    audit,
    tickets: deps.tickets,
  });
  const handlers = createSearchHandlers({
    ...deps,
    taskByTicket: (ticketKey) => {
      const live = registry.byTicket(ticketKey);
      if (live) {
        return {
          phase: live.state.phase,
          status: live.state.status,
          queueState: live.queueState,
          group: taskGroupOf(live.state.phase, live.state.status, live.pending !== null),
        };
      }
      const persisted = taskDao.latestByTicket(ticketKey);
      if (!persisted) return undefined;
      const view = rowToView(persisted, deps.tickets);
      return {
        phase: view.phase,
        status: view.status,
        queueState: view.queueState,
        group: view.group,
      };
    },
  });

  // P1-08: one main-process periodic scheduler; individual services keep their own state ownership.
  const scheduler = createApplicationScheduler({
    configFile,
    workspaceRoot: paths.root,
    mcpManager,
    ticket,
    sourceIndex,
    logDownload,
    dataLifecycle,
    memoryUsage: options.processMemoryUsage,
    captureMemoryReport: options.captureMemoryReport,
    cases,
    audit,
    registry,
    broadcast,
  });
  if (options.background !== false) scheduler.start();
  const schedulerIpc = createSchedulerIpcHandlers(scheduler);

  // P2-04: local-only structured diagnostics, shared by Electron IPC and CLI.
  const diag = createDiagHandlers({
    audit,
    homeRoot: paths.root,
    dbPath: path.join(paths.root, "storage.db"),
    logsDir: paths.logs,
    diagDir: path.join(paths.root, "diagnostics"),
    crashDir: path.join(paths.root, "crashes"),
  });

  const logs = new LogObservabilityService({
    logsDir: paths.logs,
    fileSink: options.fileSink,
    broadcast,
  });

  // S19 报告导出（默认目录 reports/<key>/，UI §7.5）。
  const report = createReportHandlers({
    repairView: taskRepair.view.bind(taskRepair),
    registry,
    audit,
    tasks: taskDao,
    tickets: deps.tickets,
    reportsRoot: paths.reports,
    configFile,
    selectDirectory: options.selectReportDirectory,
  });

  // S23 历史归档：从 task_session 与 reports/ 读取只读历史，不依赖内存 registry。
  const archive = createArchiveHandlers({
    tasks: taskDao,
    tickets: deps.tickets,
    audit,
    reportsRoot: () => report.getConfig().root,
  });

  // S20 重复问题查找与克隆（UI §5.3）。
  const duplicate = createDuplicateHandlers({
    tickets: deps.tickets,
    workflow,
    audit,
    onEvent: broadcast,
  });

  // MCP 管理面（S6）：McpManager + 配置 store 装配。
  const mcp = createMcpHandlers({
    store: mcpStore,
    manager: mcpManager,
    exportRoot: paths.backups,
    selectExportPath: options.selectMcpExportPath,
    vault: mcpVault,
    allowStdio,
  });
  mcpManager.on("serverStateChanged", (e: { id: string; to: string }) => {
    broadcast("mcp.status_changed", { serverId: e.id, state: e.to });
  });
  const jiraMcp = createJiraMcpHandlers({
    store: jiraMcpStore,
    source: jiraMcpSource,
    mcpStore,
    onChanged: syncMcp,
  });
  const caseLibrary = createCaseLibraryHandlers({ cases });
  const caseCleanup = createCaseCleanupHandlers({ cases, audit, dataBackup });

  ipcMain.handle("ticket.searchLocal", (_e, payload: unknown) => handlers.searchLocal(payload));
  ipcMain.handle("ticket.searchJira", (_e, payload: unknown) => handlers.searchJira(payload));
  ipcMain.handle("ticket.searchNaturalLanguage", (_e, payload: unknown) =>
    handlers.searchNaturalLanguage(payload),
  );
  ipcMain.handle("ticket.get", (_e, payload: unknown) => ticket.get(payload));
  ipcMain.handle("ticket.receipt", (_e, payload: unknown) => ticket.receipt(payload));
  ipcMain.handle("ticket.pull", (_e, payload: unknown) => ticket.pull(payload));
  ipcMain.handle("ticket.import", (_e, payload: unknown) => ticket.import(payload));
  ipcMain.handle("ticket.attachment.download", (_e, payload: unknown) =>
    ticket.attachmentDownload(payload),
  );
  ipcMain.handle("ticket.image.fetch", (_e, payload: unknown) => ticket.imageFetch(payload));
  ipcMain.handle("ticket.refreshStatus", (_e, payload: unknown) => ticket.refreshStatus(payload));
  ipcMain.handle("ticket.transition", (_e, payload: unknown) => ticket.transition(payload));
  ipcMain.handle("ticket.comment", (_e, payload: unknown) => ticket.comment(payload));
  ipcMain.handle("ticket.clone", (_e, payload: unknown) => ticket.clone(payload));
  ipcMain.handle("ticket.duplicateConfirm", (_e, payload: unknown) =>
    ticket.duplicateConfirm(payload),
  );
  ipcMain.handle("filter.save", (_e, payload: unknown) => filter.save(payload));
  ipcMain.handle("filter.list", () => filter.list());
  ipcMain.handle("filter.delete", (_e, payload: unknown) => filter.delete(payload));
  ipcMain.handle("filter.export", (_e, payload: unknown) => filter.export(payload));
  ipcMain.handle("filter.import", (_e, payload: unknown) => filter.import(payload));
  ipcMain.handle("task.create", (_e, payload: unknown) => task.create(payload));
  ipcMain.handle("task.queue", (_e, payload: unknown) => task.queue(payload));
  ipcMain.handle("task.moveToFront", (_e, payload: unknown) => task.moveToFront(payload));
  ipcMain.handle("task.removeFromQueue", (_e, payload: unknown) => task.removeFromQueue(payload));
  ipcMain.handle("task.pauseInQueue", (_e, payload: unknown) => task.pauseInQueue(payload));
  ipcMain.handle("task.pauseQueue", () => task.pauseQueue());
  ipcMain.handle("task.resumeQueue", () => task.resumeQueue());
  ipcMain.handle("task.queueSnapshot", () => task.queueSnapshot());
  ipcMain.handle("task.list", (_e, payload: unknown) => task.list(payload));
  ipcMain.handle("task.get", (event, payload: unknown) =>
    task.get(payload, {
      includeLogLocation:
        currentExternalOperationAuthority() === undefined &&
        options.isTrustedDesktopTaskRead?.(event) === true,
    }),
  );
  ipcMain.handle("task.receipts", (_e, payload: unknown) => task.receipts(payload));
  ipcMain.handle("task.records", (_e, payload: unknown) => task.records(payload));
  ipcMain.handle("task.timeline.get", (_e, payload: unknown) => task.timeline(payload));
  ipcMain.handle("task.pause", (_e, payload: unknown) => task.pause(payload));
  ipcMain.handle("task.takeOver", (_e, payload: unknown) => task.takeOver(payload));
  ipcMain.handle("task.abort", (_e, payload: unknown) => task.abort(payload));
  ipcMain.handle("task.resume", (_e, payload: unknown) => task.resume(payload));
  ipcMain.handle("task.approve", (_e, payload: unknown) => task.approve(payload));
  ipcMain.handle("task.repairPlan", (_e, payload: unknown) => taskRepair.plan(payload));
  ipcMain.handle("task.repairApply", (_e, payload: unknown) => taskRepair.apply(payload));
  ipcMain.handle("task.deliveryPreview", (event, payload: unknown) => {
    requireDeliveryOwner(event);
    return taskDelivery.preview(payload);
  });
  ipcMain.handle("task.deliveryExecute", (event, payload: unknown) => {
    requireDeliveryOwner(event);
    return taskDelivery.execute(payload);
  });
  ipcMain.handle("task.deliveryReconcile", (event, payload: unknown) => {
    requireDeliveryOwner(event);
    return taskDelivery.reconcile(payload);
  });
  ipcMain.handle("task.retry", (_e, payload: unknown) => task.retry(payload));
  ipcMain.handle("task.overrideRoute", (_e, payload: unknown) => task.overrideRoute(payload));
  ipcMain.handle("task.queueCounts", () => task.queueCounts());
  ipcMain.handle("repo.list", () => repo.list());
  ipcMain.handle("repo.add", (_e, payload: unknown) => repo.add(payload));
  ipcMain.handle("repo.remove", (_e, payload: unknown) => repo.remove(payload));
  registerSourceIndexIpcHandlers(ipcMain, sourceIndex);
  // Keep literal registrations here so the repository IPC contract audit can verify production wiring.
  ipcMain.handle("scheduler.status", () => schedulerIpc.status());
  ipcMain.handle("scheduler.setEnabled", (_e, payload: unknown) =>
    schedulerIpc.setEnabled(payload),
  );
  ipcMain.handle("upgrade.status", () => upgrade.status());
  ipcMain.handle("upgrade.dryRun", (_e, payload: unknown) => upgrade.dryRun(payload));
  ipcMain.handle("upgrade.apply", (_e, payload: unknown) => upgrade.upgrade(payload));
  ipcMain.handle("upgrade.rollback", (_e, payload: unknown) => upgrade.rollback(payload));
  const download = createDownloadHandlers({
    aria2,
    downloadRootResolver,
    maxBytesPerSecond: () => dataLifecycle.budgetLimits("attachmentBytesPerSecond").softLimit,
    onEvent: broadcast,
    onEgress: auditDownloadEgress,
  });
  ipcMain.handle("download.engineStatus", () => download.engineStatus());
  ipcMain.handle("download.start", (_e, payload: unknown) => download.start(payload));
  ipcMain.handle("logDownload.getConfig", () => logDownload.getConfig());
  ipcMain.handle("logDownload.saveConfig", (_e, payload: unknown) =>
    logDownload.saveConfig(payload),
  );
  ipcMain.handle("logDownload.list", () => logDownload.list());
  ipcMain.handle("logDownload.delete", (_e, payload: unknown) => logDownload.delete(payload));
  ipcMain.handle("dataBackup.export", () => dataBackup.export());
  ipcMain.handle("dataBackup.import", () => dataBackup.import());
  ipcMain.handle("case.library.metrics", () => caseLibrary.metrics());
  ipcMain.handle("case.cleanup.preview", (_e, payload: unknown) => caseCleanup.preview(payload));
  ipcMain.handle("case.cleanup.pending", () => caseCleanup.pending());
  ipcMain.handle("case.cleanup.create", (_e, payload: unknown) => caseCleanup.create(payload));
  ipcMain.handle("case.cleanup.confirm", (_e, payload: unknown) => caseCleanup.confirm(payload));
  ipcMain.handle("case.cleanup.cancel", (_e, payload: unknown) => caseCleanup.cancel(payload));
  ipcMain.handle("dataLifecycle.storageSummary", () => dataLifecycle.storageSummary());
  ipcMain.handle("dataLifecycle.manualCleanup.preview", () => dataLifecycle.manualCleanupPreview());
  ipcMain.handle("dataLifecycle.manualCleanup.confirm", async (_e, payload: unknown) => {
    const request = validateManualCleanupConfirmPayload(payload);
    let authorization: Awaited<
      ReturnType<typeof dataLifecycle.manualCleanupAuthorizationSelection>
    >;
    try {
      authorization = await dataLifecycle.manualCleanupAuthorizationSelection(request);
    } catch (error) {
      if (error instanceof Error && error.message.includes("inventory changed")) {
        throw new TypedError("E_VALIDATION", "手动清理清单已变化");
      }
      throw error;
    }
    const selected = authorization.candidates;
    if (!options.confirmManualCleanup) {
      throw new TypedError("E_PERMISSION", "主机未提供手动清理确认能力");
    }

    const aggregates = new Map<string, ManualCleanupConfirmationAggregate>();
    for (const candidate of selected) {
      const key = `${candidate.kind}\0${candidate.recovery}`;
      const current = aggregates.get(key) ?? {
        kind: candidate.kind,
        count: 0,
        estimatedBytes: 0,
        unknownSizeCount: 0,
        recovery: candidate.recovery,
      };
      current.count += 1;
      current.estimatedBytes += candidate.bytes;
      if (candidate.byteEstimateBasis === "unknown") current.unknownSizeCount += 1;
      aggregates.set(key, current);
    }
    const summary: ManualCleanupConfirmationSummary = {
      inventoryDigest: authorization.inventoryDigest,
      selectedCount: selected.length,
      estimatedBytes: selected.reduce((total, candidate) => total + candidate.bytes, 0),
      unknownSizeCount: selected.filter((candidate) => candidate.byteEstimateBasis === "unknown")
        .length,
      backupRequiredCount: selected.filter((candidate) => candidate.recovery === "backup").length,
      backupExemptCount: selected.filter((candidate) => candidate.recovery === "rebuildable")
        .length,
      byKind: [...aggregates.values()].sort((left, right) =>
        `${left.kind}:${left.recovery}`.localeCompare(`${right.kind}:${right.recovery}`),
      ),
    };
    if (!(await options.confirmManualCleanup(summary))) {
      throw new TypedError("E_PERMISSION", "手动清理未获主机确认");
    }

    return dataLifecycle.confirmManualCleanup(request);
  });
  ipcMain.handle("dataLifecycle.workspaceCleanup.pending", () =>
    dataLifecycle.pendingWorkspaceCleanup(),
  );
  ipcMain.handle("dataLifecycle.workspaceCleanup.confirm", (_e, payload: unknown) => {
    const value = payload as { planId?: unknown; itemIds?: unknown; confirmed?: unknown };
    if (
      typeof value?.planId !== "string" ||
      !Array.isArray(value.itemIds) ||
      !value.itemIds.every((id) => typeof id === "string") ||
      value.confirmed !== true
    )
      throw new TypedError("E_VALIDATION", "工作区清理确认载荷无效");
    return dataLifecycle.confirmPendingWorkspaceCleanup({
      planId: value.planId,
      itemIds: value.itemIds,
      confirmed: true,
    });
  });
  ipcMain.handle("dataLifecycle.workspaceCleanup.cancel", (_e, payload: unknown) => {
    const value = payload as { planId?: unknown; itemIds?: unknown };
    if (
      typeof value?.planId !== "string" ||
      !Array.isArray(value.itemIds) ||
      !value.itemIds.every((id) => typeof id === "string")
    )
      throw new TypedError("E_VALIDATION", "工作区清理取消载荷无效");
    return dataLifecycle.cancelPendingWorkspaceCleanup({
      planId: value.planId,
      itemIds: value.itemIds,
    });
  });
  ipcMain.handle("skill.list", () => skill.list());
  ipcMain.handle("skill.save", (_e, payload: unknown) => skill.save(payload));
  ipcMain.handle("skill.rebind", (_e, payload: unknown) => skill.rebind(payload));
  ipcMain.handle("skill.delete", (_e, payload: unknown) => skill.delete(payload));
  ipcMain.handle("skill.restore", (_e, payload: unknown) => skill.restore(payload));
  ipcMain.handle("skill.purge", (_e, payload: unknown) => skill.purge(payload));
  ipcMain.handle("skill.setDefault", (_e, payload: unknown) => skill.setDefault(payload));
  ipcMain.handle("skill.setEnabled", (_e, payload: unknown) => skill.setEnabled(payload));
  ipcMain.handle("skill.import", (_e, payload: unknown) => skill.import(payload));
  ipcMain.handle("skill.importDirectory", (_e, payload: unknown) => skill.importDirectory(payload));
  ipcMain.handle("skill.export", (_e, payload: unknown) => skill.export(payload));
  ipcMain.handle("skill.testRender", (_e, payload: unknown) => skill.testRender(payload));
  ipcMain.handle("agent.list", () => agents.list());
  ipcMain.handle("agent.save", (_e, payload: unknown) =>
    agents.save((payload as { manifest?: unknown })?.manifest),
  );
  ipcMain.handle("agent.delete", (_e, payload: unknown) =>
    agents.delete((payload as { id?: string })?.id ?? ""),
  );
  ipcMain.handle("agent.restore", (_e, payload: unknown) =>
    agents.restore((payload as { id?: string })?.id ?? ""),
  );
  ipcMain.handle("agent.purge", (_e, payload: unknown) =>
    agents.purge((payload as { id?: string })?.id ?? ""),
  );
  ipcMain.handle("agent.setEnabled", (_e, payload: unknown) => {
    const p = payload as { id?: string; enabled?: boolean };
    return agents.setEnabled(p?.id ?? "", p?.enabled ?? false);
  });
  ipcMain.handle("agent.setSkillBinding", (_e, payload: unknown) => {
    const p = payload as { id?: string; binding?: { mode?: unknown; pinnedSkillId?: unknown } };
    return agents.setSkillBinding(p?.id ?? "", {
      mode: p?.binding?.mode as "pinned" | "automatic" | "none",
      ...(typeof p?.binding?.pinnedSkillId === "string"
        ? { pinnedSkillId: p.binding.pinnedSkillId }
        : {}),
    });
  });
  ipcMain.handle("agent.import", (_e, payload: unknown) =>
    agents.import((payload as { content?: string })?.content ?? ""),
  );
  ipcMain.handle("agent.importDirectory", () => {
    if (!options.selectAgentDirectory) {
      throw new TypedError("E_INTERNAL", "当前运行环境不支持选择 Agent 文件夹");
    }
    return agents.importDirectory(options.selectAgentDirectory);
  });
  ipcMain.handle("agent.export", (_e, payload: unknown) =>
    agents.export((payload as { id?: string })?.id ?? ""),
  );
  ipcMain.handle("logs.query", (_e, payload: unknown) => logs.query(payload));
  ipcMain.handle("logs.stream.subscribe", (_e, payload: unknown) => logs.subscribe(payload));
  ipcMain.handle("logs.stream.unsubscribe", (_e, payload: unknown) => logs.unsubscribe(payload));
  ipcMain.handle("logs.ingestRenderer", (_e, payload: unknown) => logs.ingestRenderer(payload));
  ipcMain.handle("diag.export", () => diag.export());
  ipcMain.handle("report.getConfig", () => report.getConfig());
  ipcMain.handle("report.saveConfig", (_e, payload: unknown) => report.saveConfig(payload));
  ipcMain.handle("report.selectDirectory", () => report.selectDirectory());
  ipcMain.handle("report.preview", (_e, payload: unknown) => report.preview(payload));
  ipcMain.handle("report.export", (_e, payload: unknown) => report.export(payload));
  ipcMain.handle("archive.list", (_e, payload: unknown) => archive.list(payload));
  ipcMain.handle("archive.get", (_e, payload: unknown) => archive.get(payload));
  ipcMain.handle("ticket.duplicate.find", (_e, payload: unknown) => duplicate.find(payload));
  ipcMain.handle("ticket.duplicate.result", (_e, payload: unknown) => duplicate.result(payload));
  ipcMain.handle("ticket.duplicate.confirm", (_e, payload: unknown) => duplicate.confirm(payload));
  ipcMain.handle("app.getState", () => ({ mcpAggStatus: "gray", queueCount: 0, version: "0.1.0" }));
  ipcMain.handle("vault.list", () => mcpVault.list());
  ipcMain.handle("vault.set", async (_e, payload: unknown) => {
    const value = (payload ?? {}) as { entry?: unknown; value?: unknown };
    if (typeof value.entry !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.entry)) {
      throw new TypedError("E_VALIDATION", "vault entry 无效");
    }
    if (typeof value.value !== "string" || value.value.length === 0) {
      throw new TypedError("E_VALIDATION", "vault value 不能为空");
    }
    await mcpVault.set(value.entry, value.value);
    audit.append({ actor: "human", action: "vault.updated", payload: { entry: value.entry } });
    return { ok: true };
  });
  ipcMain.handle("vault.delete", async (_e, payload: unknown) => {
    const entry = (payload as { entry?: unknown } | undefined)?.entry;
    if (typeof entry !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entry)) {
      throw new TypedError("E_VALIDATION", "vault entry 无效");
    }
    await mcpVault.delete(entry);
    audit.append({ actor: "human", action: "vault.deleted", payload: { entry } });
    return { ok: true };
  });
  ipcMain.handle("config.get", (_e, payload: unknown) => config.get(payload));
  ipcMain.handle("config.set", (_e, payload: unknown) => config.set(payload));
  ipcMain.handle("config.test", (_e, payload: unknown) => config.test(payload));
  ipcMain.handle("config.approveProject", (_e, payload: unknown) => config.approveProject(payload));
  ipcMain.handle("mcp.list", () => mcp.list());
  ipcMain.handle("mcp.tools", () => mcp.tools());
  ipcMain.handle("mcp.callTool", (_e, payload: unknown) => mcp.callTool(payload));
  ipcMain.handle("mcp.messages", () => mcp.messages());
  ipcMain.handle("mcp.add", (_e, payload: unknown) => mcp.add(payload));
  ipcMain.handle("mcp.get", (_e, payload: unknown) => mcp.get(payload));
  ipcMain.handle("mcp.builtins", () => mcp.builtins());
  ipcMain.handle("mcp.update", (_e, payload: unknown) => mcp.update(payload));
  ipcMain.handle("mcp.setSecret", (_e, payload: unknown) => mcp.setSecret(payload));
  ipcMain.handle("mcp.importConfig", (_e, payload: unknown) => mcp.importConfig(payload));
  ipcMain.handle("mcp.exportConfig", () => mcp.exportConfig());
  ipcMain.handle("mcp.remove", (_e, payload: unknown) => mcp.remove(payload));
  ipcMain.handle("mcp.test", (_e, payload: unknown) => mcp.test(payload));
  ipcMain.handle("mcp.reconnect", (_e, payload: unknown) => mcp.reconnect(payload));
  ipcMain.handle("mcp.enableTool", (_e, payload: unknown) => mcp.enableTool(payload));
  ipcMain.handle("mcp.disableTool", (_e, payload: unknown) => mcp.disableTool(payload));
  ipcMain.handle("jiraMcp.getConfig", () => jiraMcp.getConfig());
  ipcMain.handle("jiraMcp.saveConfig", (_e, payload: unknown) => jiraMcp.saveConfig(payload));
  ipcMain.handle("jiraMcp.test", () => jiraMcp.test());
  return {
    suspend: () => scheduler.suspend(),
    resume: () => scheduler.resume(),
    close: async () => {
      logs.close();
      await ticketChat.close();
      await conversations.close();
      await fixWrites.close();
      await taskDelivery.close();
      await taskRepair.close();
      await durableAgents?.close();
      await skillExecutions.close();
      await scheduler.stop();
      await registry.close();
      await workflowGatewayRuntime.close();
      await mcpManager.closeAll();
    },
  };
}
