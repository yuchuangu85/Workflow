// Jira 业务闭环编排（S14，主设计 N14~N17、§13）：
// 走单（G4 门禁+幂等+审计）、评论回写（只增）、克隆、重复/关联链接、游标增量拉取。
import { TypedError } from "@jira/shared-ipc";
import { createLogger } from "@jira/shared-telemetry";
import type {
  CloneIssueOverrides,
  JiraRestClient,
  JiraTicket,
  TransitionOutcome,
} from "@jira/jira-client";
import { approvalPayloadHash } from "./gate";
import type { ApprovalBinding, ApprovalRecord, GateManager } from "./gate";

const log = createLogger("task.jira");

export interface WalkOrderRequest {
  /** TaskRunner 传入的任务边界；有 Gate 时必填。 */
  taskId?: string;
  key: string;
  transitionId: string;
  resolution?: string;
  comment?: string;
  fixVersions?: string[];
  /** G4 审批凭证（task.approve 产生）；UI 直接确认且未注入 gate 时可省略。 */
  approvalId?: string;
  /** 幂等键：同键重放返回首次结果，不重复走单；省略时必须由 approvalId 派生。 */
  idempotencyKey?: string;
  /** 调用方取消边界；透传给 Jira REST 的所有走单阶段。 */
  signal?: AbortSignal;
  /** 单次走单闭环的超时预算；由 Jira REST 客户端执行。 */
  timeoutMs?: number;
  /** Host-only revocable authority, rechecked after read-only preflight and before sending. */
  beforeWrite?: () => void;
  /** Host-only observer; failure aborts before any send. Never exposed as model input. */
  onApprovalConsumed?: (approval: ApprovalRecord, binding: ApprovalBinding) => void;
}

export interface WalkOrderResult {
  key: string;
  transitionId: string;
  previousStatus: string | null;
  status: string;
  /** 回查确认状态已变更（false 表示走单后状态未变化，需人工复核）。 */
  applied: boolean;
}

export interface JiraWorkflowMutationOptions {
  /** 每次写操作必需的稳定幂等键。 */
  idempotencyKey: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface PullPageResult {
  issues: JiraTicket[];
  /** 下一页游标；null 表示已拉完。 */
  nextCursor: number | null;
  total: number;
}

export interface JiraWorkflowDeps {
  jira: JiraRestClient;
  /** 注入时强制 G4 审批凭证校验；未注入时人工 UI 确认即门禁。 */
  gate?: GateManager;
  /** 审计回调（编码规范 §3：审计先脱敏，只记元数据不记评论/正文）。 */
  audit?: (event: string, payload: Record<string, unknown>) => void;
  now?: () => number;
}

interface TransitionOperation<T> {
  signature: string;
  value: T;
}

export class JiraWorkflowService {
  /**
   * 仅进程内的已完成结果缓存，不是持久化幂等或崩溃恢复机制。
   * 未确认的写入结果不会进入缓存，调用方必须依赖持久化写前日志阻止重发。
   */
  private readonly idempotency = new Map<string, TransitionOperation<WalkOrderResult>>();
  /** 同一进程内合并完全相同的并发操作；同键不同载荷直接拒绝。 */
  private readonly inFlight = new Map<string, TransitionOperation<Promise<WalkOrderResult>>>();

  constructor(private readonly deps: JiraWorkflowDeps) {}

  /** Read only the original Jira write ledger; does not authorize, send or reconcile. */
  operationReceipt(idempotencyKey: string) {
    return this.deps.jira.operationReceipt(idempotencyKey);
  }

  private audit(event: string, payload: Record<string, unknown>): void {
    try {
      this.deps.audit?.(event, payload);
    } catch {
      // 审计失败不阻断业务闭环（仅记录日志）。
      log.warn({ event }, "audit callback failed");
    }
  }

