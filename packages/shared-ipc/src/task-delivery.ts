export type TaskDeliveryEffect = "commit" | "record" | "comment" | "transition";

export interface TaskDeliveryReceipt {
  commitSha: string;
  parent?: string;
  tree?: string;
  recordId?: string;
  recordSha256?: string;
  commentId?: string;
  bodySha256?: string;
  releaseId?: string;
  issueId?: string;
  previousStatusId?: string;
  statusId?: string;
  statusName?: string;
  testIssue?: string;
}

export interface TaskReleaseObservation {
  statusId: string;
  statusName: string;
  targetReached: boolean;
  jiraAcknowledged: boolean;
  launcherLabel: boolean;
  labelsPreserved: boolean;
  syncToMain: boolean;
  assigneePreserved: boolean;
  commentVerified: boolean;
  testIssueVerified: boolean;
}

export interface TaskDeliveryView {
  planId: string;
  repositoryId?: string; // Host fingerprint for the trusted release signer, never a filesystem path.
  steps: Partial<
    Record<
      TaskDeliveryEffect,
      {
        status: "unknown" | "partial" | "completed";
        operationId: string;
        receipt?: TaskDeliveryReceipt;
        observation?: TaskReleaseObservation;
      }
    >
  >;
}

export interface TaskDeliveryPreview {
  taskId: string;
  planId: string;
  effect: TaskDeliveryEffect;
  intentHash: string;
  reviewText: string;
  expiresAt: number;
}
