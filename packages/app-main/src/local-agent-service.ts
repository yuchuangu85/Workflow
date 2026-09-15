import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { TypedError } from "@jira/shared-ipc";
import type {
  LocalAgentBlockedFieldDto,
  LocalAgentCandidateDto,
  LocalAgentConfigFileDto,
  LocalAgentConfigFormat,
  LocalAgentConfigScope,
  LocalAgentConfirmationDto,
  LocalAgentConfirmationTokenDto,
  LocalAgentCredentialStatus,
  LocalAgentDiscoverRequest,
  LocalAgentDiscoveryDto,
  LocalAgentEffectiveConfigDto,
  LocalAgentExecutableDto,
  LocalAgentImportMode,
  LocalAgentImportRequest,
  LocalAgentListRequest,
  LocalAgentKind,
  LocalAgentPreviewDto,
  LocalAgentPreviewImportRequest,
  LocalAgentRecordDto,
  LocalAgentRefreshDto,
  LocalAgentSafeFieldsDto,
  LocalAgentSourceIntegrityDto,
  LocalAgentSourceStatus,
  LocalAgentTaskSnapshotDto,
  LocalAgentTestDto,
  LocalAgentTestRequest,
} from "@jira/shared-ipc";

const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const SENSITIVE_KEY = /(api[_-]?key|token|secret|password|authorization|bearer|cookie|oauth|session|credential)/i;
const SAFE_FIELD_KEYS = [
  "model",
  "provider",
  "baseUrl",
  "sandbox",
  "approvalPolicy",
  "profileName",
] as const;
type SafeFieldKey = (typeof SAFE_FIELD_KEYS)[number];
const SAFE_ARRAY_FIELD_KEYS = ["mcpNames", "pluginNames", "skillNames"] as const;

type JsonObject = Record<string, unknown>;

export interface LocalAgentServiceOptions {
  storageFile: string;
  homeDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  managedConfigPath?: string;
  homebrewDirs?: string[];
  now?: () => Date;
  versionResolver?: (executable: string) => string | undefined;
}

interface FileSpec {
  scope: LocalAgentConfigScope;
  format: LocalAgentConfigFormat;
  file: string;
}

interface ParsedSummary {
  fields: Partial<Record<SafeFieldKey, string>>;
  mcpNames: Set<string>;
  pluginNames: Set<string>;
  skillNames: Set<string>;
  blocked: Set<LocalAgentBlockedFieldDto["field"]>;
  credentialStatus: LocalAgentCredentialStatus;
}

interface SourceFileSnapshot {
  spec: FileSpec;
  dto: LocalAgentConfigFileDto;
  summary?: ParsedSummary;
}

interface CandidateState {
  candidate: LocalAgentCandidateDto;
  files: SourceFileSnapshot[];
  effective: LocalAgentEffectiveConfigDto;
  projectPath: string;
}

type PersistedRecord = LocalAgentRecordDto;

interface ConfirmationState {
  candidateId: string;
  projectPath: string;
  mode: LocalAgentImportMode;
  sourceFiles: Array<{ path: string; sha256?: string; mtimeMs?: number }>;
  allowedFields: Set<string>;
  expiresAt: number;
}

const EMPTY_FIELDS = (): LocalAgentSafeFieldsDto => ({
  mcpNames: [],
  pluginNames: [],
  skillNames: [],
});

const BLOCKED_REASONS: Record<LocalAgentBlockedFieldDto["field"], string> = {
  credentials: "仅展示凭证存在状态，不复制 API Key、OAuth、Session 或 Token",
  environment: "仅展示环境变量名称，不复制明文环境变量或 MCP 环境变量",
  hooks: "本地 Hooks 不会被 Workflow 静默激活",
  plugins: "Plugin 仅展示名称，命令和实现不会被导入",
  mcp: "MCP 仅展示名称，命令、参数和环境变量不会被导入",
  "project-trust": "项目 trust 状态不继承到 Workflow",
  "dangerous-permissions": "危险权限和 permissions.allow 不会绕过 Workflow 权限策略",
};

function unique<T>(values: Iterable<T>): T[] {
  return [...new Set(values)];
}

function trimString(value: unknown, max = 256): string | undefined {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    return undefined;
  }
  const text = String(value).trim();
  return text ? text.slice(0, max) : undefined;
}

