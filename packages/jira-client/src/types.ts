import type { AdfDocument, JiraRichText } from "./adf";

export interface JiraTicket {
  key: string;
  title: string;
  type: string | null;
  status: string | null;
  statusId?: string | null;
  priority: string | null;
  assignee: string | null;
  reporter: string | null;
  project: string | null;
  components: string[];
  labels: string[];
  fixVersions: string[];
  affectsVersions: string[];
  descriptionMd: string;
  descriptionAdf?: AdfDocument;
  environmentAdf?: AdfDocument;
  textareaFields?: Record<string, AdfDocument | null>;
  environment: string | null;
  url: string;
  createdAt: string | null;
  updatedAt: string;
}

/** Exact Cloud issue fields needed to authorize and verify a managed release. */
export interface ManagedReleaseIssue {
  key: string;
  issueId: string;
  issueTypeId: string;
  issueType: string;
  statusId: string;
  statusName: string;
  labels: string[];
  syncOptionId: string | null;
  assigneeAccountId: string | null;
}

export interface JiraComment {
  id: string;
  author: string;
  created: string;
  body: string;
  bodyAdf?: AdfDocument;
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
  to?: { id: string; name: string };
}

export interface CreateIssueInput {
  projectKey: string;
  textareaFields?: Record<string, JiraRichText>;
  issueType: string;
  summary: string;
  description?: JiraRichText;
  priority?: string;
  components?: string[];
  fixVersions?: string[];
  labels?: string[];
  environment?: JiraRichText;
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
  nextPageToken?: string;
  /** Enhanced search has no exact total: total is then a progress lower bound. */
  totalExact?: boolean;
}

export interface TransitionOutcome {
  confirmed?: true;
  statusId?: string;
  previousStatusId?: string | null;
  /** 回查后的当前状态。 */
  status: string;
  /** 走单前状态。 */
  previousStatus: string | null;
}

export interface CloneIssueOverrides {
  summary?: string;
  description?: JiraRichText;
  priority?: string;
  components?: string[];
  fixVersions?: string[];
  labels?: string[];
  environment?: JiraRichText;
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

export interface JiraProject { id: string; key: string; name: string }
export interface JiraStatus { id: string; name: string; description: string }
export interface JiraUser { accountId: string; displayName: string; active: boolean; emailAddress?: string }
export interface JiraProjectPage { values: JiraProject[]; startAt: number; maxResults: number; total: number; isLast: boolean }
