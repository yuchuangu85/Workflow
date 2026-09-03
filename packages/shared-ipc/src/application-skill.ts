import { CHANNELS, TOPICS } from "./channels";

/**
 * Application Skill Root IPC contract.
 *
 * This namespace is intentionally separate from the Node Skill `skill.*`
 * contract. A root is user configuration, not a pipeline-bound Skill manifest.
 */
export type ApplicationSkillRootScope = "user" | "workspace";
export type ApplicationSkillTrustLevel = "read-only" | "trusted-local" | "sandboxed";
export type ApplicationSkillRuntimeBackend = "trusted-local" | "container";
export type ApplicationSkillRootStatus = "available" | "unavailable";
export type ApplicationSkillCompatibility = "standard" | "legacy" | "invalid";
export type ApplicationSkillCatalogEntryStatus = "ready" | "conflict" | "invalid";
export type ApplicationSkillCatalogRootStatus = "available" | "unavailable" | "disabled" | "limited";

export interface ApplicationSkillResourceSummaryDto {
  files: number;
  totalBytes: number;
  skillBytes: number;
  scripts: number;
  references: number;
  assets: number;
  toolEntrypoints: number;
}

export interface ApplicationSkillToolDto {
  name: string;
  entry: string;
}

/** Discovery output is metadata only: it never exposes SKILL.md or resource contents. */
export interface ApplicationSkillCatalogEntryDto {
  id: string;
  rootId: string;
  rootScope: ApplicationSkillRootScope;
  rootPriority: number;
  skillId: string;
  relativePath: string;
  name: string;
  description: string;
  compatibility: ApplicationSkillCompatibility;
  status: ApplicationSkillCatalogEntryStatus;
  reasons: string[];
  resources: ApplicationSkillResourceSummaryDto;
  tools: ApplicationSkillToolDto[];
}

export type ApplicationSkillSnapshotStatus = "ready" | "failed";
export type ApplicationSkillResourceKind = "text" | "artifact";

/** A resource manifest returned by `load_skill`; contents require a separate snapshot read. */
export interface ApplicationSkillResourceDto {
  path: string;
  bytes: number;
  kind: ApplicationSkillResourceKind;
}

export interface ApplicationSkillActivationDto {
  activationId: string;
  skillId: string;
  name: string;
  description: string;
  version?: string;
  bundleHash: string;
  snapshotStatus: "ready";
  attempts: number;
  instructions: string;
  resources: ApplicationSkillResourceDto[];
  tools: ApplicationSkillToolDto[];
}

export type ApplicationSkillResourceReadDto =
  | (ApplicationSkillResourceDto & { kind: "text"; content: string })
  | (ApplicationSkillResourceDto & { kind: "artifact"; handle: string });

export interface LoadApplicationSkillDto {
  skillId: string;
  scopeId: string;
}

export interface ReadApplicationSkillResourceDto {
  activationId: string;
  path: string;
}

export interface ApplicationSkillCatalogRootDto {
  rootId: string;
  status: ApplicationSkillCatalogRootStatus;
  reason?: string;
}

export interface ApplicationSkillCatalogDto {
  roots: ApplicationSkillCatalogRootDto[];
  entries: ApplicationSkillCatalogEntryDto[];
}

export interface ApplicationSkillRuntimeDto {
  backend: ApplicationSkillRuntimeBackend;
  python?: string;
}

export interface ApplicationSkillRootDto {
  id: string;
  path: string;
  scope: ApplicationSkillRootScope;
  enabled: boolean;
  priority: number;
  trustLevel: ApplicationSkillTrustLevel;
  runtime: ApplicationSkillRuntimeDto;
}

export type SaveApplicationSkillRootDto = ApplicationSkillRootDto;

export interface ApplicationSkillRootViewDto extends ApplicationSkillRootDto {
  status: ApplicationSkillRootStatus;
}

export const SKILL_ROOT_CHANNELS = CHANNELS.skillRoot;
export const APPLICATION_SKILL_CHANNELS = CHANNELS.applicationSkill;

export const APPLICATION_SKILL_TOPICS = {
  catalogChanged: TOPICS.applicationSkillCatalogChanged,
} as const;