function safeUrl(value: unknown): string | undefined {
  const text = trimString(value);
  if (!text) return undefined;
  try {
    const url = new URL(text);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return text.replace(/[?#].*$/, "").slice(0, 256);
  }
}

function normalizeKey(key: string): string {
  return key.replace(/[-_\s]/g, "").toLowerCase();
}

function blockedFieldForKey(key: string): LocalAgentBlockedFieldDto["field"] | undefined {
  const normalized = normalizeKey(key);
  if (SENSITIVE_KEY.test(key)) return "credentials";
  if (normalized === "env" || normalized === "environment" || normalized.includes("environment")) {
    return "environment";
  }
  if (normalized === "hooks" || normalized.includes("hook")) return "hooks";
  if (normalized === "plugins" || normalized === "plugin") return "plugins";
  if (normalized.includes("mcp")) return "mcp";
  if (normalized.includes("trust")) return "project-trust";
  if (
    normalized.includes("permission") ||
    normalized.includes("danger") ||
    normalized.includes("bypass") ||
    normalized.includes("allow")
  ) {
    return "dangerous-permissions";
  }
  return undefined;
}

function safeFieldForKey(key: string): SafeFieldKey | undefined {
  const normalized = normalizeKey(key);
  if (normalized === "model" || normalized === "modelname" || normalized === "defaultmodel") {
    return "model";
  }
  if (normalized === "provider" || normalized === "providername" || normalized === "modelprovider") {
    return "provider";
  }
  if (
    normalized === "baseurl" ||
    normalized === "apiurl" ||
    normalized === "endpoint" ||
    normalized === "baseuri"
  ) {
    return "baseUrl";
  }
  if (normalized === "sandbox" || normalized === "sandboxmode" || normalized === "sandboxpolicy") {
    return "sandbox";
  }
  if (
    normalized === "approval" ||
    normalized === "approvalpolicy" ||
    normalized === "approvalmode"
  ) {
    return "approvalPolicy";
  }
  if (normalized === "profile" || normalized === "profilename" || normalized === "activeprofile") {
    return "profileName";
  }
  return undefined;
}

function splitTomlArray(value: string): string[] {
  const inner = value.slice(1, -1);
  const items: string[] = [];
  let start = 0;
  let quote: string | undefined;
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i];
    if ((char === '"' || char === "'") && inner[i - 1] !== "\\") quote = quote === char ? undefined : quote ?? char;
    if (quote) continue;
    if (char === "[" || char === "{") depth += 1;
    if (char === "]" || char === "}") depth -= 1;
    if (depth < 0) throw new Error("TOML 数组括号不匹配");
    if (char === "," && depth === 0) {
      items.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (quote || depth !== 0) throw new Error("TOML 数组或字符串不完整");
  if (inner.trim()) items.push(inner.slice(start));
  return items;
}

function containsControlCharacters(value: string): boolean {
  return [...value].some((char) => {
    const code = char.charCodeAt(0);
    return (code >= 0 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31);
  });
}

function parseScalar(value: string): unknown {
  const trimmed = value.trim().replace(/,$/, "");
  if (!trimmed) throw new Error("TOML 值不能为空");
  if (trimmed.startsWith('"""') || trimmed.startsWith("'".repeat(3))) throw new Error("TOML 多行字符串不支持安全导入");
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    if (trimmed.length < 2) throw new Error("TOML 字符串不完整");
    return trimmed.slice(1, -1);
  }
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (/^-?(?:\d+\.\d+|\d+)$/.test(trimmed)) return Number(trimmed);
  if (trimmed.startsWith("[")) {
    if (!trimmed.endsWith("]")) throw new Error("TOML 数组不完整");
    return splitTomlArray(trimmed).map((item) => parseScalar(item));
  }
  if (trimmed.startsWith("{") || trimmed.includes("}")) throw new Error("TOML 内联表不支持安全导入");
  if (containsControlCharacters(trimmed)) throw new Error("TOML 控制字符无效");
  return trimmed;
}

function stripTomlComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if ((char === '"' || char === "'") && line[i - 1] !== "\\") quote = quote === char ? undefined : quote ?? char;
    if (char === "#" && !quote && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
  }
  if (quote) throw new Error("TOML 字符串不完整");
  return line;
}

function setNested(root: JsonObject, key: string, value: unknown): void {
  const parts = key.split(".").map((part) => part.trim().replace(/^['"]|['"]$/g, ""));
  if (parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error("TOML 键名无效");
  let cursor = root;
  for (const part of parts.slice(0, -1)) {
    const child = cursor[part];
    if (!child || typeof child !== "object" || Array.isArray(child)) cursor[part] = {};
    cursor = cursor[part] as JsonObject;
  }
  const leaf = parts.at(-1);
  if (leaf) cursor[leaf] = value;
}

function parseToml(text: string): JsonObject {
  const root: JsonObject = {};
  let section = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith("[[")) throw new Error("TOML 数组表不支持安全导入");
    const table = /^\[([^\]]+)\]\s*$/.exec(line);
    if (table) {
      section = table[1]!.trim();
      if (!section || section.split(".").some((part) => !/^[A-Za-z0-9_-]+$/.test(part.trim()))) throw new Error("TOML 表名无效");
      continue;
    }
    const equals = line.indexOf("=");
    if (equals <= 0) throw new Error("TOML key/value 无效");
    const key = line.slice(0, equals).trim();
    const value = parseScalar(line.slice(equals + 1));
    setNested(root, section ? `${section}.${key}` : key, value);
  }
  return root;
}

function collectNames(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => (typeof item === "string" ? [item] : []));
  if (value && typeof value === "object") return Object.keys(value as JsonObject);
  return [];
}

