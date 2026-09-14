import * as fs from "fs";
import * as path from "path";
import { TypedError } from "@jira/shared-ipc";
import { validateConfig } from "./schema";
import type {
  AppConfig,
  ApplicationSkillsConfig,
  SkillRootConfig,
  SkillRootRuntimeConfig,
  SkillRootScope,
  SkillRuntimeBackend,
  SkillTrustLevel,
} from "./types";

export interface SkillRootView extends SkillRootConfig {
  status: "available" | "unavailable";
}

const ROOT_KEYS = new Set(["id", "path", "scope", "enabled", "priority", "trustLevel", "runtime"]);
const RUNTIME_KEYS = new Set(["backend", "python", "container"]);
const CONTAINER_KEYS = new Set(["engine", "image", "network"]);
const CONTAINER_IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]*@sha256:[a-f0-9]{64}$/;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function objectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypedError("E_VALIDATION", `${label}必须是对象`);
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  const unknown = Object.keys(value).find((key) => !allowed.has(key));
  if (unknown) throw new TypedError("E_VALIDATION", `${label}包含未知字段: ${unknown}`);
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypedError("E_VALIDATION", `${label}不能为空`);
  }
  return value.trim();
}

function absolutePath(value: unknown, label: string): string {
  const selected = requiredString(value, label);
  if (!path.isAbsolute(selected)) {
    throw new TypedError("E_VALIDATION", `${label}必须是绝对路径`);
  }
  return selected;
}

function parseContainerRuntime(value: unknown): NonNullable<SkillRootRuntimeConfig["container"]> {
  const container = objectRecord(value, "Container Runtime");
  rejectUnknownKeys(container, CONTAINER_KEYS, "Container Runtime");
  if (container.engine !== "docker" && container.engine !== "podman") {
    throw new TypedError("E_VALIDATION", "Container engine 必须是 docker 或 podman");
  }
  const image = requiredString(container.image, "Container image");
  if (!CONTAINER_IMAGE_PATTERN.test(image)) {
    throw new TypedError("E_VALIDATION", "Container image 必须是带 sha256 digest 的不可变 OCI 引用");
  }
  if (container.network !== "none" && container.network !== "bridge") {
    throw new TypedError("E_VALIDATION", "Container network 必须是 none 或 bridge");
  }
  return { engine: container.engine, image, network: container.network };
}

function parseRuntime(value: unknown): SkillRootRuntimeConfig {
  const runtime = objectRecord(value, "Runtime");
  rejectUnknownKeys(runtime, RUNTIME_KEYS, "Runtime");
  if (runtime.backend !== "trusted-local" && runtime.backend !== "container") {
    throw new TypedError("E_VALIDATION", "Runtime backend 必须是 trusted-local 或 container");
  }
  const backend = runtime.backend as SkillRuntimeBackend;
  if (backend === "trusted-local") {
    if (runtime.container !== undefined) {
      throw new TypedError("E_VALIDATION", "trusted-local Runtime 不允许 Container 配置");
    }
    return {
      backend,
      ...(runtime.python === undefined
        ? {}
        : { python: absolutePath(runtime.python, "Python 路径") }),
    };
  }
  if (runtime.python !== undefined) {
    throw new TypedError("E_VALIDATION", "container Runtime 不允许配置主机 Python 路径");
  }
  return { backend, container: parseContainerRuntime(runtime.container) };
}

export function parseSkillRootConfig(value: unknown): SkillRootConfig {
  const root = objectRecord(value, "Skill Root");
  rejectUnknownKeys(root, ROOT_KEYS, "Skill Root");
  const id = requiredString(root.id, "Skill Root id");
  if (!ID_PATTERN.test(id)) {
    throw new TypedError("E_VALIDATION", "Skill Root id 只允许字母、数字、点、下划线和连字符");
  }
  if (root.scope !== "user" && root.scope !== "workspace") {
    throw new TypedError("E_VALIDATION", "Skill Root scope 必须是 user 或 workspace");
  }
  if (typeof root.enabled !== "boolean") {
    throw new TypedError("E_VALIDATION", "Skill Root enabled 必须是布尔值");
  }
  if (typeof root.priority !== "number" || !Number.isInteger(root.priority)) {
    throw new TypedError("E_VALIDATION", "Skill Root priority 必须是整数");
  }
  if (
    root.trustLevel !== "read-only" &&
    root.trustLevel !== "trusted-local" &&
    root.trustLevel !== "sandboxed"
  ) {
    throw new TypedError(
      "E_VALIDATION",
      "Skill Root trustLevel 必须是 read-only、trusted-local 或 sandboxed",
    );
  }
  return {
    id,
    path: absolutePath(root.path, "Skill Root 路径"),
    scope: root.scope as SkillRootScope,
    enabled: root.enabled,
    priority: root.priority,
    trustLevel: root.trustLevel as SkillTrustLevel,
    runtime: parseRuntime(root.runtime),
  };
}

