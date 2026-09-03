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

export const APPLICATION_SKILL_TOPICS = {
  catalogChanged: TOPICS.applicationSkillCatalogChanged,
} as const;
