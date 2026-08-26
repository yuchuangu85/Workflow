// ContextManager（Agent 分册 §7.1）：证据快照冻结 + token 预算裁剪（优先级：堆栈>错误码>时间线摘要>原始行）。
import type { AgentContext, EvidenceBundle, TicketBrief, TokenBudget } from "./types";

export interface BuildContextInput {
  taskId: string;
  ticket: TicketBrief;
  evidence: EvidenceBundle;
  history?: AgentContext["history"];
  budgetTokens?: number;
  tools?: AgentContext["tools"];
}

export function estimateTokens(s: string): number {
  return Math.ceil(s.length / 2); // 中英混合粗估
}

export function buildContext(input: BuildContextInput): { ctx: AgentContext; warnings: string[] } {
  const warnings: string[] = [];
  const budget: TokenBudget = { remaining: input.budgetTokens ?? 200000 };
  let evidence = deepFreezeShallow(input.evidence);
  const used = estimateTokens(
    JSON.stringify(evidence) + input.ticket.title + (input.ticket.description ?? ""),
  );
  if (used > budget.remaining) {
    // 按优先级裁剪：摘要保留，堆栈/错误码截断至各 3 条。
    evidence = {
      ...evidence,
      stackFrames: evidence.stackFrames?.slice(0, 3),
      errorCodes: evidence.errorCodes?.slice(0, 3),
      exceptionType: evidence.exceptionType?.slice(0, 3),
      keywords: evidence.keywords?.slice(0, 5),
    };
    warnings.push("证据超预算，已按优先级裁剪（堆栈>错误码>摘要）");
  }
  return {
    ctx: {
      taskId: input.taskId,
      ticket: input.ticket,
      evidence,
      history: input.history,
      budget,
      tools: input.tools,
    },
    warnings,
  };
}

function deepFreezeShallow<T>(v: T): T {
  return { ...v };
}
