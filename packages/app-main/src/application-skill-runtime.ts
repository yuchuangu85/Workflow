import { createHash, randomUUID } from "crypto";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import type { SkillRootStore, SkillRootView } from "@mx/core-config";
import type {
  ApplicationSkillActivationDto,
  ApplicationSkillCapability,
  ApplicationSkillEnvironmentDto,
  ApplicationSkillEnvironmentProgress,
  ApplicationSkillPythonCheckDto,
  ApplicationSkillTrustGrantDto,
  ApplicationSkillTrustInvalidReason,
  ApplicationSkillTrustStatus,
} from "@mx/shared-ipc";
import { ApplicationSkillActivationService } from "./application-skill-activation";
import { ApplicationSkillCatalog } from "./application-skill-catalog";

const CAPABILITIES: readonly ApplicationSkillCapability[] = ["python", "network", "secrets", "externalProcess"];
const RUNTIME_CACHE_SCHEMA = "application-skill-environment-v1";
const SAFE_ENVIRONMENT_NAMES = [
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "SYSTEMROOT",
  "TMP",
  "TEMP",
  "TMPDIR",
] as const;

export type ApplicationSkillRuntimeErrorCode =
  | "E_SKILL_NOT_FOUND"
  | "E_SKILL_GRANT_REQUIRED"
  | "E_SKILL_GRANT_INVALID"
  | "E_SKILL_PYTHON_NOT_CONFIGURED"
  | "E_SKILL_PYTHON_INVALID"
  | "E_SKILL_RUNTIME_UNAVAILABLE"
  | "E_SKILL_ENVIRONMENT_BUSY"
  | "E_SKILL_ENVIRONMENT_FAILED"
  | "E_SKILL_ENVIRONMENT_REQUIRED";

/** Stable, renderer-safe failures. Messages never interpolate root/interpreter paths or subprocess output. */
export class ApplicationSkillRuntimeError extends Error {
  constructor(
    public readonly code: ApplicationSkillRuntimeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ApplicationSkillRuntimeError";
  }
}

export interface ApplicationSkillCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface ApplicationSkillCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

/** Injection seam for tests. Production commands always use argv, never a shell. */
export type ApplicationSkillCommandRunner = (
  command: string,
  args: string[],
  options?: ApplicationSkillCommandOptions,
) => ApplicationSkillCommandResult;

export interface ApplicationSkillRuntimeOptions {
  runCommand?: ApplicationSkillCommandRunner;
}

interface StoredTrustGrant {
  id: string;
  rootId: string;
  skillId: string;
  rootRealPath: string;
  bundleHash: string;
  capabilities: ApplicationSkillCapability[];
  capabilitiesHash: string;
  trustLevel: SkillRootView["trustLevel"];
  runtimeBackend: SkillRootView["runtime"]["backend"];
  runtimeConfigHash: string;
  interpreter?: string;
  interpreterHash: string;
  grantedAt: string;
  revokedAt?: string;
}

interface StoredTrustGrantsFile {
  version: 1;
  grants: StoredTrustGrant[];
}

interface SkillBinding {
  skillId: string;
  root: SkillRootView;
  rootRealPath: string;
  bundleHash: string;
  capabilities: ApplicationSkillCapability[];
  capabilitiesHash: string;
  runtimeConfigHash: string;
  interpreter?: string;
  interpreterHash: string;
  activation?: ApplicationSkillActivationDto;
}

interface PythonProbe {
  configured: boolean;
  executable: boolean;
  version?: string;
  venvSupported: boolean;
  errorCode?: "E_SKILL_PYTHON_NOT_CONFIGURED" | "E_SKILL_PYTHON_INVALID";
}

/** Main-process execution binding; absolute paths are deliberately not part of renderer IPC DTOs. */
export type ApplicationSkillPreparedExecution =
  | {
      skillId: string;
      rootId: string;
      bundleHash: string;
      backend: "trusted-local";
      activation: ApplicationSkillActivationDto;
      grantedCapabilities: ApplicationSkillCapability[];
      python: string;
    }
  | {
      skillId: string;
      rootId: string;
      bundleHash: string;
      backend: "container";
      activation: ApplicationSkillActivationDto;
      grantedCapabilities: ApplicationSkillCapability[];
      container: NonNullable<SkillRootView["runtime"]["container"]>;
    };

