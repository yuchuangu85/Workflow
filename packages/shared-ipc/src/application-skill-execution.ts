import type { ApplicationSkillCapability, ApplicationSkillToolRunDto } from "./application-skill";

export type ApplicationSkillRunStatus =
  "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

export interface ImportApplicationSkillDto {
  /** Host-local source directory. Copying is explicit; runtime paths never refer back to this source. */
  path: string;
  /** Managed package namespace; never an arbitrary destination path. */
  name?: string;
}

export interface ImportedApplicationSkillDto {
  skillId: string;
  rootId: string;
  name: string;
  files: number;
  scripts: number;
  tools: number;
  warnings: string[];
}

export interface InvokeApplicationSkillDto {
  skillId: string;
  input: unknown;
  /** Caller-chosen idempotency identity, scoped to the operation and normalized input. */
  commandId: string;
  profileId?: string;
}

export interface RunApplicationSkillToolDto extends InvokeApplicationSkillDto {
  toolName: string;
}

export interface ApplicationSkillRunEventDto {
  sequence: number;
  at: string;
  type: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  message?: string;
}

export interface ApplicationSkillInvocationResultDto {
  response: string;
  activationId?: string;
  bundleHash?: string;
  /** Host-confirmed tool results, never parsed from a model's final response. */
  toolRuns?: ApplicationSkillToolRunDto[];
}

export interface ApplicationSkillArtifactChunkDto {
  path: string;
  totalBytes: number;
  offset: number;
  bytes: number;
  encoding: "base64";
  content: string;
  eof: boolean;
}

export interface ApplicationSkillRunDto {
  id: string;
  commandId: string;
  skillId: string;
  kind: "invoke" | "tool";
  toolName?: string;
  profileId?: string;
  profileRevision?: number;
  profileConfigHash?: string;
  status: ApplicationSkillRunStatus;
  createdAt: string;
  updatedAt: string;
  result?: ApplicationSkillToolRunDto | ApplicationSkillInvocationResultDto;
  error?: { code: string; message: string };
}

/** Host-only invocation port. Runtime and task authority is never accepted from renderer/model payloads. */
export interface ApplicationSkillInvocationInput {
  taskId: string;
  runId: string;
  skillId: string;
  input: unknown;
  signal: AbortSignal;
  capabilities: readonly ApplicationSkillCapability[];
  profileId?: string;
  profileRevision?: number;
  profileConfigHash?: string;
  onToolResult?(result: ApplicationSkillToolRunDto): void | Promise<void>;
}

export interface ApplicationSkillProviderListDto {
  defaultId?: string;
  providers: Array<{
    id: string;
    name: string;
    runtime: "none" | "in-process" | "codex-sdk" | "claude-agent-sdk";
    enabled: boolean;
  }>;
}

export interface SaveApplicationSkillProviderDto {
  id: string;
  name: string;
  runtime: "codex-sdk" | "claude-agent-sdk";
  enabled: boolean;
  model?: string;
  endpoint?: string;
  credentialRef?: string;
  /** Configuration-only secret: stored in Vault, never in execution receipts. */
  apiKey?: string;
}
