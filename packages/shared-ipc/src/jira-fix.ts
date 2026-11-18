// Public, read-only projections. taskId is the business identity; agentRunId is one execution.
export type FixPhase =
  "queued" | "analyzing" | "analyzed" | "blocked" | "failed" | "cancelled" | "interrupted";
export interface FixTaskSummary {
  schemaVersion: 1;
  taskId: string;
  agentRunId: string;
  ticketKey: string;
  phase: FixPhase;
  revision: number;
  updatedAt: string;
}
export interface FixSnapshot extends FixTaskSummary {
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
