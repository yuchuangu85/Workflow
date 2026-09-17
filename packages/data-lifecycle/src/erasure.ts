import type { ErasureExecutionPorts, LifecycleAuditEvent } from "./ports";
import type {
  DataLifecyclePolicy,
  ErasureJournal,
  ErasureJournalStep,
  ErasurePlan,
  ErasurePlanStep,
  ErasurePreview,
  ErasureRequest,
  ErasureSelection,
  ErasureTarget,
  LifecycleResource,
} from "./types";

export class ErasureExecutionError extends Error {
  constructor(
    message: string,
    readonly journal: ErasureJournal,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "ErasureExecutionError";
  }
}

export function createErasurePlan(
  request: ErasureRequest,
  policy: DataLifecyclePolicy,
): ErasurePlan {
  if (!request.confirmed) throw new Error("erasure requires explicit confirmation");
  if (request.mode === "all" && request.confirmationPhrase !== policy.eraseAllConfirmationPhrase) {
    throw new Error("erase-all confirmation phrase does not match");
  }
  const preview = createErasurePreview(request);
  const targets = preview.targets.map((target) => {
    const policyRecovery = policy.rules[target.kind].recovery ?? "backup";
    if (target.recovery !== undefined && target.recovery !== policyRecovery) {
      throw new Error(
        `${target.kind} recovery declaration conflicts with lifecycle policy`,
      );
    }
    return { ...target, recovery: policyRecovery };
  });
  const planSeed = `${request.mode}|${request.requestedAt}|${targets.map((target) => `${target.kind}:${target.id}`).join("|")}`;
  const planId = `erase-${stableHash(planSeed)}`;
  const backupTargets = targets.filter((target) => target.recovery !== "rebuildable");
  const steps: ErasurePlanStep[] = [];
  if (backupTargets.length > 0 && (request.mode === "all" || request.backupBeforeErase === true)) {
    steps.push(step(planId, 0, "backup"));
    steps.push(auditStep(planId, 1, "backup-created"));
  }
  for (const target of targets) {
    steps.push(step(planId, steps.length, "erase", target));
    steps.push(auditStep(planId, steps.length, "resource-erased", target.id));
  }
  steps.push(auditStep(planId, steps.length, "erasure-completed"));
  return {
    id: planId,
    createdAt: normalizeTimestamp(request.requestedAt, "requestedAt"),
    mode: request.mode,
    totalBytes: targets.reduce((total, target) => total + target.bytes, 0),
    targets,
    backupTargets,
    steps,
  };
}

export function createErasurePreview(selection: ErasureSelection): ErasurePreview {
  const selected = selectResources(selection);
  const excluded = selected.filter((resource) => resource.managed === false);
  const targets = selected
    .filter((resource) => resource.managed !== false)
    .map(toTarget)
    .sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
  if (targets.length === 0) throw new Error("erasure preview has no managed targets");
  return {
    mode: selection.mode,
    targets,
    excluded,
    totalBytes: targets.reduce((total, target) => total + target.bytes, 0),
  };
}

export async function executeErasurePlan(
  plan: ErasurePlan,
  ports: ErasureExecutionPorts,
): Promise<ErasureJournal> {
  const fingerprint = planFingerprint(plan);
  const existing = await ports.journal.load(plan.id);
  let journal = existing ?? createJournal(plan, fingerprint);
  if (journal.planFingerprint !== fingerprint) {
    throw new Error(`journal ${plan.id} belongs to a different erasure plan`);
  }
  if (journal.status === "completed") return journal;
  journal = await saveJournal(ports, {
    ...journal,
    status: "running",
    updatedAt: now(ports),
  });
  for (let index = 0; index < journal.steps.length; index += 1) {
    const current = journal.steps[index];
    if (current.status === "succeeded") continue;
    const running = updateStep(journal, index, {
      status: "running",
      attempts: current.attempts + 1,
      updatedAt: now(ports),
      lastError: undefined,
    });
    journal = await saveJournal(ports, running);
    try {
      await executeStep(plan, journal.steps[index], ports);
      journal = await saveJournal(
        ports,
        updateStep(journal, index, {
          status: "succeeded",
          updatedAt: now(ports),
          lastError: undefined,
        }),
      );
    } catch (error) {
      const failed = updateStep(journal, index, {
        status: "failed",
        updatedAt: now(ports),
        lastError: errorMessage(error),
      });
      failed.status = "failed";
      try {
        journal = await saveJournal(ports, failed);
      } catch (journalError) {
        throw new ErasureExecutionError(
          `erasure step failed and journal persistence also failed: ${errorMessage(journalError)}`,
          failed,
          error,
        );
      }
      throw new ErasureExecutionError(`erasure step ${current.id} failed`, journal, error);
    }
  }
  journal = await saveJournal(ports, {
    ...journal,
    status: "completed",
    updatedAt: now(ports),
  });
  return journal;
}

