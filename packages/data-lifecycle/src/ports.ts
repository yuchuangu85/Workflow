import type { ErasureJournal, ErasurePlan, ErasureTarget, LifecycleResource } from "./types";

export interface LifecycleInventoryPort {
  listResources(): Promise<readonly LifecycleResource[]>;
}

export interface ErasureJournalPort {
  load(planId: string): Promise<ErasureJournal | undefined>;
  save(journal: ErasureJournal): Promise<void>;
}

export interface BackupPort {
  createBackup(plan: ErasurePlan, idempotencyKey: string): Promise<void>;
}

export interface ErasurePort {
  erase(target: ErasureTarget, idempotencyKey: string): Promise<void>;
}

export interface LifecycleAuditEvent {
  type: "backup-created" | "resource-erased" | "erasure-completed";
  planId: string;
  targetId?: string;
  target?: ErasureTarget;
  occurredAt: string;
}

export interface LifecycleAuditPort {
  record(event: LifecycleAuditEvent, idempotencyKey: string): Promise<void>;
}

export interface ClockPort {
  now(): Date;
}

export interface ErasureExecutionPorts {
  journal: ErasureJournalPort;
  backup: BackupPort;
  erasure: ErasurePort;
  audit: LifecycleAuditPort;
  clock?: ClockPort;
}
