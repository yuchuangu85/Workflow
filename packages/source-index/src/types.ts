import type { RepositoryConfig } from "@jira/core-config";

export type RepoMode = "local" | "cache" | "shallow";

export interface RepoStatus {
  id: string;
  kind: RepositoryConfig["kind"];
  mode: RepoMode;
  path: string;
  branch: string;
  head: string | null;
  lastFetchAt: string | null;
  lastSuccessAt: string | null;
  lastSuccessHead: string | null;
  stale: boolean;
  staleReason: string | null;
  staleSince: string | null;
  sourceIdentity: string;
  lag: number | null;
  enabled: boolean;
}
