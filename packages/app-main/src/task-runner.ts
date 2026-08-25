// S17 任务运行时：TaskRegistry + TaskRunner（主设计 §8 N0~N18 编排落地）。
// 确定性节点（拉取/下载/分析/路由/走单）用真实能力；AI 定位/修复为 dev 占位（M4 接入 agent 执行器）。
// 人工门禁 G1~G4 经 GateManager + task.waiting_human 事件 + task.approve 驱动续跑。
import * as path from "path";
import { TypedError } from "@mx/shared-ipc";
import { createLogger } from "@mx/shared-telemetry";
import type { AuditWriter, TaskDao, TicketDao } from "@mx/core-storage";
import type { JiraRestClient, JiraTicket } from "@mx/jira-client";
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
import type { JiraTicketSource } from "./jira-mcp-source";

const log = createLogger("app.task");

export type TaskEventSink = (topic: string, payload: unknown) => void;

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
  onEvent: TaskEventSink;
  upsertTicket: (t: JiraTicket) => void;
  /** S18：commit/transition skill 渲染（缺失时回退内置格式）。 */
  skillStore?: SkillStore;
}

export interface PendingApproval {
  approvalId: string;
  /** G1~G4 走 GateManager 审批；VERIFY 为人工验证决定（无 TTL 门禁记录）。 */
  gate: GateKind | "VERIFY";
  payload: unknown;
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

export class TaskRunner {
  readonly fsm: TaskFSM;
  readonly output: Record<string, unknown> = {};
  pending: PendingApproval | null = null;
  private walkOrder: WalkOrderRequest | null = null;
  private readonly pipeline: Pipeline;
  private running = false;
  private lastPhase: string;
  private nodeStartPhase: string;

  constructor(
    private readonly deps: TaskRuntimeDeps,
    public readonly state: TaskState,
  ) {
    this.lastPhase = state.phase;
    this.nodeStartPhase = state.phase;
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
  }

  private emit(topic: string, payload: unknown): void {
    try {
      this.deps.onEvent(topic, payload);
    } catch (err) {
      log.warn({ topic, err }, "事件推送失败");
    }
  }

  persist(from?: string): void {
    this.deps.tasks.upsert({
      id: this.state.id,
      ticket_key: this.state.ticketKey,
      phase: this.state.phase,
      queue_state: this.state.status,
      workspace: null,
      source_repos: "[]",
      branch: null,
      created_at: this.state.updatedAt,
      updated_at: this.state.updatedAt,
    });
    // IPC 契约 §6：task.state_changed { taskId, from, to, by }（附 phase/status 便于渲染）。
    this.emit("task.state_changed", {
      taskId: this.state.id,
      from: from ?? this.lastPhase,
      to: this.state.phase,
      by: "system",
      phase: this.state.phase,
      status: this.state.status,
    });
    this.lastPhase = this.state.phase;
  }

