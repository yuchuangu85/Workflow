// Jira 业务闭环编排（S14，主设计 N14~N17、§13）：
// 走单（G4 门禁+幂等+审计）、评论回写（只增）、克隆、重复/关联链接、游标增量拉取。
import { TypedError } from "@mx/shared-ipc";
import { createLogger } from "@mx/shared-telemetry";
import type {
  CloneIssueOverrides,
  JiraRestClient,
  JiraTicket,
  TransitionOutcome,
} from "@mx/jira-client";
import type { GateManager } from "./gate";

const log = createLogger("task.jira");

export interface WalkOrderRequest {
  key: string;
  transitionId: string;
  resolution?: string;
  comment?: string;
  fixVersions?: string[];
  /** G4 审批凭证（task.approve 产生）；UI 直接确认且未注入 gate 时可省略。 */
  approvalId?: string;
  /** 幂等键：同键重放返回首次结果，不重复走单。 */
  idempotencyKey?: string;
}

export interface WalkOrderResult {
  key: string;
  transitionId: string;
  previousStatus: string | null;
  status: string;
  /** 回查确认状态已变更（false 表示走单后状态未变化，需人工复核）。 */
  applied: boolean;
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

export class JiraWorkflowService {
  /** 会话级幂等表：idempotencyKey → 首次走单结果（契约 rest-api §2 幂等键）。 */
  private readonly idempotency = new Map<string, WalkOrderResult>();

  constructor(private readonly deps: JiraWorkflowDeps) {}

  private audit(event: string, payload: Record<string, unknown>): void {
    try {
      this.deps.audit?.(event, payload);
    } catch {
      // 审计失败不阻断业务闭环（仅记录日志）。
      log.warn({ event }, "audit callback failed");
    }
  }

  private requireGate(approvalId?: string): void {
    if (!this.deps.gate) return;
    if (!approvalId) throw new TypedError("E_GATE_REQUIRED", "缺少 G4 审批凭证");
    const rec = this.deps.gate.get(approvalId);
    const now = this.deps.now?.() ?? Date.now();
    if (!rec || rec.status !== "approved" || rec.expiresAt <= now) {
      throw new TypedError("E_GATE_REQUIRED", "G4 审批未通过或已过期");
    }
  }

  /** N17 走单闭环：G4 → client（可达校验/POST/409 重试/轮询回查）→ 幂等 → 审计。 */
  async transition(req: WalkOrderRequest): Promise<WalkOrderResult> {
    this.requireGate(req.approvalId);
    const idemKey = req.idempotencyKey ?? req.key + ":" + req.transitionId;
    const hit = this.idempotency.get(idemKey);
    if (hit) {
      log.debug({ key: req.key }, "jira.transition.idempotent");
      return hit;
    }
    const outcome: TransitionOutcome = await this.deps.jira.transition(req.key, req.transitionId, {
      resolution: req.resolution,
      comment: req.comment,
      fixVersions: req.fixVersions,
    });
    const result: WalkOrderResult = {
      key: req.key,
      transitionId: req.transitionId,
      previousStatus: outcome.previousStatus,
      status: outcome.status,
      applied: outcome.status !== (outcome.previousStatus ?? "unknown"),
    };
    this.idempotency.set(idemKey, result);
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
  async comment(key: string, body: string): Promise<{ commentId: string }> {
    const res = await this.deps.jira.addComment(key, body);
    this.audit("jira.comment", { key, commentId: res.commentId });
    return res;
  }

  /** 克隆创建新单（create_issue 兜底），审计只记键不记内容。 */
  async clone(
    sourceKey: string,
    overrides: Record<string, unknown> = {},
  ): Promise<{ key: string; sourceKey: string }> {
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
    const res = await this.deps.jira.cloneIssue(sourceKey, clean);
    this.audit("jira.clone", { sourceKey, key: res.key });
    return res;
  }

  /** 确认重复：fromKey duplicates toKey。 */
  async markDuplicate(fromKey: string, toKey: string): Promise<{ ok: true }> {
    const res = await this.deps.jira.markDuplicate(fromKey, toKey);
    this.audit("jira.duplicate", { fromKey, toKey });
    return res;
  }

  /** 建立关联链接。 */
  async relate(aKey: string, bKey: string): Promise<{ ok: true }> {
    const res = await this.deps.jira.relateIssues(aKey, bKey);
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
