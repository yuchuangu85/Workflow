// 与 schema/config.schema.json 对齐的配置类型（契约 config-schema-spec §2）。
import type { ReportExportFormat } from "@jira/shared-ipc";

export type LogLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export type ProviderKind = "api" | "cli";
export type RepositoryKind = "local" | "remote";
export type CloneMode = "none" | "shallow";
export type SyncMode = "on-task" | "manual" | "schedule";

export interface JiraConfig {
  instanceUrl: string;
  deployment?: "auto" | "cloud" | "server";
  /** Cloud API tokens require basic email auth; legacy integrations default to bearer. */
  auth?: { type: "bearer" } | { type: "basic"; email: string };
  defaultProject?: string;
}

export interface LlmProvider {
  id: string;
  kind: ProviderKind;
  protocol?: "openai-compatible" | "openai-responses" | "anthropic";
  /** Host-created runtime providers may use bearer auth only for loopback Anthropic transport. */
  credentialScheme?: "bearer";
  /** SDK version is metadata only; Agent SDK runtimes are not LLM providers. */
  sdkVersion?: string;
  cliVersion?: string;
  cliInputFormat?: "text" | "messages-json";
  cliOutputFormat?: "auto" | "text" | "json" | "claude-json" | "codex-jsonl";
  cliPromptArgument?: boolean;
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
  /** Required for public/unknown API hosts and every CLI provider. */
  allowExternalApi?: boolean;
  /** Exact absolute executable paths; provider declarations never imply trust. */
  allowedCliCommands?: string[];
  /** Exact enforceable HTTP(S) origins. Its presence disables CLI providers. */
  allowedExternalOrigins?: string[];
  pricingUsdPerMillionTokens?: Record<string, { prompt: number; completion: number }>;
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

export interface WorkspaceValidationCommand {
  command: string;
  args?: string[];
  label?: string;
  timeoutMs?: number;
}

export interface WorkspaceConfig {
  root?: string;
  downloads?: { root?: string };
  reports?: { root?: string; format?: ReportExportFormat };
  validation?: { commands?: WorkspaceValidationCommand[] };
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
  node?: string;
  shell?: string;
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

/** Persisted defaults; per-session Settings toggles deliberately do not write this section. */
export interface SchedulerJobConfig {
  enabled?: boolean;
  intervalMs?: number;
}

export type DataLifecycleKind =
  | "logs"
  | "audit"
  | "tickets"
  | "attachments"
  | "workspaces"
  | "repository-clones"
  | "source-index"
  | "reports"
  | "cases"
  | "backups"
  | "diagnostics"
  | "preferences";
export type DataLifecycleMode = "automatic" | "manual" | "permanent";
export type DataLifecycleRecovery = "backup" | "rebuildable";

/** Optional per-kind override; omitted fields retain the package's safe default. */
export interface DataLifecycleRuleConfig {
  mode?: DataLifecycleMode;
  retentionDays?: number;
  maxBytes?: number;
  keepLatest?: number;
  requiresArchive?: boolean;
  softDelete?: boolean;
  recovery?: DataLifecycleRecovery;
}

export interface DataLifecycleConfig {
  /** Automatic deletion is opt-in; preview and audit remain available while disabled. */
  autoCleanup?: boolean;
  workspaceRetentionDays?: number;
  backupsKeep?: number;
  /** Zero means permanent retention. */
  ticketRetentionDays?: number;
  /** Explicit overrides for every lifecycle kind; legacy fields remain supported. */
  rules?: Partial<Record<DataLifecycleKind, DataLifecycleRuleConfig>>;
  eraseAllConfirmationPhrase?: string;
}

export type BudgetKey =
  | "attachmentBytes"
  | "attachmentConfirmationBytes"
  | "extractedBytes"
  | "extractedFiles"
  | "logBytes"
  | "logLines"
  | "repositoryFiles"
  | "indexBuildMs"
  | "indexBuildRssBytes"
  | "indexDiskRatio"
  | "symbolLocateMs"
  | "semanticLocateMs"
  | "chatInputRatio"
  | "toolResultTokens"
  | "taskTokens"
  | "caseInjectionCount"
  | "sourceContextLines"
  | "freeDiskBytes"
  | "workspaceBytes"
  | "mainProcessRssBytes"
  | "rendererRssBytes"
  | "attachmentBytesPerSecond"
  | "incrementalPages";

export interface BudgetRuleConfig {
  softLimit?: number;
  hardLimit?: number;
  consecutiveSoftLimit?: number;
  softAction?: string;
  hardAction?: string;
}

export type BudgetsConfig = Partial<Record<BudgetKey, BudgetRuleConfig>>;

export const DEFAULT_DATA_LIFECYCLE_CONFIG: Required<Omit<DataLifecycleConfig, "rules">> &
  Pick<DataLifecycleConfig, "rules"> = {
  autoCleanup: false,
  workspaceRetentionDays: 30,
  backupsKeep: 3,
  ticketRetentionDays: 0,
  rules: {},
  eraseAllConfirmationPhrase: "ERASE ALL DATA",
};

/** An empty override map selects the @jira/data-lifecycle package defaults. */
export const DEFAULT_BUDGETS_CONFIG: Readonly<BudgetsConfig> = {};

export interface SchedulerConfig {
  enabled?: boolean;
  jobs?: Partial<
    Record<
      | "mcp.health"
      | "jira.statusRefresh"
      | "ticket.pullIncremental"
      | "repo.sync"
      | "index.incremental"
      | "logs.rotation"
      | "workspace.cleanup"
      | "case.governance"
      | "disk.watermark"
      | "memory.watermark"
      | "queue.tick"
      | "scheduler.watchdog",
      SchedulerJobConfig
    >
  >;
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
  dataLifecycle?: DataLifecycleConfig;
  budgets?: BudgetsConfig;
  scheduler?: SchedulerConfig;
  security?: { mcp?: { allowStdio?: boolean } };
  workspace?: WorkspaceConfig;
  skills?: ApplicationSkillsConfig;
}
