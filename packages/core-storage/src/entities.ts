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
