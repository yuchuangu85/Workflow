// Gate 人工门禁：请求/审批/驳回/TTL/绑定/单次消费。
// 写操作必须在编排层用 consume() 原子消费审批凭证后才能执行。
import { createHash, randomUUID } from "node:crypto";
import { TypedError } from "@jira/shared-ipc";

export type GateKind =
  | "LOG_DOWNLOAD_DECISION"
  | "LOG_DOWNLOAD_CONFIRMATION"
  | "LOG_DOWNLOAD"
  | "LOG_ANALYSIS"
  | "ROUTE_CONFIRM"
  | "SOURCE_CONFIG"
  | "SOURCE_SELECT"
  | "SOURCE_LOCATE_CONFIRM"
  | "G1"
  | "G2"
  | "G3"
  | "G4"
  | "MCP_TOOL";

export type ApprovalStatus = "pending" | "approved" | "rejected" | "expired" | "consumed";

export interface ApprovalBinding {
  taskId: string;
  kind: GateKind;
  ticketKey?: string;
  transitionId?: string;
  payloadHash?: string;
}

export interface ApprovalRecord extends ApprovalBinding {
  approvalId: string;
  payload: unknown;
  status: ApprovalStatus;
  /** 审批时绑定的写操作载荷哈希；G4 必须是最终 transition payload 的哈希。 */
  payloadHash: string;
  approverNote?: string;
  createdAt: number;
  decidedAt?: number;
  expiresAt: number;
  consumedAt?: number;
}

export interface ApprovalStore {
  /** 持久化完整审批状态；实现应使用 upsert。 */
  upsert(record: ApprovalRecord): void;
  get(approvalId: string): ApprovalRecord | undefined;
  /** 在存储层条件更新 approved→consumed，返回是否成功。 */
  consume(approvalId: string, expected: ApprovalBinding, now: number): boolean;
}

export interface GateAuditRecord {
  action:
    | "approval.created"
    | "approval.approved"
    | "approval.rejected"
    | "approval.expired"
    | "approval.consumed"
    | "approval.failed";
  record?: ApprovalRecord;
  detail?: Record<string, unknown>;
}

export interface GateOptions {
  approvalTtlSeconds?: number;
  now?: () => number;
  store?: ApprovalStore;
  audit?: (event: GateAuditRecord) => void;
}

/**
 * 对 JSON 对象按 key 排序后计算稳定哈希。数组顺序保留；undefined 字段被省略，
 * 与 JSON 传输语义一致。该值只用于绑定/审计，不是秘密材料。
 */
export function approvalPayloadHash(payload: unknown): string {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([, entry]) => entry !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, entry]) => [key, normalize(entry)]),
      );
    }
    return value;
  };
  return createHash("sha256")
    .update(JSON.stringify(normalize(payload)))
    .digest("hex");
}

function sameBinding(a: ApprovalBinding, b: ApprovalBinding): boolean {
  return (
    a.taskId === b.taskId &&
    a.kind === b.kind &&
    (b.ticketKey === undefined || a.ticketKey === b.ticketKey) &&
    (b.transitionId === undefined || a.transitionId === b.transitionId) &&
    (b.payloadHash === undefined || a.payloadHash === b.payloadHash)
  );
}

export class GateManager {
  private readonly records = new Map<string, ApprovalRecord>();
  private readonly ttlSeconds: number;
  private readonly now: () => number;
  private readonly store?: ApprovalStore;
  private readonly audit?: (event: GateAuditRecord) => void;

  constructor(opts: GateOptions = {}) {
    this.ttlSeconds = opts.approvalTtlSeconds ?? 3600;
    this.now = opts.now ?? (() => Date.now());
    this.store = opts.store;
    this.audit = opts.audit;
  }

  private emit(
    action: GateAuditRecord["action"],
    record?: ApprovalRecord,
    detail?: Record<string, unknown>,
  ): void {
    try {
      this.audit?.({ action, record, detail });
    } catch {
      // 审计不可反向阻断门禁状态变更。
    }
  }

