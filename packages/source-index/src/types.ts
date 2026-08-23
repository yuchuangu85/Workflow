import type { RepositoryConfig } from "@mx/core-config";

export type RepoMode = "local" | "cache" | "shallow";

export interface RepoStatus {
  id: string;
  kind: RepositoryConfig["kind"];
  mode: RepoMode;
  path: string;
  branch: string;
  head: string | null;
  lastFetchAt: string | null;
  stale: boolean;
  lag: number | null;
  enabled: boolean;
}
