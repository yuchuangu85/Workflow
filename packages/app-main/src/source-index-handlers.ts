import type { RepositoryConfig } from "@jira/core-config";
import { TypedError } from "@jira/shared-ipc";
import { readAppConfig } from "./app-config-store";
import {
  RepoManager,
  SourceIndexService,
  type RepoStatus,
} from "@jira/source-index";
import type { IpcMainHandlePort } from "./ipc-security";

const REPOSITORY_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VAULT_REF = /^vault:\/\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CLONE_MODES = new Set(["none", "shallow"]);
const SYNC_MODES = new Set(["on-task", "manual", "schedule"]);

function publicRepositoryUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "[redacted remote URL]";
  }
}

function publicStaleReason(reason: string | null, repositoryUrl?: string): string | null {
  if (!reason) return reason;
  let sanitized = repositoryUrl
    ? reason.split(repositoryUrl).join(publicRepositoryUrl(repositoryUrl))
    : reason;
  sanitized = sanitized
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:token|access_token|password|secret|key)=)[^&\s]+/gi, "$1[REDACTED]");
  return sanitized;
}

function publicRepoStatus(status: RepoStatus, repositoryUrl?: string): RepoStatus {
  return {
    ...status,
    staleReason: publicStaleReason(status.staleReason, repositoryUrl),
  };
}

export interface SourceIndexStatus {
  head?: string | null;
  builtAt?: string | null;
  symbols?: number;
  vectors?: number;
  files?: number;
  symbolOnly?: boolean;
  warnings?: string[];
}

export interface SourceRepositoryStatusView {
  id: string;
  name?: string;
  kind: RepositoryConfig["kind"];
  path?: string;
  url?: string;
  branch?: string;
  clone?: RepositoryConfig["clone"];
  enabled: true;
  status: RepoStatus;
  index: SourceIndexStatus | null;
}

export interface SourceIndexManagerPort {
  sync(configs: RepositoryConfig[]): void;
  status(repoId: string): RepoStatus;
  syncOne(repoId: string): Promise<RepoStatus>;
}

export interface SourceIndexServicePort {
  reconcile(): void;
  build(
    repoId: string,
    options?: { allowLargeVectors?: boolean },
  ): Promise<{ symbols: number; vectors: number }>;
  clear(repoId: string): Promise<{
    repoId: string;
    cleared: boolean;
    symbols: number;
    vectors: number;
    files: number;
  }>;
  status(repoId: string): SourceIndexStatus | null;
}

export interface ScheduledSourceIndexResult {
  performed: boolean;
  repositoryIds: string[];
}

export interface SourceIndexHandlers {
  list(): SourceRepositoryStatusView[];
  sync(payload: unknown): Promise<RepoStatus>;
  build(payload: unknown): Promise<{
    repoId: string;
    symbols: number;
    vectors: number;
    status: SourceIndexStatus | null;
  }>;
  clear(payload: unknown): Promise<{
    repoId: string;
    cleared: boolean;
    symbols: number;
    vectors: number;
    files: number;
  }>;
  /** Scheduler-only entrypoint; never routes back through IPC. */
  scheduledSync(): Promise<ScheduledSourceIndexResult>;
  /** Scheduler-only entrypoint; SourceIndexService computes changed/removed files internally. */
  scheduledIndex(): Promise<ScheduledSourceIndexResult>;
  status(payload: unknown): Record<string, SourceIndexStatus | null>;
}