  private save(rec: ApprovalRecord): void {
    try {
      this.store?.upsert(rec);
    } catch (err) {
      this.emit("approval.failed", rec, {
        operation: "persist",
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    this.records.set(rec.approvalId, rec);
  }

  request(
    taskId: string,
    kind: GateKind,
    payload: unknown,
    binding?: Partial<ApprovalBinding> & { payload?: unknown },
  ): ApprovalRecord {
    const now = this.now();
    const rec: ApprovalRecord = {
      approvalId: "ap_" + kind + "_" + randomUUID(),
      taskId,
      kind,
      ticketKey: binding?.ticketKey,
      transitionId: binding?.transitionId,
      payloadHash:
        binding?.payloadHash ??
        (binding?.payload !== undefined
          ? approvalPayloadHash(binding.payload)
          : approvalPayloadHash(payload)),
      payload,
      status: "pending",
      createdAt: now,
      expiresAt: now + this.ttlSeconds * 1000,
    };
    this.save(rec);
    this.emit("approval.created", rec);
    return rec;
  }

  /** 从 task_session/approval 恢复审批；不会用旧 pending 覆盖已批准/已消费状态。 */
  restorePending(input: {
    approvalId: string;
    taskId: string;
    kind: GateKind;
    payload: unknown;
    createdAt?: number;
    expiresAt?: number;
    ticketKey?: string;
    transitionId?: string;
    payloadHash?: string;
    /** Missing records may only be reconstructed from a complete durable checkpoint. */
    requireAuthoritativeMetadata?: boolean;
  }): ApprovalRecord {
    const existing = this.records.get(input.approvalId) ?? this.store?.get(input.approvalId);
    if (existing) {
      const checkpointPayloadHash = input.payloadHash;
      const expectedPayloadHash = checkpointPayloadHash ?? approvalPayloadHash(input.payload);
      if (
        existing.taskId !== input.taskId ||
        existing.kind !== input.kind ||
        (input.ticketKey !== undefined && existing.ticketKey !== input.ticketKey) ||
        (input.transitionId !== undefined && existing.transitionId !== input.transitionId) ||
        (checkpointPayloadHash !== undefined && existing.payloadHash !== checkpointPayloadHash) ||
        (existing.status === "pending" && existing.payloadHash !== expectedPayloadHash)
      ) {
        this.emit("approval.failed", existing, {
          reason: "restore_binding_mismatch",
          expected: { taskId: input.taskId, kind: input.kind, payloadHash: expectedPayloadHash },
        });
        throw new TypedError("E_GATE_REQUIRED", "恢复的审批绑定与持久化记录不匹配");
      }
      if (this.expireIfNeeded(existing)) return this.records.get(existing.approvalId)!;
      this.records.set(existing.approvalId, existing);
      return existing;
    }
    const now = this.now();
    if (input.requireAuthoritativeMetadata) {
      const hasAuthoritativeTiming =
        Number.isFinite(input.createdAt) &&
        Number.isFinite(input.expiresAt) &&
        input.createdAt! >= 0 &&
        input.expiresAt! >= input.createdAt!;
      const hasAuthoritativeBinding =
        typeof input.payloadHash === "string" &&
        /^[a-f0-9]{64}$/.test(input.payloadHash) &&
        input.payloadHash === approvalPayloadHash(input.payload);
      if (!hasAuthoritativeTiming || !hasAuthoritativeBinding) {
        this.emit("approval.failed", undefined, {
          approvalId: input.approvalId,
          reason: "restore_authoritative_metadata_required",
        });
        throw new TypedError("E_GATE_REQUIRED", "缺少原始审批时限或绑定，不能恢复路由确认授权");
      }
    }
    const rec: ApprovalRecord = {
      approvalId: input.approvalId,
      taskId: input.taskId,
      kind: input.kind,
      ticketKey: input.ticketKey,
      transitionId: input.transitionId,
      payloadHash: input.payloadHash ?? approvalPayloadHash(input.payload),
      payload: input.payload,
      status: "pending",
      createdAt: input.createdAt ?? now,
      expiresAt: input.expiresAt ?? now + this.ttlSeconds * 1000,
    };
    if (this.expireIfNeeded(rec)) return this.records.get(rec.approvalId)!;
    this.save(rec);
    return rec;
  }

  private lookup(approvalId: string): ApprovalRecord | undefined {
    const local = this.records.get(approvalId);
    if (local) return local;
    const stored = this.store?.get(approvalId);
    if (stored) this.records.set(approvalId, stored);
    return stored;
  }

  private expireIfNeeded(rec: ApprovalRecord): boolean {
    if ((rec.status !== "pending" && rec.status !== "approved") || this.now() < rec.expiresAt)
      return false;
    const expired: ApprovalRecord = { ...rec, status: "expired", decidedAt: this.now() };
    this.save(expired);
    this.emit("approval.expired", expired);
    this.emit("approval.failed", expired, { reason: "expired" });
    return true;
  }

  private require(approvalId: string): ApprovalRecord {
    const rec = this.lookup(approvalId);
    if (!rec) {
      this.emit("approval.failed", undefined, { approvalId, reason: "not_found" });
      throw new TypedError("E_GATE_REQUIRED", "审批记录不存在");
    }
    if (this.expireIfNeeded(rec)) throw new TypedError("E_GATE_REQUIRED", "审批凭证已过期");
    if (rec.status !== "pending") {
      this.emit("approval.failed", rec, { reason: "already_processed", status: rec.status });
      throw new TypedError("E_GATE_REQUIRED", "审批已处理");
    }
    return rec;
  }

  approve(
    approvalId: string,
    note?: string,
    binding?: Partial<ApprovalBinding> & { payload?: unknown },
    decisionSource: "human" | "automation" | "cli" | "mcp" = "human",
  ): ApprovalRecord {
    const rec = this.require(approvalId);
    const nextBinding: ApprovalBinding = {
      taskId: binding?.taskId ?? rec.taskId,
      kind: binding?.kind ?? rec.kind,
      ticketKey: binding?.ticketKey ?? rec.ticketKey,
      transitionId: binding?.transitionId ?? rec.transitionId,
      payloadHash:
        binding?.payloadHash ??
        (binding?.payload !== undefined ? approvalPayloadHash(binding.payload) : rec.payloadHash),
    };
    if (nextBinding.taskId !== rec.taskId || nextBinding.kind !== rec.kind) {
      this.emit("approval.failed", rec, {
        reason: "binding_mismatch",
        expected: { taskId: rec.taskId, kind: rec.kind },
        actual: nextBinding,
      });
      throw new TypedError("E_GATE_REQUIRED", "审批绑定的任务或类型不匹配");
    }
    if (
      rec.kind === "G4" &&
      (!nextBinding.ticketKey || !nextBinding.transitionId || !nextBinding.payloadHash)
    ) {
      this.emit("approval.failed", rec, { reason: "g4_binding_required" });
      throw new TypedError("E_GATE_REQUIRED", "G4 审批必须绑定工单、transition 和载荷");
    }
    const approved: ApprovalRecord = {
      ...rec,
      ticketKey: nextBinding.ticketKey,
      transitionId: nextBinding.transitionId,
      payloadHash: nextBinding.payloadHash ?? rec.payloadHash,
      status: "approved",
      approverNote: note,
      decidedAt: this.now(),
    };
    this.save(approved);
    this.emit("approval.approved", approved, { decisionSource });
    return approved;
  }

  reject(approvalId: string, note?: string): ApprovalRecord {
    const rec = this.require(approvalId);
    const rejected: ApprovalRecord = {
      ...rec,
      status: "rejected",
      approverNote: note,
      decidedAt: this.now(),
    };
    this.save(rejected);
    this.emit("approval.rejected", rejected);
    return rejected;
  }

  /**
   * 原子消费 approved 凭证。内存状态在异步 Jira/Git 写操作前立即改为 consumed；
   * 配置了 store 时再用条件 UPDATE，拒绝跨任务/跨 transition/跨载荷重放。
   */
  consume(approvalId: string, expected: ApprovalBinding): ApprovalRecord {
    const rec = this.lookup(approvalId);
    if (!rec) {
      this.emit("approval.failed", undefined, { approvalId, reason: "not_found" });
      throw new TypedError("E_GATE_REQUIRED", "审批记录不存在");
    }
    if (this.expireIfNeeded(rec)) throw new TypedError("E_GATE_REQUIRED", "审批凭证已过期");
    if (rec.status !== "approved") {
      this.emit("approval.failed", rec, { reason: "not_approved", status: rec.status });
      throw new TypedError("E_GATE_REQUIRED", "G4 审批未通过或已消费");
    }
    if (
      !sameBinding(rec, expected) ||
      (rec.kind === "G4" && (!rec.ticketKey || !rec.transitionId || !rec.payloadHash))
    ) {
      this.emit("approval.failed", rec, { reason: "binding_mismatch", expected });
      throw new TypedError("E_GATE_REQUIRED", "审批绑定不匹配");
    }
    const now = this.now();
    if (this.store && !this.store.consume(approvalId, expected, now)) {
      const latest = this.store.get(approvalId);
      if (latest) this.records.set(approvalId, latest);
      this.emit("approval.failed", latest ?? rec, { reason: "atomic_consume_conflict" });
      throw new TypedError("E_GATE_REQUIRED", "审批已被消费或状态已变化");
    }
    rec.status = "consumed";
    rec.consumedAt = now;
    this.records.set(approvalId, rec);
    this.emit("approval.consumed", rec);
    return rec;
  }

  get(approvalId: string): ApprovalRecord | undefined {
    const rec = this.lookup(approvalId);
    if (rec && this.expireIfNeeded(rec)) return this.records.get(approvalId);
    return rec;
  }
}
