import { createHash } from "node:crypto";
import type { TaskEffectRow } from "@jira/core-storage";
import type { ExecutionReceipt } from "@jira/shared-ipc";

const capabilities: Readonly<Record<string, string>> = {
  "repair-patch": "repair-patch", commit: "git.commit", push: "git.push", "jira-transition": "jira.transition",
};
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const MAX_JSON_BYTES = 256 * 1024;
function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
}
function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function parse(value: string | null): { valid: boolean; value?: unknown } {
  if (typeof value !== "string" || Buffer.byteLength(value) > MAX_JSON_BYTES) return { valid: false };
  try {
    const parsed: unknown = JSON.parse(value);
    const pending = [{ value: parsed, depth: 0 }];
    let nodes = 0;
    while (pending.length) {
      const current = pending.pop()!;
      if (++nodes > 10_000 || current.depth > 32 || typeof current.value === "number" && !Number.isFinite(current.value)) return { valid: false };
      if (current.value !== null && typeof current.value === "object")
        for (const child of Object.values(current.value)) pending.push({ value: child, depth: current.depth + 1 });
    }
    return { valid: true, value: parsed };
  } catch { return { valid: false }; }
}
const gitObjectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
function safeStatus(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && /^[\p{L}\p{N} _-]{1,100}$/u.test(value);
}
/** The production push ledger stores UTC ISO timestamps; reject Date.parse's rollover/legacy forms. */
function pushTime(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return undefined;
  const time = new Date(value);
  if (!Number.isFinite(time.getTime())) return undefined;
  const normalized = time.toISOString();
  return normalized === (value.length === 20 ? `${value.slice(0, -1)}.000Z` : value) ? normalized : undefined;
}
/** Only kind-specific completion evidence from the authoritative ledger; never stdout, patch text or paths. */
function resultSummary(kind: string, value: unknown): Record<string, unknown> | undefined {
  if (!record(value)) return undefined;
  if (kind === "repair-patch") {
    return record(value.diff) && typeof value.diff.sha256 === "string" && /^[a-f0-9]{64}$/i.test(value.diff.sha256)
      ? { patchSha256: value.diff.sha256 } : undefined;
  }
  if (kind === "commit") {
    if (typeof value.hash !== "string" || !gitObjectId.test(value.hash)) return undefined;
    const summary: Record<string, unknown> = { hash: value.hash };
    if (typeof value.shortHash === "string" && /^[a-f0-9]{8,64}$/i.test(value.shortHash) &&
        value.hash.toLowerCase().startsWith(value.shortHash.toLowerCase())) summary.shortHash = value.shortHash;
    return summary;
  }
  if (kind === "push") {
    const pushedAt = pushTime(value.pushedAt);
    return typeof value.commitHash === "string" && gitObjectId.test(value.commitHash) && pushedAt
      ? { commitHash: value.commitHash, pushedAt } : undefined;
  }
  if (kind === "jira-transition" && safeStatus(value.status) &&
      (value.previousStatus === null || safeStatus(value.previousStatus)) && typeof value.applied === "boolean") {
    // A definite call result is not proof of business success: preserve applied:false explicitly.
    return { status: value.status, previousStatus: value.previousStatus, applied: value.applied };
  }
  return undefined;
}

/**
 * Read-only bridge: TaskEffects/Gate retain sole send and approval authority.
 * TaskEffectRow has no execution timestamps. Public dates are explicitly projection dates,
 * not fabricated send/completion times, and approvalRef is absent without a real proof.
 */
export function projectTaskEffectReceipts(input: {
  agentRunId: string;
  businessTaskId: string;
  effects: readonly TaskEffectRow[];
  now?: string | number | Date;
}): ExecutionReceipt[] {
  if (!identifier.test(input.agentRunId) || !identifier.test(input.businessTaskId)) return [];
  const projectedAt = new Date(input.now ?? 0);
  const time = Number.isFinite(projectedAt.getTime()) ? projectedAt.toISOString() : new Date(0).toISOString();
  const receipts: ExecutionReceipt[] = [];
  for (const effect of input.effects) {
    if (effect.task_id !== input.businessTaskId || !Object.hasOwn(capabilities, effect.kind) ||
        !Number.isSafeInteger(effect.attempt) || effect.attempt < 0 ||
        typeof effect.operation_key !== "string" || !effect.operation_key || effect.operation_key.length > 2048) continue;
    const capability = capabilities[effect.kind]!;
    const operationKeyHash = hash(effect.operation_key);
    const scope = { businessTaskId: input.businessTaskId, effectAttempt: effect.attempt, operationKeyHash };
    const request = parse(effect.request_json);
    const result = parse(effect.result_json);
    const summary = result.valid ? resultSummary(effect.kind, result.value) : undefined;
    const validCompletion = effect.status === "completed" && request.valid && summary !== undefined;
    const id = hash(canonical({ businessTaskId: input.businessTaskId, attempt: effect.attempt, kind: effect.kind, operationKeyHash }));
    receipts.push({ schemaVersion: 1, id: `workflow-effect-${id}`, owner: "workflow", businessRunId: input.businessTaskId,
      provenance: { source: "workflow-task-effects", operationKeyHash, attempt: effect.attempt, kind: effect.kind,
        approvalAuthority: "workflow-gate", timestamps: "projection" },
      intent: { schemaVersion: 1, agentRunId: input.agentRunId, commandId: `workflow-command-${id}`,
        toolInvocationId: `workflow-effect-${id}`, capability, effect: "write", scope, scopeHash: hash(canonical(scope)),
        requestHash: hash(canonical({ capability, scope, input: request.valid ? request.value : {
          invalidRequestDigest: hash(typeof effect.request_json === "string" ? effect.request_json : ""),
        } })),
      },
      status: validCompletion ? "completed" : "outcome_unknown", revision: validCompletion ? 2 : 1, createdAt: time, updatedAt: time,
      ...(validCompletion ? { result: summary } : { error: {
        code: effect.status === "pending" ? "E_WORKFLOW_EFFECT_OUTCOME_UNKNOWN" : "E_WORKFLOW_EFFECT_RECEIPT_INVALID",
        message: effect.status === "pending"
          ? "Durable send permit exists; the outcome is unconfirmed. TaskEffects owns reconciliation; projection never authorizes a resend."
          : "Authoritative completion evidence is unavailable or invalid; inspect the workflow ledger without replaying the effect.",
      } }),
    });
    if (receipts.length === 100) break;
  }
  return receipts;
}
