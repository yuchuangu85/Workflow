// 行类型与 JSON 编解码（主设计 §5 数据模型）。
export interface TicketRow {
  key: string;
  title: string;
  type: string | null;
  status: string | null;
  priority: string | null;
  assignee: string | null;
  reporter: string | null;
  project: string | null;
  components: string;
  labels: string;
  fix_versions: string;
  affects_versions: string;
  description_md: string | null;
  environment: string | null;
  url: string | null;
  created_at: string | null;
  updated_at: string;
}

export interface TaskSessionRow {
  id: string;
  ticket_key: string;
  phase: string;
  queue_state: string;
  workspace: string | null;
  source_repos: string;
  branch: string | null;
  /** 精确流程检查点；旧行由 DAO 默认值兼容。 */
  node_index?: number;
  output_json?: string;
  pending_json?: string | null;
  last_error?: string | null;
  /** Durable scheduler metadata; absent on callers that only persist task checkpoints. */
  queue_order?: number | null;
  queued_at?: string | null;
  waiting_resource?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApprovalRow {
  id: string;
  task_id: string;
  kind: string;
  status: string;
  approver_note: string | null;
  created_at: string;
  decided_at: string | null;
  payload_json?: string | null;
  payload_hash?: string | null;
  ticket_key?: string | null;
  transition_id?: string | null;
  expires_at?: string | null;
  consumed_at?: string | null;
}

export interface AuditRow {
  id: number;
  ts: string;
  actor: string;
  action: string;
  task_id: string | null;
  trace_id: string | null;
  payload: string;
  result: string;
}

export function encodeJson(v: unknown): string {
  return JSON.stringify(v);
}

export function decodeJson<T>(s: string): T {
  return JSON.parse(s) as T;
}
// —— S16 筛选/拉取状态 ——
export interface FilterPresetRow {
  id: string;
  name: string;
  logic: string;
  conditions: string;
  updated_at: string;
}

export interface PullStateRow {
  fingerprint: string;
  cursor: number;
  last_updated_at: string | null;
  total_fetched: number;
  finished: number;
}

export interface TaskLogFileInput {
  sourceFile: string;
  content: string;
  updatedAt: string;
}

export interface TaskLogFileMetadata {
  sourceFile: string;
  lineCount: number;
  updatedAt: string;
}

export interface TaskLogEvidenceInput {
  type: string;
  ref: string;
  line: number;
  sourceFile: string;
  ts: string;
  excerpt: string;
  errorCode?: string | null;
  exceptionType?: string | null;
}

export interface TaskLogEvidence extends TaskLogEvidenceInput {
  id: number;
  taskId: string;
  errorCode: string | null;
  exceptionType: string | null;
}

export interface TaskLogEvidenceQuery {
  /** Multiple values within one field are ORed; fields are combined with AND. */
  keyword?: string | string[];
  errorCode?: string | string[];
  exceptionType?: string | string[];
  timeRange?: { from?: string; to?: string };
  limit?: number;
  offset?: number;
}

export interface TaskLogEvidencePage {
  rows: TaskLogEvidence[];
  total: number;
  limit: number;
  offset: number;
}

export interface TaskLogRawLine {
  line: number;
  text: string;
}

export interface TaskLogRawWindow {
  sourceFile: string;
  offset: number;
  limit: number;
  totalLines: number;
  lines: TaskLogRawLine[];
}

export type CaseSource = "builtin" | "auto" | "manual";
export type CaseStatus = "active" | "excluded" | "needs_review";

export interface CaseSummaryInput {
  id: string;
  summary: string;
  rootCause: string;
  solution: string;
  outcome: string;
  tags: string[];
  createdAt: string;
  updatedAt?: string;
  evidenceSignature?: string;
  category?: string;
  routeDecision?: Record<string, unknown>;
  quality?: number;
  source?: CaseSource;
  status?: CaseStatus;
  hitCount?: number;
  lastHitAt?: string | null;
  weight?: number;
  reviewRequired?: boolean;
  embedding?: number[] | null;
}

/** Redacted, read-only projection; no raw logs, user identity, or host paths are persisted. */
export interface CaseSummary extends CaseSummaryInput {
  updatedAt: string;
  evidenceSignature: string;
  category: string;
  routeDecision: Record<string, unknown>;
  quality: number;
  source: CaseSource;
  status: CaseStatus;
  hitCount: number;
  lastHitAt: string | null;
  weight: number;
  reviewRequired: boolean;
  embedding: number[] | null;
}