function readConfig(configFile: string): Record<string, unknown> {
  if (!fs.existsSync(configFile)) return { version: 1 };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(configFile, "utf8")) as unknown;
  } catch {
    throw new TypedError("E_VALIDATION", "现有 config.json 不是合法 JSON，无法更新 Skill Root");
  }
  const config = objectRecord(raw, "config.json");
  if (config.version !== undefined && config.version !== 1) {
    throw new TypedError("E_VALIDATION", "仅支持 version: 1 的 config.json");
  }
  return { ...config, version: 1 };
}

function configuredRoots(config: Record<string, unknown>): SkillRootConfig[] {
  const skills = config.skills;
  if (skills === undefined) return [];
  const skillConfig = objectRecord(skills, "skills");
  if (skillConfig.roots === undefined) return [];
  if (!Array.isArray(skillConfig.roots)) {
    throw new TypedError("E_VALIDATION", "skills.roots 必须是数组");
  }
  return skillConfig.roots.map(parseSkillRootConfig);
}

function rootStatus(rootPath: string): SkillRootView["status"] {
  try {
    if (!fs.statSync(rootPath).isDirectory()) return "unavailable";
    fs.accessSync(rootPath, fs.constants.R_OK);
    return "available";
  } catch {
    return "unavailable";
  }
}

function compareRoots(a: SkillRootConfig, b: SkillRootConfig): number {
  if (a.scope !== b.scope) return a.scope === "workspace" ? -1 : 1;
  if (a.priority !== b.priority) return b.priority - a.priority;
  return a.id.localeCompare(b.id);
}


function configuredRoot(view: SkillRootView): SkillRootConfig {
  return {
    id: view.id,
    path: view.path,
    scope: view.scope,
    enabled: view.enabled,
    priority: view.priority,
    trustLevel: view.trustLevel,
    runtime: { ...view.runtime },
  };
}

export class SkillRootStore {
  constructor(private readonly configFile: string) {}

  list(): SkillRootView[] {
    return configuredRoots(readConfig(this.configFile))
      .sort(compareRoots)
      .map((root) => ({ ...root, status: rootStatus(root.path) }));
  }

  /** Explicit enabled roots only; no environment or agent installation is scanned. */
  listEnabled(): SkillRootConfig[] {
    return this.list()
      .filter((root) => root.enabled)
      .map(configuredRoot);
  }

  save(value: unknown): SkillRootView {
    const root = parseSkillRootConfig(value);
    const config = readConfig(this.configFile);
    const roots = configuredRoots(config);
    const nextRoots = roots.some((item) => item.id === root.id)
      ? roots.map((item) => (item.id === root.id ? root : item))
      : [...roots, root];
    this.write(config, nextRoots);
    return { ...root, status: rootStatus(root.path) };
  }

  delete(idValue: unknown): { ok: true } {
    const id = requiredString(idValue, "Skill Root id");
    const config = readConfig(this.configFile);
    const roots = configuredRoots(config);
    if (!roots.some((root) => root.id === id)) {
      throw new TypedError("E_NOT_FOUND", `Skill Root 不存在: ${id}`);
    }
    this.write(
      config,
      roots.filter((root) => root.id !== id),
    );
    return { ok: true };
  }

  private write(config: Record<string, unknown>, roots: SkillRootConfig[]): void {
    const previousSkills =
      config.skills && typeof config.skills === "object" && !Array.isArray(config.skills)
        ? (config.skills as Record<string, unknown>)
        : {};
    const skills: ApplicationSkillsConfig = { ...previousSkills, roots };
    const validation = validateConfig({ ...config, version: 1, skills });
    if (validation.length > 0) {
      throw new TypedError(
        "E_VALIDATION",
        validation.map((issue) => `${issue.path} ${issue.message}`).join("; "),
      );
    }
    const next: AppConfig = { ...(config as unknown as AppConfig), version: 1, skills };
    fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
    const temporary = `${this.configFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + "\n");
    fs.renameSync(temporary, this.configFile);
  }
}
