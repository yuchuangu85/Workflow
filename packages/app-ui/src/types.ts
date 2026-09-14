// UI 视图模型（S15/S16）：IPC 响应的渲染层类型 + 详情/拉取结果。
import type { FilterCondition, FilterLogic } from "@jira/shared-ipc";

export type { FilterCondition, FilterLogic };

export interface SearchResult {
  key: string;
  title: string;
  status: string | null;
  source: "local" | "jira";
  type?: string | null;
  priority?: string | null;
  assignee?: string | null;
  /** 供列表筛选的规范任务分组。 */
  localStatus?: "active" | "human" | "done" | "failed" | null;
  /** 供第二枚状态徽标展示的精确任务状态。 */
  localPhase?: string;
  localTaskStatus?: string;
  localQueueState?: string;
  updatedAt?: string;
}

export interface TicketAttachment {
  id: string;
  filename: string;
  size: number;
  mimeType: string;
  created: string;
}

export interface TicketComment {
  id: string;
  author: string;
  created: string;
  body: string;
}

export interface TicketDetail {
  key: string;
  title: string;
  type: string | null;
  status: string | null;
  priority: string | null;
  assignee: string | null;
  reporter: string | null;
  project: string | null;
  components: string[];
  labels: string[];
  fixVersions: string[];
  affectsVersions: string[];
  descriptionMd: string;
  environment: string | null;
  url: string;
  createdAt: string | null;
  updatedAt: string;
  attachments: TicketAttachment[];
  comments: TicketComment[];
}

export interface PullStats {
  fingerprint: string;
  totalFetched: number;
  finished: boolean;
}

export interface PullResult {
  issues: TicketDetail[];
  nextCursor: number | null;
  total: number;
  stats: PullStats;
}

export interface FilterPresetView {
  id: string;
  name: string;
  logic: FilterLogic;
  conditions: FilterCondition[];
  updated_at: string;
}

export interface FilterQuery {
  conditions: FilterCondition[];
  logic: FilterLogic;
}