function hash(parts: readonly string[]): string {
  const digest = createHash("sha256");
  for (const part of parts) {
    const value = Buffer.from(part, "utf8");
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(value.length, 0);
    digest.update(length);
    digest.update(value);
  }
  return digest.digest("hex");
}

function normalizedCapabilities(value: readonly ApplicationSkillCapability[]): ApplicationSkillCapability[] {
  const known = new Set<string>(CAPABILITIES);
  const unique = new Set<ApplicationSkillCapability>();
  for (const capability of value) {
    if (!known.has(capability)) {
      throw new ApplicationSkillRuntimeError("E_SKILL_GRANT_INVALID", "Skill Capability 不受支持");
    }
    unique.add(capability);
  }
  return [...unique].sort();
}

function capabilitiesHash(capabilities: readonly ApplicationSkillCapability[]): string {
  return hash(["application-skill-capabilities-v1", ...capabilities]);
}

function interpreterHash(interpreter: string | undefined): string {
  return hash(["application-skill-interpreter-v1", interpreter ?? ""]);
}

function runtimeConfigHash(runtime: SkillRootView["runtime"]): string {
  return hash([
    "application-skill-runtime-config-v1",
    runtime.backend,
    runtime.python ?? "",
    runtime.container?.engine ?? "",
    runtime.container?.image ?? "",
    runtime.container?.network ?? "",
  ]);
}

function restrictedEnvironment(): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of SAFE_ENVIRONMENT_NAMES) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

function defaultCommandRunner(
  command: string,
  args: string[],
  options: ApplicationSkillCommandOptions = {},
): ApplicationSkillCommandResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: "utf8",
    env: options.env ?? restrictedEnvironment(),
    shell: false,
    windowsHide: true,
  });
  return {
    status: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
  };
}

function outputVersion(stdout: string, stderr: string): string | undefined {
  return `${stdout}\n${stderr}`.match(/Python\s+(\d+\.\d+\.\d+)/i)?.[1];
}

function environmentPython(environment: string): string {
  return process.platform === "win32"
    ? path.join(environment, "Scripts", "python.exe")
    : path.join(environment, "bin", "python");
}

function errorCode(error: unknown): string | undefined {
  return error instanceof ApplicationSkillRuntimeError ? error.code : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stableGrant(value: unknown): value is StoredTrustGrant {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.rootId === "string" &&
    typeof value.skillId === "string" &&
    typeof value.rootRealPath === "string" &&
    typeof value.bundleHash === "string" &&
    Array.isArray(value.capabilities) &&
    value.capabilities.every((capability) => typeof capability === "string" && CAPABILITIES.includes(capability as ApplicationSkillCapability)) &&
    typeof value.capabilitiesHash === "string" &&
    (value.trustLevel === "read-only" || value.trustLevel === "trusted-local" || value.trustLevel === "sandboxed") &&
    (value.runtimeBackend === "trusted-local" || value.runtimeBackend === "container") &&
    typeof value.runtimeConfigHash === "string" &&
    (value.interpreter === undefined || typeof value.interpreter === "string") &&
    typeof value.interpreterHash === "string" &&
    typeof value.grantedAt === "string" &&
    (value.revokedAt === undefined || typeof value.revokedAt === "string")
  );
}

/**
 * Durable Trust Grant and Python-environment preparation boundary.
 * It snapshots a Skill before hashing/reading requirements, but never executes Skill scripts.
 */
export class ApplicationSkillRuntimeService {
  private readonly catalog: ApplicationSkillCatalog;
  private readonly activations: ApplicationSkillActivationService;
  private readonly runCommand: ApplicationSkillCommandRunner;

  constructor(
    private readonly roots: SkillRootStore,
    private readonly snapshotsRoot: string,
    private readonly grantsFile: string,
    private readonly environmentsRoot: string,
    options: ApplicationSkillRuntimeOptions = {},
  ) {
    this.catalog = new ApplicationSkillCatalog(roots);
    this.activations = new ApplicationSkillActivationService(roots, snapshotsRoot);
    this.runCommand = options.runCommand ?? defaultCommandRunner;
  }

