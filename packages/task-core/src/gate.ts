// Gate 人工门禁（主设计 §14.1）：请求/审批/驳回/TTL（approvalTtlSeconds）。
import { TypedError } from "@mx/shared-ipc";

export type GateKind =
  | "LOG_DOWNLOAD_DECISION"
  | "LOG_DOWNLOAD"
  | "LOG_ANALYSIS"
  | "SOURCE_CONFIG"
  | "SOURCE_SELECT"
  | "SOURCE_LOCATE_CONFIRM"
  | "AGENT_SKILL_REPAIR"
  | "AGENT_TOOL_RECOVERY"
  | "G1"
  | "G2"
  | "G3"
  | "G4";

export interface ApprovalRecord {
  approvalId: string;
  taskId: string;
  kind: GateKind;
  payload: unknown;
  status: "pending" | "approved" | "rejected";
  approverNote?: string;
  createdAt: number;
  decidedAt?: number;
  expiresAt: number;
}

export interface GateOptions {
  approvalTtlSeconds?: number;
  now?: () => number;
}

let seq = 0;

export class GateManager {
  private readonly records = new Map<string, ApprovalRecord>();
  private readonly ttlSeconds: number;
  private readonly now: () => number;

  constructor(opts: GateOptions = {}) {
    this.ttlSeconds = opts.approvalTtlSeconds ?? 3600;
    this.now = opts.now ?? (() => Date.now());
  }

  request(taskId: string, kind: GateKind, payload: unknown): ApprovalRecord {
    const rec: ApprovalRecord = {
      approvalId: "ap_" + kind + "_" + ++seq,
      taskId,
      kind,
      payload,
      status: "pending",
      createdAt: this.now(),
      expiresAt: this.now() + this.ttlSeconds * 1000,
    };
    this.records.set(rec.approvalId, rec);
    return rec;
  }

  /**
   * 从 task_session 恢复尚未处理的审批凭证。主进程重启后，GateManager 的内存记录会丢失，
   * 但 TaskRunner.pending 已通过检查点保存；恢复凭证后即可继续走现有 approve/reject 路径。
   */
  restorePending(input: {
    approvalId: string;
    taskId: string;
    kind: GateKind;
    payload: unknown;
    createdAt?: number;
    expiresAt?: number;
  }): ApprovalRecord {
    const existing = this.records.get(input.approvalId);
    if (existing) return existing;
    const now = this.now();
    const rec: ApprovalRecord = {
      approvalId: input.approvalId,
      taskId: input.taskId,
      kind: input.kind,
      payload: input.payload,
      status: "pending",
      createdAt: input.createdAt ?? now,
      expiresAt: input.expiresAt ?? now + this.ttlSeconds * 1000,
    };
    this.records.set(rec.approvalId, rec);
    return rec;
  }

  private require(approvalId: string): ApprovalRecord {
    const rec = this.records.get(approvalId);
    if (!rec) throw new TypedError("E_GATE_REQUIRED", "审批记录不存在");
    if (rec.status !== "pending") throw new TypedError("E_GATE_REQUIRED", "审批已处理");
    if (this.now() > rec.expiresAt) throw new TypedError("E_GATE_REQUIRED", "审批凭证已过期");
    return rec;
  }

  approve(approvalId: string, note?: string): ApprovalRecord {
    const rec = this.require(approvalId);
    rec.status = "approved";
    rec.approverNote = note;
    rec.decidedAt = this.now();
    return rec;
  }

  reject(approvalId: string, note?: string): ApprovalRecord {
    const rec = this.require(approvalId);
    rec.status = "rejected";
    rec.approverNote = note;
    rec.decidedAt = this.now();
    return rec;
  }

  get(approvalId: string): ApprovalRecord | undefined {
    return this.records.get(approvalId);
  }
}