function selectResources(request: ErasureSelection): LifecycleResource[] {
  if (request.mode === "all") return [...request.resources];
  const selectedIds = new Set(request.selectedIds ?? []);
  if (selectedIds.size === 0) throw new Error("selected erasure requires selectedIds");
  const selected = request.resources.filter((resource) => selectedIds.has(resource.id));
  if (selected.length !== selectedIds.size)
    throw new Error("selected erasure contains unknown resource ids");
  return selected;
}

function toTarget(resource: LifecycleResource): ErasureTarget {
  if (!Number.isSafeInteger(resource.bytes) || resource.bytes < 0) {
    throw new Error(`${resource.id}.bytes must be a non-negative safe integer`);
  }
  return {
    id: resource.id,
    kind: resource.kind,
    bytes: resource.bytes,
    ...(resource.recovery === undefined ? {} : { recovery: resource.recovery }),
    ...(resource.metadata === undefined ? {} : { metadata: resource.metadata }),
  };
}

function step(
  planId: string,
  index: number,
  kind: "backup" | "erase",
  target?: ErasureTarget,
): ErasurePlanStep {
  const id = `${String(index).padStart(4, "0")}-${kind}${target ? `-${stableHash(`${target.kind}:${target.id}`)}` : ""}`;
  return {
    id,
    kind,
    idempotencyKey: `${planId}:${id}`,
    ...(target === undefined ? {} : { target }),
  };
}

function auditStep(
  planId: string,
  index: number,
  auditEvent: NonNullable<ErasurePlanStep["auditEvent"]>,
  auditTargetId?: string,
): ErasurePlanStep {
  const id = `${String(index).padStart(4, "0")}-audit-${auditEvent}${auditTargetId ? `-${stableHash(auditTargetId)}` : ""}`;
  return {
    id,
    kind: "audit",
    idempotencyKey: `${planId}:${id}`,
    auditEvent,
    ...(auditTargetId === undefined ? {} : { auditTargetId }),
  };
}

async function executeStep(
  plan: ErasurePlan,
  stepToRun: ErasureJournalStep,
  ports: ErasureExecutionPorts,
): Promise<void> {
  if (stepToRun.kind === "backup") {
    await ports.backup.createBackup(plan, stepToRun.idempotencyKey);
    return;
  }
  if (stepToRun.kind === "erase") {
    if (!stepToRun.target) throw new Error(`erase step ${stepToRun.id} has no target`);
    await ports.erasure.erase(stepToRun.target, stepToRun.idempotencyKey);
    return;
  }
  if (!stepToRun.auditEvent) throw new Error(`audit step ${stepToRun.id} has no event`);
  const auditTarget =
    stepToRun.auditTargetId === undefined
      ? undefined
      : plan.targets.find((target) => target.id === stepToRun.auditTargetId);
  if (stepToRun.auditTargetId !== undefined && auditTarget === undefined) {
    throw new Error(`audit step ${stepToRun.id} refers to an unknown target`);
  }
  const event: LifecycleAuditEvent = {
    type: stepToRun.auditEvent,
    planId: plan.id,
    occurredAt: now(ports),
    ...(stepToRun.auditTargetId === undefined ? {} : { targetId: stepToRun.auditTargetId }),
    ...(auditTarget === undefined ? {} : { target: auditTarget }),
  };
  await ports.audit.record(event, stepToRun.idempotencyKey);
}

function createJournal(plan: ErasurePlan, fingerprint: string): ErasureJournal {
  return {
    planId: plan.id,
    planFingerprint: fingerprint,
    status: "pending",
    createdAt: plan.createdAt,
    updatedAt: plan.createdAt,
    steps: plan.steps.map((planStep) => ({
      ...planStep,
      status: "pending",
      attempts: 0,
      updatedAt: plan.createdAt,
    })),
  };
}

function updateStep(
  journal: ErasureJournal,
  index: number,
  update: Partial<ErasureJournalStep>,
): ErasureJournal {
  return {
    ...journal,
    updatedAt: update.updatedAt ?? journal.updatedAt,
    steps: journal.steps.map((journalStep, stepIndex) =>
      stepIndex === index
        ? {
            ...journalStep,
            ...update,
            ...(update.lastError === undefined ? { lastError: undefined } : {}),
          }
        : journalStep,
    ),
  };
}

async function saveJournal(
  ports: ErasureExecutionPorts,
  journal: ErasureJournal,
): Promise<ErasureJournal> {
  await ports.journal.save(journal);
  return journal;
}

function planFingerprint(plan: ErasurePlan): string {
  return stableHash(JSON.stringify(plan));
}

function stableHash(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function normalizeTimestamp(value: string, label: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error(`${label} must be a valid timestamp`);
  return new Date(timestamp).toISOString();
}

function now(ports: ErasureExecutionPorts): string {
  return (ports.clock?.now() ?? new Date()).toISOString();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