  review(input: { skillId: string; capabilities: readonly ApplicationSkillCapability[] }): ApplicationSkillTrustGrantDto {
    const capabilities = normalizedCapabilities(input.capabilities);
    const grant = this.findGrant(input.skillId);
    try {
      const binding = this.currentBinding(input.skillId, capabilities, true);
      const reasons = grant ? this.invalidReasons(grant, binding) : [];
      const status: ApplicationSkillTrustStatus = !grant
        ? "missing"
        : grant.revokedAt
          ? "revoked"
          : reasons.length > 0
            ? "invalid"
            : "active";
      return this.grantDto(binding, status, status === "invalid" ? reasons : status === "revoked" ? ["revoked"] : []);
    } catch (error) {
      if (!grant) throw error;
      return this.storedGrantDto(grant, grant.revokedAt ? "revoked" : "invalid", grant.revokedAt ? ["revoked"] : ["skill_unavailable"]);
    }
  }

  grant(input: { skillId: string; capabilities: readonly ApplicationSkillCapability[] }): ApplicationSkillTrustGrantDto {
    const binding = this.currentBinding(input.skillId, normalizedCapabilities(input.capabilities), true);
    const next: StoredTrustGrant = {
      id: randomUUID(),
      rootId: binding.root.id,
      skillId: binding.skillId,
      rootRealPath: binding.rootRealPath,
      bundleHash: binding.bundleHash,
      capabilities: binding.capabilities,
      capabilitiesHash: binding.capabilitiesHash,
      trustLevel: binding.root.trustLevel,
      runtimeBackend: binding.root.runtime.backend,
      runtimeConfigHash: binding.runtimeConfigHash,
      ...(binding.interpreter ? { interpreter: binding.interpreter } : {}),
      interpreterHash: binding.interpreterHash,
      grantedAt: new Date().toISOString(),
    };
    const existing = this.readGrants().filter((grant) => grant.skillId !== binding.skillId);
    this.writeGrants([...existing, next]);
    this.writeAudit({ event: "grant", rootId: next.rootId, skillId: next.skillId, bundleHash: next.bundleHash });
    return this.grantDto(binding, "active", []);
  }

  revoke(input: { skillId: string }): ApplicationSkillTrustGrantDto {
    const grant = this.findGrant(input.skillId);
    if (!grant) {
      throw new ApplicationSkillRuntimeError("E_SKILL_GRANT_REQUIRED", "Application Skill 尚未获得 Trust Grant");
    }
    const revoked: StoredTrustGrant = { ...grant, revokedAt: new Date().toISOString() };
    this.writeGrants(this.readGrants().map((item) => (item.skillId === input.skillId ? revoked : item)));
    this.writeAudit({ event: "revoke", rootId: revoked.rootId, skillId: revoked.skillId, bundleHash: revoked.bundleHash });
    return this.storedGrantDto(revoked, "revoked", ["revoked"]);
  }

  checkPython(input: { skillId: string }): ApplicationSkillPythonCheckDto {
    const binding = this.currentBinding(input.skillId, [], false);
    const probe = this.probePython(binding.interpreter);
    return {
      skillId: binding.skillId,
      ...probe,
    };
  }

