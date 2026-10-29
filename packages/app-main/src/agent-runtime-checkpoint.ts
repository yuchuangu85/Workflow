import { createHash } from "node:crypto";
import type { AgentDescriptor, AgentRuntimeEvent } from "@jira/agent-runtime";
import type { AgentExecutionInput } from "./agent-service";

/** Host-owned identity. SDK thread ids are opaque data, never invocation identities. */
export interface RuntimeInvocationIdentity {
  version: 1;
  taskId: string;
  executionId: string;
  callId: string;
  agentId: string;
  agentVersion: string;
  definitionHash: string;
  providerId: string;
  profileHash: string;
  inputHash: string;
}

export type BoundAgentRuntimeEvent = AgentRuntimeEvent & { invocation?: RuntimeInvocationIdentity };
export type RuntimeCheckpoint = Partial<BoundAgentRuntimeEvent> & {
  runId: string;
  taskId: string;
  status: "running" | "completed" | "failed" | "cancelled";
  threadId?: string;
  invocation?: RuntimeInvocationIdentity;
};

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b))
    .map(([name, item]) => [name, canonical(item)]));
  return value;
}

export function runtimeIdentityHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

export function runtimeInvocationIdentity(
  input: AgentExecutionInput, agent: AgentDescriptor, providerId: string,
): RuntimeInvocationIdentity {
  const inputHash = runtimeIdentityHash({ ticket: input.ticket, evidence: input.evidence,
    sourceRepository: input.sourceRepository, history: input.history?.map(({ actor, note }) => ({ actor, note })) ?? [],
    applicationSkillTaskCapabilities: input.applicationSkillTaskCapabilities,
    approvedReadTools: input.approvedReadTools, workflowGatewayTaskCapabilities: input.workflowGatewayTaskCapabilities,
    workflowGatewayApprovedGates: input.workflowGatewayApprovedGates });
  const binding = { version: 1 as const, taskId: input.taskId, executionId: input.runtimeExecutionId ?? "",
    agentId: agent.id, agentVersion: agent.version, definitionHash: runtimeIdentityHash(agent), providerId,
    profileHash: runtimeIdentityHash(input.providerProfileSnapshot ?? null), inputHash };
  return { ...binding, callId: runtimeIdentityHash(binding) };
}

export function checkpointMatches(checkpoint: RuntimeCheckpoint, identity: RuntimeInvocationIdentity): boolean {
  return !!identity.executionId && !!checkpoint.invocation && checkpoint.taskId === identity.taskId &&
    typeof checkpoint.runId === "string" && !!checkpoint.runId &&
    ["running", "failed", "cancelled"].includes(checkpoint.status) &&
    typeof checkpoint.threadId === "string" && !!checkpoint.threadId &&
    runtimeIdentityHash(checkpoint.invocation) === runtimeIdentityHash(identity);
}

/** Only merge events for the exact same run and host invocation. */
export function mergeRuntimeCheckpoint(previous: RuntimeCheckpoint | undefined, event: BoundAgentRuntimeEvent): RuntimeCheckpoint {
  const same = previous?.taskId === event.taskId && previous.runId === event.runId &&
    runtimeIdentityHash(previous.invocation ?? null) === runtimeIdentityHash(event.invocation ?? null);
  const terminal = event.type === "completed" || event.type === "failed" || event.type === "cancelled";
  // A resumed run keeps its own thread while resetting its former failed/cancelled status.
  const prior = same ? previous : undefined;
  return { ...prior, ...event, status: terminal ? event.type :
    event.type === "started" || event.type === "egress.requested" ? "running" : prior?.status ?? "running" };
}
