// HandoffController（Agent 分册 §6.4）：accepts/emits 校验 + 链长 ≤3 循环检测。
// TypedError 未直接使用（校验以 HandoffResult 表达）。

export interface HandoffCapabilities {
  accepts: string[];
  emits: string[];
}

export interface HandoffResult {
  accepted: boolean;
  chain: string[];
  reason?: string;
}

export class HandoffController {
  constructor(private readonly maxChain = 3) {}

  request(
    fromId: string,
    toId: string,
    caps: Record<string, HandoffCapabilities>,
    chain: string[],
    reason?: string,
  ): HandoffResult {
    const from = caps[fromId];
    const to = caps[toId];
    if (!to) return { accepted: false, chain, reason: "目标 Agent 不存在: " + toId };
    if (!(from?.emits ?? []).includes(toId)) {
      return { accepted: false, chain, reason: "emits 未声明: " + toId };
    }
    if (!(to.accepts ?? []).includes(fromId) && to.accepts.length > 0) {
      return { accepted: false, chain, reason: "accepts 未声明: " + fromId };
    }
    if (chain.filter((x) => x === toId).length > 0) {
      return { accepted: false, chain, reason: "循环移交被拒绝" };
    }
    if (chain.length >= this.maxChain) {
      return { accepted: false, chain, reason: "移交链超限（" + this.maxChain + "）" };
    }
    return { accepted: true, chain: [...chain, toId], reason };
  }
}
