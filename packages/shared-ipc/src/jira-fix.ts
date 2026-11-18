// Public, read-only projections. taskId is the business identity; agentRunId is one execution.
export type FixPhase =
  | "queued"
  | "analyzing"
  | "needs_input"
  | "needs_permission"
  | "cancelling"
  | "analyzed"
  | "blocked"
  | "failed"
  | "cancelled"
  | "interrupted";
export interface FixTaskSummary {
  schemaVersion: 1;
  taskId: string;
  agentRunId: string;
  ticketKey: string;
  phase: FixPhase;
  revision: number;
  updatedAt: string;
}
// Public host-generated interaction projection. A displayed prompt is not an authorization.
export interface FixPending {
  requestId: string;
  revision: number;
  kind: "input" | "permission";
  prompt: string;
  intentHash: string;
  expiresAt: string;
  humanOnly: boolean;
  canRespond: boolean;
  confirmation: "owner-native" | "unavailable" | "not-required";
}
export interface FixCancelRequest {
  taskId: string;
  commandId: string;
  expectedRevision: number;
}
export interface FixDecisionRequest extends FixCancelRequest {
  requestId: string;
  requestRevision: number;
  intentHash: string;
  decision: boolean;
}
/** Acceptance of one exact command, not proof of completion or rollback. */
export interface FixControlReceipt {
  schemaVersion: 1;
  taskId: string;
  commandId: string;
  operation: "answer" | "permit" | "cancel";
  acceptedRevision: number;
}
export interface FixSnapshot extends FixTaskSummary {
  /** Owner policy pinned on new admission only. A fingerprint is not authority. */
  writePolicyHash?: string;
  pending?: FixPending;
  canCancel?: boolean;
  highWatermark: number;
  summary?: string;
  report?: string;
  evidence: Array<{ id: string; sha256: string }>;
  error?: { code: string; message: string };
}
export interface FixEvent {
  schemaVersion: 1;
  taskId: string;
  seq: number;
  type: string;
  at: string;
}
export interface FixEventPage {
  events: FixEvent[];
  nextCursor: number;
  highWatermark: number;
}