function readEnabledRepositories(configFile: string): RepositoryConfig[] {
  const repositories = readAppConfig(configFile).repositories;
  if (repositories === undefined) return [];
  if (!Array.isArray(repositories)) {
    throw new TypedError("E_VALIDATION", "repositories 必须是数组");
  }
  const ids = new Set<string>();
  return repositories.flatMap((candidate, index) => {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new TypedError("E_VALIDATION", `repositories[${index}] 必须是对象`);
    }
    const repository = candidate as RepositoryConfig;
    if (typeof repository.id !== "string" || !REPOSITORY_ID.test(repository.id)) {
      throw new TypedError("E_VALIDATION", `repositories[${index}].id 不合法`);
    }
    if (ids.has(repository.id)) {
      throw new TypedError("E_VALIDATION", `repositories[${index}].id 重复`);
    }
    ids.add(repository.id);
    if (repository.kind !== "local" && repository.kind !== "remote") {
      throw new TypedError("E_VALIDATION", `repositories[${index}].kind 不合法`);
    }
    if (repository.enabled !== undefined && typeof repository.enabled !== "boolean") {
      throw new TypedError("E_VALIDATION", `repositories[${index}].enabled 不合法`);
    }
    if (repository.name !== undefined && typeof repository.name !== "string") {
      throw new TypedError("E_VALIDATION", `repositories[${index}].name 不合法`);
    }
    if (repository.branch !== undefined && (typeof repository.branch !== "string" || !repository.branch.trim())) {
      throw new TypedError("E_VALIDATION", `repositories[${index}].branch 不合法`);
    }
    if (repository.clone !== undefined && !CLONE_MODES.has(repository.clone)) {
      throw new TypedError("E_VALIDATION", `repositories[${index}].clone 不合法`);
    }
    if (repository.sync !== undefined && !SYNC_MODES.has(repository.sync)) {
      throw new TypedError("E_VALIDATION", `repositories[${index}].sync 不合法`);
    }
    if (
      repository.scheduleIntervalMin !== undefined &&
      (!Number.isSafeInteger(repository.scheduleIntervalMin) || repository.scheduleIntervalMin < 5)
    ) {
      throw new TypedError("E_VALIDATION", `repositories[${index}].scheduleIntervalMin 不合法`);
    }
    if (
      repository.projects !== undefined &&
      (!Array.isArray(repository.projects) || repository.projects.some((project) => typeof project !== "string"))
    ) {
      throw new TypedError("E_VALIDATION", `repositories[${index}].projects 不合法`);
    }
    if (repository.auth !== undefined && (typeof repository.auth !== "string" || !VAULT_REF.test(repository.auth))) {
      throw new TypedError("E_VALIDATION", `repositories[${index}].auth 不合法`);
    }
    if (repository.path !== undefined && typeof repository.path !== "string") {
      throw new TypedError("E_VALIDATION", `repositories[${index}].path 不合法`);
    }
    if (repository.url !== undefined && typeof repository.url !== "string") {
      throw new TypedError("E_VALIDATION", `repositories[${index}].url 不合法`);
    }
    if (repository.kind === "local" && !repository.path?.trim()) {
      throw new TypedError("E_VALIDATION", `repositories[${index}].path 缺失`);
    }
    if (repository.kind === "remote") {
      if (!repository.url?.trim()) {
        throw new TypedError("E_VALIDATION", `repositories[${index}].url 缺失`);
      }
      try {
        new URL(repository.url);
      } catch {
        throw new TypedError("E_VALIDATION", `repositories[${index}].url 不合法`);
      }
    }
    return repository.enabled === false ? [] : [repository];
  });
}

function repositoryId(payload: unknown, field: "id" | "repoId"): string {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypedError("E_VALIDATION", "请求载荷必须是对象");
  }
  const value = (payload as Record<string, unknown>)[field];
  if (typeof value !== "string" || !REPOSITORY_ID.test(value)) {
    throw new TypedError("E_VALIDATION", `${field} 不合法`);
  }
  return value;
}

function clearRepositoryId(payload: unknown): string {
  const repoId = repositoryId(payload, "repoId");
  if (Object.keys(payload as Record<string, unknown>).length !== 1) {
    throw new TypedError("E_VALIDATION", "清理索引只接受 repoId");
  }
  return repoId;
}

