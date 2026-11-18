// M4: local presentation of an existing Jira analysis; no writes, tools, bearer approvals or native threads.
import type { FixWriteStage } from "./jira-fix-write";
export type ConversationMode = "evidence" | "local-model";
export interface ConversationCreate {
  taskId: string;
  commandId: string;
  mode?: ConversationMode;
}
export interface ConversationList {
  taskId: string;
  before?: number;
  limit?: number;
}
export interface ConversationGet {
  conversationId: string;
  before?: number;
  limit?: number;
}
export interface ConversationChange {
  conversationId: string;
  expectedRevision: number;
  commandId: string;
}
export interface ConversationSend extends ConversationChange {
  question: string;
  useHistory?: boolean;
}
export interface ConversationReceipt {
  schemaVersion: 1;
  conversationId: string;
  commandId: string;
  acceptedRevision: number;
  turnId?: string;
}
export interface ConversationSummary {
  schemaVersion: 1;
  conversationId: string;
  taskId: string;
  ticketKey: string;
  agentRunId: string;
  revision: number;
  mode: ConversationMode;
  archived: boolean;
  /** Nonempty history needs explicit opt-in to start a new context, never a native resume. */
  requiresHistory: boolean;
  activeTurnId?: string;
  updatedAt: string;
}
export interface ConversationCitation {
  kind: "report" | "evidence";
  id: string;
  sha256: string;
  /** If present, verbatim from the public report, never raw attachment contents. */
  quote?: string;
}
export interface ConversationAnswer {
  text: string;
  citations: ConversationCitation[];
  /** Data-only handoff hint: never a runnable payload, approval, or proof. */
  suggestedStage?: FixWriteStage;
}
export interface ConversationTurn {
  /** Exact public task snapshot used by this turn. Historical rows without a binding omit it. */
  taskRevision?: number;
  turnId: string;
  seq: number;
  question: string;
  useHistory: boolean;
  status: "running" | "completed" | "failed" | "interrupted";
  answer?: ConversationAnswer;
  error?: string;
  createdAt: string;
}
export interface ConversationListPage {
  sessions: ConversationSummary[];
  nextBefore?: number;
}
export interface ConversationView {
  session: ConversationSummary;
  turns: ConversationTurn[];
  nextBefore?: number;
}
