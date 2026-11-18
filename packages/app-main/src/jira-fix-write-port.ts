// Business-owner-only boundary. None of the following types are accepted from IPC or model output.
import type { FixSnapshot, FixWriteStage, FixWritePlan } from "@jira/shared-ipc";

export type FixWriteEffect = "repair" | "commit" | "record" | "comment" | "transition";
export interface FixStepProof {
  operationId: string;
  effect: FixWriteEffect;
  digest: string;
  /** Host-private bounded JSON; immutable identities and verification/read-back evidence only. Never secrets or raw logs. */
  proof: Record<string, unknown>;
}
export interface FixWriteContext {
  snapshot: FixSnapshot;
  stage: FixWriteStage;
  /** Positive receipts for this task only; never borrow another task's gate or success. */
  previous: FixStepProof[];
}
export interface FixStepIntent {
  effect: FixWriteEffect;
  /** SHA-256 of ALL write-affecting arguments, credentials excluded. */
  digest: string;
  /** Exact user-facing, secret-free action description; revalidated before dispatch. */
  display: string;
}
export interface FixWritePrepared {
  /** Stable canonical resource identities; repository shared across worktrees, Jira site across credentials. */
  repoKey: string;
  siteKey: string;
  steps: FixStepIntent[];
  /** Mandatory for G4; exact server transition id, never inferred from a status label. */
  transitionId?: string;
  blockers?: string[];
  patch?: FixWritePlan["patch"];
  scope?: string[];
  /** Fresh, private port material; never persisted/returned to clients. Do not grant authority from this field. */
  material?: unknown;
}
export interface FixWriteSend extends FixWriteContext {
  operationId: string;
  step: FixStepIntent;
  prepared: FixWritePrepared;
  /** Required before publishing the immutable record/comment bytes, once the local commit and operation ID exist. */
  bindPayload(sha256: string): void;
}
export type FixWriteOutcome =
  | { status: "completed"; proof: Record<string, unknown> }
  | { status: "failed"; reason?: string } // positively known terminal failure; no successful effect may be hidden
  | { status: "outcome_unknown" };
export interface FixWriteProbe extends FixWriteContext {
  operationId: string;
  step: FixWriteEffect;
  digest: string;
  repoKey: string;
  siteKey: string;
  boundPayloadSha256?: string;
}
export interface JiraFixWritePort {
  /** Read-only. No Git/worktree edits, Jira mutations, test commands or implicit configuration changes. */
  prepare(context: FixWriteContext): Promise<FixWritePrepared>;
  /** Sender must recheck exact target and digest at its write boundary. Never retry an unknown send. */
  send(request: FixWriteSend): Promise<FixWriteOutcome>;
  /** Read-only exact operation proof, undefined if absent/ambiguous. Never treat mere target state as proof. */
  probe?(request: FixWriteProbe): Promise<{ proof: Record<string, unknown> } | undefined>;
}
