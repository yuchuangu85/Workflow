import * as fs from "fs";
import * as path from "path";
import type { SkillRootView } from "@jira/core-config";
import type {
  ApplicationSkillCapability,
  ApplicationSkillCatalogDto,
  ApplicationSkillCatalogEntryDto,
  ApplicationSkillCatalogRootDto,
  ApplicationSkillCompatibility,
  ApplicationSkillJsonSchema,
  ApplicationSkillResourceSummaryDto,
  ApplicationSkillToolDto,
} from "@jira/shared-ipc";
import { applicationSkillSchemaError } from "./schema";

/** Explicit Root configuration is the only local discovery authority. */
export interface ApplicationSkillRootStoreReader {
  list(): SkillRootView[];
}

export interface ApplicationSkillCatalogOptions {
  maxDepth?: number;
  maxDirectories?: number;
  maxFiles?: number;
  maxSkillBytes?: number;
  maxReferenceFileBytes?: number;
  maxReferenceBytes?: number;
  maxAssetFileBytes?: number;
  maxBundleBytes?: number;
}

const SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  "node_modules",
  "__pycache__",
]);
const STANDARD_SKILL_NAME = /^(?!-)(?!.*--)[a-z0-9-]{1,64}(?<!-)$/;
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const TOOL_CAPABILITIES: readonly ApplicationSkillCapability[] = [
  "python",
  "network",
  "secrets",
  "externalProcess",
];
const DEFAULT_OPTIONS: Required<ApplicationSkillCatalogOptions> = {
  maxDepth: 4,
  maxDirectories: 2048,
  maxFiles: 2048,
  maxSkillBytes: 512 * 1024,
  maxReferenceFileBytes: 1024 * 1024,
  maxReferenceBytes: 8 * 1024 * 1024,
  maxAssetFileBytes: 50 * 1024 * 1024,
  maxBundleBytes: 200 * 1024 * 1024,
};

interface PackageInspection {
  entry: ApplicationSkillCatalogEntryDto;
}

interface ResourceCollection {
  resources: ApplicationSkillResourceSummaryDto;
  files: Set<string>;
  errors: string[];
}

interface ParsedSkillDocument {
  name: string;
  description: string;
  error?: string;
}

function posixPath(value: string): string {
  return value.split(path.sep).join("/");
}

function relativeWithin(root: string, candidate: string): string | undefined {
  const relative = path.relative(root, candidate);
  if (relative === "") return ".";
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return undefined;
  }
  // A normalized, case-folded prefix check closes the mismatch on case-insensitive filesystems.
  const foldedRoot = path.resolve(root).toLocaleLowerCase();
  const foldedCandidate = path.resolve(candidate).toLocaleLowerCase();
  if (!foldedCandidate.startsWith(`${foldedRoot}${path.sep}`)) return undefined;
  return posixPath(relative);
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

function compareRoots(a: SkillRootView, b: SkillRootView): number {
  if (a.scope !== b.scope) return a.scope === "workspace" ? -1 : 1;
  if (a.priority !== b.priority) return b.priority - a.priority;
  return a.id.localeCompare(b.id);
}

function compareEntries(
  a: ApplicationSkillCatalogEntryDto,
  b: ApplicationSkillCatalogEntryDto,
): number {
  if (a.rootScope !== b.rootScope) return a.rootScope === "workspace" ? -1 : 1;
  if (a.rootPriority !== b.rootPriority) return b.rootPriority - a.rootPriority;
  return (
    a.rootId.localeCompare(b.rootId) ||
    a.skillId.localeCompare(b.skillId) ||
    a.id.localeCompare(b.id)
  );
}

function emptyResources(): ApplicationSkillResourceSummaryDto {
  return {
    files: 0,
    totalBytes: 0,
    skillBytes: 0,
    scripts: 0,
    references: 0,
    assets: 0,
    toolEntrypoints: 0,
  };
}

function parseScalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

