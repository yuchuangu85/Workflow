// AgentBus（Agent 分册 §3）：事件流（审计/指标消费方订阅）。
import { EventEmitter } from "events";
import { createLogger } from "@jira/shared-telemetry";

const log = createLogger("agents.bus");

export type AgentBusEvent =
  | { type: "agent.handoff"; taskId: string; fromAgentId: string; toAgentId: string; chain: string[] }
  | { type: "route.decision"; decision: unknown }
  | { type: "route.override"; agentId: string; note?: string }
  | { type: "agent.start"; agentId: string; taskId: string }
  | { type: "agent.finish"; agentId: string; taskId: string; confidence: number }
  | { type: "agent.error"; agentId: string; taskId: string; error: string };

export class AgentBus extends EventEmitter {
  emitEvent(e: AgentBusEvent): void {
    log.debug({ type: e.type, agentId: (e as { agentId?: string }).agentId }, "bus.emit");
    this.emit("event", e);
    this.emit(e.type, e);
  }
}