  private gateBinding(req: WalkOrderRequest): { approvalId: string; expected: ApprovalBinding } {
    if (!req.approvalId || !req.taskId) {
      this.audit("approval.failed", {
        approvalId: req.approvalId,
        taskId: req.taskId,
        kind: "G4",
        reason: "missing_task_boundary",
      });
      throw new TypedError("E_GATE_REQUIRED", "缺少 G4 审批凭证或任务边界");
    }
    const transitionPayload = {
      key: req.key,
      transitionId: req.transitionId,
      resolution: req.resolution,
      comment: req.comment,
      fixVersions: req.fixVersions,
    };
    return {
      approvalId: req.approvalId,
      expected: {
        taskId: req.taskId,
        kind: "G4",
        ticketKey: req.key,
        transitionId: req.transitionId,
        payloadHash: approvalPayloadHash(transitionPayload),
      },
    };
  }

  private consumeGate(req: WalkOrderRequest): void {
    if (!this.deps.gate) return;
    const { approvalId, expected } = this.gateBinding(req);
    // 必须在 Jira 写请求前同步消费；并发/重放请求会在此处失败，不会触发写操作。
    const approval = this.deps.gate.consume(approvalId, expected);
    req.onApprovalConsumed?.(approval, expected);
  }

  private authorizeCompletedReplay(req: WalkOrderRequest): void {
    if (!this.deps.gate) return;
    const { approvalId, expected } = this.gateBinding(req);
    const approval = this.deps.gate.get(approvalId);
    if (
      approval?.status === "consumed" &&
      approval.taskId === expected.taskId &&
      approval.kind === expected.kind &&
      approval.ticketKey === expected.ticketKey &&
      approval.transitionId === expected.transitionId &&
      approval.payloadHash === expected.payloadHash
    ) {
      return;
    }
    // 新凭证仍需同步消费；只有同一已消费且绑定完全一致的凭证可读取已确认结果。
    this.deps.gate.consume(approvalId, expected);
  }

  private requireIdempotencyKey(value: string | undefined, operation: string): string {
    if (typeof value !== "string" || !value.trim()) {
      throw new TypedError("E_VALIDATION", `${operation} 缺少稳定幂等键`);
    }
    return value;
  }

  private resolveTransitionIdempotencyKey(req: WalkOrderRequest): string {
    return this.requireIdempotencyKey(
      req.idempotencyKey ??
        (req.approvalId ? `jira.transition:approval:${req.approvalId}` : undefined),
      "Jira 走单",
    );
  }

  private async preflightTransition(req: WalkOrderRequest): Promise<void> {
    const transition = (
      await this.deps.jira.getTransitions(req.key, {
        signal: req.signal,
        timeoutMs: req.timeoutMs,
      })
    ).find((candidate) => candidate.id === req.transitionId);
    if (!transition) {
      throw new TypedError("E_CONFLICT", "目标流转不可达（当前状态不允许该 transition）");
    }

    const supported = new Set(["resolution", "comment", "fixVersions"]);
    const unknown = transition.requiredFields.filter((field) => !supported.has(field));
    if (unknown.length > 0) {
      throw new TypedError("E_VALIDATION", `目标流转包含不支持的必填字段：${unknown.join(", ")}`);
    }

    const missing = transition.requiredFields.filter((field) => {
      if (field === "resolution")
        return typeof req.resolution !== "string" || !req.resolution.trim();
      if (field === "comment") return typeof req.comment !== "string" || !req.comment.trim();
      return (
        field === "fixVersions" && (!Array.isArray(req.fixVersions) || req.fixVersions.length === 0)
      );
    });
    if (missing.length > 0) {
      throw new TypedError("E_VALIDATION", `目标流转缺少必填字段：${missing.join(", ")}`);
    }
  }