  /**
   * Resolve one explicit Tool execution binding. It never invokes venv/pip or
   * pulls an image, so an Agent Run cannot silently install or downgrade a Runtime.
   */
  preparedExecution(input: { skillId: string }): ApplicationSkillPreparedExecution {
    const grant = this.findGrant(input.skillId);
    if (!grant || grant.revokedAt) {
      throw new ApplicationSkillRuntimeError("E_SKILL_GRANT_REQUIRED", "执行 Tool 前需要有效的 Trust Grant");
    }
    if (!grant.capabilities.includes("python")) {
      throw new ApplicationSkillRuntimeError("E_SKILL_GRANT_INVALID", "Trust Grant 未包含 Python 能力");
    }
    const binding = this.currentBinding(input.skillId, grant.capabilities, true);
    if (this.invalidReasons(grant, binding).length > 0) {
      throw new ApplicationSkillRuntimeError("E_SKILL_GRANT_INVALID", "Trust Grant 已失效，需重新授权");
    }
    if (binding.root.runtime.backend === "container") {
      if (process.platform === "win32") {
        throw new ApplicationSkillRuntimeError(
          "E_SKILL_RUNTIME_UNAVAILABLE",
          "Windows v1 不支持 sandboxed Container Runtime",
        );
      }
      if (binding.root.trustLevel !== "sandboxed" || !binding.root.runtime.container) {
        throw new ApplicationSkillRuntimeError(
          "E_SKILL_RUNTIME_UNAVAILABLE",
          "当前 Runtime 没有可证明的 sandboxed Container 执行器",
        );
      }
      return {
        skillId: binding.skillId,
        rootId: binding.root.id,
        bundleHash: binding.bundleHash,
        backend: "container",
        activation: binding.activation!,
        grantedCapabilities: [...grant.capabilities],
        container: { ...binding.root.runtime.container },
      };
    }
    if (binding.root.trustLevel !== "trusted-local") {
      throw new ApplicationSkillRuntimeError(
        "E_SKILL_RUNTIME_UNAVAILABLE",
        "当前 Runtime 没有可用的本地 Python Tool 执行器",
      );
    }
    const python = this.requirePython(binding.interpreter);
    const requirements = this.requirements(binding.activation!);
    const key = this.environmentKey(binding, python.version, requirements.hash);
    const directory = path.join(this.environmentsRoot, key);
    if (!this.cacheReady(directory, key, binding, python.version, requirements.hash)) {
      throw new ApplicationSkillRuntimeError("E_SKILL_ENVIRONMENT_REQUIRED", "请先显式准备当前 Skill 的 Python 环境");
    }
    return {
      skillId: binding.skillId,
      rootId: binding.root.id,
      bundleHash: binding.bundleHash,
      backend: "trusted-local",
      activation: binding.activation!,
      grantedCapabilities: [...grant.capabilities],
      python: environmentPython(path.join(directory, "venv")),
    };
  }

  /** Only the tool runner receives a private snapshot path after it has resolved a declared Tool. */
  toolEntrypoint(activationId: string, entry: string): string {
    return this.activations.readSkillToolEntrypoint({ activationId, path: entry });
  }