function mergeSummary(target: ParsedSummary, source: ParsedSummary): void {
  for (const field of SAFE_FIELD_KEYS) {
    if (source.fields[field] !== undefined) target.fields[field] = source.fields[field];
  }
  source.mcpNames.forEach((name) => target.mcpNames.add(name));
  source.pluginNames.forEach((name) => target.pluginNames.add(name));
  source.skillNames.forEach((name) => target.skillNames.add(name));
  source.blocked.forEach((field) => target.blocked.add(field));
  if (source.credentialStatus === "present-redacted") target.credentialStatus = source.credentialStatus;
  else if (source.credentialStatus === "unknown" && target.credentialStatus === "not-configured") {
    target.credentialStatus = source.credentialStatus;
  }
}

function inspectConfig(root: unknown): ParsedSummary {
  const summary: ParsedSummary = {
    fields: {},
    mcpNames: new Set(),
    pluginNames: new Set(),
    skillNames: new Set(),
    blocked: new Set(),
    credentialStatus: "not-configured",
  };
  const visit = (value: unknown, parentKey?: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, parentKey));
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value as JsonObject)) {
      const blocked = blockedFieldForKey(key);
      if (blocked) {
        summary.blocked.add(blocked);
        if (blocked === "credentials") summary.credentialStatus = "present-redacted";
        if (blocked === "mcp") collectNames(child).forEach((name) => summary.mcpNames.add(name.slice(0, 128)));
        if (blocked === "plugins") collectNames(child).forEach((name) => summary.pluginNames.add(name.slice(0, 128)));
        // A blocked subtree may contain commands, URLs, environment variables or secrets.
        // Only its top-level names are safe metadata; never recurse into it.
        continue;
      }
      const safeField = safeFieldForKey(key);
      if (safeField && safeField !== "baseUrl") {
        const safeValue = trimString(child);
        if (safeValue) summary.fields[safeField] = safeValue;
      } else if (safeField === "baseUrl") {
        const safeValue = safeUrl(child);
        if (safeValue) summary.fields.baseUrl = safeValue;
      }
      const normalized = normalizeKey(key);
      if (normalized.includes("mcp")) collectNames(child).forEach((name) => summary.mcpNames.add(name.slice(0, 128)));
      if (normalized.includes("plugin")) collectNames(child).forEach((name) => summary.pluginNames.add(name.slice(0, 128)));
      if (normalized.includes("skill")) {
        collectNames(child).forEach((name) => summary.skillNames.add(name.slice(0, 128)));
        continue;
      }
      if (normalized === "profiles" && child && typeof child === "object" && !Array.isArray(child)) {
        Object.keys(child as JsonObject).forEach((name) => summary.fields.profileName ??= name.slice(0, 128));
      }
      visit(child, key);
    }
  };
  visit(root);
  return summary;
}

function emptySummary(): ParsedSummary {
  return {
    fields: {},
    mcpNames: new Set(),
    pluginNames: new Set(),
    skillNames: new Set(),
    blocked: new Set(),
    credentialStatus: "not-configured",
  };
}

function sourceStatusFor(integrity: LocalAgentSourceIntegrityDto, executable: LocalAgentExecutableDto): LocalAgentSourceStatus {
  if (integrity.corruptedFiles.length || integrity.symlinkDetected || integrity.permissionsTooOpen) return "invalid";
  if (!executable.exists || !executable.executable) return "unavailable";
  return "unchanged";
}

function blockedDtos(fields: Iterable<LocalAgentBlockedFieldDto["field"]>): LocalAgentBlockedFieldDto[] {
  return unique(fields).sort().map((field) => ({
    field,
    present: true,
    importable: false,
    reason: BLOCKED_REASONS[field],
  }));
}

function modeBits(stat: fs.Stats): number {
  return stat.mode & 0o777;
}

function isExecutable(stat: fs.Stats, platform: NodeJS.Platform): boolean {
  if (!stat.isFile()) return false;
  if (platform === "win32") return true;
  return Boolean(stat.mode & 0o111);
}

