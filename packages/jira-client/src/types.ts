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
  environment?: string;
}
