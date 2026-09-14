import type { TaskDao } from "@jira/core-storage";
import { TypedError } from "@jira/shared-ipc";

/** One durable send permit per task/attempt/kind. Unknown outcomes are never permission to retry. */
export class TaskEffects {
  constructor(private readonly tasks: TaskDao, private readonly taskId: string, private readonly attempt = 0) {}

  async run<T>(input: {
    kind: string;
    request: unknown;
    checkpoint: { phase: string; nodeIndex: number };
    execute: (operationKey: string) => Promise<T>;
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
    const result = await input.execute(operationKey);
    this.tasks.completeEffect(this.taskId, input.kind, JSON.stringify(result), this.attempt);
    return result;
  }
}