function exists(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function ancestorDirs(start: string): string[] {
  const result: string[] = [];
  let current = path.resolve(start);
  for (let index = 0; index < 32; index += 1) {
    result.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return result.reverse();
}

function candidateId(kind: LocalAgentKind, executablePath: string, configRoot: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${kind}\0${path.resolve(executablePath)}\0${path.resolve(configRoot)}`)
    .digest("hex")
    .slice(0, 20);
  return `${kind}:${digest}`;
}

function recordId(candidate: LocalAgentCandidateDto, capturedAt: string, mode: LocalAgentImportMode): string {
  return `local-agent:${crypto.randomBytes(18).toString("hex")}:${crypto.createHash("sha256").update(`${candidate.id}\0${capturedAt}\0${mode}`).digest("hex").slice(0, 12)}`;
}

export class LocalAgentService {
  private readonly options: Required<Pick<LocalAgentServiceOptions, "storageFile" | "homeDir" | "cwd" | "env" | "platform" | "now">> &
    Pick<LocalAgentServiceOptions, "versionResolver" | "managedConfigPath" | "homebrewDirs">;
  private readonly records = new Map<string, PersistedRecord>();
  private readonly confirmations = new Map<string, ConfirmationState>();

  constructor(options: LocalAgentServiceOptions) {
    this.options = {
      storageFile: options.storageFile,
      homeDir: options.homeDir ?? os.homedir(),
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
      platform: options.platform ?? process.platform,
      now: options.now ?? (() => new Date()),
      versionResolver: options.versionResolver,
      managedConfigPath: options.managedConfigPath,
      homebrewDirs: options.homebrewDirs,
    };
    this.load();
  }

  private load(): void {
    try {
      if (!exists(this.options.storageFile)) return;
      const parsed = JSON.parse(fs.readFileSync(this.options.storageFile, "utf8")) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const record = item as PersistedRecord;
        if (ID.test(record.id) || record.id.startsWith("local-agent:")) this.records.set(record.id, record);
      }
    } catch {
      // Corrupt local-agent state is ignored; external configurations remain untouched.
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.options.storageFile), { recursive: true });
    const temp = `${this.options.storageFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify([...this.records.values()], null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(temp, this.options.storageFile);
  }

  private version(executable: string): string | undefined {
    if (!exists(executable)) return undefined;
    let output: string | undefined;
    try {
      output = this.options.versionResolver
        ? this.options.versionResolver(executable)
        : execFileSync(executable, ["--version"], {
            encoding: "utf8",
            timeout: 1500,
            stdio: ["ignore", "pipe", "ignore"],
            env: { PATH: this.options.env.PATH ?? "" },
          });
    } catch {
      return undefined;
    }
    const firstLine = output?.trim().split(/\r?\n/)[0]?.trim();
    return firstLine && /^(?:codex(?:-cli)?|claude(?: code)?)\s+v?\d+(?:\.\d+){1,3}(?:[-+][A-Za-z0-9.-]+)?$/i.test(firstLine)
      ? firstLine.slice(0, 96)
      : undefined;
  }

  private executable(kind: LocalAgentKind): LocalAgentExecutableDto {
    const name = kind;
    const pathEntries = (this.options.env.PATH ?? "").split(path.delimiter).filter(Boolean);
    const homebrewDirs = this.options.homebrewDirs ?? (this.options.platform === "darwin"
      ? ["/opt/homebrew/bin", "/usr/local/bin"]
      : ["/home/linuxbrew/.linuxbrew/bin"]);
    const candidates = unique([
      ...pathEntries.map((dir) => ({ file: path.join(dir, name), source: "path" as const })),
      ...homebrewDirs.map((dir) => ({ file: path.join(dir, name), source: "homebrew" as const })),
    ]);
    for (const item of candidates) {
      try {
        const stat = fs.lstatSync(item.file);
        const symlink = stat.isSymbolicLink();
        const realPath = symlink ? fs.realpathSync(item.file) : item.file;
        const realStat = symlink ? fs.statSync(item.file) : stat;
        if (!isExecutable(realStat, this.options.platform)) continue;
        return {
          path: item.file,
          ...(realPath ? { realPath } : {}),
          source: item.source,
          exists: true,
          executable: true,
          isSymlink: symlink,
        };
      } catch {
        // Try the next PATH/Homebrew candidate.
      }
    }
    const fallback = path.join(pathEntries[0] ?? homebrewDirs[0] ?? "/usr/bin", name);
    return { path: fallback, source: pathEntries.length ? "path" : "homebrew", exists: false, executable: false, isSymlink: false };
  }

  private specs(kind: LocalAgentKind, projectPath: string): FileSpec[] {
    const env = this.options.env;
    const home = this.options.homeDir;
    if (kind === "codex") {
      const codexHome = path.resolve(env.CODEX_HOME || path.join(home, ".codex"));
      const projectSpecs = ancestorDirs(projectPath).map((dir) => ({
        scope: "codex-project" as const,
        format: "toml" as const,
        file: path.join(dir, ".codex", "config.toml"),
      }));
      return [{ scope: "codex-user", format: "toml", file: path.join(codexHome, "config.toml") }, ...projectSpecs];
    }
    const configDir = path.resolve(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"));
    const managed = this.options.managedConfigPath ?? (this.options.platform === "darwin"
      ? "/Library/Application Support/ClaudeCode/managed-settings.json"
      : this.options.platform === "win32"
        ? "C:/ProgramData/ClaudeCode/managed-settings.json"
        : "/etc/claude-code/managed-settings.json");
    const projectDirs = ancestorDirs(projectPath);
    return [
      { scope: "claude-managed", format: "json", file: managed },
      { scope: "claude-user", format: "json", file: path.join(configDir, "settings.json") },
      { scope: "claude-user-state", format: "json", file: path.join(home, ".claude.json") },
      ...projectDirs.map((dir) => ({ scope: "claude-project" as const, format: "json" as const, file: path.join(dir, ".claude", "settings.json") })),
      ...projectDirs.map((dir) => ({ scope: "claude-local" as const, format: "json" as const, file: path.join(dir, ".claude", "settings.local.json") })),
    ];
  }

  private readFile(spec: FileSpec): SourceFileSnapshot {
    try {
      const stat = fs.lstatSync(spec.file);
      const isSymlink = stat.isSymbolicLink();
      const realPath = isSymlink ? fs.realpathSync(spec.file) : spec.file;
      const realStat = isSymlink ? fs.statSync(spec.file) : stat;
      const tooOpen = (modeBits(realStat) & 0o077) !== 0;
      const base: LocalAgentConfigFileDto = {
        scope: spec.scope,
        format: spec.format,
        path: spec.file,
        ...(realPath ? { realPath } : {}),
        exists: true,
        isSymlink,
        permissionsTooOpen: tooOpen,
        parseStatus: "not-found",
        mtimeMs: realStat.mtimeMs,
        mode: modeBits(realStat),
      };
      if (!realStat.isFile() || realStat.size > MAX_CONFIG_BYTES) {
        return { spec, dto: { ...base, parseStatus: "invalid", error: "配置文件类型或大小不受支持" } };
      }
      const content = fs.readFileSync(spec.file, "utf8");
      const hash = crypto.createHash("sha256").update(content).digest("hex");
      const parsed = spec.format === "json" ? JSON.parse(content) : parseToml(content);
      return {
        spec,
        dto: { ...base, parseStatus: "valid", sha256: hash },
        summary: inspectConfig(parsed),
      };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && (error as { code?: string }).code === "ENOENT") {
        return {
          spec,
          dto: {
            scope: spec.scope,
            format: spec.format,
            path: spec.file,
            exists: false,
            isSymlink: false,
            permissionsTooOpen: false,
            parseStatus: "not-found",
          },
        };
      }
      return {
        spec,
        dto: {
          scope: spec.scope,
          format: spec.format,
          path: spec.file,
          exists: true,
          isSymlink: false,
          permissionsTooOpen: false,
          parseStatus: "invalid",
          error: error instanceof Error ? error.message.slice(0, 160) : "配置文件不可读取",
        },
      };
    }
  }

  private state(kind: LocalAgentKind, projectPath: string): CandidateState {
    const executable = this.executable(kind);
    const configRoot = kind === "codex"
      ? path.resolve(this.options.env.CODEX_HOME || path.join(this.options.homeDir, ".codex"))
      : path.resolve(this.options.env.CLAUDE_CONFIG_DIR || path.join(this.options.homeDir, ".claude"));
    const files = this.specs(kind, projectPath).map((spec) => this.readFile(spec));
    const effectiveSummary = emptySummary();
    files.forEach((file) => file.summary && mergeSummary(effectiveSummary, file.summary));
    const corruptedFiles = files.filter((file) => file.dto.parseStatus === "invalid").map((file) => file.dto.path);
    const integrity: LocalAgentSourceIntegrityDto = {
      status: "unchanged",
      symlinkDetected: executable.isSymlink || files.some((file) => file.dto.isSymlink),
      permissionsTooOpen: files.some((file) => file.dto.permissionsTooOpen),
      corruptedFiles,
      changedFiles: [],
    };
    integrity.status = sourceStatusFor(integrity, executable);
    const id = candidateId(kind, executable.realPath ?? executable.path, configRoot);
    const candidate: LocalAgentCandidateDto = {
      id,
      kind,
      executable,
      configFiles: files.map((file) => file.dto),
      sourceRoots: unique([configRoot, ...files.map((file) => path.dirname(file.dto.path))]),
      configRoot,
      credentialStatus: effectiveSummary.credentialStatus,
      sourceIntegrity: integrity,
    };
    const fields: LocalAgentSafeFieldsDto = {
      ...EMPTY_FIELDS(),
      ...effectiveSummary.fields,
      mcpNames: [...effectiveSummary.mcpNames].sort(),
      pluginNames: [...effectiveSummary.pluginNames].sort(),
      skillNames: [...effectiveSummary.skillNames].sort(),
    };
    const blockedFields = blockedDtos(effectiveSummary.blocked);
    return {
      candidate,
      files,
      effective: {
        precedence: files.filter((file) => file.dto.parseStatus === "valid").map((file) => file.dto.scope),
        fields,
        blockedFields,
        credentialStatus: effectiveSummary.credentialStatus,
      },
      projectPath,
    };
  }

  discover(request: LocalAgentDiscoverRequest = {}): LocalAgentDiscoveryDto {
    const projectPath = path.resolve(request.projectPath || this.options.cwd);
    const kinds: LocalAgentKind[] = request.kind ? [request.kind] : ["codex", "claude"];
    const states = kinds.map((kind) => this.state(kind, projectPath));
    const candidates = states
      .filter((state) => state.candidate.executable.exists || state.candidate.configFiles.some((file) => file.exists))
      .map((state) => state.candidate);
    const warnings = states.flatMap((state) => [
      ...(state.candidate.sourceIntegrity.symlinkDetected ? [`${state.candidate.kind} 检测到符号链接来源`] : []),
      ...(state.candidate.sourceIntegrity.permissionsTooOpen ? [`${state.candidate.kind} 配置文件权限过宽`] : []),
      ...state.candidate.sourceIntegrity.corruptedFiles.map((file) => `${state.candidate.kind} 配置文件损坏或不可解析: ${file}`),
      ...(!state.candidate.executable.exists ? [`${state.candidate.kind} 可执行文件未找到`] : []),
    ]);
    return { generatedAt: this.options.now().toISOString(), candidates, warnings: unique(warnings) };
  }

  previewImport(request: LocalAgentPreviewImportRequest): LocalAgentPreviewDto {
    const state = this.findState(request.candidateId, request.projectPath);
    const mode: LocalAgentImportMode = request.mode ?? "task-snapshot";
    const safeNames = [
      ...SAFE_FIELD_KEYS.filter((field) => state.effective.fields[field] !== undefined).map((field) => `safe.${field}`),
      ...SAFE_ARRAY_FIELD_KEYS.filter((field) => state.effective.fields[field].length > 0).map((field) => `safe.${field}`),
    ];
    const blockedNames = state.effective.blockedFields.map((field) => `blocked.${field.field}`);
    const expiresAt = this.options.now().getTime() + 10 * 60 * 1000;
    const token: LocalAgentConfirmationTokenDto = {
      value: crypto.randomBytes(24).toString("base64url"),
      expiresAt: new Date(expiresAt).toISOString(),
    };
    this.confirmations.set(token.value, {
      candidateId: state.candidate.id,
      projectPath: state.projectPath,
      mode,
      sourceFiles: state.files.map((file) => ({ path: file.dto.path, ...(file.dto.sha256 ? { sha256: file.dto.sha256 } : {}), ...(file.dto.mtimeMs !== undefined ? { mtimeMs: file.dto.mtimeMs } : {}) })),
      allowedFields: new Set([...safeNames, ...blockedNames]),
      expiresAt,
    });
    return {
      candidateId: state.candidate.id,
      kind: state.candidate.kind,
      mode,
      defaultMode: "task-snapshot",
      executable: state.candidate.executable,
      configFiles: state.candidate.configFiles,
      effective: state.effective,
      sourceIntegrity: state.candidate.sourceIntegrity,
      confirmationRequired: [...safeNames, ...blockedNames],
      canImport: state.candidate.sourceIntegrity.status === "unchanged" && state.candidate.configFiles.some((file) => file.parseStatus === "valid"),
      confirmationToken: token,
    };
  }

  import(request: LocalAgentImportRequest): LocalAgentRecordDto {
    if (!request.confirmation?.accepted) throw new TypedError("E_PERMISSION", "导入本地 Agent 配置必须经过用户确认");
    if (typeof request.confirmationToken !== "string" || !request.confirmationToken) throw new TypedError("E_PERMISSION", "缺少有效的预览确认令牌");
    const confirmationState = this.confirmations.get(request.confirmationToken);
    if (!confirmationState || confirmationState.expiresAt <= this.options.now().getTime()) {
      this.confirmations.delete(request.confirmationToken);
      throw new TypedError("E_PERMISSION", "预览确认令牌已失效，请重新预览");
    }
    if (confirmationState.candidateId !== request.candidateId || confirmationState.mode !== request.mode) {
      throw new TypedError("E_PERMISSION", "导入请求与预览确认令牌不匹配");
    }
    const state = this.findState(request.candidateId, request.projectPath);
    if (state.projectPath !== confirmationState.projectPath) throw new TypedError("E_PERMISSION", "导入项目与预览确认令牌不匹配");
    const currentSourceFiles = state.files.map((file) => ({ path: file.dto.path, ...(file.dto.sha256 ? { sha256: file.dto.sha256 } : {}), ...(file.dto.mtimeMs !== undefined ? { mtimeMs: file.dto.mtimeMs } : {}) }));
    if (JSON.stringify(currentSourceFiles) !== JSON.stringify(confirmationState.sourceFiles)) throw new TypedError("E_PERMISSION", "来源已变化，请重新预览并确认");
    const canImport = state.candidate.sourceIntegrity.status === "unchanged" && state.candidate.configFiles.some((file) => file.parseStatus === "valid");
    if (!canImport) throw new TypedError("E_PERMISSION", "本地 Agent 配置来源不可安全导入，请先修复来源问题并重新确认");
    const selected = new Set(request.confirmation.fields ?? []);
    for (const field of selected) {
      if (!confirmationState.allowedFields.has(field) || !field.startsWith("safe.")) throw new TypedError("E_VALIDATION", `不可导入的字段: ${field}`);
    }
    const selectedFields: LocalAgentSafeFieldsDto = request.mode === "reference" ? EMPTY_FIELDS() : {
      ...EMPTY_FIELDS(),
      ...(selected.has("safe.model") && state.effective.fields.model ? { model: state.effective.fields.model } : {}),
      ...(selected.has("safe.provider") && state.effective.fields.provider ? { provider: state.effective.fields.provider } : {}),
      ...(selected.has("safe.baseUrl") && state.effective.fields.baseUrl ? { baseUrl: state.effective.fields.baseUrl } : {}),
      ...(selected.has("safe.sandbox") && state.effective.fields.sandbox ? { sandbox: state.effective.fields.sandbox } : {}),
      ...(selected.has("safe.approvalPolicy") && state.effective.fields.approvalPolicy ? { approvalPolicy: state.effective.fields.approvalPolicy } : {}),
      ...(selected.has("safe.profileName") && state.effective.fields.profileName ? { profileName: state.effective.fields.profileName } : {}),
      ...(selected.has("safe.mcpNames") ? { mcpNames: state.effective.fields.mcpNames } : {}),
      ...(selected.has("safe.pluginNames") ? { pluginNames: state.effective.fields.pluginNames } : {}),
      ...(selected.has("safe.skillNames") ? { skillNames: state.effective.fields.skillNames } : {}),
    };
    const capturedAt = this.options.now().toISOString();
    const primary = state.files.find((file) => file.dto.parseStatus === "valid");
    const sourceFiles = state.files.map((file) => ({
      path: file.dto.path,
      ...(file.dto.sha256 ? { sha256: file.dto.sha256 } : {}),
      ...(file.dto.mtimeMs !== undefined ? { mtimeMs: file.dto.mtimeMs } : {}),
    }));
    const confirmation: LocalAgentConfirmationDto = {
      accepted: true,
      fields: [...selected].sort(),
      confirmedAt: capturedAt,
      actor: "user",
    };
    const recordBase: Omit<LocalAgentRecordDto, "id"> = {
      candidateId: state.candidate.id,
      kind: state.candidate.kind,
      mode: request.mode,
      sourcePath: primary?.dto.path ?? state.candidate.executable.path,
      ...(primary?.dto.realPath ? { realPath: primary.dto.realPath } : state.candidate.executable.realPath ? { realPath: state.candidate.executable.realPath } : {}),
      projectPath: state.projectPath,
      ...(primary?.dto.sha256 ? { sourceFileHash: primary.dto.sha256 } : {}),
      ...(primary?.dto.mtimeMs !== undefined ? { sourceMtimeMs: primary.dto.mtimeMs } : {}),
      credentialStatus: state.effective.credentialStatus,
      safeFields: selectedFields,
      blockedFields: state.effective.blockedFields,
      confirmation,
      sourceIntegrity: state.candidate.sourceIntegrity,
      sourceFiles,
      ...(state.candidate.executable.realPath || state.candidate.configRoot
        ? { sourceIdentity: { ...(state.candidate.executable.realPath ? { executablePath: state.candidate.executable.realPath } : {}), configRoot: state.candidate.configRoot } }
        : {}),
      ...(request.mode === "task-snapshot"
        ? (() => {
            const snapshotId = `task-snapshot:${crypto.createHash("sha256").update(JSON.stringify({ candidateId: state.candidate.id, sourceFiles, safeFields: selectedFields })).digest("hex").slice(0, 24)}`;
            const taskSnapshot: LocalAgentTaskSnapshotDto = { snapshotId, kind: state.candidate.kind, capturedAt, ...(state.candidate.runtimeVersion ? { runtimeVersion: state.candidate.runtimeVersion } : {}), safeFields: JSON.parse(JSON.stringify(selectedFields)) as LocalAgentSafeFieldsDto, sourceFiles: JSON.parse(JSON.stringify(sourceFiles)) as LocalAgentTaskSnapshotDto["sourceFiles"] };
            return { taskSnapshotId: snapshotId, taskSnapshot };
          })()
        : {}),
      capturedAt,
    };
    const id = recordId(state.candidate, capturedAt, request.mode);
    const record: LocalAgentRecordDto = { id, ...recordBase };
    this.records.set(id, record);
    this.persist();
    return JSON.parse(JSON.stringify(record)) as LocalAgentRecordDto;
  }

  refresh(id: string): LocalAgentRefreshDto {
    const record = this.records.get(id);
    if (!record) throw new TypedError("E_NOT_FOUND", "本地 Agent 导入记录不存在", id);
    const state = this.currentStateForRecord(record);
    if (!state) {
      return {
        id,
        sourceStatus: "unavailable",
        changed: true,
        refreshRequired: true,
        record: JSON.parse(JSON.stringify(record)) as LocalAgentRecordDto,
      };
    }
    const currentByPath = new Map(state.files.map((file) => [file.dto.path, file.dto]));
    const changedFiles = record.sourceFiles.filter((source) => {
      const current = currentByPath.get(source.path);
      return !current || current.sha256 !== source.sha256 || current.mtimeMs !== source.mtimeMs;
    }).map((source) => source.path);
    const executableChanged = Boolean(
      record.sourceIdentity?.executablePath
      && state.candidate.executable.realPath
      && record.sourceIdentity.executablePath !== state.candidate.executable.realPath,
    );
    const sourceStatus: LocalAgentSourceStatus = state.candidate.sourceIntegrity.status === "invalid"
      ? "invalid"
      : changedFiles.length || executableChanged
        ? "changed"
        : state.candidate.sourceIntegrity.status === "unavailable"
          ? "unavailable"
          : "unchanged";
    const preview = sourceStatus === "changed" || sourceStatus === "invalid"
      ? this.previewImport({ candidateId: state.candidate.id, mode: record.mode, projectPath: record.projectPath })
      : undefined;
    return {
      id,
      sourceStatus,
      changed: sourceStatus !== "unchanged",
      refreshRequired: sourceStatus !== "unchanged",
      record: JSON.parse(JSON.stringify(record)) as LocalAgentRecordDto,
      ...(preview
        ? {
            preview: {
              ...preview,
              canImport: false,
              sourceIntegrity: { ...preview.sourceIntegrity, status: sourceStatus, changedFiles },
            },
          }
        : {}),
    };
  }

  remove(id: string): { ok: true } {
    if (!this.records.delete(id)) throw new TypedError("E_NOT_FOUND", "本地 Agent 导入记录不存在", id);
    this.persist();
    return { ok: true };
  }

  test(request: LocalAgentTestRequest): LocalAgentTestDto {
    try {
      if (request.id) {
        const refreshed = this.refresh(request.id);
        const record = refreshed.record;
        const current = record ? this.currentStateForRecord(record) : undefined;
        const executable = refreshed.preview?.executable ?? current?.candidate.executable;
        if (executable?.exists) {
          const runtimeVersion = this.version(executable.path);
          if (runtimeVersion) executable.version = runtimeVersion;
        }
        return {
          ok: refreshed.sourceStatus === "unchanged",
          id: request.id,
          candidateId: record?.candidateId,
          kind: record?.kind,
          ...(executable ? { executable } : {}),
          credentialStatus: refreshed.preview?.effective.credentialStatus ?? record?.credentialStatus,
          sourceIntegrity: refreshed.preview?.sourceIntegrity ?? record?.sourceIntegrity,
          ...(refreshed.sourceStatus !== "unchanged"
            ? { errorCode: refreshed.sourceStatus === "invalid" ? "invalid" : refreshed.sourceStatus === "changed" ? "source-changed" : "unavailable" }
            : {}),
          message: refreshed.sourceStatus === "unchanged" ? "本地 Agent 配置来源可用" : "本地 Agent 配置来源需要刷新或重新确认",
        };
      }
      if (!request.candidateId) throw new TypedError("E_VALIDATION", "缺少 candidateId 或 id");
      const preview = this.previewImport({ candidateId: request.candidateId, projectPath: request.projectPath });
      const runtimeVersion = this.version(preview.executable.path);
      const executable = { ...preview.executable, ...(runtimeVersion ? { version: runtimeVersion } : {}) };
      return {
        ok: preview.canImport,
        candidateId: preview.candidateId,
        kind: preview.kind,
        executable,
        sourceIntegrity: preview.sourceIntegrity,
        credentialStatus: preview.effective.credentialStatus,
        ...(preview.canImport ? {} : { errorCode: preview.sourceIntegrity.status === "invalid" ? "invalid" : "unavailable" }),
        message: preview.canImport ? "本地 Agent 可发现且配置可解析" : "本地 Agent 不可安全使用",
      };
    } catch (error) {
      return {
        ok: false,
        ...(request.id ? { id: request.id } : request.candidateId ? { candidateId: request.candidateId } : {}),
        errorCode: "not-found",
        message: error instanceof Error ? error.message : "本地 Agent 测试失败",
      };
    }
  }

  /** Re-read source identities and hashes without mutating imported records or task snapshots. */
  preflight(): LocalAgentRefreshDto[] {
    return this.list().map((record) => this.refresh(record.id));
  }

  list(request: LocalAgentListRequest = {}): LocalAgentRecordDto[] {
    return [...this.records.values()]
      .filter((record) => !request.kind || record.kind === request.kind)
      .map((record) => JSON.parse(JSON.stringify(record)) as LocalAgentRecordDto);
  }

  private currentStateForRecord(record: LocalAgentRecordDto): CandidateState | undefined {
    const projectPath = path.resolve(record.projectPath || this.options.cwd);
    const state = this.state(record.kind, projectPath);
    if (record.sourceIdentity?.configRoot) {
      return state.candidate.configRoot === record.sourceIdentity.configRoot ? state : undefined;
    }
    // Records written before sourceIdentity was introduced can still be refreshed by candidate id.
    return state.candidate.id === record.candidateId ? state : undefined;
  }

  private findState(candidateId: string, projectPath?: string): CandidateState {
    if (typeof candidateId !== "string" || !candidateId.trim()) throw new TypedError("E_VALIDATION", "缺少 candidateId");
    const resolvedProject = path.resolve(projectPath || this.options.cwd);
    const states = (["codex", "claude"] as LocalAgentKind[]).map((kind) => this.state(kind, resolvedProject));
    const found = states.find((state) => state.candidate.id === candidateId);
    if (!found) throw new TypedError("E_NOT_FOUND", "本地 Agent 发现候选不存在或来源已变化", candidateId);
    return found;
  }
}
