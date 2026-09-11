// 与 schema/config.schema.json 对齐的配置类型（契约 config-schema-spec §2）。
export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export type ProviderKind = "api" | "cli";
export type RepositoryKind = "local" | "remote";
export type CloneMode = "none" | "shallow";
export type SyncMode = "on-task" | "manual" | "schedule";

export interface JiraConfig {
  instanceUrl: string;
  defaultProject?: string;
}

export interface LlmProvider {
  id: string;
  kind: ProviderKind;
  protocol?: "openai-compatible" | "anthropic";
  /** SDK version is metadata only; Agent SDK runtimes are not LLM providers. */
  sdkVersion?: string;
  cliVersion?: string;
  baseUrl?: string;
  apiKey?: string;
  provider?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  model?: string;
  timeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
}

export interface LlmConfig {
  default: string;
  allowExternalApi?: boolean;
  providers: LlmProvider[];
  fallback?: {
    enabled: boolean;
    providerIds: string[];
    requireExplicitApproval: true;
  };
}

export interface RepositoryConfig {
  id: string;
  name?: string;
  kind: RepositoryKind;
  enabled?: boolean;
  path?: string;
  url?: string;
  branch?: string;
  auth?: string;
  clone?: CloneMode;
  sync?: SyncMode;
  scheduleIntervalMin?: number;
  projects?: string[];
}

export interface LoggingConfig {
  levels?: Record<string, LogLevel>;
  retentionDays?: number;
  maxDirMb?: number;
}

export interface RoutingConfig {
  bareToolResolution?: "priority" | "strict";
  capabilities?: Record<string, { providers: string[] }>;
}

export interface GateConfig {
  approvalTtlSeconds?: number;
}

export interface WorkspaceConfig {
  root?: string;
  downloads?: { root?: string };
  reports?: { root?: string };
}

export type SkillRootScope = "user" | "workspace";
export type SkillTrustLevel = "read-only" | "trusted-local" | "sandboxed";
export type SkillRuntimeBackend = "trusted-local" | "container";
export type SkillContainerEngine = "docker" | "podman";
export type SkillContainerNetworkPolicy = "none" | "bridge";

export interface SkillContainerRuntimeConfig {
  engine: SkillContainerEngine;
  image: string;
  network: SkillContainerNetworkPolicy;
}

export interface SkillRootRuntimeConfig {
  backend: SkillRuntimeBackend;
  python?: string;
  container?: SkillContainerRuntimeConfig;
}

export interface SkillRootConfig {
  id: string;
  path: string;
  scope: SkillRootScope;
  enabled: boolean;
  priority: number;
  trustLevel: SkillTrustLevel;
  runtime: SkillRootRuntimeConfig;
}

export interface ApplicationSkillMcpCatalogProviderConfig {
  /** Explicit read-only MCP server identity; no implicit default server exists. */
  serverId: string;
}

export interface ApplicationSkillsConfig {
  roots?: SkillRootConfig[];
  catalogProviders?: {
    mcpSkillLoader?: ApplicationSkillMcpCatalogProviderConfig;
  };
  limits?: {
    maxDiscoveryDepth?: number;
    maxCandidates?: number;
    maxAgentTurns?: number;
    maxToolCallsPerTool?: number;
  };
}

export interface AppConfig {
  version: 1;
  jira?: JiraConfig;
  llm?: LlmConfig;
  repositories?: RepositoryConfig[];
  projectRepoMapping?: Record<string, string[]>;
  logging?: LoggingConfig;
  routing?: RoutingConfig;
  gate?: GateConfig;
  taskQueue?: { maxConcurrentTasks?: number };
  workspace?: WorkspaceConfig;
  skills?: ApplicationSkillsConfig;
}
