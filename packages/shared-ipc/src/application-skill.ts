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
export type ApplicationSkillContainerEngine = "docker" | "podman";
export type ApplicationSkillContainerNetworkPolicy = "none" | "bridge";
export type ApplicationSkillRootStatus = "available" | "unavailable";
export type ApplicationSkillCompatibility = "standard" | "legacy" | "invalid";
export type ApplicationSkillCatalogEntryStatus = "ready" | "conflict" | "invalid";
export type ApplicationSkillCatalogRootStatus =
  "available" | "unavailable" | "disabled" | "limited";

export interface ApplicationSkillResourceSummaryDto {
  files: number;
  totalBytes: number;
  skillBytes: number;
  scripts: number;
  references: number;
  assets: number;
  toolEntrypoints: number;
}

export type ApplicationSkillJsonSchema = boolean | Record<string, unknown>;
export type ApplicationSkillToolRuntime = "python" | "node" | "shell";
export type ApplicationSkillToolInputMode = "json-envelope" | "json" | "none";
export type ApplicationSkillToolOutputMode = "json-envelope" | "json" | "text";

/** An executable Tool is explicit and schema-bound; scripts outside this declaration remain read-only resources. */
export interface ApplicationSkillToolDto {
  name: string;
  entry: string;
  /** Omitted runtime and I/O modes preserve the Python JSON-envelope contract. */
  runtime?: ApplicationSkillToolRuntime;
  /** Literal script arguments, never interpreter options or a shell command string. */
  args?: string[];
  inputMode?: ApplicationSkillToolInputMode;
  outputMode?: ApplicationSkillToolOutputMode;
  description?: string;
  inputSchema?: ApplicationSkillJsonSchema;
  outputSchema?: ApplicationSkillJsonSchema;
  /** Automatic recovery retries are allowed only when explicitly true. */
  idempotent?: boolean;
  /** Defaults to python for Python, externalProcess for Node/Shell. */
  capabilities?: ApplicationSkillCapability[];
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

export interface ApplicationSkillContainerRuntimeDto {
  engine: ApplicationSkillContainerEngine;
  /** Immutable OCI image reference; mutable tags are rejected by main-process validation. */
  image: string;
  /** Bridge networking is available only when every execution authority grants `network`. */
  network: ApplicationSkillContainerNetworkPolicy;
}

export interface ApplicationSkillRuntimeDto {
  backend: ApplicationSkillRuntimeBackend;
  python?: string;
  node?: string;
  shell?: string;
  container?: ApplicationSkillContainerRuntimeDto;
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

/** Capability names remain intentionally small. A Trust Grant never bypasses task-level gates. */
export type ApplicationSkillCapability = "python" | "network" | "secrets" | "externalProcess";
export type ApplicationSkillTrustStatus = "missing" | "active" | "invalid" | "revoked";
export type ApplicationSkillTrustInvalidReason =
  | "skill_unavailable"
  | "root_path_changed"
  | "bundle_changed"
  | "capabilities_changed"
  | "runtime_backend_changed"
  | "runtime_config_changed"
  | "interpreter_changed"
  | "trust_level_changed"
  | "revoked";

/** Renderer-safe projection: absolute root and interpreter paths deliberately stay in main-process storage. */
export interface ApplicationSkillTrustGrantDto {
  skillId: string;
  rootId: string;
  trustLevel: ApplicationSkillTrustLevel;
  trustStatus: ApplicationSkillTrustStatus;
  bundleHash: string;
  capabilities: ApplicationSkillCapability[];
  capabilitiesHash: string;
  runtimeBackend: ApplicationSkillRuntimeBackend;
  invalidReasons: ApplicationSkillTrustInvalidReason[];
}

export type ApplicationSkillTrustReviewDto = ApplicationSkillTrustGrantDto;

export interface ApplicationSkillPythonCheckDto {
  skillId: string;
  configured: boolean;
  executable: boolean;
  version?: string;
  venvSupported: boolean;
  errorCode?: "E_SKILL_PYTHON_NOT_CONFIGURED" | "E_SKILL_PYTHON_INVALID";
}

export type ApplicationSkillEnvironmentState = "ready" | "failed";
export type ApplicationSkillEnvironmentProgress =
  "checking_python" | "checking_node" | "checking_shell" | "creating_venv" | "installing_offline" | "ready";

export interface ApplicationSkillEnvironmentDto {
  skillId: string;
  key: string;
  state: ApplicationSkillEnvironmentState;
  cached: boolean;
  progress: ApplicationSkillEnvironmentProgress[];
}

export interface ReviewApplicationSkillTrustDto {
  skillId: string;
  capabilities: ApplicationSkillCapability[];
}

export type GrantApplicationSkillTrustDto = ReviewApplicationSkillTrustDto;

export interface RevokeApplicationSkillTrustDto {
  skillId: string;
}

export interface CheckApplicationSkillPythonDto {
  skillId: string;
}

export interface PrepareApplicationSkillEnvironmentDto {
  skillId: string;
  toolName?: string;
  runtime?: ApplicationSkillToolRuntime;
}

export interface TestApplicationSkillToolDto {
  taskId: string;
  skillId: string;
  toolName: string;
  input: unknown;
}

export interface ApplicationSkillArtifactHandleDto {
  handle: string;
  path: string;
  bytes: number;
}

export interface ApplicationSkillToolRunDto {
  runId: string;
  skillId: string;
  toolName: string;
  ok: true;
  result: unknown;
  artifacts: ApplicationSkillArtifactHandleDto[];
  stderr: string;
  stderrTruncated: boolean;
  durationMs: number;
  backend: ApplicationSkillRuntimeBackend;
}
