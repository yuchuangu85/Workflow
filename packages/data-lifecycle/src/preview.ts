import { retentionCutoff, validateDataLifecyclePolicy } from "./policy";
import type { LifecycleInventoryPort } from "./ports";
import type {
  DataKind,
  DataLifecyclePolicy,
  LifecycleResource,
  RetentionPreview,
  RetentionPreviewItem,
} from "./types";

export function createRetentionPreview(
  resources: readonly LifecycleResource[],
  policy: DataLifecyclePolicy,
  now: Date,
): RetentionPreview {
  validateDataLifecyclePolicy(policy);
  const nowMs = validTime(now.toISOString(), "now");
  const items = resources.map((resource) => baseDecision(resource, policy, nowMs));
  applyKeepLatest(items, policy);
  applySizeLimits(items, policy);
  return {
    generatedAt: new Date(nowMs).toISOString(),
    items,
    retainedBytes: sumBytes(items, "retain"),
    deletableBytes: sumBytes(items, "delete"),
    protectedBytes: sumBytes(items, "protected"),
  };
}

export async function createRetentionPreviewFromPort(
  inventory: LifecycleInventoryPort,
  policy: DataLifecyclePolicy,
  now: Date,
): Promise<RetentionPreview> {
  return createRetentionPreview(await inventory.listResources(), policy, now);
}

function baseDecision(
  resource: LifecycleResource,
  policy: DataLifecyclePolicy,
  nowMs: number,
): RetentionPreviewItem {
  validateResource(resource);
  const rule = policy.rules[resource.kind];
  if (resource.managed === false) return item(resource, "protected", false, "unmanaged");
  if (
    resource.kind === "workspaces" &&
    (resource.taskState === "RUNNING" || resource.taskState === "WAITING_LOCK")
  ) {
    return item(resource, "protected", false, "active-task");
  }
  if (rule.mode === "permanent") return item(resource, "retain", false, "permanent");
  if (rule.mode === "manual") return item(resource, "retain", false, "manual-only");
  if (!policy.autoCleanup) return item(resource, "retain", false, "manual-only");
  if (rule.retentionDays !== undefined) {
    const timestamp = retentionTimestamp(resource);
    if (timestamp === undefined) return item(resource, "protected", false, "missing-terminal-time");
    if (
      validTime(timestamp, `${resource.id} retention timestamp`) <=
      retentionCutoff(new Date(nowMs), rule.retentionDays)
    ) {
      return item(resource, "delete", true, "retention-expired");
    }
  }
  return item(resource, "retain", false, "within-retention");
}

function retentionTimestamp(resource: LifecycleResource): string | undefined {
  if (resource.kind === "workspaces") {
    return resource.taskState === "TERMINAL" ? resource.terminalAt : undefined;
  }
  return resource.lastAccessedAt ?? resource.createdAt;
}

function applyKeepLatest(items: RetentionPreviewItem[], policy: DataLifecyclePolicy): void {
  for (const kind of Object.keys(policy.rules) as DataKind[]) {
    const keepLatest = policy.rules[kind].keepLatest;
    if (keepLatest === undefined || policy.rules[kind].mode !== "automatic" || !policy.autoCleanup)
      continue;
    const eligible = items
      .filter((entry) => entry.resource.kind === kind && entry.decision === "retain")
      .sort(compareNewest);
    for (const entry of eligible.slice(keepLatest)) {
      entry.decision = "delete";
      entry.automatic = true;
      entry.reason = "beyond-keep-latest";
    }
  }
}

function applySizeLimits(items: RetentionPreviewItem[], policy: DataLifecyclePolicy): void {
  for (const kind of Object.keys(policy.rules) as DataKind[]) {
    const maxBytes = policy.rules[kind].maxBytes;
    if (maxBytes === undefined || policy.rules[kind].mode !== "automatic" || !policy.autoCleanup)
      continue;
    const retained = items
      .filter((entry) => entry.resource.kind === kind && entry.decision === "retain")
      .sort(compareNewest);
    let bytes = retained.reduce((total, entry) => total + entry.resource.bytes, 0);
    for (const entry of retained.reverse()) {
      if (bytes <= maxBytes) break;
      entry.decision = "delete";
      entry.automatic = true;
      entry.reason = "over-size-limit";
      bytes -= entry.resource.bytes;
    }
  }
}

function compareNewest(a: RetentionPreviewItem, b: RetentionPreviewItem): number {
  if (a.resource.versionRank !== undefined || b.resource.versionRank !== undefined) {
    return (
      (a.resource.versionRank ?? Number.MAX_SAFE_INTEGER) -
      (b.resource.versionRank ?? Number.MAX_SAFE_INTEGER)
    );
  }
  return (
    validTime(b.resource.createdAt, b.resource.id) - validTime(a.resource.createdAt, a.resource.id)
  );
}

function item(
  resource: LifecycleResource,
  decision: RetentionPreviewItem["decision"],
  automatic: boolean,
  reason: RetentionPreviewItem["reason"],
): RetentionPreviewItem {
  return { resource, decision, automatic, reason };
}

function validateResource(resource: LifecycleResource): void {
  if (resource.id.trim() === "") throw new Error("resource id must not be empty");
  if (!Number.isSafeInteger(resource.bytes) || resource.bytes < 0) {
    throw new Error(`${resource.id}.bytes must be a non-negative safe integer`);
  }
  validTime(resource.createdAt, `${resource.id}.createdAt`);
  if (
    resource.versionRank !== undefined &&
    (!Number.isInteger(resource.versionRank) || resource.versionRank < 1)
  ) {
    throw new Error(`${resource.id}.versionRank must be a positive integer`);
  }
}

function validTime(value: string, label: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error(`${label} must be a valid timestamp`);
  return timestamp;
}

function sumBytes(
  items: RetentionPreviewItem[],
  decision: RetentionPreviewItem["decision"],
): number {
  return items.reduce(
    (total, entry) => total + (entry.decision === decision ? entry.resource.bytes : 0),
    0,
  );
}
