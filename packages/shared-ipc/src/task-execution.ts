/** Per-task delegation. No permission is inherited by another task or retry. */
export interface AutomaticTaskExecution {
  mode: "automatic";
  repositoryId: string;
  /** A new isolated repair branch, never the source checkout's current branch. */
  branch: string;
  /** Exact repository-relative files, or directories ending in '/'. No globs. */
  allowedPaths: string[];
  logMode: "download" | "skip";
  minConfidence: number;
  maxDurationMinutes: number;
  allowCommit: boolean;
  allowPush: boolean;
  /** Exact origin URL required when push is delegated. */
  remoteUrl?: string;
  /** Omit to keep Jira transitions under human approval. */
  jira?: {
    transitionId: string;
    resolution?: string;
    comment?: string;
    fixVersions?: string[];
  };
}

export type TaskExecutionOptions = { mode: "manual" } | AutomaticTaskExecution;

export interface TaskAutomationView {
  mode: "manual" | "automatic";
  state: "running" | "waiting-human" | "taken-over" | "expired" | "completed" | "failed";
  reason?: string;
  expiresAt?: string;
  policy?: AutomaticTaskExecution;
}