/** Reads only the two standard identity fields, including YAML folded/literal scalars. */
function parseSkillDocument(content: string): ParsedSkillDocument {
  if (!content.startsWith("---\n") && !content.startsWith("---\r\n")) {
    return { name: "", description: "" };
  }
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  let closingIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---") {
      closingIndex = index;
      break;
    }
  }
  if (closingIndex < 0)
    return { name: "", description: "", error: "SKILL.md YAML frontmatter 未闭合" };

  const fields = new Map<string, string>();
  for (let index = 1; index < closingIndex; index += 1) {
    const match = lines[index]!.match(/^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/);
    if (!match || (match[1] !== "name" && match[1] !== "description")) continue;
    const value = match[2] ?? "";
    if (/^[>|][+-]?$/.test(value.trim())) {
      const folded = value.trim().startsWith(">");
      const block: string[] = [];
      while (index + 1 < closingIndex && /^\s+/.test(lines[index + 1]!)) {
        index += 1;
        block.push(lines[index]!.trim());
      }
      fields.set(match[1], (folded ? block.join(" ") : block.join("\n")).trim());
    } else {
      fields.set(match[1], parseScalar(value));
    }
  }
  return { name: fields.get("name") ?? "", description: fields.get("description") ?? "" };
}

function collectResources(
  skillDirectory: string,
  options: Required<ApplicationSkillCatalogOptions>,
): ResourceCollection {
  const resources = emptyResources();
  const files = new Set<string>();
  const errors: string[] = [];
  const root = fs.realpathSync(skillDirectory);
  let referenceBytes = 0;

  const visit = (directory: string): void => {
    let directoryEntries: fs.Dirent[];
    try {
      directoryEntries = fs
        .readdirSync(directory, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      errors.push(`无法读取资源目录: ${relativeWithin(root, directory) ?? "."}`);
      return;
    }
    for (const item of directoryEntries) {
      const absolute = path.join(directory, item.name);
      const relative = relativeWithin(root, absolute);
      if (!relative || relative === ".") {
        errors.push(`资源路径越过 Skill 边界: ${item.name}`);
        continue;
      }
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absolute);
      } catch {
        errors.push(`无法读取资源: ${relative}`);
        continue;
      }
      if (stat.isSymbolicLink()) {
        errors.push(`不允许符号链接资源: ${relative}`);
        continue;
      }
      if (stat.isDirectory()) {
        if (!item.name.startsWith(".") && !SKIPPED_DIRECTORIES.has(item.name)) visit(absolute);
        continue;
      }
      if (!stat.isFile()) continue;
      if (files.size >= options.maxFiles) {
        errors.push(`Skill 文件数量超过 ${options.maxFiles} 上限`);
        return;
      }
      if (relative === "SKILL.md" && stat.size > options.maxSkillBytes) {
        errors.push(`SKILL.md 超过 ${options.maxSkillBytes} 字节限制`);
      }
      if (relative.startsWith("references/")) {
        resources.references += 1;
        referenceBytes += stat.size;
        if (stat.size > options.maxReferenceFileBytes) {
          errors.push(`reference 文件超过 ${options.maxReferenceFileBytes} 字节限制: ${relative}`);
        }
        if (referenceBytes > options.maxReferenceBytes) {
          errors.push(`reference 总大小超过 ${options.maxReferenceBytes} 字节限制`);
        }
      }
      if (relative.startsWith("assets/")) {
        resources.assets += 1;
        if (stat.size > options.maxAssetFileBytes) {
          errors.push(`asset 文件超过 ${options.maxAssetFileBytes} 字节限制: ${relative}`);
        }
      }
      if (relative.startsWith("scripts/")) resources.scripts += 1;
      resources.files += 1;
      resources.totalBytes += stat.size;
      if (resources.totalBytes > options.maxBundleBytes) {
        errors.push(`Skill 资源总大小超过 ${options.maxBundleBytes} 字节限制`);
      }
      files.add(relative);
    }
  };

  visit(root);
  try {
    resources.skillBytes = fs.lstatSync(path.join(root, "SKILL.md")).size;
  } catch {
    // The package inspection will report a non-readable SKILL.md separately.
  }
  return { resources, files, errors };
}

