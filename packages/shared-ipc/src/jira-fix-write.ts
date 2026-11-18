// M3 plans are read projections, not bearer approvals. Only the owner may issue an effect receipt.
export const FIX_WRITE_STAGES = ["repair", "deliver", "transition"] as const;
export type FixWriteStage = (typeof FIX_WRITE_STAGES)[number];
export interface FixWritePlanRequest {
  taskId: string;
  stage: FixWriteStage;
}
export interface FixWriteExecuteRequest extends FixWritePlanRequest {
  commandId: string;
  expectedRevision: number;
  intentHash: string;
}
export interface FixWriteStatusRequest {
  taskId: string;
}
export interface FixWritePlan extends FixWritePlanRequest {
  schemaVersion: 1;
  ticketKey: string;
  revision: number;
  canExecute: boolean;
  blockers: string[];
  /** Ordered, concrete actions, including every externally visible effect in a combined stage. */
  actions: string[];
  /** Repo identifiers and relative targets; never a client-supplied path. */
  scope?: string[];
  patch?: { sha256: string; files: string[]; diff: string };
  intentHash?: string;
  expiresAt?: string;
}
export interface FixWriteReceipt {
  id: string;
  stage: FixWriteStage;
  effect: string;
  status: "planned" | "executing" | "completed" | "failed" | "outcome_unknown";
  summary: string;
  at: string;
}
export interface FixWriteStatus extends FixWriteStatusRequest {
  schemaVersion: 1;
  revision: number;
  phase: string;
  receipts: FixWriteReceipt[];
  blockers: string[];
}