  private gateRequest(kind: GateKind, payload: unknown): void {
    const rec = this.deps.gate.request(this.state.id, kind, payload);
    this.pending = { approvalId: rec.approvalId, gate: kind, payload };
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
        run: async () => {
          const source = this.deps.jira ?? this.deps.ticketSource;
          if (!source) throw new TypedError("E_AUTH", "未配置 Jira 实例或 Jira MCP");
          const t = await source.getIssue(key);
          this.deps.upsertTicket(t);
          this.output.ticket = t;
          return { nextPhase: "FETCHED" };
        },
      },
      // N2 下载日志附件（FETCHED → LOGS_DOWNLOADED；无日志附件时仍线性推进，N3 输出空证据）
      {
        name: "N2 下载日志",
        run: async () => {
          // 附件下载只有 REST 能做（MCP 无附件接口）。未配置 REST 时跳过而不是整条失败：
          // 后续 N3 会按"无日志附件"输出空证据，任务仍能线性推进到人工门禁。
          if (!this.deps.jira) {
            this.output.logFiles = [];
            this.output.logSkipReason = "未配置 Jira 实例，跳过附件下载（仅按工单描述分析）";
            return { nextPhase: "LOGS_DOWNLOADED" };
          }
          const atts = await jira().listAttachments(key);
          const logIds = atts.filter((a) => /\.(log|txt|gz)$/i.test(a.filename)).map((a) => a.id);
          const files =
            logIds.length > 0
              ? await downloadLogs(key, logIds, {
                  jira: jira(),
                  destRoot: this.deps.downloadRoot,
                })
              : [];
          this.output.logFiles = files;
          return { nextPhase: "LOGS_DOWNLOADED" };
        },
      },
      // N3 日志分析（LOGS_DOWNLOADED → ANALYZING）
      {
        name: "N3 日志分析",
        run: async () => {
          const files = (this.output.logFiles as string[]) ?? [];
          if (files.length === 0) {
            // 区分"没有日志附件"和"没配 REST 所以没下载"，便于流程页看清原因。
            const skip = this.output.logSkipReason as string | undefined;
            this.output.evidence = { summary: skip ?? "无日志附件（跳过分析）" };
          } else {
            this.output.evidence = analyzeLogs(path.join(this.deps.downloadRoot, key)).evidence;
          }
          return { nextPhase: "ANALYZING" };
        },
      },
      // N4 路由（ANALYZING → ROUTING）：dev 版按证据规则路由，LLM 二级路由 M4 接入。
      {
        name: "N4 路由",
        run: async () => {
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
      // N5 源码定位（ROUTING → LOCATING）：dev 占位，M4 接入 source-index + LLM。
      {
        name: "N5 源码定位",
        run: async () => {
          this.output.suspects = (this.output.suspects as unknown[]) ?? [];
          return { nextPhase: "LOCATING" };
        },
      },
      // N6 方案（LOCATING → PLAN_READY，G1 门禁）
      {
        name: "N6 修复方案(G1)",
        run: async () => {
          const hypotheses = ["dev 占位假设（M4 接入 LLM 分析）"];
          const planSummary = "dev 占位方案（M4 接入 LLM 生成）";
          // 方案数据落 output（报告导出/后续节点消费）。
          this.output.hypotheses = hypotheses;
          this.output.plan = { summary: planSummary, rootCause: hypotheses[0], files: [] };
          this.gateRequest("G1", {
            gate: "G1",
            title: "修复方案审批",
            route: this.output.route,
            hypotheses,
            plan: planSummary,
          });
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
    if (this.running) return this.state;
    this.running = true;
    try {
      const before = this.state.phase;
      await this.pipeline.run();
      if (this.state.phase !== before) this.persist();
      return this.state;
    } finally {
      this.running = false;
    }
  }

  pause(): void {
    this.fsm.pause();
    this.persist();
  }

  async resume(): Promise<void> {
    if (this.state.status !== "PAUSED") {
      throw new TypedError("E_TASK_STATE", "仅暂停任务可恢复");
    }
    this.fsm.resume();
    this.persist();
    await this.pipeline.resume();
  }

  abort(reason: string): void {
    this.fsm.abort(reason);
    this.persist();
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
        this.fsm.state.status = "RUNNING";
        this.persist();
        await this.pipeline.resume();
        return;
      }
      this.fsm.fail("审批驳回（" + pending.gate + "）");
      this.persist();
      return;
    }
    // 审批通过：推进节点索引，从下一节点继续。
    this.fsm.state.nodeIndex += 1;
    this.fsm.state.status = "RUNNING";
    await this.pipeline.resume();
  }

  retry(): void {
    if (this.state.phase !== "FAILED") throw new TypedError("E_TASK_STATE", "仅失败任务可重试");
    this.state.phase = "QUERYING";
    this.state.nodeIndex = 0;
    this.state.status = "RUNNING";
    this.state.lastError = undefined;
    this.persist();
    void this.start();
  }
}

/**
 * 队列计数（IPC 契约 §6 queue.changed，UI §14 N1 队列角标）。
 *
 * `queued` 目前恒为 0：TaskRegistry.create 直接启动任务，没有调度器，
 * 也就没有任何任务停在 QUEUED（队列模型见 task-queue-concurrency.md §2，标注 planned）。
 * 等 P1-6 的并发槽落地后由调度器填这个字段，届时不需要改事件契约。
 */
export interface QueueCounts {
  queued: number;
  running: number;
  /** 停在门禁等人工决定的任务数——顶栏角标显示的就是这个（UI §14 N1）。 */
  waitingHuman: number;
  paused: number;
}

export class TaskRegistry {
  private readonly runners = new Map<string, TaskRunner>();
  /** runner 用的 deps：事件先原样转发，再补一条 queue.changed。 */
  private readonly runnerDeps: TaskRuntimeDeps;

  constructor(private readonly deps: TaskRuntimeDeps) {
    this.runnerDeps = {
      ...deps,
      onEvent: (topic, payload) => {
        deps.onEvent(topic, payload);
        // 任务状态/门禁一变，角标计数就可能变；只在这几个主题后补发，避免刷屏。
        if (topic === "task.state_changed" || topic === "task.waiting_human") {
          deps.onEvent("queue.changed", this.queueCounts());
        }
      },
    };
  }

  /** 当前队列计数快照（顶栏角标与任务中心汇总都用它）。 */
  queueCounts(): QueueCounts {
    let running = 0;
    let waitingHuman = 0;
    let paused = 0;
    for (const r of this.runners.values()) {
      if (r.state.status === "PAUSED") paused += 1;
      else if (r.pending) waitingHuman += 1;
      else if (r.state.status === "RUNNING") running += 1;
    }
    return { queued: 0, running, waitingHuman, paused };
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
    if (existing) {
      if (existing.state.status === "RUNNING") {
        throw new TypedError("E_CONFLICT", "工单已有进行中任务: " + existing.state.id);
      }
      this.runners.delete(existing.state.id);
    }
    const state = createTask(ticketKey);
    const runner = new TaskRunner(this.runnerDeps, state);
    this.runners.set(state.id, runner);
    runner.persist();
    void runner.start().catch((err) => {
      log.error({ taskId: state.id, err }, "任务启动失败");
      runner.fsm.fail(err instanceof Error ? err.message : String(err));
      runner.persist();
    });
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