function parseManifest(
  skillDirectory: string,
  files: Set<string>,
  requireExecutableSchemas: boolean,
): { tools: ApplicationSkillToolDto[]; legacyToolDeclarations: boolean; error?: string } {
  if (!files.has("skill.json")) return { tools: [], legacyToolDeclarations: false };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(path.join(skillDirectory, "skill.json"), "utf8")) as unknown;
  } catch {
    return { tools: [], legacyToolDeclarations: false, error: "skill.json 不是合法 JSON" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { tools: [], legacyToolDeclarations: false, error: "skill.json 必须是对象" };
  }
  const manifest = raw as Record<string, unknown>;
  if (manifest.schemaVersion !== 1)
    return { tools: [], legacyToolDeclarations: false, error: "skill.json schemaVersion 必须为 1" };
  if (manifest.tools === undefined) return { tools: [], legacyToolDeclarations: false };
  if (!Array.isArray(manifest.tools))
    return { tools: [], legacyToolDeclarations: false, error: "skill.json tools 必须是数组" };
  if (!requireExecutableSchemas) {
    return { tools: [], legacyToolDeclarations: manifest.tools.length > 0 };
  }

  const names = new Set<string>();
  const tools: ApplicationSkillToolDto[] = [];
  for (const rawTool of manifest.tools) {
    if (!rawTool || typeof rawTool !== "object" || Array.isArray(rawTool)) {
      return { tools: [], legacyToolDeclarations: false, error: "skill.json Tool 必须是对象" };
    }
    const tool = rawTool as Record<string, unknown>;
    if (typeof tool.name !== "string" || !TOOL_NAME.test(tool.name)) {
      return { tools: [], legacyToolDeclarations: false, error: "skill.json Tool name 不合法" };
    }
    if (typeof tool.description !== "string" || !tool.description.trim()) {
      return {
        tools: [],
        legacyToolDeclarations: false,
        error: "skill.json Tool description 必须为非空字符串",
      };
    }
    if (typeof tool.entry !== "string")
      return {
        tools: [],
        legacyToolDeclarations: false,
        error: "skill.json Tool entry 必须是字符串",
      };
    const entry = safeRelativePath(tool.entry);
    if (!entry || !entry.startsWith("scripts/")) {
      return {
        tools: [],
        legacyToolDeclarations: false,
        error: "skill.json Tool entry 必须是 scripts/ 下的相对路径",
      };
    }
    if (!files.has(entry)) {
      return {
        tools: [],
        legacyToolDeclarations: false,
        error: `skill.json Tool entry 不存在、不是普通文件或大小写不匹配: ${entry}`,
      };
    }
    if (tool.runtime !== undefined && !["python", "node", "shell"].includes(tool.runtime as string)) {
      return {
        tools: [], legacyToolDeclarations: false,
        error: "skill.json Tool runtime 必须是 python、node 或 shell",
      };
    }
    if (
      tool.args !== undefined &&
      (!Array.isArray(tool.args) || tool.args.some((arg) => typeof arg !== "string" || arg.includes("\0")))
    ) {
      return {
        tools: [], legacyToolDeclarations: false,
        error: "skill.json Tool args 必须是不含 NUL 的字符串数组",
      };
    }
    if (tool.inputMode !== undefined && !["json-envelope", "json", "none"].includes(tool.inputMode as string)) {
      return { tools: [], legacyToolDeclarations: false, error: "skill.json Tool inputMode 无效" };
    }
    if (tool.outputMode !== undefined && !["json-envelope", "json", "text"].includes(tool.outputMode as string)) {
      return { tools: [], legacyToolDeclarations: false, error: "skill.json Tool outputMode 无效" };
    }
    const inputSchemaError = applicationSkillSchemaError(tool.inputSchema);
    if (inputSchemaError)
      return {
        tools: [],
        legacyToolDeclarations: false,
        error: `skill.json Tool inputSchema 无效: ${inputSchemaError}`,
      };
    const outputSchemaError = applicationSkillSchemaError(tool.outputSchema);
    if (outputSchemaError)
      return {
        tools: [],
        legacyToolDeclarations: false,
        error: `skill.json Tool outputSchema 无效: ${outputSchemaError}`,
      };
    if (tool.idempotent !== undefined && typeof tool.idempotent !== "boolean") {
      return {
        tools: [],
        legacyToolDeclarations: false,
        error: "skill.json Tool idempotent 必须是布尔值",
      };
    }
    const requiredCapability = tool.runtime === undefined || tool.runtime === "python"
      ? "python" : "externalProcess";
    const capabilities =
      tool.capabilities === undefined ? [requiredCapability] : tool.capabilities;
    if (
      !Array.isArray(capabilities) ||
      capabilities.some(
        (capability) =>
          typeof capability !== "string" ||
          !TOOL_CAPABILITIES.includes(capability as ApplicationSkillCapability),
      )
    ) {
      return {
        tools: [],
        legacyToolDeclarations: false,
        error: "skill.json Tool capabilities 必须是受支持 Capability 的字符串数组",
      };
    }
    const normalizedCapabilities = [...new Set(capabilities)].sort() as ApplicationSkillCapability[];
    if (!normalizedCapabilities.includes(requiredCapability)) {
      return {
        tools: [],
        legacyToolDeclarations: false,
        error: `skill.json Tool capabilities 必须显式包含 ${requiredCapability}`,
      };
    }
    if (names.has(tool.name))
      return {
        tools: [],
        legacyToolDeclarations: false,
        error: `skill.json Tool name 重复: ${tool.name}`,
      };
    names.add(tool.name);
    tools.push({
      name: tool.name,
      description: tool.description.trim(),
      entry,
      ...(tool.runtime === undefined
        ? {} : { runtime: tool.runtime as ApplicationSkillToolDto["runtime"] }),
      ...(tool.args === undefined ? {} : { args: [...(tool.args as string[])] }),
      ...(tool.inputMode === undefined
        ? {} : { inputMode: tool.inputMode as ApplicationSkillToolDto["inputMode"] }),
      ...(tool.outputMode === undefined
        ? {} : { outputMode: tool.outputMode as ApplicationSkillToolDto["outputMode"] }),
      inputSchema: tool.inputSchema as ApplicationSkillJsonSchema,
      outputSchema: tool.outputSchema as ApplicationSkillJsonSchema,
      ...(tool.idempotent === true ? { idempotent: true } : {}),
      capabilities: normalizedCapabilities,
    });
  }
  return { tools, legacyToolDeclarations: false };
}