  /** N17 走单闭环：字段预检 → G4 → 进程内 single-flight → client 单次 POST/轮询回查 → 内存缓存 → 审计。 */
  async transition(req: WalkOrderRequest): Promise<WalkOrderResult> {
    const idemKey = this.resolveTransitionIdempotencyKey(req);
    const signature = JSON.stringify({
      key: req.key,
      transitionId: req.transitionId,
      resolution: req.resolution,
      comment: req.comment,
      fixVersions: req.fixVersions,
    });
    const hit = this.idempotency.get(idemKey);
    if (hit) {
      this.assertSameOperation(idemKey, signature, hit.signature);
      this.authorizeCompletedReplay(req);
      log.debug({ key: req.key }, "jira.transition.idempotent");
      return hit.value;
    }

    await this.preflightTransition(req);
    req.beforeWrite?.();
    this.consumeGate(req);
    const active = this.inFlight.get(idemKey);
    if (active) {
      this.assertSameOperation(idemKey, signature, active.signature);
      log.debug({ key: req.key }, "jira.transition.single_flight");
      return this.waitForInFlight(active.value, req);
    }

    const operation = this.executeTransition(req, idemKey).then((result) => {
      this.idempotency.set(idemKey, { signature, value: result });
      return result;
    });
    this.inFlight.set(idemKey, { signature, value: operation });
    try {
      return await operation;
    } finally {
      const current = this.inFlight.get(idemKey);
      if (current?.value === operation) this.inFlight.delete(idemKey);
    }
  }

  private assertSameOperation(idemKey: string, requested: string, existing: string): void {
    if (requested !== existing) {
      throw new TypedError("E_CONFLICT", `幂等键 ${idemKey} 已绑定到不同的 Jira 走单操作`);
    }
  }

  private waitForInFlight(
    operation: Promise<WalkOrderResult>,
    req: WalkOrderRequest,
  ): Promise<WalkOrderResult> {
    if (!req.signal && req.timeoutMs === undefined) return operation;
    if (req.signal?.aborted) {
      return Promise.reject(new TypedError("E_ABORTED", "Jira 走单等待已取消"));
    }

    return new Promise<WalkOrderResult>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (complete: () => void): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        req.signal?.removeEventListener("abort", onAbort);
        complete();
      };
      const onAbort = (): void =>
        finish(() => reject(new TypedError("E_ABORTED", "Jira 走单等待已取消")));

