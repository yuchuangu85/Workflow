import { createHash, randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import type {
  ApplicationSkillActivationDto,
  ApplicationSkillCatalogEntryDto,
  ApplicationSkillResourceDto,
  ApplicationSkillResourceReadDto,
} from "@jira/shared-ipc";
import { LocalSkillCatalog, type ApplicationSkillRootStoreReader } from "./catalog";

const DEFAULT_MAX_BUNDLE_BYTES = 200 * 1024 * 1024;
const DEFAULT_MAX_FILES = 2048;
const SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  "node_modules",
  "__pycache__",
]);
const SCOPE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type ApplicationSkillActivationErrorCode =
  | "E_SKILL_SOURCE_CHANGED"
  | "E_SKILL_UNSAFE_PATH"
  | "E_SKILL_LIMIT"
  | "E_SKILL_ACTIVATION_NOT_FOUND"
  | "E_SKILL_NOT_FOUND"
  | "E_SKILL_RESOURCE_NOT_FOUND"
  | "E_SKILL_ACTIVATION_FAILED";

/** Stable, caller-visible activation failures. The code deliberately does not include a source path. */
export class ApplicationSkillActivationError extends Error {
  constructor(
    public readonly code: ApplicationSkillActivationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ApplicationSkillActivationError";
  }
}

export interface ApplicationSkillActivationOptions {
  /** Test seam invoked immediately before the source is rescanned for an activation. */
  beforeSnapshot?: (source: string) => void;
  /** Test seam invoked after a complete staging copy but before source verification. */
  afterCopy?: (attempt: number, source: string) => void;
  maxBundleBytes?: number;
}

interface BundleEntry {
  relativePath: string;
  type: "directory" | "file";
  bytes: Buffer;
}

interface Bundle {
  entries: BundleEntry[];
  hash: string;
}

interface ActiveSnapshot {
  root: string;
  resources: Map<string, ApplicationSkillResourceDto>;
}

function pathCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function safeRelativePath(value: string): string | undefined {
  if (!value || path.isAbsolute(value)) return undefined;
  const normalized = path.posix.normalize(value.replaceAll("\\", "/"));
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    return undefined;
  }
  return normalized;
}

function relativePath(root: string, candidate: string): string {
  const relative = path.relative(root, candidate);
  const normalized = safeRelativePath(relative);
  if (!normalized) {
    throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Skill 资源路径越过激活边界");
  }
  return normalized;
}

function updateField(hash: ReturnType<typeof createHash>, value: Buffer): void {
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(value.length, 0);
  hash.update(length);
  hash.update(value);
}

/**
 * The hash format is length-prefixed and sorted, avoiding JSON/key-order,
 * timestamp, absolute-path, and directory traversal dependencies.
 */
function hashBundle(entries: BundleEntry[]): string {
  const hash = createHash("sha256");
  hash.update(Buffer.from("application-skill-bundle-v1\0", "utf8"));
  for (const entry of entries) {
    updateField(hash, Buffer.from(entry.relativePath, "utf8"));
    updateField(hash, Buffer.from(entry.type, "utf8"));
    const length = Buffer.allocUnsafe(8);
    length.writeBigUInt64BE(BigInt(entry.bytes.length), 0);
    hash.update(length);
    hash.update(entry.bytes);
  }
  return hash.digest("hex");
}

