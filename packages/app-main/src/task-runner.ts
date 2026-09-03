// S17 任务运行时：TaskRegistry + TaskRunner（主设计 §8 N0~N18 编排落地）。
// 确定性节点（拉取/下载/分析/路由/走单）用真实能力；AI 定位/修复为 dev 占位（M4 接入 agent 执行器）。
// 人工门禁 G1~G4 经 GateManager + task.waiting_human 事件 + task.approve 驱动续跑。
import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@mx/shared-ipc";
import { createLogger } from "@mx/shared-telemetry";
import type { AuditWriter, TaskDao, TaskSessionRow, TicketDao } from "@mx/core-storage";
import type { JiraAttachment, JiraRestClient, JiraTicket } from "@mx/jira-client";
import { analyzeLogs, createTask, downloadLogs, Pipeline, TaskFSM } from "@mx/task-core";
import type {
  GateKind,
  GateManager,
  JiraWorkflowService,
  PipelineNode,
  TaskPhase,
  TaskState,
  WalkOrderRequest,
} from "@mx/task-core";
import { renderAndValidate, renderCommentTemplate } from "@mx/skill-engine";
import type { RenderContext, SkillStore } from "@mx/skill-engine";
import { interruptedToolCallEvents, recoverToolLoop } from "@mx/agent-runtime";
import type {
  AgentResult,
  EvidenceBundle,
  ToolLoopEvent,
  ToolLoopPrivateEvent,
  ToolLoopRecoveryPlan,
} from "@mx/agent-runtime";
import { AgentSkillBlockedError } from "./agent-service";
import type {
  AgentExecutionInput,
  AgentExecutionService,
  AgentSkillActivationEvent,
} from "./agent-service";
import type { JiraTicketSource } from "./jira-mcp-source";

const log = createLogger("app.task");

export type TaskEventSink = (topic: string, payload: unknown) => void;

export type QueueState = "QUEUED" | "RUNNING" | "PAUSED_BY_USER";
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
const HTTP_URL_PATTERN = /https?:\/\/[^\s<>"']+/gi;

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
  audit: AuditWriter;
  gate: GateManager;
  jira?: JiraRestClient;
  /**
   * 工单读取兜底源（Jira MCP）：未配置 REST 实例时用它把工单补进本地库，
   * 这样"开始分析"至少能建出任务卡，而不是在第一步就拒绝。
   */
  ticketSource?: Pick<JiraTicketSource, "getIssue">;
  workflow?: JiraWorkflowService;
  downloadRoot: string;
  /** 可选的下载目录动态解析器；设置保存后无需重启即可应用于后续节点。 */
  downloadRootResolver?: () => string;
  /** 返回当前已配置、可供 N5 选择的本地源码目录。 */
  sourceRepositories?: () => SourceRepository[];
  onEvent: TaskEventSink;
  upsertTicket: (t: JiraTicket) => void;
  /** S18：commit/transition skill 渲染（缺失时回退内置格式）。 */
  skillStore?: SkillStore;
  /** 已启用 Agent 的路由与只读分析服务；未注入时保持原有流程兼容。 */
  agentExecution?: AgentExecutionService;
  /** 调度器回调：任务从暂停/排队变为可调度时触发。 */
  onQueueStateChanged?: (taskId: string) => void;
  /** 调度器回调：一次 pipeline 运行轮结束后触发，用于补位。 */
  onTaskRunSettled?: (taskId: string) => void;
}

export interface PendingApproval {
  approvalId: string;
  /** G1~G4 走 GateManager 审批；VERIFY 为人工验证决定（无 TTL 门禁记录）。 */
  gate: GateKind | "VERIFY";
  payload: unknown;
}

interface RestoredCheckpoint {
  output?: Record<string, unknown>;
  pending?: PendingApproval | null;
  queueState?: QueueState;
}

const RESTORABLE_GATES = new Set<GateKind | "VERIFY">([
  "LOG_DOWNLOAD_DECISION",
  "LOG_DOWNLOAD",
  "LOG_ANALYSIS",
  "SOURCE_CONFIG",
  "SOURCE_SELECT",
  "SOURCE_LOCATE_CONFIRM",
  "AGENT_SKILL_REPAIR",
  "AGENT_TOOL_RECOVERY",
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

interface PrivateToolLoopRun {
  events: ToolLoopEvent[];
  privateEvents: ToolLoopPrivateEvent[];
}

interface PrivateToolLoopCheckpoint {
  version: 1;
  runs: Record<string, PrivateToolLoopRun>;
}

const PRIVATE_TOOL_LOOP_KEY = "_agentToolLoopRecovery";
const MAX_PRIVATE_TOOL_LOOP_EVENTS = 160;

function privateToolLoopCheckpoint(output: Record<string, unknown>): PrivateToolLoopCheckpoint {
  const raw = output[PRIVATE_TOOL_LOOP_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { version: 1, runs: {} };
  const value = raw as Record<string, unknown>;
  const rawRuns = value.runs;
  if (value.version !== 1 || !rawRuns || typeof rawRuns !== "object" || Array.isArray(rawRuns)) {
    return { version: 1, runs: {} };
  }
  const runs: Record<string, PrivateToolLoopRun> = {};
  for (const [runId, candidate] of Object.entries(rawRuns)) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const record = candidate as Record<string, unknown>;
    if (!Array.isArray(record.events) || !Array.isArray(record.privateEvents)) continue;
    runs[runId] = {
      events: record.events as ToolLoopEvent[],
      privateEvents: record.privateEvents as ToolLoopPrivateEvent[],
    };
  }
  return { version: 1, runs };
}

function latestRecoverableToolLoop(
  output: Record<string, unknown>,
): ToolLoopRecoveryPlan | undefined {
  const checkpoint = privateToolLoopCheckpoint(output);
  const plans = Object.entries(checkpoint.runs)
    .map(([runId, run]) =>
      recoverToolLoop({ runId, events: run.events, privateEvents: run.privateEvents }),
    )
    .filter((plan) => plan.resumable)
    .sort((a, b) => b.turns - a.turns || b.runId.localeCompare(a.runId));
  return plans[0];
}

function recoverySummary(recovery: ToolLoopRecoveryPlan): Record<string, unknown> | undefined {
  const calls = recovery.pendingTurn?.calls ?? [];
  if (!calls.length) return undefined;
  const needsConfirmation = calls.some(
    (call) => !call.idempotent && call.recoveryDecision !== "retry",
  );
  return {
    reason: "应用启动时发现未完成的 Skill Tool 调用",
    runId: recovery.runId,
    status: needsConfirmation ? "awaiting_confirmation" : "interrupted",
    pendingAction: needsConfirmation ? "retry_or_abandon" : "automatic_retry",
    calls: calls.map((call) => ({
      callId: call.call.callId,
      toolName: call.call.name,
      idempotent: call.idempotent,
      status: call.status ?? "interrupted",
    })),
  };
}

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

function parsePending(json: string | null | undefined): PendingApproval | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const gate = record.gate;
    if (typeof record.approvalId !== "string" || typeof gate !== "string") return null;
    if (!RESTORABLE_GATES.has(gate as GateKind | "VERIFY")) return null;
    return {
      approvalId: record.approvalId,
      gate: gate as GateKind | "VERIFY",
      payload: record.payload,
    };
  } catch {
    return null;
  }
}

