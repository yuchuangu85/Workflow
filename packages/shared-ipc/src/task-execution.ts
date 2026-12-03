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

export type TaskExecutionOptions = { mode: "manual" } | { mode: "analysis-only"; commandId?: string } | AutomaticTaskExecution;

export interface JiraTaskAnalysisResult {
  summary: string;
  report: string;
  categories: string[];
  evidence: Array<{ id: string; fileName: string; sha256?: string; lineCount?: number; line?: number }>;
  mode: "offline" | "model";
}

export interface JiraTaskAnalysisView {
  version: 1;
  status: "pending" | "running" | "completed" | "blocked" | "interrupted";
  stage?: string;
  reason?: string;
  result?: JiraTaskAnalysisResult;
}

/** Task-owned activity labels, without model transcripts or tool input/output. */
export interface TaskAiProgress {
  stage: string;
  previousStage?: string;
}

export function advanceTaskAiProgress(current: TaskAiProgress | undefined, stage: string): TaskAiProgress {
  if (current?.stage === stage) return current;
  return { stage, ...(current ? { previousStage: current.stage } : {}) };
}

export interface TaskAutomationView {
  mode: "manual" | "automatic";
  state: "running" | "waiting-human" | "taken-over" | "expired" | "completed" | "failed";
  reason?: string;
  expiresAt?: string;
  policy?: AutomaticTaskExecution;
}
