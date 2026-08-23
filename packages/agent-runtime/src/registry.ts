// AgentRegistry（Agent 分册 §4.2）：注册/发现/生命周期/热加载通知；内核只依赖 SPI。
import { EventEmitter } from "events";
import { createLogger } from "@mx/shared-telemetry";
import { evaluateMatch } from "./match";
import type { Agent, AgentDescriptor, EvidenceBundle, MatchScore } from "./types";

const log = createLogger("agents.registry");

export class AgentRegistry extends EventEmitter {
  private readonly agents = new Map<string, Agent>();

  register(agent: Agent): void {
    if (this.agents.has(agent.descriptor.id)) {
      throw new Error("Agent id 重复: " + agent.descriptor.id);
    }
    this.agents.set(agent.descriptor.id, agent);
    this.emit("registered", agent.descriptor);
    log.debug({ id: agent.descriptor.id }, "agent registered");
  }

  unregister(agentId: string): void {
    this.agents.delete(agentId);
    this.emit("unregistered", agentId);
  }

  get(agentId: string): Agent | undefined {
    return this.agents.get(agentId);
  }

  list(filter?: { category?: string; enabled?: boolean }): AgentDescriptor[] {
    const out: AgentDescriptor[] = [];
    for (const a of this.agents.values()) {
      if (filter?.category && !a.descriptor.category.includes(filter.category)) continue;
      out.push(a.descriptor);
    }
    return out;
  }

  resolve(ids: string[]): Agent[] {
    const out: Agent[] = [];
    for (const id of ids) {
      const agent = this.agents.get(id);
      if (!agent) throw new Error("Agent 不存在: " + id);
      out.push(agent);
    }
    return out;
  }

  // L1 打分：返回命中得分 >0 的候选，按分数降序（可解释 hits）。
  match(evidence: EvidenceBundle): MatchScore[] {
    const scores: MatchScore[] = [];
    for (const agent of this.agents.values()) {
      const s = evaluateMatch(agent.descriptor.id, agent.descriptor.match, evidence);
      if (s.score > 0) scores.push(s);
    }
    return scores.sort((a, b) => b.score - a.score);
  }

  get size(): number {
    return this.agents.size;
  }
}