export function createSourceIndexHandlers(deps: {
  configFile: string;
  reposRoot: string;
  indexRoot: string;
  manager?: SourceIndexManagerPort;
  service?: SourceIndexServicePort;
}): SourceIndexHandlers {
  const manager = deps.manager ?? new RepoManager({ reposRoot: deps.reposRoot });
  manager.sync(readEnabledRepositories(deps.configFile));
  const service =
    deps.service ??
    new SourceIndexService({ manager: manager as RepoManager, indexRoot: deps.indexRoot });

  const refresh = (): RepositoryConfig[] => {
    const repositories = readEnabledRepositories(deps.configFile);
    manager.sync(repositories);
    service.reconcile();
    return repositories;
  };
  const allow = (repoId: string): RepositoryConfig => {
    const repository = refresh().find((item) => item.id === repoId);
    if (!repository) throw new TypedError("E_NOT_FOUND", "仓库未启用或未配置: " + repoId);
    return repository;
  };

  return {
    list(): SourceRepositoryStatusView[] {
      return refresh().map((repository) => ({
        id: repository.id,
        ...(repository.name ? { name: repository.name } : {}),
        kind: repository.kind,
        ...(repository.path ? { path: repository.path } : {}),
        ...(repository.url ? { url: publicRepositoryUrl(repository.url) } : {}),
        ...(repository.branch ? { branch: repository.branch } : {}),
        ...(repository.clone ? { clone: repository.clone } : {}),
        enabled: true,
        status: publicRepoStatus(manager.status(repository.id), repository.url),
        index: service.status(repository.id),
      }));
    },

    async sync(payload: unknown): Promise<RepoStatus> {
      const id = repositoryId(payload, "id");
      const repository = allow(id);
      return publicRepoStatus(await manager.syncOne(id), repository.url);
    },

    async build(payload: unknown) {
      const repoId = repositoryId(payload, "repoId");
      const allowLargeVectors = (payload as Record<string, unknown>).allowLargeVectors;
      if (allowLargeVectors !== undefined && typeof allowLargeVectors !== "boolean") {
        throw new TypedError("E_VALIDATION", "allowLargeVectors 必须是布尔值");
      }
      allow(repoId);
      const result = await service.build(repoId, {
        ...(allowLargeVectors === undefined ? {} : { allowLargeVectors }),
      });
      return { repoId, ...result, status: service.status(repoId) };
    },

    async clear(payload: unknown) {
      const repoId = clearRepositoryId(payload);
      allow(repoId);
      const result = await service.clear(repoId);
      return {
        repoId: result.repoId,
        cleared: result.cleared,
        symbols: result.symbols,
        vectors: result.vectors,
        files: result.files,
      };
    },

    async scheduledSync(): Promise<ScheduledSourceIndexResult> {
      const repositories = refresh().filter((repository) => repository.sync === "schedule" && repository.kind === "remote");
      for (const repository of repositories) await manager.syncOne(repository.id);
      return { performed: repositories.length > 0, repositoryIds: repositories.map((repository) => repository.id) };
    },

    async scheduledIndex(): Promise<ScheduledSourceIndexResult> {
      const repositories = refresh().filter((repository) => repository.sync === "schedule");
      for (const repository of repositories) await service.build(repository.id);
      return { performed: repositories.length > 0, repositoryIds: repositories.map((repository) => repository.id) };
    },

    status(payload: unknown): Record<string, SourceIndexStatus | null> {
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new TypedError("E_VALIDATION", "请求载荷必须是对象");
      }
      const repositories = refresh();
      const requested = (payload as Record<string, unknown>).repoId;
      if (requested !== undefined) {
        const repoId = repositoryId(payload, "repoId");
        allow(repoId);
        return { [repoId]: service.status(repoId) };
      }
      return Object.fromEntries(repositories.map((repository) => [repository.id, service.status(repository.id)]));
    },
  };
}

export function registerSourceIndexIpcHandlers(
  ipcMain: IpcMainHandlePort,
  handlers: SourceIndexHandlers,
): void {
  ipcMain.handle("repo.sync", (_event, payload: unknown) => handlers.sync(payload));
  ipcMain.handle("index.build", (_event, payload: unknown) => handlers.build(payload));
  ipcMain.handle("index.clear", (_event, payload: unknown) => handlers.clear(payload));
  ipcMain.handle("index.status", (_event, payload: unknown) => handlers.status(payload));
}