      req.signal?.addEventListener("abort", onAbort, { once: true });
      if (req.timeoutMs !== undefined) {
        timer = setTimeout(
          () => finish(() => reject(new TypedError("E_TIMEOUT", "Jira 走单等待超时"))),
          req.timeoutMs,
        );
      }
      operation.then(
        (result) => finish(() => resolve(result)),
        (error: unknown) => finish(() => reject(error)),
      );
    });
  }

  /**
   * 重启恢复的只读诊断钩子。
   * 当前 Jira REST 表面没有携带本次 operation key 的持久化因果回执，因此即使状态看似匹配，
   * 也不能证明指定 transition 由该次写入应用；诊断完成后始终 fail closed 返回 null。
   */
  async reconcileTransition(order: WalkOrderRequest): Promise<WalkOrderResult | null> {
    try {
      const [issue, transitions] = await Promise.all([
        this.deps.jira.getIssue(order.key),
        this.deps.jira.getTransitions(order.key),
      ]);
      this.audit("jira.transition.reconcile", {
        key: order.key,
        transitionId: order.transitionId,
        observedStatus: issue.status,
        transitionReachable: transitions.some((transition) => transition.id === order.transitionId),
        reconciled: false,
        reason: "no_causal_operation_receipt",
      });
    } catch (err) {
      this.audit("jira.transition.reconcile", {
        key: order.key,
        transitionId: order.transitionId,
        reconciled: false,
        reason: "diagnostic_read_failed",
        errorCode: err instanceof TypedError ? err.code : "E_INTERNAL",
      });
    }
    return null;
  }

  private async executeTransition(
    req: WalkOrderRequest,
    idempotencyKey: string,
  ): Promise<WalkOrderResult> {
    const clientOptions = {
      approvalId: req.approvalId,
      idempotencyKey,
      signal: req.signal,
      timeoutMs: req.timeoutMs,
      beforeWrite: req.beforeWrite,
    } as NonNullable<Parameters<JiraRestClient["transition"]>[3]> & {
      signal?: AbortSignal;
      timeoutMs?: number;
    };
    const outcome: TransitionOutcome = await this.deps.jira.transition(
      req.key,
      req.transitionId,
      {
        resolution: req.resolution,
        comment: req.comment,
        fixVersions: req.fixVersions,
      },
      clientOptions,
    );
    const result: WalkOrderResult = {
      key: req.key,
      transitionId: req.transitionId,
      previousStatus: outcome.previousStatus,
      status: outcome.status,
      applied: outcome.status !== (outcome.previousStatus ?? "unknown"),
    };
    this.audit("jira.transition", {
      key: req.key,
      transitionId: req.transitionId,
      previousStatus: outcome.previousStatus,
      status: outcome.status,
      applied: result.applied,
    });
    return result;
  }

  /** 评论回写（只增，无删除/编辑语义）。 */
  async comment(
    key: string,
    body: string,
    opts: JiraWorkflowMutationOptions,
  ): Promise<{ commentId: string }> {
    const idempotencyKey = this.requireIdempotencyKey(opts?.idempotencyKey, "Jira 评论");
    const res = await this.deps.jira.addComment(key, body, { ...opts, idempotencyKey });
    this.audit("jira.comment", { key, commentId: res.commentId });
    return res;
  }

  /** 克隆创建新单（create_issue 兜底），审计只记键不记内容。 */
  async clone(
    sourceKey: string,
    overrides: Record<string, unknown> = {},
    opts: JiraWorkflowMutationOptions,
  ): Promise<{ key: string; sourceKey: string }> {
    const idempotencyKey = this.requireIdempotencyKey(opts?.idempotencyKey, "Jira 克隆");
    // 白名单+类型过滤（编码规范：IPC 入参不信任，逐字段校验）。
    const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
    const strArr = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
    const clean: CloneIssueOverrides = {
      summary: str(overrides.summary),
      description: str(overrides.description),
      priority: str(overrides.priority),
      components: strArr(overrides.components),
      fixVersions: strArr(overrides.fixVersions),
      labels: strArr(overrides.labels),
      environment: str(overrides.environment),
    };
    const res = await this.deps.jira.cloneIssue(sourceKey, clean, { ...opts, idempotencyKey });
    this.audit("jira.clone", { sourceKey, key: res.key });
    return res;
  }

  /** 确认重复：fromKey duplicates toKey。 */
  async markDuplicate(
    fromKey: string,
    toKey: string,
    opts: JiraWorkflowMutationOptions,
  ): Promise<{ ok: true }> {
    const idempotencyKey = this.requireIdempotencyKey(opts?.idempotencyKey, "Jira 重复链接");
    const res = await this.deps.jira.markDuplicate(fromKey, toKey, { ...opts, idempotencyKey });
    this.audit("jira.duplicate", { fromKey, toKey });
    return res;
  }

  /** 建立关联链接。 */
  async relate(
    aKey: string,
    bKey: string,
    opts: JiraWorkflowMutationOptions,
  ): Promise<{ ok: true }> {
    const idempotencyKey = this.requireIdempotencyKey(opts?.idempotencyKey, "Jira 关联链接");
    const res = await this.deps.jira.relateIssues(aKey, bKey, { ...opts, idempotencyKey });
    this.audit("jira.relate", { aKey, bKey });
    return res;
  }

  /** 游标增量拉取（契约 rest-api §1）：返回下一页游标，null=拉完。 */
  async pullPage(jql: string, cursor: number, pageSize = 50): Promise<PullPageResult> {
    const page = await this.deps.jira.searchPage(jql, {
      startAt: cursor,
      maxResults: pageSize,
    });
    return {
      issues: page.issues,
      nextCursor: page.isLast ? null : page.startAt + page.issues.length,
      total: page.total,
    };
  }
}
