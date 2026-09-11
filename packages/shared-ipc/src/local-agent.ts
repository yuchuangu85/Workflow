import { CHANNELS } from "./channels";

export type LocalAgentKind = "codex" | "claude";
export type LocalAgentExecutableSource = "path" | "homebrew" | "environment";
export type LocalAgentConfigScope =
  | "codex-user"
  | "codex-project"
  | "claude-managed"
  | "claude-user"
  | "claude-user-state"
  | "claude-project"
  | "claude-local";
export type LocalAgentConfigFormat = "toml" | "json";
export type LocalAgentParseStatus = "not-found" | "valid" | "invalid";
export type LocalAgentCredentialStatus = "not-configured" | "present-redacted" | "unknown";
export type LocalAgentSourceStatus = "unchanged" | "changed" | "invalid" | "unavailable";
export type LocalAgentImportMode = "reference" | "import-safe-fields" | "task-snapshot";

export interface LocalAgentExecutableDto {
  path: string;
  realPath?: string;
  source: LocalAgentExecutableSource;
  exists: boolean;
  executable: boolean;
  isSymlink: boolean;
  version?: string;
  error?: string;
}

export interface LocalAgentConfigFileDto {
  scope: LocalAgentConfigScope;
  format: LocalAgentConfigFormat;
  path: string;
  realPath?: string;
  exists: boolean;
  isSymlink: boolean;
  permissionsTooOpen: boolean;
  parseStatus: LocalAgentParseStatus;
  sha256?: string;
  mtimeMs?: number;
  mode?: number;
  error?: string;
}

/** Values are restricted to safe metadata; raw config text and secret values never cross IPC. */
export interface LocalAgentSafeFieldsDto {
  model?: string;
  provider?: string;
  baseUrl?: string;
  sandbox?: string;
  approvalPolicy?: string;
  profileName?: string;
  mcpNames: string[];
  pluginNames: string[];
  skillNames: string[];
}

export interface LocalAgentBlockedFieldDto {
  field:
    | "credentials"
    | "environment"
    | "hooks"
    | "plugins"
    | "mcp"
    | "project-trust"
    | "dangerous-permissions";
  present: boolean;
  importable: false;
  reason: string;
}

export interface LocalAgentSourceIntegrityDto {
  status: LocalAgentSourceStatus;
  symlinkDetected: boolean;
  permissionsTooOpen: boolean;
  corruptedFiles: string[];
  changedFiles: string[];
}

export interface LocalAgentCandidateDto {
  id: string;
  kind: LocalAgentKind;
  executable: LocalAgentExecutableDto;
  configFiles: LocalAgentConfigFileDto[];
  sourceRoots: string[];
  configRoot: string;
  runtimeVersion?: string;
  credentialStatus: LocalAgentCredentialStatus;
  sourceIntegrity: LocalAgentSourceIntegrityDto;
}

export interface LocalAgentDiscoveryDto {
  generatedAt: string;
  candidates: LocalAgentCandidateDto[];
  warnings: string[];
}

export interface LocalAgentEffectiveConfigDto {
  precedence: string[];
  fields: LocalAgentSafeFieldsDto;
  blockedFields: LocalAgentBlockedFieldDto[];
  credentialStatus: LocalAgentCredentialStatus;
}

export interface LocalAgentConfirmationTokenDto {
  /** Opaque, short-lived token held by the main process; it contains no config data. */
  value: string;
  expiresAt: string;
}

export interface LocalAgentTaskSnapshotDto {
  snapshotId: string;
  kind: LocalAgentKind;
  capturedAt: string;
  runtimeVersion?: string;
  safeFields: LocalAgentSafeFieldsDto;
  sourceFiles: Array<{ path: string; sha256?: string; mtimeMs?: number }>;
}

export interface LocalAgentPreviewDto {
  candidateId: string;
  kind: LocalAgentKind;
  mode: LocalAgentImportMode;
  defaultMode: "task-snapshot";
  executable: LocalAgentExecutableDto;
  configFiles: LocalAgentConfigFileDto[];
  effective: LocalAgentEffectiveConfigDto;
  sourceIntegrity: LocalAgentSourceIntegrityDto;
  confirmationRequired: string[];
  canImport: boolean;
  confirmationToken: LocalAgentConfirmationTokenDto;
}

export interface LocalAgentConfirmationDto {
  accepted: boolean;
  fields: string[];
  confirmedAt: string;
  actor: "user";
}

export interface LocalAgentRecordDto {
  id: string;
  candidateId: string;
  kind: LocalAgentKind;
  mode: LocalAgentImportMode;
  sourcePath: string;
  realPath?: string;
  projectPath?: string;
  sourceFileHash?: string;
  sourceMtimeMs?: number;
  sourceFiles: Array<{ path: string; sha256?: string; mtimeMs?: number }>;
  runtimeVersion?: string;
  credentialStatus: LocalAgentCredentialStatus;
  safeFields: LocalAgentSafeFieldsDto;
  blockedFields: LocalAgentBlockedFieldDto[];
  confirmation: LocalAgentConfirmationDto;
  sourceIntegrity: LocalAgentSourceIntegrityDto;
  taskSnapshotId?: string;
  taskSnapshot?: LocalAgentTaskSnapshotDto;
  /** Stable source identity used to refresh even if the current candidate id changes. */
  sourceIdentity?: { executablePath?: string; configRoot: string };
  capturedAt: string;
}

export interface LocalAgentDiscoverRequest {
  kind?: LocalAgentKind;
  projectPath?: string;
}

export interface LocalAgentPreviewImportRequest {
  candidateId: string;
  mode?: LocalAgentImportMode;
  projectPath?: string;
}

export interface LocalAgentImportRequest {
  candidateId: string;
  confirmationToken: string;
  mode: LocalAgentImportMode;
  projectPath?: string;
  confirmation: {
    accepted: boolean;
    fields: string[];
  };
}

export interface LocalAgentRefreshRequest {
  id: string;
}

export interface LocalAgentRefreshDto {
  id: string;
  sourceStatus: LocalAgentSourceStatus;
  changed: boolean;
  refreshRequired: boolean;
  record?: LocalAgentRecordDto;
  preview?: LocalAgentPreviewDto;
}

export interface LocalAgentListRequest {
  kind?: LocalAgentKind;
}

export interface LocalAgentRemoveRequest {
  id: string;
}

export interface LocalAgentTestRequest {
  candidateId?: string;
  id?: string;
  projectPath?: string;
}

export interface LocalAgentTestDto {
  ok: boolean;
  id?: string;
  candidateId?: string;
  kind?: LocalAgentKind;
  executable?: LocalAgentExecutableDto;
  sourceIntegrity?: LocalAgentSourceIntegrityDto;
  credentialStatus?: LocalAgentCredentialStatus;
  errorCode?: "not-found" | "invalid" | "unavailable" | "source-changed";
  message: string;
}

export const LOCAL_AGENT_CHANNELS = CHANNELS.localAgent;
