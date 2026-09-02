// Pipeline（主设计 §8 N0~N18 编排）：节点串接、暂停/中止、失败重试、断点续跑。
import { TypedError } from "@mx/shared-ipc";
import { createLogger } from "@mx/shared-telemetry";
import type { TaskFSM } from "./fsm";
import type { TaskState } from "./fsm";

const log = createLogger("task.pipeline");

export interface PipelineContext {
  state: TaskState;
  output: Record<string, unknown>;
  isCurrentRun?: () => boolean;
}

export interface PipelineNode {
  name: string;
  run(ctx: PipelineContext): Promise<{ nextPhase?: string; waitingHuman?: boolean } | void>;
  retries?: number;
  canPause?: boolean;
}

export interface PipelineEvents {
  onNodeStarted?(node: string, ctx: PipelineContext): void;
  onNodeFinished?(node: string, ctx: PipelineContext, durationMs: number): void;
  onWaitingHuman?(node: string, ctx: PipelineContext): void;
}

export interface PipelineOptions {
  nodes: PipelineNode[];
  events?: PipelineEvents;
  isPaused?: () => boolean;
  isAborted?: () => boolean;
  maxIterations?: number;
  isCurrentRun?: () => boolean;
}

// 节点按目标相位注册：run 返回 nextPhase（TaskPhase 字符串）由 fsm 校验迁移。
export class Pipeline {
  constructor(
    private readonly fsm: TaskFSM,
    private readonly options: PipelineOptions,
  ) {}

  // 从当前节点继续（断点续跑：序列化/反序列化后重新构造即从此相位续跑）。
  async run(isCurrentRun?: () => boolean): Promise<TaskState> {
    const { nodes, events } = this.options;
    const current = isCurrentRun ?? this.options.isCurrentRun;
    let guard = 0;
    while (
      this.fsm.state.status === "RUNNING" &&
      this.fsm.state.phase !== "DONE" &&
      this.fsm.state.phase !== "FAILED"
    ) {
      if (current && !current()) break;
      if (++guard > (this.options.maxIterations ?? 50)) {
        this.fsm.fail("迭代超限");
        break;
      }
      if (this.options.isPaused?.()) {
        this.fsm.pause();
        break;
      }
      if (this.options.isAborted?.()) {
        this.fsm.abort("用户中止");
        break;
      }
      const node = nodes[this.fsm.state.nodeIndex];
      if (!node) {
        this.fsm.fail("缺少节点实现: index=" + this.fsm.state.nodeIndex);
        break;
      }
      const ctx: PipelineContext = {
        state: this.fsm.state,
        output: {},
        isCurrentRun: current,
      };
      events?.onNodeStarted?.(node.name, ctx);
      const start = Date.now();
      const retries = node.retries ?? 1;
      let ok = false;
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt <= retries && !ok; attempt += 1) {
        try {
          const r = await node.run(ctx);
          if (current && !current()) return this.fsm.state;
          ok = true;
          // 先应用相位迁移：等待人工的节点（如方案审批）相位也应推进到目标态。
          if (r?.nextPhase) {
            this.fsm.transition(r.nextPhase as never, node.name);
          }
          if (r?.waitingHuman) {
            events?.onWaitingHuman?.(node.name, ctx);
            return this.fsm.state; // 等待人工：挂起（审批走 Gate 后由外部驱动继续）
          }
        } catch (err) {
          if (current && !current()) return this.fsm.state;
          lastErr = err instanceof Error ? err : new Error(String(err));
          log.warn({ node: node.name, attempt, err }, "节点失败，重试");
        }
      }
      if (!ok) {
        this.fsm.fail(lastErr?.message ?? "节点失败");
        events?.onNodeFinished?.(node.name, ctx, Date.now() - start);
        break;
      }
      // 检查点必须记录下一个待执行节点，保证重新进入流程页时已完成节点不会被标成运行中。
      this.fsm.state.nodeIndex += 1;
      events?.onNodeFinished?.(node.name, ctx, Date.now() - start);
    }
    return this.fsm.state;
  }

  // 人工审批通过后继续执行（等待人工节点之后）。
  async resume(isCurrentRun?: () => boolean): Promise<TaskState> {
    if (this.fsm.state.status === "PAUSED") this.fsm.resume();
    return this.run(isCurrentRun);
  }
}

export function ensurePhase(state: TaskState, phase: string): void {
  if (state.phase !== phase)
    throw new TypedError("E_TASK_STATE", "期望相位 " + phase + "，实际 " + state.phase);
}
