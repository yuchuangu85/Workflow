export interface JiraTicket {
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
}

export interface JiraComment {
  id: string;
  author: string;
  created: string;
  body: string;
}

export interface JiraAttachment {
  id: string;
  filename: string;
  size: number;
  mimeType: string;
  created: string;
}

export interface JiraTransition {
  id: string;
  name: string;
  requiredFields: string[];
}

export interface CreateIssueInput {
  projectKey: string;
  issueType: string;
  summary: string;
  description?: string;
  priority?: string;
  components?: string[];
  fixVersions?: string[];
  labels?: string[];
  environment?: string;
}
// —— S14 业务闭环类型 ——

export interface SearchPage {
  issues: JiraTicket[];
  /** 服务端总数（用于进度展示与 isLast 判定）。 */
  total: number;
  /** 本页起始游标。 */
  startAt: number;
  /** 已到最后一页。 */
  isLast: boolean;
}

export interface TransitionOutcome {
  /** 回查后的当前状态。 */
  status: string;
  /** 走单前状态。 */
  previousStatus: string | null;
}

export interface CloneIssueOverrides {
  summary?: string;
  description?: string;
  priority?: string;
  components?: string[];
  fixVersions?: string[];
  labels?: string[];
  environment?: string;
}

export interface CreateMetaField {
  id: string;
  name: string;
  required: boolean;
  allowedValues: string[];
}

export interface CreateMeta {
  projectKey: string;
  issueType: string;
  fields: CreateMetaField[];
}
