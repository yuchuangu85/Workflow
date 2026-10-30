import type { TaskDao } from "@jira/core-storage";
import { TypedError } from "@jira/shared-ipc";
import type { WorkflowEffectApproval } from "@jira/shared-ipc";
import { approvalPayloadHash, type ApprovalBinding, type ApprovalRecord } from "@jira/task-core";

export type RecordTaskEffectApproval = (approvalRef: string, binding: ApprovalBinding, authorizationId?: string) => void;
interface TaskEffectAuthority {
  approvalRecord(id: string): ApprovalRecord | undefined;
  proposalRef?: string;
}
const effectGates: Record<string, string> = { "repair-patch": "G1", commit: "G2", push: "G3", "jira-transition": "G4" };

/** One durable send permit per task/attempt/kind. Unknown outcomes are never permission to retry. */
export class TaskEffects {
  constructor(private readonly tasks: TaskDao, private readonly taskId: string, private readonly attempt = 0,
    private readonly authority?: TaskEffectAuthority) {}

  async run<T>(input: {
    kind: string;
    request: unknown;
    checkpoint: { phase: string; nodeIndex: number };
    execute: (operationKey: string, recordApproval: RecordTaskEffectApproval) => Promise<T>;
    reconcile?: (operationKey: string) => Promise<T | null>;
  }): Promise<T> {
    const operationKey = `${this.taskId}:${this.attempt}:${input.kind}`;
    const requestJson = JSON.stringify(input.request);
    const claimed = this.tasks.claimEffect({
      task_id: this.taskId, attempt: this.attempt, kind: input.kind, operation_key: operationKey,
      request_json: requestJson, checkpoint_json: JSON.stringify(input.checkpoint),
    });
    if (!claimed) {
      const existing = this.tasks.effect(this.taskId, input.kind, this.attempt);
      if (!existing || existing.request_json !== requestJson) {
        throw new TypedError("E_TASK_STATE", "副作用参数已变化；禁止复用同一修复轮次重新发送");
      }
      if (existing.status === "completed") return JSON.parse(existing.result_json!) as T;
      const recovered = await input.reconcile?.(operationKey);
      if (recovered == null) throw new TypedError("E_TASK_STATE", "外部副作用结果未知，已阻止重发；需服务端凭证回查或人工核对");
      this.tasks.completeEffect(this.taskId, input.kind, JSON.stringify(recovered), this.attempt);
      return recovered;
    }
    // Claim commits before invocation. Any exception (including persistence failure) leaves pending.
    const recordApproval: RecordTaskEffectApproval = (approvalRef, binding, authorizationId) => {
      const record = this.authority?.approvalRecord(approvalRef);
      if (!record || record.status !== "consumed" || record.taskId !== this.taskId ||
          binding.taskId !== this.taskId || effectGates[input.kind] !== record.kind || binding.kind !== record.kind ||
          !binding.payloadHash || binding.payloadHash !== record.payloadHash ||
          (binding.ticketKey !== undefined && binding.ticketKey !== record.ticketKey) ||
          (binding.transitionId !== undefined && binding.transitionId !== record.transitionId) ||
          !Number.isFinite(record.consumedAt) || record.consumedAt! < 0)
        throw new TypedError("E_GATE_REQUIRED", "副作用审批证明未消费或与精确写意图不匹配");
      const proof: WorkflowEffectApproval = { schemaVersion: 1, approvalRef: record.approvalId,
        businessRunId: this.taskId, attempt: this.attempt, gate: record.kind as WorkflowEffectApproval["gate"],
        payloadHash: record.payloadHash, effectRequestHash: approvalPayloadHash(JSON.parse(requestJson)),
        consumedAt: new Date(record.consumedAt!).toISOString(),
        ...(authorizationId ? { authorizationId } : {}), ...(this.authority?.proposalRef ? { proposalRef: this.authority.proposalRef } : {}) };
      if (!this.tasks.bindEffectApproval(this.taskId, input.kind, this.attempt, requestJson, JSON.stringify(proof)))
        throw new TypedError("E_GATE_REQUIRED", "副作用审批关联已变化或审批已关联其他发送许可");
    };
    const result = await input.execute(operationKey, recordApproval);
    this.tasks.completeEffect(this.taskId, input.kind, JSON.stringify(result), this.attempt);
    return result;
  }
}