function rootUnavailableReason(root: SkillRootView): string {
  return root.status === "unavailable"
    ? "Root 路径不存在、不是目录或不可读取"
    : "Root 无法解析为目录";
}

export class LocalSkillCatalog {
  private readonly options: Required<ApplicationSkillCatalogOptions>;

  constructor(
    private readonly roots: ApplicationSkillRootStoreReader,
    options: ApplicationSkillCatalogOptions = {},
  ) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
  }

  scan(): ApplicationSkillCatalogDto {
    const roots: ApplicationSkillCatalogRootDto[] = [];
    const packages: PackageInspection[] = [];
    for (const root of [...this.roots.list()].sort(compareRoots)) {
      if (!root.enabled) {
        roots.push({ rootId: root.id, status: "disabled", reason: "Root 已禁用，未扫描" });
        continue;
      }
      if (root.status !== "available") {
        roots.push({ rootId: root.id, status: "unavailable", reason: rootUnavailableReason(root) });
        continue;
      }
      let rootPath: string;
      try {
        rootPath = fs.realpathSync(root.path);
        if (!fs.statSync(rootPath).isDirectory()) throw new Error("not-directory");
      } catch {
        roots.push({ rootId: root.id, status: "unavailable", reason: rootUnavailableReason(root) });
        continue;
      }
      const result = this.scanRoot(root, rootPath);
      roots.push({
        rootId: root.id,
        status: result.limited ? "limited" : "available",
        ...(result.limited
          ? { reason: `目录扫描达到 ${this.options.maxDirectories} 个目录上限；其余内容已隔离` }
          : {}),
      });
      packages.push(...result.packages);
    }
    const entries = packages.map((item) => item.entry);
    this.markConflicts(entries);
    return { roots, entries: entries.sort(compareEntries) };
  }

  /** Rescans and returns only packages safe for read-only activation. */
  loadable(): Array<ApplicationSkillCatalogEntryDto & { source: string }> {
    const configuredRoots = new Map(this.roots.list().map((root) => [root.id, root]));
    return this.scan().entries.flatMap((entry) => {
      if (entry.status !== "ready" || entry.compatibility === "invalid") return [];
      const root = configuredRoots.get(entry.rootId);
      if (!root || !root.enabled || root.status !== "available") return [];
      try {
        const rootPath = fs.realpathSync(root.path);
        const source = path.resolve(rootPath, entry.relativePath);
        const sourceStat = fs.lstatSync(source);
        const realSource = fs.realpathSync(source);
        const canonicalRelative = relativeWithin(rootPath, realSource);
        if (
          sourceStat.isSymbolicLink() ||
          !sourceStat.isDirectory() ||
          canonicalRelative !== entry.relativePath
        ) {
          return [];
        }
        return [{ ...entry, source: realSource }];
      } catch {
        return [];
      }
    });
  }

  private scanRoot(
    root: SkillRootView,
    rootPath: string,
  ): { packages: PackageInspection[]; limited: boolean } {
    const packages: PackageInspection[] = [];
    let scannedDirectories = 0;
    let limited = false;
    const visit = (directory: string, depth: number): void => {
      if (limited) return;
      scannedDirectories += 1;
      if (scannedDirectories > this.options.maxDirectories) {
        limited = true;
        return;
      }
      const skillFile = path.join(directory, "SKILL.md");
      try {
        const stat = fs.lstatSync(skillFile);
        if (stat.isSymbolicLink())
          packages.push(this.invalidPackage(root, rootPath, directory, "SKILL.md 不允许符号链接"));
        else if (stat.isFile()) packages.push(this.inspectPackage(root, rootPath, directory));
      } catch {
        // A directory without SKILL.md is not an Application Skill package.
      }
      if (depth >= this.options.maxDepth) return;
      let entries: fs.Dirent[];
      try {
        entries = fs
          .readdirSync(directory, { withFileTypes: true })
          .sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        limited = true;
        return;
      }
      for (const item of entries) {
        if (!item.isDirectory() || item.isSymbolicLink()) continue;
        if (item.name.startsWith(".") || SKIPPED_DIRECTORIES.has(item.name)) continue;
        const child = path.join(directory, item.name);
        try {
          const realChild = fs.realpathSync(child);
          if (!relativeWithin(rootPath, realChild)) {
            packages.push(
              this.invalidPackage(
                root,
                rootPath,
                directory,
                `目录路径越过 Root 边界: ${item.name}`,
              ),
            );
            continue;
          }
        } catch {
          packages.push(
            this.invalidPackage(root, rootPath, directory, `无法解析目录: ${item.name}`),
          );
          continue;
        }
        visit(child, depth + 1);
      }
    };
    visit(rootPath, 0);
    return { packages, limited };
  }

  private invalidPackage(
    root: SkillRootView,
    rootPath: string,
    directory: string,
    reason: string,
  ): PackageInspection {
    const relativePath = relativeWithin(rootPath, directory) ?? ".";
    const skillId = path.basename(directory);
    return {
      entry: {
        id: `${root.id}/${relativePath}`,
        rootId: root.id,
        rootScope: root.scope,
        rootPriority: root.priority,
        skillId,
        relativePath,
        name: skillId,
        description: "",
        compatibility: "invalid",
        status: "invalid",
        reasons: [reason],
        resources: emptyResources(),
        tools: [],
      },
    };
  }

  private inspectPackage(
    root: SkillRootView,
    rootPath: string,
    directory: string,
  ): PackageInspection {
    const expectedRelativePath = relativeWithin(rootPath, directory) ?? ".";
    let source: string;
    try {
      const stat = fs.lstatSync(directory);
      source = fs.realpathSync(directory);
      if (
        stat.isSymbolicLink() ||
        !stat.isDirectory() ||
        relativeWithin(rootPath, source) !== expectedRelativePath
      ) {
        return this.invalidPackage(
          root,
          rootPath,
          directory,
          "Skill 目录路径逃逸、符号链接或大小写不匹配",
        );
      }
    } catch {
      return this.invalidPackage(root, rootPath, directory, "无法安全解析 Skill 目录");
    }

    let content: string;
    try {
      const stat = fs.lstatSync(path.join(source, "SKILL.md"));
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return this.invalidPackage(root, rootPath, directory, "SKILL.md 必须是普通文件");
      }
      if (stat.size > this.options.maxSkillBytes) {
        return this.invalidPackage(
          root,
          rootPath,
          directory,
          `SKILL.md 超过 ${this.options.maxSkillBytes} 字节限制`,
        );
      }
      content = fs.readFileSync(path.join(source, "SKILL.md"), "utf8");
    } catch {
      return this.invalidPackage(root, rootPath, directory, "无法读取 SKILL.md");
    }

    const document = parseSkillDocument(content);
    const resources = collectResources(source, this.options);
    const fallbackId = path.basename(source);
    const standard =
      !document.error &&
      STANDARD_SKILL_NAME.test(document.name) &&
      document.name === fallbackId &&
      document.description.length > 0 &&
      document.description.length <= 1024;
    const manifest = parseManifest(source, resources.files, standard);
    const reasons = [...resources.errors];
    if (document.error) reasons.push(document.error);
    if (manifest.error) reasons.push(manifest.error);

    let compatibility: ApplicationSkillCompatibility = standard ? "standard" : "legacy";
    let tools: ApplicationSkillToolDto[] = [];
    if (standard && !manifest.error) tools = manifest.tools;
    if (!standard && manifest.legacyToolDeclarations) {
      reasons.push("Legacy Skill 只读；已忽略 executable Tool Entrypoint");
    }
    if (document.error || resources.errors.length > 0 || manifest.error) compatibility = "invalid";
    if (compatibility === "legacy") {
      if (!document.name) reasons.push("Legacy Skill 缺少标准 name");
      else if (!STANDARD_SKILL_NAME.test(document.name))
        reasons.push("Legacy Skill name 不符合开放规范");
      else if (document.name !== fallbackId) reasons.push("Legacy Skill name 与目录名不一致");
      if (!document.description || document.description.length > 1024) {
        reasons.push("Legacy Skill description 缺失或超过 1024 字符");
      }
    }
    resources.resources.toolEntrypoints = tools.length;
    return {
      entry: {
        id: `${root.id}/${expectedRelativePath}`,
        rootId: root.id,
        rootScope: root.scope,
        rootPriority: root.priority,
        skillId: document.name || fallbackId,
        relativePath: expectedRelativePath,
        name: document.name || fallbackId,
        description: document.description,
        compatibility,
        status: compatibility === "invalid" ? "invalid" : "ready",
        reasons,
        resources: resources.resources,
        tools,
      },
    };
  }

  private markConflicts(entries: ApplicationSkillCatalogEntryDto[]): void {
    const groups = new Map<string, ApplicationSkillCatalogEntryDto[]>();
    for (const entry of entries) {
      if (entry.compatibility !== "standard" || entry.status !== "ready") continue;
      const key = `${entry.rootScope}\u0000${entry.rootPriority}\u0000${entry.skillId}`;
      const group = groups.get(key) ?? [];
      group.push(entry);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      for (const entry of group) {
        entry.status = "conflict";
        entry.reasons.push(
          "同一 scope 和 priority 下存在重复 Standard Skill identity；不会自动选择",
        );
      }
    }
  }
}

/** @deprecated Use LocalSkillCatalog for the explicit local-root implementation. */
export { LocalSkillCatalog as ApplicationSkillCatalog };