function strictText(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function parseFrontmatter(content: string): { name?: string; description?: string; version?: string; instructions: string } {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!match) return { instructions: content };
  const metadata: Record<string, string> = {};
  for (const line of match[1]!.replaceAll("\r\n", "\n").split("\n")) {
    const field = line.match(/^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/);
    if (!field || (field[1] !== "name" && field[1] !== "description" && field[1] !== "version")) continue;
    metadata[field[1]] = field[2]!.trim().replace(/^(["'])(.*)\1$/, "$2");
  }
  return { ...metadata, instructions: content.slice(match[0].length).trim() };
}

function resourceKind(bytes: Buffer): "text" | "artifact" {
  return strictText(bytes) === undefined ? "artifact" : "text";
}

/**
 * A synchronous, filesystem-backed activation boundary. Source directories are
 * read only to create a verified snapshot; all later reads are snapshot-only.
 */
export class ApplicationSkillActivationService {
  private readonly catalog: LocalSkillCatalog;
  private readonly maxBundleBytes: number;
  private readonly activations = new Map<string, ActiveSnapshot>();

  constructor(
    roots: ApplicationSkillRootStoreReader,
    private readonly snapshotsRoot: string,
    private readonly options: ApplicationSkillActivationOptions = {},
  ) {
    this.catalog = new LocalSkillCatalog(roots);
    this.maxBundleBytes = options.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
    this.recoverStagingDirectories();
  }

  /** `list_skills`: discovery metadata only, with no source body or path. */
  listSkills(): ApplicationSkillCatalogEntryDto[] {
    return this.catalog.scan().entries;
  }

  /** `load_skill`: stage, verify, atomically publish, then return manifest-level data. */
  loadSkill(input: { skillId: string; scopeId: string }): ApplicationSkillActivationDto {
    const scopeId = this.validateScopeId(input.scopeId);
    const candidate = this.catalog.loadable().find((entry) => entry.id === input.skillId);
    if (!candidate) {
      throw new ApplicationSkillActivationError("E_SKILL_NOT_FOUND", "Application Skill 不存在或当前不可激活");
    }

    const activationId = randomUUID();
    const skillsRoot = path.join(this.snapshotsRoot, scopeId, "skills");
    const stagingRoot = path.join(skillsRoot, ".staging");
    const finalRoot = path.join(skillsRoot, activationId);
    let attempts = 0;

    try {
      fs.mkdirSync(stagingRoot, { recursive: true });
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        attempts = attempt;
        const staging = path.join(stagingRoot, activationId);
        fs.rmSync(staging, { recursive: true, force: true });
        try {
          this.options.beforeSnapshot?.(candidate.source);
          const before = this.scanBundle(candidate.source);
          this.copyBundle(before, staging);
          this.options.afterCopy?.(attempt, candidate.source);
          const after = this.scanBundle(candidate.source);
          const copied = this.scanBundle(staging);
          if (before.hash !== after.hash || before.hash !== copied.hash) {
            if (attempt === 2) {
              throw new ApplicationSkillActivationError(
                "E_SKILL_SOURCE_CHANGED",
                "Skill 源目录在激活期间持续变化，已停止发布快照",
              );
            }
            continue;
          }
          fs.renameSync(staging, finalRoot);
          const activation = this.activationDto(activationId, candidate, copied, attempts);
          this.activations.set(activationId, {
            root: finalRoot,
            resources: new Map(activation.resources.map((resource) => [resource.path, resource])),
          });
          this.writeAudit({
            activationId,
            rootId: candidate.rootId,
            skillId: candidate.id,
            bundleHash: activation.bundleHash,
            snapshotStatus: "ready",
            attempts,
          });
          return activation;
        } catch (error) {
          if (
            error instanceof ApplicationSkillActivationError &&
            error.code === "E_SKILL_SOURCE_CHANGED" &&
            attempt === 1
          ) {
            continue;
          }
          throw error;
        } finally {
          fs.rmSync(staging, { recursive: true, force: true });
        }
      }
    } catch (error) {
      this.activations.delete(activationId);
      try {
        fs.rmSync(finalRoot, { recursive: true, force: true });
      } catch {
        // Preserve the stable activation failure when cleanup itself is unavailable.
      }
      const normalized =
        error instanceof ApplicationSkillActivationError
          ? error
          : new ApplicationSkillActivationError("E_SKILL_ACTIVATION_FAILED", "Skill 快照激活失败");
      this.writeFailureAudit({
        activationId,
        rootId: candidate.rootId,
        skillId: candidate.id,
        snapshotStatus: "failed",
        attempts,
        errorCode: normalized.code,
      });
      throw normalized;
    }
    throw new ApplicationSkillActivationError("E_SKILL_ACTIVATION_FAILED", "Skill 快照激活失败");
  }

  /** Remove only abandoned staging directories left by an interrupted activation. */
  private recoverStagingDirectories(): void {
    let scopes: fs.Dirent[];
    try {
      scopes = fs.readdirSync(this.snapshotsRoot, { withFileTypes: true });
    } catch {
      return;
    }
    for (const scope of scopes) {
      if (!scope.isDirectory() || scope.isSymbolicLink() || !SCOPE_ID_PATTERN.test(scope.name)) continue;
      const stagingRoot = path.join(this.snapshotsRoot, scope.name, "skills", ".staging");
      try {
        const stat = fs.lstatSync(stagingRoot);
        if (stat.isDirectory() && !stat.isSymbolicLink()) fs.rmSync(stagingRoot, { recursive: true, force: true });
      } catch {
        // Recovery is best effort; a later activation will report a stable failure if its root is unusable.
      }
    }
  }

  /** UI-only activation diagnostic; a unique scope prevents replacing a prior test snapshot. */
  testActivate(skillId: string): ApplicationSkillActivationDto {
    return this.loadSkill({ skillId, scopeId: `test-${randomUUID()}` });
  }

  /** Main-process-only lookup for a declared script in an immutable activation snapshot. */
  readSkillToolEntrypoint(input: { activationId: string; path: string }): string {
    const active = this.activations.get(input.activationId);
    if (!active) {
      throw new ApplicationSkillActivationError("E_SKILL_ACTIVATION_NOT_FOUND", "Skill Activation 不存在或已失效");
    }
    const resourcePath = safeRelativePath(input.path);
    if (!resourcePath || !resourcePath.startsWith("scripts/")) {
      throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Tool Entrypoint 必须位于 scripts/ 目录");
    }
    const resource = active.resources.get(resourcePath);
    if (!resource) {
      throw new ApplicationSkillActivationError("E_SKILL_RESOURCE_NOT_FOUND", "Skill Tool Entrypoint 不存在");
    }
    const target = path.resolve(active.root, ...resourcePath.split("/"));
    if (!target.startsWith(`${path.resolve(active.root)}${path.sep}`)) {
      throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Tool Entrypoint 路径越过快照边界");
    }
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Tool Entrypoint 不是普通快照文件");
    }
    return target;
  }

  /** `read_skill_resource`: resolve only an in-memory published activation and its snapshot. */
  readSkillResource(input: { activationId: string; path: string }): ApplicationSkillResourceReadDto {
    const active = this.activations.get(input.activationId);
    if (!active) {
      throw new ApplicationSkillActivationError("E_SKILL_ACTIVATION_NOT_FOUND", "Skill Activation 不存在或已失效");
    }
    const resourcePath = safeRelativePath(input.path);
    if (!resourcePath) {
      throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Skill 资源路径无效");
    }
    if (resourcePath.startsWith("scripts/")) {
      throw new ApplicationSkillActivationError(
        "E_SKILL_UNSAFE_PATH",
        "脚本源码只能由已授权的 Skill Tool 从快照 Entrypoint 读取",
      );
    }
    const resource = active.resources.get(resourcePath);
    if (!resource) {
      throw new ApplicationSkillActivationError("E_SKILL_RESOURCE_NOT_FOUND", "Skill 资源不存在");
    }
    const target = path.resolve(active.root, ...resourcePath.split("/"));
    if (!target.startsWith(`${path.resolve(active.root)}${path.sep}`)) {
      throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Skill 资源路径越过快照边界");
    }
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Skill 快照资源不是普通文件");
    }
    if (resource.kind === "artifact") {
      return {
        ...resource,
        kind: "artifact",
        handle: `application-skill://${input.activationId}/${encodeURIComponent(resourcePath)}`,
      };
    }
    const content = strictText(fs.readFileSync(target));
    if (content === undefined) {
      throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Skill 快照文本资源已损坏");
    }
    return { ...resource, kind: "text", content };
  }

  private validateScopeId(value: string): string {
    if (!SCOPE_ID_PATTERN.test(value)) {
      throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Skill Activation scope 无效");
    }
    return value;
  }

  private scanBundle(source: string): Bundle {
    let root: string;
    try {
      const rootStat = fs.lstatSync(source);
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("unsafe root");
      root = fs.realpathSync(source);
    } catch {
      throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Skill 源目录不可安全读取");
    }

    const entries: BundleEntry[] = [];
    let totalBytes = 0;
    let files = 0;
    const visit = (directory: string): void => {
      let children: fs.Dirent[];
      try {
        children = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => pathCompare(a.name, b.name));
      } catch {
        throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Skill 源目录无法完整读取");
      }
      for (const child of children) {
        const absolute = path.join(directory, child.name);
        const relative = relativePath(root, absolute);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(absolute);
        } catch {
          throw new ApplicationSkillActivationError("E_SKILL_SOURCE_CHANGED", "Skill 源目录在扫描期间变化");
        }
        if (stat.isSymbolicLink()) {
          throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Skill 不允许符号链接资源");
        }
        if (stat.isDirectory()) {
          if (child.name.startsWith(".") || SKIPPED_DIRECTORIES.has(child.name)) continue;
          entries.push({ relativePath: relative, type: "directory", bytes: Buffer.alloc(0) });
          visit(absolute);
          continue;
        }
        if (!stat.isFile()) {
          throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Skill 仅允许普通文件和目录");
        }
        files += 1;
        if (files > DEFAULT_MAX_FILES) {
          throw new ApplicationSkillActivationError("E_SKILL_LIMIT", "Skill 文件数量超过限制");
        }
        let bytes: Buffer;
        try {
          bytes = fs.readFileSync(absolute);
        } catch {
          throw new ApplicationSkillActivationError("E_SKILL_SOURCE_CHANGED", "Skill 源文件在扫描期间变化");
        }
        totalBytes += bytes.length;
        if (totalBytes > this.maxBundleBytes) {
          throw new ApplicationSkillActivationError("E_SKILL_LIMIT", "Skill Bundle 超过大小限制");
        }
        entries.push({ relativePath: relative, type: "file", bytes });
      }
    };
    visit(root);
    entries.sort((a, b) => pathCompare(a.relativePath, b.relativePath) || pathCompare(a.type, b.type));
    if (!entries.some((entry) => entry.relativePath === "SKILL.md" && entry.type === "file")) {
      throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "Skill 缺少 SKILL.md");
    }
    return { entries, hash: hashBundle(entries) };
  }

  private copyBundle(bundle: Bundle, destination: string): void {
    fs.mkdirSync(destination, { recursive: true });
    for (const entry of bundle.entries) {
      const output = path.join(destination, ...entry.relativePath.split("/"));
      if (entry.type === "directory") {
        fs.mkdirSync(output, { recursive: true });
      } else {
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.writeFileSync(output, entry.bytes, { flag: "wx" });
      }
    }
  }

  private activationDto(
    activationId: string,
    candidate: ApplicationSkillCatalogEntryDto & { source: string },
    bundle: Bundle,
    attempts: number,
  ): ApplicationSkillActivationDto {
    const skillFile = bundle.entries.find((entry) => entry.relativePath === "SKILL.md" && entry.type === "file");
    const document = skillFile ? strictText(skillFile.bytes) : undefined;
    if (document === undefined) {
      throw new ApplicationSkillActivationError("E_SKILL_UNSAFE_PATH", "SKILL.md 必须是 UTF-8 文本");
    }
    const parsed = parseFrontmatter(document);
    const resources: ApplicationSkillResourceDto[] = bundle.entries
      .filter((entry) => entry.type === "file" && entry.relativePath !== "SKILL.md")
      .map((entry) => ({
        path: entry.relativePath,
        bytes: entry.bytes.length,
        kind: resourceKind(entry.bytes),
      }));
    return {
      activationId,
      skillId: candidate.id,
      name: parsed.name || candidate.name,
      description: parsed.description || candidate.description,
      ...(parsed.version ? { version: parsed.version } : {}),
      bundleHash: bundle.hash,
      snapshotStatus: "ready",
      attempts,
      instructions: parsed.instructions,
      resources,
      tools: candidate.tools.map((tool) => ({ ...tool })),
    };
  }

  private writeFailureAudit(record: {
    activationId: string;
    rootId: string;
    skillId: string;
    snapshotStatus: "failed";
    attempts: number;
    errorCode: ApplicationSkillActivationErrorCode;
  }): void {
    try {
      this.writeAudit(record);
    } catch {
      // Failure-audit errors must not replace the activation's stable domain error.
    }
  }

  private writeAudit(record: {
    activationId: string;
    rootId: string;
    skillId: string;
    bundleHash?: string;
    snapshotStatus: "ready" | "failed";
    attempts: number;
    errorCode?: ApplicationSkillActivationErrorCode;
  }): void {
    fs.mkdirSync(this.snapshotsRoot, { recursive: true });
    fs.appendFileSync(
      path.join(this.snapshotsRoot, "activation-audit.jsonl"),
      `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`,
    );
  }
}
