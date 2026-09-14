// ContextManager（Agent 分册 §7.1）：证据快照冻结 + token 预算裁剪（优先级：堆栈>错误码>时间线摘要>原始行）。
import type { AgentContext, EvidenceBundle, TicketBrief, TokenBudget } from "./types";

export interface BuildContextInput {
  taskId: string;
  ticket: TicketBrief;
  evidence: EvidenceBundle;
  history?: AgentContext["history"];
  budgetTokens?: number;
  tools?: AgentContext["tools"];
  skills?: AgentContext["skills"];
}

export function estimateTokens(s: string): number {
  return Math.ceil(s.length / 2); // 中英混合粗估
}

export function buildContext(input: BuildContextInput): { ctx: AgentContext; warnings: string[] } {
  const warnings: string[] = [];
  const budget: TokenBudget = { remaining: input.budgetTokens ?? 200000 };
  let evidence = cloneJsonLike(input.evidence, false) as EvidenceBundle;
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
  const ctx: AgentContext = {
    taskId: input.taskId,
    ticket: input.ticket,
    evidence,
    history: input.history,
    budget,
    tools: input.tools,
    skills: input.skills,
  };
  return { ctx: deepCloneAndFreeze(ctx), warnings };
}

/** Clone and freeze a JSON-like DTO. Unsupported mutable/runtime objects fail closed. */
export function deepCloneAndFreeze<T>(value: T): T {
  return cloneJsonLike(value, true) as T;
}

function cloneJsonLike(
  value: unknown,
  freeze: boolean,
  ancestors = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Context DTO 不支持非有限 number");
    return value;
  }
  if (typeof value !== "object") {
    throw new Error(`Context DTO 不支持 ${typeof value}`);
  }
  if (ancestors.has(value)) throw new Error("Context DTO 不支持循环引用");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      validateArrayDescriptors(value);
      const clone = new Array<unknown>(value.length);
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor && "value" in descriptor) {
          clone[index] = cloneJsonLike(descriptor.value, freeze, ancestors);
        }
      }
      return freeze ? Object.freeze(clone) : clone;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error("Context DTO 不支持自定义 prototype");
    }
    const clone: Record<string, unknown> = prototype === null ? Object.create(null) : {};
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string") throw new Error("Context DTO 不支持 symbol key");
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) continue;
      if (!("value" in descriptor)) throw new Error("Context DTO 不支持 accessor");
      if (!descriptor.enumerable) throw new Error("Context DTO 不支持不可枚举属性");
      clone[key] = cloneJsonLike(descriptor.value, freeze, ancestors);
    }
    return freeze ? Object.freeze(clone) : clone;
  } finally {
    ancestors.delete(value);
  }
}

function validateArrayDescriptors(value: unknown[]): void {
  for (const key of Reflect.ownKeys(value)) {
    if (key === "length") continue;
    if (typeof key !== "string" || !isArrayIndex(key, value.length)) {
      throw new Error("Context DTO 数组不支持额外属性");
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) {
      throw new Error("Context DTO 不支持 accessor");
    }
    if (!descriptor.enumerable) throw new Error("Context DTO 不支持不可枚举属性");
  }
}

function isArrayIndex(key: string, length: number): boolean {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < length && String(index) === key;
}
