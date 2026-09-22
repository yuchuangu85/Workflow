import * as fs from "node:fs";
import * as path from "node:path";
import {
  ConfigStore,
  ProjectConfigApprovalStore,
  semanticIssues,
  validateConfig,
  type AppConfig,
  type ConfigLoadResult,
} from "@jira/core-config";
import { TypedError } from "@jira/shared-ipc";
import { redactObject } from "@jira/shared-telemetry";
import { appConfigStore } from "./app-config-store";

export type ConfigScope = "user" | "project";

export interface ConfigView {
  scope: ConfigScope;
  source: "loaded" | "fallback";
  path: string;
  exists: boolean;
  config: Record<string, unknown>;
  warnings: Array<{ path: string; message: string }>;
  projectApproval?: {
    state: "not-configured" | "pending" | "approved" | "changed";
    path?: string;
    fingerprint?: string;
    approvedAt?: string;
  };
}

export interface ConfigHandlersDeps {
  configFile: string;
  projectFile?: () => string | undefined;
  /** Persistent approval record owned by the user config directory. */
  projectApprovalFile?: string;
  audit?: (action: string, payload: unknown) => void;
}

function scopeOf(value: unknown): ConfigScope {
  if (value === "user" || value === "project") return value;
  throw new TypedError("E_VALIDATION", "config scope 必须是 user 或 project");
}

function projectPath(deps: ConfigHandlersDeps): string {
  const file = deps.projectFile?.();
  if (!file) throw new TypedError("E_NOT_FOUND", "当前工作区没有可用的项目配置文件");
  return path.resolve(file);
}

function approvalStoreFor(deps: ConfigHandlersDeps): ProjectConfigApprovalStore {
  return new ProjectConfigApprovalStore(
    deps.projectApprovalFile ?? `${path.resolve(deps.configFile)}.project-approvals.json`,
  );
}

function storeFor(deps: ConfigHandlersDeps, scope: ConfigScope): ConfigStore {
  if (scope === "user") return appConfigStore(deps.configFile);
  return new ConfigStore({ userFile: projectPath(deps), defaults: { version: 1 } });
}

function configPath(deps: ConfigHandlersDeps, scope: ConfigScope): string {
  return scope === "user" ? path.resolve(deps.configFile) : projectPath(deps);
}

function merge(base: unknown, patch: unknown): unknown {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return patch;
  if (!base || typeof base !== "object" || Array.isArray(base)) return structuredClone(patch);
  const output: Record<string, unknown> = structuredClone(base as Record<string, unknown>);
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    output[key] =
      value && typeof value === "object" && !Array.isArray(value)
        ? merge(output[key], value)
        : structuredClone(value);
  }
  return output;
}

function assertPatch(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypedError("E_VALIDATION", "config patch 必须是对象");
  }
  return value as Record<string, unknown>;
}

function view(deps: ConfigHandlersDeps, scope: ConfigScope, loaded: ConfigLoadResult): ConfigView {
  const file = configPath(deps, scope);
  return {
    scope,
    source: loaded.source,
    path: file,
    exists: fs.existsSync(file),
    config: (redactObject(loaded.config) ?? {}) as unknown as Record<string, unknown>,
    warnings: loaded.warnings,
    ...(scope === "project" ? { projectApproval: approvalStoreFor(deps).inspect(file) } : {}),
  };
}

function validateCandidate(candidate: unknown): Array<{ path: string; message: string }> {
  const schema = validateConfig(candidate);
  if (schema.length > 0) return schema;
  return semanticIssues(candidate as AppConfig);
}

export function createConfigHandlers(deps: ConfigHandlersDeps) {
  return {
    get(payload: unknown): ConfigView {
      const scope = scopeOf((payload as { scope?: unknown } | undefined)?.scope);
      return view(deps, scope, storeFor(deps, scope).load());
    },

    set(payload: unknown): { applied: true; view: ConfigView } {
      const value = (payload ?? {}) as { scope?: unknown; patch?: unknown };
      const scope = scopeOf(value.scope);
      const store = storeFor(deps, scope);
      if (scope === "project") {
        const approval = approvalStoreFor(deps).inspect(projectPath(deps));
        if (approval.state !== "approved") {
          throw new TypedError("E_PERMISSION", "项目配置尚未经过本次内容指纹确认");
        }
      }
      const current = store.load().config;
      const candidate = merge(current, assertPatch(value.patch));
      const issues = validateCandidate(candidate);
      if (issues.length > 0) {
        throw new TypedError(
          "E_VALIDATION",
          issues.map((issue) => `${issue.path} ${issue.message}`).join("; "),
        );
      }
      const saved = store.save(candidate as AppConfig);
      if (saved.source === "fallback" || saved.warnings.length > 0) {
        throw new TypedError(
          "E_VALIDATION",
          saved.warnings.map((issue) => `${issue.path} ${issue.message}`).join("; ") ||
            "config 保存失败",
        );
      }
      deps.audit?.("config.updated", { scope, path: configPath(deps, scope) });
      return { applied: true, view: view(deps, scope, saved) };
    },

    approveProject(payload: unknown): { approved: true; view: ConfigView } {
      const value = (payload ?? {}) as { fingerprint?: unknown };
      const file = projectPath(deps);
      const approved = approvalStoreFor(deps).approve(
        file,
        typeof value.fingerprint === "string" ? value.fingerprint : undefined,
      );
      const loaded = storeFor(deps, "project").load();
      deps.audit?.("config.project.approved", {
        path: approved.path,
        fingerprint: approved.fingerprint,
        approvedAt: approved.approvedAt,
      });
      return { approved: true, view: view(deps, "project", loaded) };
    },

    test(payload: unknown): { ok: boolean; issues: Array<{ path: string; message: string }> } {
      const value = (payload ?? {}) as {
        scope?: unknown;
        patch?: unknown;
        config?: unknown;
      };
      const scope = scopeOf(value.scope ?? "user");
      const current = storeFor(deps, scope).load().config;
      const candidate = value.config === undefined ? merge(current, assertPatch(value.patch ?? {})) : value.config;
      const issues = validateCandidate(candidate);
      return { ok: issues.length === 0, issues };
    },
  };
}
