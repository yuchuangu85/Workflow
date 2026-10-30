/** Versioned, transport-neutral Agent collaboration. No Jira or Electron DTOs. */
export interface AgentProfileBinding { id: string; revision: number; configHash: string }
export interface AgentBudget { maxCalls: number; maxDepth: number; maxParallel: number; timeoutMs: number }
export interface AgentRequest {
  schemaVersion: 1;
  commandId: string;
  goal: string;
  definition: { id: string; version: string };
  profile: AgentProfileBinding;
  inputSchemaVersion: number;
  outputSchemaVersion: number;
  input: unknown;
  budget: AgentBudget;
  correlation?: { businessRunId: string; stepId: string };
  authorizationRef?: string;
}
export type AgentRunStatus = "queued" | "running" | "needs_input" | "needs_permission" | "cancelling" |
  "completed" | "failed" | "cancelled" | "interrupted";
export interface AgentArtifactRef {
  id: string;
  schemaVersion: 1;
  type: string;
  digest: string;
  size: number;
  producerRunId: string;
  classification: "internal";
  expiresAt: string;
}
export interface AgentRun {
  schemaVersion: 1;
  agentRunId: string;
  commandId: string;
  definition: AgentRequest["definition"];
  profile: AgentProfileBinding;
  status: AgentRunStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
  parentRunId?: string;
  correlation?: AgentRequest["correlation"];
  capabilities: string[];
  budget: AgentBudget;
  result?: unknown;
  error?: { code: string; message: string };
  artifacts: AgentArtifactRef[];
  limitations: string[];
  /** Public effect diagnostics; replaying a projection never repeats the effect. */
  receipts?: ExecutionReceipt<CapabilityIntent | BusinessCapabilityIntent>[];
}
export interface AgentRunEvent {
  agentRunId: string;
  sequence: number;
  revision: number;
  type: string;
  at: string;
  status: AgentRunStatus;
}
export interface AgentInteraction {
  id: string;
  agentRunId: string;
  revision: number;
  kind: "input" | "permission";
  prompt: string;
  schema: Record<string, unknown>;
  intentHash: string;
  humanOnly: boolean;
  expiresAt: string;
  state: "pending" | "resolved" | "invalidated" | "expired";
}
export interface AgentInputReply {
  commandId: string;
  agentRunId: string;
  requestId: string;
  revision: number;
  value: unknown;
}
export interface AgentPort {
  start(request: AgentRequest): Promise<AgentRun>;
  get(agentRunId: string): Promise<AgentRun>;
  events(agentRunId: string, cursor?: number): Promise<{ events: AgentRunEvent[]; nextCursor: number }>;
  provideInput(reply: AgentInputReply): Promise<AgentInteraction>;
  cancel(agentRunId: string): Promise<AgentRun>;
}

/** Requested capability data carries no executable code, grant or approval authority. */
export interface AgentCapabilityCommand {
  schemaVersion: 1;
  commandId: string;
  toolInvocationId: string;
  capability: string;
  scope: Record<string, unknown>;
  input: unknown;
  retryOfReceiptId?: string;
}
export interface CapabilityIntent {
  schemaVersion: 1;
  agentRunId: string;
  commandId: string;
  toolInvocationId: string;
  capability: string;
  effect: "read" | "write";
  requestHash: string;
  scopeHash: string;
  scope: Record<string, unknown>;
  approvalRef?: string;
  retryOfReceiptId?: string;
}
/** Business-owned effects can exist without any Agent invocation. Never invent an AgentRun ID. */
export type BusinessCapabilityIntent = Omit<CapabilityIntent, "agentRunId"> & { businessRunId: string; agentRunId?: string };
/** Diagnostic evidence, not a bearer grant. Only the original Gate can authorize execution. */
export interface WorkflowEffectApproval {
  schemaVersion: 1;
  approvalRef: string;
  businessRunId: string;
  attempt: number;
  gate: "G1" | "G2" | "G3" | "G4";
  payloadHash: string;
  effectRequestHash: string;
  consumedAt: string;
  authorizationId?: string;
  proposalRef?: string;
}
export interface WorkflowReceiptPage { receipts: ExecutionReceipt<CapabilityIntent | BusinessCapabilityIntent>[]; nextCursor: number; hasMore: boolean }
export type ExecutionReceiptStatus = "accepted" | "needs_permission" | "executing" |
  "completed" | "rejected" | "cancelled" | "failed" | "outcome_unknown";
export interface ExecutionReceipt<TIntent extends CapabilityIntent | BusinessCapabilityIntent = CapabilityIntent> {
  schemaVersion: 1;
  id: string;
  intent: TIntent;
  status: ExecutionReceiptStatus;
  revision: number;
  createdAt: string;
  updatedAt: string;
  result?: unknown;
  error?: { code: string; message: string };
  /** A projection never transfers execution ownership from its source ledger. */
  owner?: "agent" | "workflow";
  businessRunId?: string;
  approval?: WorkflowEffectApproval;
  provenance?: {
    source: "workflow-task-effects" | "jira-mutation-journal";
    operationKeyHash: string;
    attempt: number;
    kind: string;
    approvalAuthority: "workflow-gate" | "host-operation";
    timestamps: "projection" | "recorded";
    approvalStatus?: "verified" | "legacy_unavailable" | "invalid";
  };
}