function queueStateFromRow(value: string): QueueState | null {
  if (value === "QUEUED") return "QUEUED";
  if (value === "PAUSED_BY_USER" || value === "PAUSED") return "PAUSED_BY_USER";
  if (value === "RUNNING") return "RUNNING";
  return null;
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
  /** 正在占用调度槽位的当前执行代际；旧代际完成时不得阻塞或清空新代际。 */
  private activeRunGeneration: number | null = null;
  private runGeneration = 0;
  private lastPhase: string;
  private nodeStartPhase: string;
  private lastRecordedPhase: string;
  private lastRecordedStatus: string;
  private lastRecordedQueueState: QueueState;

  private downloadRoot(): string {
    return this.deps.downloadRootResolver?.() ?? this.deps.downloadRoot;
  }

  private async scanLogDownloadSources(): Promise<{
    sources: LogDownloadSource[];
    attachmentScanWarning?: string;
  }> {
    const ticket = this.output.ticket as JiraTicket | undefined;
    let attachments: JiraAttachment[] = [];
    let attachmentScanWarning: string | undefined;
    if (this.deps.jira) {
      try {
        attachments = await this.deps.jira.listAttachments(this.state.ticketKey);
      } catch (err) {
        attachmentScanWarning = "未能读取 Jira 附件列表；仍已展示工单描述中识别到的下载链接。";
        log.warn({ taskId: this.state.id, err }, "扫描日志附件失败");
      }
    }
    return {
      sources: findLogDownloadSources(ticket?.descriptionMd, attachments),
      attachmentScanWarning,
    };
  }

  private recordToolLoopEvent(event: ToolLoopEvent, privateEvent?: ToolLoopPrivateEvent): void {
    const checkpoint = privateToolLoopCheckpoint(this.output);
    const run = checkpoint.runs[event.runId] ?? { events: [], privateEvents: [] };
    run.events = [...run.events, event].slice(-MAX_PRIVATE_TOOL_LOOP_EVENTS);
    if (privateEvent)
      run.privateEvents = [...run.privateEvents, privateEvent].slice(-MAX_PRIVATE_TOOL_LOOP_EVENTS);
    checkpoint.runs[event.runId] = run;
    this.output[PRIVATE_TOOL_LOOP_KEY] = checkpoint;
    const existing = this.output.agentToolLoops;
    const loops =
      existing && typeof existing === "object" && !Array.isArray(existing)
        ? (existing as Record<string, unknown>)
        : {};
    loops[event.runId] = event.snapshot;
    this.output.agentToolLoops = loops;
    this.output.agentToolLoop = event.snapshot;
    if (event.type === "tool-call" && event.toolName === "run_skill_script") {
      if (event.status === "abandoned") {
        this.output.agentSkillRecovery = {
          reason: "人工已放弃被中断的非幂等 Skill Tool 调用",
          runId: event.runId,
          status: "abandoned",
          pendingAction: "none",
          calls: [
            {
              callId: event.callId,
              toolName: event.toolName,
              idempotent: event.idempotent,
              status: "abandoned",
            },
          ],
        };
      } else {
        const recovery = latestRecoverableToolLoop(this.output);
        if (recovery) this.output.agentSkillRecovery = recoverySummary(recovery);
        else if (event.status === "completed") delete this.output.agentSkillRecovery;
      }
    }
    if (event.type === "tool-result" && event.toolName === "run_skill_script") {
      const existingRuns = Array.isArray(this.output.agentSkillRuns)
        ? this.output.agentSkillRuns.filter((item): item is Record<string, unknown> =>
            Boolean(item && typeof item === "object" && !Array.isArray(item)),
          )
        : [];
      const run = {
        runId: event.scriptRun?.runId ?? `${event.runId}:${event.callId}`,
        ...(event.scriptRun?.skillId ? { skillId: event.scriptRun.skillId } : {}),
        toolName: event.scriptRun?.toolName ?? "run_skill_script",
        status: event.ok ? "completed" : "failed",
        ...(event.errorCode ? { stopReason: event.errorCode } : {}),
        ...(event.scriptRun
          ? {
              durationMs: event.scriptRun.durationMs,
              backend: event.scriptRun.backend,
              artifacts: event.scriptRun.artifacts,
            }
          : {}),
      };
      this.output.agentSkillRuns = [...existingRuns.slice(-19), run];
      this.output.agentSkillRun = run;
    }
    const activation = this.activationFromToolLoopEvent(event, privateEvent);
    if (activation) this.appendSkillActivation(activation);
    const toolCall = this.skillToolCallFromToolLoopEvent(event);
    // The Tool Loop awaits this callback. Therefore the checkpoint and audit
    // below are durable before it may request the next Provider Turn.
    this.persist();
    this.deps.audit.append({
      actor: "system",
      action: "agent.tool_loop",
      taskId: this.state.id,
      payload: event,
    });
    if (activation) {
      this.deps.audit.append({
        actor: "system",
        action: "agent.skill_activation",
        taskId: this.state.id,
        payload: activation,
      });
      this.emit("task.agent_skill_activation", { taskId: this.state.id, activation });
    }
    if (toolCall) {
      this.deps.audit.append({
        actor: "system",
        action: "agent.skill_tool_call",
        taskId: this.state.id,
        payload: toolCall,
      });
      this.emit("task.agent_skill_tool_call", { taskId: this.state.id, toolCall });
    }
    this.emit("task.tool_loop", { taskId: this.state.id, snapshot: event.snapshot });
  }

  private activationFromToolLoopEvent(
    event: ToolLoopEvent,
    privateEvent?: ToolLoopPrivateEvent,
  ): Record<string, unknown> | undefined {
    if (event.type !== "tool-result" || event.toolName !== "load_skill") return undefined;
    const output =
      privateEvent?.type === "tool-result" && privateEvent.callId === event.callId
        ? privateEvent.result.output
        : undefined;
    const payload = output && typeof output === "object" && !Array.isArray(output)
      ? (output as Record<string, unknown>)
      : undefined;
    const text = (field: string): string | undefined =>
      typeof payload?.[field] === "string" && payload[field].trim() ? payload[field].trim() : undefined;
    return {
      runId: event.runId,
      callId: event.callId,
      status: event.ok ? "activated" : "failed",
      ...(text("skillId") ? { skillId: text("skillId") } : {}),
      ...(text("activationId") ? { activationId: text("activationId") } : {}),
      ...(text("bundleHash") ? { sha256: text("bundleHash") } : {}),
      ...(text("snapshotStatus") ? { snapshotStatus: text("snapshotStatus") } : {}),
      ...(event.errorCode ? { errorCode: event.errorCode } : {}),
    };
  }

  private skillToolCallFromToolLoopEvent(event: ToolLoopEvent): Record<string, unknown> | undefined {
    if (event.type !== "tool-call" && event.type !== "tool-result") return undefined;
    if (!new Set(["list_skills", "load_skill", "read_skill_resource", "run_skill_script"]).has(event.toolName)) {
      return undefined;
    }
    if (event.type === "tool-call") {
      return {
        runId: event.runId,
        callId: event.callId,
        toolName: event.toolName,
        phase: "requested",
        status: event.status,
        ...(event.idempotent === undefined ? {} : { idempotent: event.idempotent }),
      };
    }
    return {
      runId: event.runId,
      callId: event.callId,
      toolName: event.toolName,
      phase: "result",
      status: event.ok ? "completed" : "failed",
      ...(event.scriptRun?.skillId ? { skillId: event.scriptRun.skillId } : {}),
      ...(event.scriptRun?.toolName ? { declaredToolName: event.scriptRun.toolName } : {}),
      ...(event.scriptRun?.backend ? { backend: event.scriptRun.backend } : {}),
      ...(event.scriptRun?.artifacts ? {
        artifactCount: event.scriptRun.artifacts.length,
        artifacts: event.scriptRun.artifacts.map(({ handle, bytes }) => ({ handle, bytes })),
      } : {}),
      ...(event.errorCode ? { errorCode: event.errorCode } : {}),
    };
  }

  private appendSkillActivation(activation: Record<string, unknown>): void {
    const existing = Array.isArray(this.output.agentSkillActivations)
      ? this.output.agentSkillActivations.filter((item): item is Record<string, unknown> =>
          Boolean(item && typeof item === "object" && !Array.isArray(item)),
        )
      : [];
    this.output.agentSkillActivations = [...existing.slice(-19), activation];
    this.output.agentSkillActivation = activation;
  }

  private recordSkillActivation(event: AgentSkillActivationEvent): void {
    const activation: Record<string, unknown> = {
      taskId: event.taskId,
      agentId: event.agentId,
      status: event.status,
      mode: event.mode,
      skillId: event.skillId,
      ...(event.skillVersion ? { skillVersion: event.skillVersion } : {}),
      ...(event.activationId ? { activationId: event.activationId } : {}),
      ...(event.sha256 ? { sha256: event.sha256 } : {}),
      ...(event.repairAction ? { repairAction: event.repairAction } : {}),
      ...(event.errorCode ? { errorCode: event.errorCode } : {}),
    };
    this.appendSkillActivation(activation);
    this.persist();
    this.deps.audit.append({
      actor: "system",
      action: "agent.skill_activation",
      taskId: this.state.id,
      payload: activation,
    });
    this.emit("task.agent_skill_activation", { taskId: this.state.id, activation });
  }

  private agentInput(
    sourceRepository?: SourceRepository,
    history?: AgentExecutionInput["history"],
  ): AgentExecutionInput {
    const ticket = this.output.ticket as JiraTicket | undefined;
    const evidence = (this.output.evidence ?? {
      summary: "尚未收集到日志证据，依据工单描述进行源码分析。",
    }) as EvidenceBundle;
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
      onToolLoopEvent: (event, privateEvent) => this.recordToolLoopEvent(event, privateEvent),
      ...(latestRecoverableToolLoop(this.output)
        ? { toolLoopRecovery: latestRecoverableToolLoop(this.output) }
        : {}),
      onSkillActivation: (event) => this.recordSkillActivation(event),
    };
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
    this.pending = checkpoint.pending ?? null;
    if (this.pending && this.pending.gate !== "VERIFY") {
      this.deps.gate.restorePending({
        approvalId: this.pending.approvalId,
        taskId: state.id,
        kind: this.pending.gate,
        payload: this.pending.payload,
      });
    }
    this.fsm = new TaskFSM(state);
    this.pipeline = new Pipeline(this.fsm, {
      nodes: this.buildNodes(),
      events: {
        onNodeStarted: (node) => {
          this.nodeStartPhase = this.state.phase;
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
        },
      },
    });
    this.restoreInterruptedToolLoop();
  }

  private restoreInterruptedToolLoop(): void {
    const recovery = latestRecoverableToolLoop(this.output);
    if (!recovery?.resumable || !recovery.pendingTurn) return;
    for (const event of interruptedToolCallEvents(recovery, "application_restart"))
      this.recordToolLoopEvent(event);
    const refreshed = latestRecoverableToolLoop(this.output);
    if (!refreshed?.pendingTurn) return;
    const summary = recoverySummary(refreshed);
    if (summary) this.output.agentSkillRecovery = summary;
    const requiresConfirmation = refreshed.pendingTurn.calls.some(
      (call) =>
        !call.idempotent && call.recoveryDecision !== "retry" && call.status !== "abandoned",
    );
    if (!requiresConfirmation || this.pending?.gate === "AGENT_TOOL_RECOVERY") return;
    const approval = this.deps.gate.request(this.state.id, "AGENT_TOOL_RECOVERY", summary ?? {});
    this.pending = {
      approvalId: approval.approvalId,
      gate: approval.kind,
      payload: approval.payload,
    };
    this.persist();
    this.deps.audit.append({
      actor: "system",
      action: "agent.tool_loop.recovery_required",
      taskId: this.state.id,
      payload: summary,
    });
    this.emit("task.waiting_human", { taskId: this.state.id, ...this.pending });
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
      workspace: null,
      source_repos: JSON.stringify(
        typeof (this.output.sourceRepository as { id?: unknown } | undefined)?.id === "string"
          ? [(this.output.sourceRepository as { id: string }).id]
          : [],
      ),
      branch: null,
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

  private gateRequest(kind: GateKind, payload: unknown): PendingApproval {
    const rec = this.deps.gate.request(this.state.id, kind, payload);
    const pending = { approvalId: rec.approvalId, gate: kind, payload } satisfies PendingApproval;
    this.pending = pending;
    return pending;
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
    const plan = this.output.plan as Record<string, unknown> | undefined;
    return this.gateRequest("G1", {
      gate: "G1",
      title: "修复方案审批",
      route: this.output.route,
      hypotheses: this.output.hypotheses ?? [],
      plan: typeof plan?.summary === "string" ? plan.summary : "待生成修复方案",
      revision: typeof plan?.revision === "number" ? plan.revision : 1,
      conversation: this.planConversation(),
    });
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
        rootCause: typeof plan?.rootCause === "string" ? plan.rootCause : "dev 占位根因（M4 接入）",
        files: plan?.files ?? [],
      },
      evidence: { summary: evidence?.summary ?? "dev 占位证据", refs: [] },
      verify: { verifier: "dev", testResult: "dev 占位", passed: true },
      commit: commit ?? {},
      runtime: { now: new Date().toISOString(), user: "dev", clientVersion: "0.1.0" },
      // 提交规则字段（commit skill rules 引用 subject）
      subject: "fix(" + key + "): " + summary,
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
          const downloadDir = path.join(this.downloadRoot(), key);
          const downloadDecision = this.output.logDownloadDecision as string | undefined;
          if (downloadDecision === "skip") return { nextPhase: "LOGS_DOWNLOADED" };
          if (downloadDecision !== "download") {
            const { sources, attachmentScanWarning } = await this.scanLogDownloadSources();
            // 候选来源随任务检查点保存，重启后仍能在人工确认卡里查看。
            this.output.logDownloadSources = sources;
            this.gateRequest("LOG_DOWNLOAD_DECISION", {
              title: "是否下载日志",
              reason:
                "请确认当前问题是否需要下载并分析日志。可根据测试步骤推测原因的问题，可不下载日志并直接进入源码定位。",
              downloadDir,
              downloadSources: sources,
              attachmentScanWarning,
            });
            return { waitingHuman: true };
          }
          // 附件下载只有 REST 能做（MCP 无附件接口）。用户已明确要求日志但无法自动下载时，
          // 仍可手动放入下载目录，或再次明确改为无需日志。
          if (!this.deps.jira) {
            this.gateRequest("LOG_DOWNLOAD", {
              title: "日志下载处理",
              reason: "未配置 Jira 实例，未能自动下载日志附件。",
              downloadDir,
              downloadSources: this.output.logDownloadSources ?? [],
            });
            return { waitingHuman: true };
          }
          const atts = await jira().listAttachments(key);
          const logIds = atts.filter((a) => /\.(log|txt|gz)$/i.test(a.filename)).map((a) => a.id);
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
              downloadDir,
              downloadSources: sources,
            });
            return { waitingHuman: true };
          }
          const files = await downloadLogs(key, logIds, {
            jira: jira(),
            destRoot: this.downloadRoot(),
          });
          this.output.logFiles = files;
          this.output.logDownloadMode = "automatic";
          return { nextPhase: "LOGS_DOWNLOADED" };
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
              title: "是否分析日志",
              reason:
                "日志已准备完成。请确认是否使用日志分析；如测试步骤已足以推测原因，可跳过日志分析并直接进行源码定位。",
              downloadDir: path.join(this.downloadRoot(), key),
              fileCount: files.length,
            });
            return { waitingHuman: true };
          }
          if (files.length > 0 && analysisMode === "analyze") {
            this.output.evidence = analyzeLogs(path.join(this.downloadRoot(), key)).evidence;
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
              refs: [],
            };
          }
          return { nextPhase: "ANALYZING" };
        },
      },
      // N4 路由（ANALYZING → ROUTING）：优先使用已启用 Agent 的规则路由，未注入时保留旧逻辑。
      {
        name: "N4 路由",
        run: async () => {
          if (this.deps.agentExecution) {
            const decision = await this.deps.agentExecution.route(this.agentInput());
            this.output.route = {
              agents: decision.primary,
              parallel: decision.parallel ?? [],
              basis: decision.reason,
              confidence: decision.confidence,
              source: decision.source,
              evidenceRefs: decision.evidenceRefs,
            };
            return { nextPhase: "ROUTING" };
          }
          const evidence = this.output.evidence as
            { keywords?: string[]; exceptionType?: string[] } | undefined;
          const joined = [...(evidence?.keywords ?? []), ...(evidence?.exceptionType ?? [])].join(
            " ",
          );
          const route = /anr|GC_FOR_ALLOC|SIGSEGV/i.test(joined)
            ? "crash-agent"
            : /timeout|ConnectException|SocketTimeout/i.test(joined)
              ? "network-agent"
              : /NullPointer|IndexOutOfBounds|IllegalState/i.test(joined)
                ? "java-agent"
                : "general-agent";
          this.output.route = { agent: route, basis: "L1 规则（dev）" };
          return { nextPhase: "ROUTING" };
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
          if (this.deps.agentExecution) {
            const route = this.output.route as
              { agents?: string[]; parallel?: string[] } | undefined;
            const agentIds = [...(route?.agents ?? ["general"]), ...(route?.parallel ?? [])];
            let results: AgentResult[];
            try {
              results = await this.deps.agentExecution.analyze(this.agentInput(sourceRepository), [
                ...new Set(agentIds),
              ]);
            } catch (error) {
              if (error instanceof AgentSkillBlockedError) {
                const blocked = error.details;
                const repair = {
                  agentId: blocked.agentId,
                  skillId: blocked.skillId,
                  reasonCode: blocked.reasonCode,
                  repairAction: blocked.repairAction,
                  mode: blocked.selection.mode,
                  selectionReason: blocked.selection.selectionReason,
                  candidates: blocked.selection.candidates,
                };
                this.output.agentSkillBlock = repair;
                this.gateRequest("AGENT_SKILL_REPAIR", {
                  title: "修复 Pinned Application Skill",
                  reason:
                    "Pinned Application Skill 尚未满足运行条件；完成下方修复动作后重试源码定位。",
                  ...repair,
                });
                return { waitingHuman: true };
              }
              throw error;
            }
            if (results.length === 0)
              throw new TypedError("E_NOT_FOUND", "未找到可执行的已启用 Agent");
            const winner = [...results].sort((a, b) => b.confidence - a.confidence)[0]!;
            this.output.agentResults = results;
            this.output.agentResult = winner;
            this.output.suspects = winner.suspects;
            this.deps.audit.append({
              actor: "system",
              action: "agent.analyzed",
              taskId: this.state.id,
              payload: {
                agentIds: results.map((result) => result.agentId),
                confidence: winner.confidence,
              },
            });
          } else {
            this.output.suspects = (this.output.suspects as unknown[]) ?? [];
          }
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
      // N6 方案（LOCATING → PLAN_READY，G1 门禁）
      {
        name: "N6 修复方案(G1)",
        run: async () => {
          const agentResult = this.output.agentResult as AgentResult | undefined;
          const hypotheses = agentResult?.hypotheses.length
            ? agentResult.hypotheses.map((hypothesis) => hypothesis.statement)
            : ["dev 占位假设（M4 接入 LLM 分析）"];
          const planDraft = agentResult?.planDraft;
          const planSummary = planDraft?.summary ?? "dev 占位方案（M4 接入 LLM 生成）";
          // 方案数据落 output（报告导出/后续节点消费）。
          this.output.hypotheses = hypotheses;
          this.output.plan = {
            summary: planSummary,
            rootCause: planDraft?.rootCause ?? hypotheses[0],
            files: planDraft?.files ?? [],
            risk: planDraft?.risk,
            testPlan: planDraft?.testPlan,
            agentId: agentResult?.agentId,
            revision: 1,
          };
          this.output.planConversation = [
            {
              role: "assistant",
              content: planSummary,
              revision: 1,
              createdAt: new Date().toISOString(),
            } satisfies PlanConversationMessage,
          ];
          this.requestPlanApproval();
          return { nextPhase: "PLAN_READY", waitingHuman: true };
        },
      },
      // N7 方案通过后进入修复（PLAN_READY → REVIEWING）
      {
        name: "N7 进入修复",
        run: async () => ({ nextPhase: "REVIEWING" }),
      },
      // N8 修复执行（REVIEWING → FIXING）：dev 占位。
      {
        name: "N8 应用修复",
        run: async () => {
          this.output.fileChanges = this.output.fileChanges ?? [];
          return { nextPhase: "FIXING" };
        },
      },
      // N9 修复完成（FIXING → FIXED）
      {
        name: "N9 修复完成",
        run: async () => ({ nextPhase: "FIXED" }),
      },
      // N10 确认提交（FIXED → COMMITTED，G2 门禁）
      {
        name: "N10 确认提交(G2)",
        run: async () => {
          this.gateRequest("G2", {
            gate: "G2",
            title: "确认提交",
            files: this.output.fileChanges ?? [],
            diffPreview: "dev 占位 diff（M4 接入真实 diff）",
          });
          return { nextPhase: "COMMITTED", waitingHuman: true };
        },
      },
      // N11 提交完成（COMMITTED → PUSHED）：commit skill 渲染 message + rules 校验。
      {
        name: "N11 提交",
        run: async () => {
          const ctx = this.skillContext();
          const skill = this.deps.skillStore?.resolve("n12.commit");
          let message: string;
          if (skill) {
            const rendered = renderAndValidate(skill, ctx);
            this.output.commitSkill = {
              id: skill.id,
              ok: rendered.ok,
              attempts: rendered.attempts,
              errors: rendered.errors,
            };
            if (!rendered.ok) {
              throw new TypedError(
                "E_VALIDATION",
                "commit skill 校验失败: " +
                  rendered.errors.map((e) => e.field + ":" + e.message).join("; "),
              );
            }
            message = rendered.output;
          } else {
            const planOut = this.output.plan as { summary?: string } | undefined;
            message = "fix(" + key + "): " + (planOut?.summary ?? "修复完成");
          }
          const subject = message.split("\n")[0] ?? "";
          const hash = "dev-" + Date.now().toString(36);
          this.output.commit = {
            hash,
            shortHash: hash.slice(0, 8),
            subject,
            message,
            branch: "fix/" + key,
          };
          return { nextPhase: "PUSHED" };
        },
      },
      // N12 确认推送（PUSHED → RESOLVED_LOCAL，G3 门禁）
      {
        name: "N12 确认推送(G3)",
        run: async () => {
          this.gateRequest("G3", {
            gate: "G3",
            title: "确认推送",
            commit: this.output.commit,
          });
          return { nextPhase: "RESOLVED_LOCAL", waitingHuman: true };
        },
      },
      // N13 标记已解决（RESOLVED_LOCAL → VERIFYING）
      {
        name: "N13 标记已解决",
        run: async () => ({ nextPhase: "VERIFYING" }),
      },
      // N14 人工验证（VERIFYING → VERIFIED；不通过回 ANALYZING）
      {
        name: "N14 人工验证",
        run: async () => {
          this.pending = {
            approvalId: "verify_" + this.state.id,
            gate: "VERIFY",
            payload: { gate: "VERIFY", title: "人工验证", checklist: ["构建通过", "测试通过"] },
          };
          return { nextPhase: "VERIFIED", waitingHuman: true };
        },
      },
      // N15 走单（VERIFIED → TRANSITIONING，G4 门禁；走单 skill 预填表单）
      {
        name: "N15 走单确认(G4)",
        run: async () => {
          const transitions = await jira().getTransitions(key);
          const skill = this.deps.skillStore?.resolve("n16.transition");
          const prefill = skill
            ? {
                skillId: skill.id,
                targetStatus: skill.defaults?.targetStatus,
                resolution: skill.defaults?.resolution ?? "Fixed",
                fixVersionSource: skill.defaults?.fixVersionSource ?? "ticket",
                comment: renderCommentTemplate(skill, this.skillContext()).text,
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
          const result = await this.deps.workflow.transition(this.walkOrder);
          this.output.walkOrder = result;
          return { nextPhase: "DONE" };
        },
      },
    ];
    return nodes;
  }

  async start(): Promise<TaskState> {
    const generation = this.runGeneration;
    if (this.activeRunGeneration === generation) return this.state;
    if (this.queueState !== "RUNNING") return this.state;
    this.activeRunGeneration = generation;
    try {
      const before = this.state.phase;
      await this.pipeline.run(() => this.runGeneration === generation);
      if (this.runGeneration === generation && this.state.phase !== before) this.persist();
      return this.state;
    } finally {
      // 暂停/中止/重试会使旧代际失效；它的迟到结束不能释放新代际的槽位。
      if (this.activeRunGeneration === generation) {
        this.activeRunGeneration = null;
        this.deps.onTaskRunSettled?.(this.state.id);
      }
    }
  }

  get isRunning(): boolean {
    return this.activeRunGeneration === this.runGeneration;
  }

  pause(): void {
    this.runGeneration += 1;
    this.fsm.pause();
    this.queueState = "PAUSED_BY_USER";
    this.persist();
    this.deps.onQueueStateChanged?.(this.state.id);
  }

  async resume(): Promise<void> {
    if (
      this.state.phase === "DONE" ||
      this.state.phase === "FAILED" ||
      this.state.status === "ABORTED"
    ) {
      throw new TypedError("E_TASK_STATE", "已结束任务不能继续执行");
    }
    if (this.pending) {
      throw new TypedError("E_GATE_REQUIRED", "当前任务正在等待人工处理，请先完成当前节点操作");
    }
    if (this.state.status === "PAUSED") {
      this.fsm.resume();
      this.queueState = "QUEUED";
      this.persist();
      this.deps.onQueueStateChanged?.(this.state.id);
      return;
    }
    if (this.queueState === "QUEUED") {
      // 已在队列中的任务无需绕过调度器，重复点击只触发一次调度检查。
      this.persist();
      this.deps.onQueueStateChanged?.(this.state.id);
      return;
    }
    // 允许从已保存但尚无 pending 的 RUNNING 检查点继续执行。
    await this.start();
  }

  abort(reason: string): void {
    this.deps.agentExecution?.cancelTask?.(this.state.id);
    const recovery = latestRecoverableToolLoop(this.output);
    if (recovery) {
      for (const event of interruptedToolCallEvents(recovery, "task_cancelled"))
        this.recordToolLoopEvent(event);
    }
    this.runGeneration += 1;
    this.fsm.abort(reason);
    this.queueState = "PAUSED_BY_USER";
    this.persist();
    this.deps.onQueueStateChanged?.(this.state.id);
  }

  private async continuePipeline(): Promise<void> {
    this.fsm.state.status = "RUNNING";
    // 人工确认期间不占执行槽位；确认后必须重新经调度器领取槽位，
    // 不能绕过并发上限直接续跑。
    if (this.queueState !== "RUNNING" || !this.isRunning) {
      this.queueState = "QUEUED";
      this.persist();
      this.deps.onQueueStateChanged?.(this.state.id);
      return;
    }
    this.persist();
    const generation = this.runGeneration;
    try {
      await this.pipeline.resume(() => this.runGeneration === generation);
    } finally {
      // 审批续跑可能直接走到 DONE/FAILED；此时 start() 不会再次包住这轮，
      // 必须通知调度器释放槽位并放行 FIFO 队首任务。
      this.deps.onTaskRunSettled?.(this.state.id);
    }
  }

  // 人工审批/验证决定（task.approve → gate 处理 + 续跑）。
  async decide(
    approvalId: string,
    decision: "approve" | "reject",
    payload?: unknown,
    note?: string,
  ): Promise<void> {
    const pending = this.pending;
    if (!pending || pending.approvalId !== approvalId) {
      throw new TypedError("E_GATE_REQUIRED", "审批凭证不存在或已处理");
    }
    if (pending.gate === "SOURCE_LOCATE_CONFIRM") {
      if (decision !== "approve") {
        throw new TypedError("E_VALIDATION", "请确认源码定位结果后继续；如需人工处理可先暂停流程");
      }
      this.deps.gate.approve(approvalId, note);
      this.deps.audit.append({
        actor: "human",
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
    if (pending.gate === "AGENT_TOOL_RECOVERY") {
      const mode = (payload as { mode?: unknown } | undefined)?.mode;
      if (decision !== "approve" || (mode !== "retry" && mode !== "abandon")) {
        throw new TypedError("E_VALIDATION", "请选择重新执行或放弃被中断的非幂等 Skill Tool");
      }
      const recovery = latestRecoverableToolLoop(this.output);
      if (!recovery?.pendingTurn)
        throw new TypedError("E_GATE_REQUIRED", "没有可恢复的 Skill Tool 调用");
      for (const call of recovery.pendingTurn.calls) {
        if (call.idempotent || call.recoveryDecision === "retry" || call.status === "abandoned")
          continue;
        this.recordToolLoopEvent({
          type: "tool-call",
          at: new Date().toISOString(),
          runId: recovery.runId,
          turn: call.turn,
          callId: call.call.callId,
          toolName: call.call.name,
          kind: call.kind,
          idempotent: false,
          status: mode === "retry" ? "prepared" : "abandoned",
          attempts: call.attempts,
          recoveryReason: "application_restart",
          ...(mode === "retry" ? { recoveryDecision: "retry" as const } : {}),
          snapshot: {
            runId: recovery.runId,
            state: "partial",
            turns: recovery.turns,
            toolCalls: recovery.toolCalls,
          },
        });
      }
      this.deps.gate.approve(approvalId, note);
      this.deps.audit.append({
        actor: "human",
        action: "agent.tool_loop.recovery_decided",
        taskId: this.state.id,
        payload: { approvalId, mode },
      });
      this.pending = null;
      const refreshed = latestRecoverableToolLoop(this.output);
      if (refreshed?.pendingTurn) this.output.agentSkillRecovery = recoverySummary(refreshed);
      await this.continuePipeline();
      return;
    }
    if (pending.gate === "AGENT_SKILL_REPAIR") {
      if (decision !== "approve" || (payload as { mode?: unknown } | undefined)?.mode !== "retry") {
        throw new TypedError("E_VALIDATION", "请在 Skill 管理页完成修复后选择“重新检测”");
      }
      this.deps.gate.approve(approvalId, note);
      this.deps.audit.append({
        actor: "human",
        action: "agent.skill_repair.retry",
        taskId: this.state.id,
        payload: { approvalId },
      });
      this.pending = null;
      await this.continuePipeline();
      return;
    }
    if (pending.gate === "SOURCE_CONFIG") {
      if (decision !== "approve" || (payload as { mode?: unknown } | undefined)?.mode !== "retry") {
        throw new TypedError("E_VALIDATION", "请先配置源码路径，再重新检测");
      }
      this.deps.gate.approve(approvalId, note);
      this.deps.audit.append({
        actor: "human",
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
      this.deps.gate.approve(approvalId, note);
      this.deps.audit.append({
        actor: "human",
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
      if (mode !== "download" && mode !== "skip") {
        throw new TypedError("E_VALIDATION", "请选择“下载日志并分析”或“不需要日志，直接源码定位”");
      }
      this.output.logDownloadDecision = mode;
      if (mode === "skip") {
        this.output.logFiles = [];
        this.output.logDownloadMode = "skip";
        this.output.logAnalysisMode = "skip";
        this.output.logSkipReason = "人工确认不需要日志；根据测试步骤/描述直接进入源码定位";
      }
      this.deps.gate.approve(approvalId, note);
      this.deps.audit.append({
        actor: "human",
        action: "log_download.decided",
        taskId: this.state.id,
        payload: { approvalId, mode },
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
      this.output.logAnalysisMode = mode;
      if (mode === "skip") {
        this.output.logSkipReason = "人工确认不分析日志；根据测试步骤/描述直接进入源码定位";
      }
      this.deps.gate.approve(approvalId, note);
      this.deps.audit.append({
        actor: "human",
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
      if (mode !== "manual" && mode !== "skip") {
        throw new TypedError(
          "E_VALIDATION",
          "请选择“已手动下载，进入分析确认”或“不需要日志，直接源码定位”",
        );
      }
      if (mode === "manual") {
        const downloadDir = path.join(this.downloadRoot(), this.state.ticketKey);
        let result: ReturnType<typeof analyzeLogs>;
        try {
          result = analyzeLogs(downloadDir);
        } catch (err) {
          throw new TypedError(
            "E_VALIDATION",
            "未检测到可分析日志，请先下载 .log、.txt 或 .gz 文件后再继续",
            err instanceof Error ? err.message : String(err),
          );
        }
        if (result.files.length === 0) {
          throw new TypedError("E_VALIDATION", "未检测到可分析日志，请先下载日志后再继续");
        }
        this.output.logFiles = result.files;
        this.output.logDownloadMode = "manual";
        delete this.output.logSkipReason;
      } else {
        this.output.logFiles = [];
        this.output.logDownloadDecision = "skip";
        this.output.logDownloadMode = "skip";
        this.output.logAnalysisMode = "skip";
        this.output.logSkipReason = "人工确认不需要日志；根据测试步骤/描述直接进入源码定位";
      }
      this.deps.gate.approve(approvalId, note);
      this.deps.audit.append({
        actor: "human",
        action: "log_download.resolved",
        taskId: this.state.id,
        payload: { approvalId, mode },
      });
      this.pending = null;
      // N2 等待期间 nodeIndex 保持在 1；在用户明确选择后才推进到 N3。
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
          const results = await this.deps.agentExecution.analyze(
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
          const nextAgentResult = [...results].sort((a, b) => b.confidence - a.confidence)[0]!;
          this.output.agentResults = results;
          this.output.agentResult = nextAgentResult;
          this.output.suspects = nextAgentResult.suspects;
          const draft = nextAgentResult.planDraft;
          nextPlan = {
            summary: draft?.summary ?? "Agent 已根据人工反馈重新生成修复方案。",
            rootCause: draft?.rootCause ?? currentPlan.rootCause,
            files: draft?.files ?? currentPlan.files ?? [],
            risk: draft?.risk,
            testPlan: draft?.testPlan,
            strategy: draft?.strategy,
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
        this.deps.gate.approve(approvalId, note);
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
      const p = (payload ?? {}) as WalkOrderRequest;
      if (!p.transitionId) throw new TypedError("E_VALIDATION", "走单缺少 transitionId");
      this.walkOrder = {
        key: this.state.ticketKey,
        transitionId: p.transitionId,
        resolution: p.resolution,
        comment: p.comment,
        fixVersions: p.fixVersions,
        approvalId,
      };
    }
    if (decision === "approve" && pending.gate !== "VERIFY") {
      this.deps.gate.approve(approvalId, note);
      this.deps.audit.append({
        actor: "human",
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
        this.fsm.state.nodeIndex = 3;
        this.fsm.state.phase = "ANALYZING";
        await this.continuePipeline();
        return;
      }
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

  retry(): void {
    const retryable = this.state.phase === "FAILED" || this.state.status === "ABORTED";
    if (!retryable) throw new TypedError("E_TASK_STATE", "仅失败或已中止任务可重试");

    const previous = {
      phase: this.state.phase,
      status: this.state.status,
      lastError: this.state.lastError,
    };
    // 中止时可能正停在人工门禁；作废旧凭证，避免重试后误操作上一轮审批。
    const pending = this.pending;
    if (pending && pending.gate !== "VERIFY") {
      try {
        this.deps.gate.reject(pending.approvalId, "任务已重试");
      } catch {
        // 重启恢复、过期或已处理的旧凭证不应阻止重新分析。
      }
    }
    this.pending = null;
    this.walkOrder = null;
    this.runGeneration += 1;
    // 写入新一轮分析分界；审计和流程记录流均保留此前轮次，方便完整追溯。
    this.deps.audit.append({
      actor: "human",
      action: "task.retry.started",
      taskId: this.state.id,
      payload: previous,
    });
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
 * `queued` 是等待并发槽的任务数；等待人工的任务仍占用 RUNNING 槽位，暂停任务释放槽位。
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
  private readonly runners = new Map<string, TaskRunner>();
  private readonly queuedIds: string[] = [];
  private readonly maxConcurrentTasks: number;
  private scheduling = false;
  /** runner 用的 deps：事件先原样转发，再补一条 queue.changed。 */
  private readonly runnerDeps: TaskRuntimeDeps;

  constructor(
    private readonly deps: TaskRuntimeDeps,
    options: TaskRegistryOptions = {},
  ) {
    this.maxConcurrentTasks = normalizeMaxConcurrentTasks(options.maxConcurrentTasks);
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
      onTaskRunSettled: () => this.schedule(),
    };
  }

  /** 当前队列计数快照（顶栏角标与任务中心汇总都用它）。 */
  queueCounts(): QueueCounts {
    let running = 0;
    let waitingHuman = 0;
    let paused = 0;
    for (const r of this.runners.values()) {
      if (r.queueState === "QUEUED" || r.state.status === "ABORTED") continue;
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

  private enqueue(runner: TaskRunner): void {
    if (runner.queueState !== "QUEUED" || runner.state.status !== "RUNNING") return;
    if (!this.queuedIds.includes(runner.state.id)) this.queuedIds.push(runner.state.id);
  }

  private onQueueStateChanged(taskId: string): void {
    const runner = this.runners.get(taskId);
    if (!runner) return;
    if (runner.queueState === "QUEUED") this.enqueue(runner);
    else this.removeFromQueue(taskId);
    this.schedule();
  }

  private schedule(): void {
    if (this.scheduling) return;
    this.scheduling = true;
    try {
      let active = this.activeCount();
      while (active < this.maxConcurrentTasks && this.queuedIds.length > 0) {
        const taskId = this.queuedIds.shift();
        if (!taskId) break;
        const runner = this.runners.get(taskId);
        if (!runner || runner.queueState !== "QUEUED" || runner.state.status !== "RUNNING")
          continue;
        if (runner.isRunning) {
          this.queuedIds.push(taskId);
          break;
        }
        runner.queueState = "RUNNING";
        runner.persist();
        active += 1;
        void runner.start().catch((err) => {
          log.error({ taskId, err }, "任务运行失败");
          runner.fsm.fail(err instanceof Error ? err.message : String(err));
          runner.persist();
          this.schedule();
        });
      }
    } finally {
      this.scheduling = false;
    }
  }

  /**
   * 主进程启动时恢复未结束任务。带 pending 的任务保留人工检查点；
   * 没有 pending 的 RUNNING 检查点转为暂停，等待流程页点击“继续执行”，避免重启后无提示自动跑。
   * 已中止和失败任务恢复为不自动执行的 live runner，流程页可继续提供“重试”操作。
   * 已持久化的 QUEUED 任务仍按 FIFO 重新占用并发槽。
   */
  restorePersisted(): void {
    for (const row of this.deps.tasks.list(200)) {
      if (this.runners.has(row.id)) continue;
      if (row.phase === "DONE") continue;
      const isAborted = row.queue_state === "ABORTED";
      const isRetryableFailure = row.phase === "FAILED";
      const queueState = queueStateFromRow(row.queue_state);
      const pending = parsePending(row.pending_json);
      // 失败/中止任务不自动重跑，但恢复为暂停 runner，让流程页可以点击“重试”重新开始分析。
      if (!queueState && !isRetryableFailure && !isAborted) continue;
      const needsManualContinue =
        !isRetryableFailure && !isAborted && queueState === "RUNNING" && !pending;
      const restoredQueueState: QueueState =
        isRetryableFailure || isAborted
          ? "PAUSED_BY_USER"
          : needsManualContinue
            ? "PAUSED_BY_USER"
            : queueState!;
      const state = taskStateFromRow(row, restoredQueueState);
      if (!state) continue;
      if (isAborted) state.status = "ABORTED";
      const runner = new TaskRunner(this.runnerDeps, state, {
        output: parseOutput(row.output_json),
        pending,
        queueState: restoredQueueState,
      });
      this.runners.set(state.id, runner);
      if (needsManualContinue || isRetryableFailure) runner.persist();
      if (restoredQueueState === "QUEUED") this.enqueue(runner);
    }
    this.schedule();
  }

  // 创建任务前确保本地库已有该单（task_session 外键约束；缺失时远程兜底拉取）。
  async create(ticketKey: string): Promise<TaskRunner> {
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
    if (existing) this.runners.delete(existing.state.id);
    const state = createTask(ticketKey);
    const runner = new TaskRunner(this.runnerDeps, state, { queueState: "QUEUED" });
    this.runners.set(state.id, runner);
    runner.persist();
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
}

export function phaseIndexOf(phase: string): number {
  const i = LINEAR_PHASES.indexOf(phase as TaskPhase);
  return i >= 0 ? i : -1;
}