  prepareEnvironment(input: { skillId: string }): ApplicationSkillEnvironmentDto {
    let binding: SkillBinding | undefined;
    let key = "";
    let lockPath = "";
    let lockCreated = false;
    let staging = "";
    const progress: ApplicationSkillEnvironmentProgress[] = [];
    try {
      const grant = this.findGrant(input.skillId);
      if (!grant || grant.revokedAt) {
        throw new ApplicationSkillRuntimeError("E_SKILL_GRANT_REQUIRED", "准备 Python 环境前需要有效的 Trust Grant");
      }
      if (!grant.capabilities.includes("python")) {
        throw new ApplicationSkillRuntimeError("E_SKILL_GRANT_INVALID", "Trust Grant 未包含 Python 能力");
      }
      binding = this.currentBinding(input.skillId, grant.capabilities, true);
      const reasons = this.invalidReasons(grant, binding);
      if (reasons.length > 0) {
        throw new ApplicationSkillRuntimeError("E_SKILL_GRANT_INVALID", "Trust Grant 已失效，需重新授权");
      }
      if (binding.root.trustLevel !== "trusted-local" || binding.root.runtime.backend !== "trusted-local") {
        throw new ApplicationSkillRuntimeError(
          "E_SKILL_RUNTIME_UNAVAILABLE",
          "当前 Runtime 没有可用的本地 Python 环境执行器",
        );
      }

      progress.push("checking_python");
      const python = this.requirePython(binding.interpreter);
      const requirements = this.requirements(binding.activation!);
      key = this.environmentKey(binding, python.version, requirements.hash);
      const finalDirectory = path.join(this.environmentsRoot, key);
      if (this.cacheReady(finalDirectory, key, binding, python.version, requirements.hash)) {
        this.writeAudit({ event: "prepare_environment_cached", rootId: binding.root.id, skillId: binding.skillId, bundleHash: binding.bundleHash, key });
        return { skillId: binding.skillId, key, state: "ready", cached: true, progress: [...progress, "ready"] };
      }

      const locksRoot = path.join(this.environmentsRoot, ".locks");
      lockPath = path.join(locksRoot, `${key}.lock`);
      fs.mkdirSync(locksRoot, { recursive: true });
      try {
        fs.mkdirSync(lockPath);
        lockCreated = true;
      } catch (error) {
        if (isRecord(error) && error.code === "EEXIST") {
          throw new ApplicationSkillRuntimeError("E_SKILL_ENVIRONMENT_BUSY", "Python 环境正在由另一项操作准备");
        }
        throw new ApplicationSkillRuntimeError("E_SKILL_ENVIRONMENT_FAILED", "无法创建 Python 环境写入锁");
      }

      fs.rmSync(finalDirectory, { recursive: true, force: true });
      staging = path.join(this.environmentsRoot, ".staging", `${key}.${process.pid}.${randomUUID()}`);
      fs.mkdirSync(staging, { recursive: true });
      const environment = path.join(staging, "venv");

      progress.push("creating_venv");
      this.command(binding.interpreter!, ["-m", "venv", environment], "创建 Python venv 失败", "E_SKILL_ENVIRONMENT_FAILED");
      if (!fs.existsSync(environmentPython(environment))) {
        throw new ApplicationSkillRuntimeError("E_SKILL_ENVIRONMENT_FAILED", "Python venv 未生成可执行解释器");
      }

      if (requirements.content !== undefined) {
        progress.push("installing_offline");
        const requirementsFile = path.join(staging, "requirements.txt");
        fs.writeFileSync(requirementsFile, requirements.content, { mode: 0o600 });
        this.command(
          environmentPython(environment),
          ["-m", "pip", "install", "--no-index", "--require-hashes", "-r", requirementsFile],
          "离线安装固定 requirements 失败",
          "E_SKILL_ENVIRONMENT_FAILED",
        );
      }

      const metadata = {
        schema: RUNTIME_CACHE_SCHEMA,
        state: "ready",
        key,
        skillId: binding.skillId,
        rootId: binding.root.id,
        bundleHash: binding.bundleHash,
        requirementsHash: requirements.hash,
        runtimeBackend: binding.root.runtime.backend,
        interpreterHash: binding.interpreterHash,
        pythonVersion: python.version,
      };
      fs.writeFileSync(path.join(staging, "environment.json"), `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
      fs.renameSync(staging, finalDirectory);
      staging = "";
      progress.push("ready");
      this.writeAudit({ event: "prepare_environment", rootId: binding.root.id, skillId: binding.skillId, bundleHash: binding.bundleHash, key });
      return { skillId: binding.skillId, key, state: "ready", cached: false, progress };
    } catch (error) {
      const code = errorCode(error);
      if (binding) {
        this.writeAudit({ event: "prepare_environment_failed", rootId: binding.root.id, skillId: binding.skillId, bundleHash: binding.bundleHash, key: key || undefined, errorCode: code });
      }
      if (error instanceof ApplicationSkillRuntimeError) throw error;
      throw new ApplicationSkillRuntimeError("E_SKILL_ENVIRONMENT_FAILED", "准备 Python 环境失败");
    } finally {
      if (staging) fs.rmSync(staging, { recursive: true, force: true });
      if (lockCreated) fs.rmSync(lockPath, { recursive: true, force: true });
    }
  }

  private currentBinding(
    requestedSkillId: string,
    requestedCapabilities: readonly ApplicationSkillCapability[],
    activate: boolean,
  ): SkillBinding {
    const candidate = this.catalog.loadable().find((item) => item.id === requestedSkillId);
    const root = this.roots.list().find((item) => item.id === candidate?.rootId);
    if (!candidate || !root || !root.enabled || root.status !== "available") {
      throw new ApplicationSkillRuntimeError("E_SKILL_NOT_FOUND", "Application Skill 不存在或当前不可用");
    }
    let rootRealPath: string;
    try {
      rootRealPath = fs.realpathSync(root.path);
    } catch {
      throw new ApplicationSkillRuntimeError("E_SKILL_NOT_FOUND", "Application Skill Root 不可用");
    }
    const capabilities = normalizedCapabilities(requestedCapabilities);
    const activation = activate
      ? this.activations.loadSkill({ skillId: requestedSkillId, scopeId: `runtime-${randomUUID()}` })
      : undefined;
    return {
      skillId: candidate.id,
      root,
      rootRealPath,
      bundleHash: activation?.bundleHash ?? "",
      capabilities,
      capabilitiesHash: capabilitiesHash(capabilities),
      runtimeConfigHash: runtimeConfigHash(root.runtime),
      ...(root.runtime.python ? { interpreter: root.runtime.python } : {}),
      interpreterHash: interpreterHash(root.runtime.python),
      ...(activation ? { activation } : {}),
    };
  }

  private invalidReasons(grant: StoredTrustGrant, binding: SkillBinding): ApplicationSkillTrustInvalidReason[] {
    const reasons: ApplicationSkillTrustInvalidReason[] = [];
    if (grant.rootRealPath !== binding.rootRealPath) reasons.push("root_path_changed");
    if (grant.bundleHash !== binding.bundleHash) reasons.push("bundle_changed");
    if (grant.capabilitiesHash !== binding.capabilitiesHash) reasons.push("capabilities_changed");
    if (grant.runtimeBackend !== binding.root.runtime.backend) reasons.push("runtime_backend_changed");
    if (grant.runtimeConfigHash !== binding.runtimeConfigHash) reasons.push("runtime_config_changed");
    if (grant.interpreterHash !== binding.interpreterHash || grant.interpreter !== binding.interpreter) reasons.push("interpreter_changed");
    if (grant.trustLevel !== binding.root.trustLevel) reasons.push("trust_level_changed");
    return reasons;
  }

  private grantDto(
    binding: SkillBinding,
    trustStatus: ApplicationSkillTrustStatus,
    invalidReasons: ApplicationSkillTrustInvalidReason[],
  ): ApplicationSkillTrustGrantDto {
    return {
      skillId: binding.skillId,
      rootId: binding.root.id,
      trustLevel: binding.root.trustLevel,
      trustStatus,
      bundleHash: binding.bundleHash,
      capabilities: [...binding.capabilities],
      capabilitiesHash: binding.capabilitiesHash,
      runtimeBackend: binding.root.runtime.backend,
      invalidReasons,
    };
  }

  private storedGrantDto(
    grant: StoredTrustGrant,
    trustStatus: ApplicationSkillTrustStatus,
    invalidReasons: ApplicationSkillTrustInvalidReason[],
  ): ApplicationSkillTrustGrantDto {
    return {
      skillId: grant.skillId,
      rootId: grant.rootId,
      trustLevel: grant.trustLevel,
      trustStatus,
      bundleHash: grant.bundleHash,
      capabilities: [...grant.capabilities],
      capabilitiesHash: grant.capabilitiesHash,
      runtimeBackend: grant.runtimeBackend,
      invalidReasons,
    };
  }

  private probePython(interpreter: string | undefined): PythonProbe {
    if (!interpreter) {
      return { configured: false, executable: false, venvSupported: false, errorCode: "E_SKILL_PYTHON_NOT_CONFIGURED" };
    }
    try {
      const stat = fs.lstatSync(interpreter);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("unsafe interpreter");
      fs.accessSync(interpreter, fs.constants.X_OK);
    } catch {
      return { configured: true, executable: false, venvSupported: false, errorCode: "E_SKILL_PYTHON_INVALID" };
    }
    const versionCheck = this.runCommand(interpreter, ["--version"], { env: restrictedEnvironment() });
    const version = versionCheck.status === 0 ? outputVersion(versionCheck.stdout, versionCheck.stderr) : undefined;
    if (!version) return { configured: true, executable: false, venvSupported: false, errorCode: "E_SKILL_PYTHON_INVALID" };
    const venvCheck = this.runCommand(interpreter, ["-m", "venv", "--help"], { env: restrictedEnvironment() });
    return {
      configured: true,
      executable: true,
      version,
      venvSupported: venvCheck.status === 0,
      ...(venvCheck.status === 0 ? {} : { errorCode: "E_SKILL_PYTHON_INVALID" as const }),
    };
  }

  private requirePython(interpreter: string | undefined): { version: string } {
    const probe = this.probePython(interpreter);
    if (!probe.configured) {
      throw new ApplicationSkillRuntimeError("E_SKILL_PYTHON_NOT_CONFIGURED", "Skill Root 未配置 Python Interpreter");
    }
    if (!probe.executable || !probe.version || !probe.venvSupported) {
      throw new ApplicationSkillRuntimeError("E_SKILL_PYTHON_INVALID", "Python Interpreter 不可执行或不支持 venv");
    }
    return { version: probe.version };
  }

  private requirements(activation: ApplicationSkillActivationDto): { content?: string; hash: string } {
    if (!activation.resources.some((resource) => resource.path === "requirements.txt")) {
      return { hash: hash(["application-skill-requirements-v1", "none"]) };
    }
    const resource = this.activations.readSkillResource({ activationId: activation.activationId, path: "requirements.txt" });
    if (resource.kind !== "text") {
      throw new ApplicationSkillRuntimeError("E_SKILL_ENVIRONMENT_FAILED", "requirements.txt 必须是 UTF-8 文本");
    }
    const content = resource.content;
    const hasUnpinnedRequirement = content
      .split(/\r?\n/)
      .some((line) => line.trim() && !line.trim().startsWith("#") && !line.includes("--hash=sha256:"));
    if (hasUnpinnedRequirement) {
      throw new ApplicationSkillRuntimeError("E_SKILL_ENVIRONMENT_FAILED", "requirements.txt 必须为每项依赖提供 SHA-256 hash");
    }
    return { content, hash: hash(["application-skill-requirements-v1", content]) };
  }

  private environmentKey(binding: SkillBinding, version: string, requirementsHash: string): string {
    return hash([
      RUNTIME_CACHE_SCHEMA,
      binding.bundleHash,
      requirementsHash,
      binding.root.runtime.backend,
      binding.interpreterHash,
      version,
    ]);
  }

  private cacheReady(
    directory: string,
    key: string,
    binding: SkillBinding,
    pythonVersion: string,
    requirementsHash: string,
  ): boolean {
    try {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      const raw = JSON.parse(fs.readFileSync(path.join(directory, "environment.json"), "utf8")) as unknown;
      if (!isRecord(raw)) return false;
      return (
        raw.schema === RUNTIME_CACHE_SCHEMA &&
        raw.state === "ready" &&
        raw.key === key &&
        raw.skillId === binding.skillId &&
        raw.rootId === binding.root.id &&
        raw.bundleHash === binding.bundleHash &&
        raw.requirementsHash === requirementsHash &&
        raw.runtimeBackend === binding.root.runtime.backend &&
        raw.interpreterHash === binding.interpreterHash &&
        raw.pythonVersion === pythonVersion &&
        fs.existsSync(environmentPython(path.join(directory, "venv")))
      );
    } catch {
      return false;
    }
  }

  private command(
    command: string,
    args: string[],
    message: string,
    code: "E_SKILL_ENVIRONMENT_FAILED",
  ): void {
    const result = this.runCommand(command, args, { env: restrictedEnvironment() });
    if (result.status !== 0) throw new ApplicationSkillRuntimeError(code, message);
  }

  private findGrant(skillId: string): StoredTrustGrant | undefined {
    return this.readGrants().find((grant) => grant.skillId === skillId);
  }

  private readGrants(): StoredTrustGrant[] {
    if (!fs.existsSync(this.grantsFile)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.grantsFile, "utf8")) as unknown;
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.grants)) return [];
      return parsed.grants.filter(stableGrant).map((grant) => ({ ...grant, capabilities: normalizedCapabilities(grant.capabilities as ApplicationSkillCapability[]) }));
    } catch {
      return [];
    }
  }

  private writeGrants(grants: StoredTrustGrant[]): void {
    const document: StoredTrustGrantsFile = { version: 1, grants };
    fs.mkdirSync(path.dirname(this.grantsFile), { recursive: true });
    const temporary = `${this.grantsFile}.${process.pid}.${randomUUID()}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, this.grantsFile);
  }

  private writeAudit(record: {
    event: "grant" | "revoke" | "prepare_environment" | "prepare_environment_cached" | "prepare_environment_failed";
    rootId: string;
    skillId: string;
    bundleHash: string;
    key?: string;
    errorCode?: string;
  }): void {
    fs.mkdirSync(this.snapshotsRoot, { recursive: true });
    fs.appendFileSync(
      path.join(this.snapshotsRoot, "application-skill-runtime-audit.jsonl"),
      `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`,
      { mode: 0o600 },
    );
  }
}
