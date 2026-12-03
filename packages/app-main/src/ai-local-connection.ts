import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AiAgentKind, AiConnectionProtocol } from "@jira/shared-ipc";

export interface LocalAiConnection {
  agent: AiAgentKind;
  protocol: AiConnectionProtocol;
  baseUrl: string;
  model?: string;
  apiKey?: string;
  credentialScheme?: "bearer";
  warnings: string[];
}

type Config = Record<string, unknown>;
type ReadResult = { ok: true; value?: Config } | { ok: false };

const MAX_CONFIG_BYTES = 256 * 1024;
const OPENAI_URL = "https://api.openai.com/v1";
const ANTHROPIC_URL = "https://api.anthropic.com";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

function object(value: unknown): Config | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Config)
    : undefined;
}

function field(config: Config | undefined, key: string): unknown {
  return config && Object.hasOwn(config, key) ? config[key] : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" &&
    !Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    ? value.trim() || undefined
    : undefined;
}

function baseUrl(value: unknown): string | undefined {
  const input = text(value);
  if (!input || !/^https?:\/\//i.test(input) || /[\s\\?#]/.test(input)) return undefined;
  try {
    const url = new URL(input);
    if (url.username || url.password || input.split("/")[2]?.includes("@")) return undefined;
    return url.href.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function isLoopback(endpoint: string): boolean {
  return LOOPBACK.has(new URL(endpoint).hostname);
}

function literalBearerToken(value: unknown): string | undefined {
  const token = text(value);
  return token && /^[A-Za-z0-9._~+/-]+=*$/.test(token) ? token : undefined;
}

function configDirectory(
  override: string | undefined,
  home: string,
  fallback: string,
  warnings: string[],
): string | undefined {
  const dir = override || (path.isAbsolute(home) ? path.join(home, fallback) : "");
  // Never resolve relative overrides against the workspace or read a UNC share.
  if (
    !path.isAbsolute(dir) ||
    /^[\\/]{2}/.test(dir) ||
    (process.platform === "win32" && !/^[a-z]:[\\/]/i.test(dir))
  ) {
    warnings.push("The user config directory must be an absolute local path.");
    return undefined;
  }
  return path.normalize(dir);
}

function readConfig(
  dir: string,
  name: string,
  warnings: string[],
  parse: (input: string) => unknown = JSON.parse,
): ReadResult {
  let fd: number | undefined;
  try {
    const filename = path.join(dir, name);
    const before = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!before) return { ok: true };
    const canonical = fs.realpathSync.native(filename);
    const samePath =
      process.platform === "win32"
        ? canonical.toLowerCase() === filename.toLowerCase()
        : canonical === filename;
    if (!before.isFile() || !samePath) {
      warnings.push(`${name} is not a regular, unlinked user config file.`);
      return { ok: false };
    }
    fd = fs.openSync(
      filename,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
    );
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || before.dev !== opened.dev || before.ino !== opened.ino) {
      warnings.push(`${name} changed during detection.`);
      return { ok: false };
    }
    if (opened.size > MAX_CONFIG_BYTES) {
      warnings.push(`${name} exceeds the detection size limit.`);
      return { ok: false };
    }
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > MAX_CONFIG_BYTES) {
      warnings.push(`${name} exceeds the detection size limit.`);
      return { ok: false };
    }
    const value = object(
      parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length))),
    );
    if (!value) throw new Error();
    return { ok: true, value };
  } catch {
    // Neither parser errors nor filesystem errors are safe to expose to the renderer.
    warnings.push(`Could not read or parse ${name}.`);
    return { ok: false };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const CODEX_ROOT_FIELDS = new Set(["model", "model_provider", "openai_base_url", "profile"]);
const CODEX_PROVIDER_FIELDS = new Set([
  "base_url",
  "wire_api",
  "env_key",
  "requires_openai_auth",
  "experimental_bearer_token",
  "auth",
  "aws",
  "http_headers",
  "env_http_headers",
  "query_params",
]);
const CODEX_UNSUPPORTED_FIELDS = [
  "auth",
  "aws",
  "http_headers",
  "env_http_headers",
  "query_params",
];

// Project only the root and provider tables. Unrelated TOML is not interpreted.
// Unsupported syntax fails closed rather than guessing an endpoint or credential.
function parseCodexToml(input: string): Config {
  const root: Config = Object.create(null);
  const providers: Config = Object.create(null);
  root.model_providers = providers;
  let section: Config | undefined = root;
  const nesting: string[] = [];
  for (const raw of input.split(/\r?\n/)) {
    let end = raw.length;
    const continued = nesting.length > 0;
    for (const token of raw.matchAll(/"""|'''|"(?:\\.|[^"\\])*"|'[^']*'|["'[\]{}]|#.*/g)) {
      const value = token[0];
      if (value.startsWith("#")) {
        end = token.index;
        break;
      }
      if (value === '"""' || value === "'''" || value === '"' || value === "'") throw new Error();
      if (value === "[" || value === "{") nesting.push(value);
      if (value === "]" && nesting.pop() !== "[") throw new Error();
      if (value === "}" && nesting.pop() !== "{") throw new Error();
    }
    const line = raw.slice(0, end).trim();
    if (!line || continued) continue;
    if (line.startsWith("[")) {
      if (nesting.length || !line.endsWith("]")) throw new Error();
      const table = /^\[model_providers\s*\.\s*(?:([\w-]+)|"([\w.-]+)"|'([\w.-]+)')\]$/.exec(line);
      const provider = table?.[1] ?? table?.[2] ?? table?.[3];
      if (provider) {
        if (Object.hasOwn(providers, provider)) throw new Error();
        section = providers[provider] = Object.create(null);
      } else {
        // Dotted provider forms (including nested auth tables) are not supported.
        if (/^\[\[?\s*["']?model_providers["']?\s*(?:\.|\])/.test(line)) throw new Error();
        section = undefined;
      }
      continue;
    }
    if (!section) continue;
    const assignment = /^(?:([\w-]+)|"([\w-]+)"|'([\w-]+)')\s*=\s*(.+)$/.exec(line);
    if (!assignment) {
      if (!/^[\w"'-]+\s*\./.test(line)) throw new Error();
      // Do not let alternate encodings of connection fields fall back to defaults.
      if (
        /^["']?(?:model_providers|base_url|env_key|wire_api|requires_openai_auth|experimental_bearer_token|auth|aws|http_headers|env_http_headers|query_params)["']?\s*\./.test(
          line,
        )
      )
        throw new Error();
      continue;
    }
    const key = (assignment[1] ?? assignment[2] ?? assignment[3])!;
    if (section === root && key === "model_providers") throw new Error();
    if (!(section === root ? CODEX_ROOT_FIELDS : CODEX_PROVIDER_FIELDS).has(key)) continue;
    if (Object.hasOwn(section, key)) throw new Error();
    const value = assignment[4]!;
    if (CODEX_UNSUPPORTED_FIELDS.includes(key)) section[key] = true;
    else if (key === "requires_openai_auth" && /^(true|false)$/.test(value))
      section[key] = value === "true";
    else if (/^"(?:\\.|[^"\\])*"$/.test(value)) section[key] = JSON.parse(value);
    else if (/^'[^']*'$/.test(value)) section[key] = value.slice(1, -1);
    else throw new Error();
  }
  if (nesting.length) throw new Error();
  return root;
}

function detectCodex(dir: string, env: NodeJS.ProcessEnv, result: LocalAiConnection): void {
  const config = readConfig(dir, "config.toml", result.warnings, parseCodexToml);
  if (!config.ok) return;
  const root = config.value;
  result.model = text(field(root, "model"));
  const configuredProvider = field(root, "model_provider");
  const providerId = configuredProvider === undefined ? "openai" : text(configuredProvider);
  if (!providerId) {
    result.warnings.push("Codex has no supported model provider selection.");
    return;
  }
  const provider = object(field(object(field(root, "model_providers")), providerId));
  if (field(root, "profile") !== undefined)
    result.warnings.push("Codex profile overrides are not imported.");
  const wire = field(provider, "wire_api");
  if ((wire !== undefined && wire !== "responses") || (providerId !== "openai" && !provider)) {
    result.warnings.push(
      "The selected Codex provider does not have a supported Responses configuration.",
    );
    return;
  }
  if (CODEX_UNSUPPORTED_FIELDS.some((key) => field(provider, key) !== undefined)) {
    result.warnings.push("Codex custom auth, headers and query parameters are not imported.");
    return;
  }
  const explicitProviderUrl = field(provider, "base_url");
  const endpoint = baseUrl(
    explicitProviderUrl ??
      (providerId === "openai"
        ? (field(root, "openai_base_url") ?? (env.OPENAI_BASE_URL || OPENAI_URL))
        : undefined),
  );
  if (!endpoint) {
    result.warnings.push("The selected Codex provider has no supported base URL.");
    return;
  }
  const envKey = field(provider, "env_key");
  const configuredToken = field(provider, "experimental_bearer_token");
  if (configuredToken !== undefined) {
    const token = literalBearerToken(configuredToken);
    if (
      !token ||
      explicitProviderUrl === undefined ||
      !isLoopback(endpoint) ||
      envKey !== undefined
    ) {
      result.warnings.push(
        "Codex provider bearer authentication requires a literal token, an explicit loopback base URL and no env_key.",
      );
      return;
    }
    result.baseUrl = endpoint;
    result.apiKey = token;
    return;
  }
  result.baseUrl = endpoint;
  if (envKey !== undefined) {
    if (typeof envKey === "string" && ENV_NAME.test(envKey))
      result.apiKey = text(field(env, envKey));
    else
      result.warnings.push(
        "The selected Codex provider has an invalid API key environment reference.",
      );
  } else if (providerId === "openai" && endpoint === OPENAI_URL) {
    result.apiKey = text(env.OPENAI_API_KEY);
    if (!result.apiKey) {
      const auth = readConfig(dir, "auth.json", result.warnings);
      if (auth.ok) result.apiKey = text(field(auth.value, "OPENAI_API_KEY"));
    }
  } else if (
    providerId === "openai" &&
    field(provider, "base_url") === undefined &&
    field(root, "openai_base_url") === undefined &&
    text(env.OPENAI_BASE_URL)
  ) {
    // The endpoint and key were explicitly paired in the same environment.
    result.apiKey = text(env.OPENAI_API_KEY);
  } else if (field(provider, "requires_openai_auth") === true || providerId === "openai") {
    result.warnings.push("Codex OpenAI credentials are not carried over to a configured endpoint.");
  }
}

function detectClaude(dir: string, env: NodeJS.ProcessEnv, result: LocalAiConnection): void {
  const settings = readConfig(dir, "settings.json", result.warnings);
  if (!settings.ok) return;
  const configuredEnv = object(field(settings.value, "env"));
  const setting = (name: string) => field(configuredEnv, name) ?? field(env, name);
  result.model = text(field(settings.value, "model"));
  if (
    ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].some((name) =>
      ["1", "true"].includes(String(setting(name))),
    )
  ) {
    result.warnings.push("Claude cloud-provider authentication is not supported.");
    return;
  }
  const configuredUrl = field(configuredEnv, "ANTHROPIC_BASE_URL");
  const envUrl = env.ANTHROPIC_BASE_URL || undefined;
  const endpoint = baseUrl(configuredUrl ?? envUrl ?? ANTHROPIC_URL);
  if (!endpoint) {
    result.warnings.push("Claude has no supported base URL.");
    return;
  }
  result.baseUrl = endpoint;
  const helper = field(settings.value, "apiKeyHelper");
  const configuredToken = field(configuredEnv, "ANTHROPIC_AUTH_TOKEN");
  const envToken = field(env, "ANTHROPIC_AUTH_TOKEN");
  if (helper !== undefined) result.warnings.push("Claude API key helpers are not imported.");
  if (configuredToken !== undefined || envToken !== undefined) {
    const fromSettings = configuredUrl !== undefined;
    const token = literalBearerToken(fromSettings ? configuredToken : envToken);
    // Bind the token to the source of the effective URL, not just to a matching address.
    const explicitPair = fromSettings
      ? typeof configuredUrl === "string" && envToken === undefined
      : envUrl !== undefined && configuredToken === undefined;
    if (
      token &&
      isLoopback(endpoint) &&
      explicitPair &&
      helper === undefined &&
      setting("ANTHROPIC_CUSTOM_HEADERS") === undefined &&
      field(configuredEnv, "ANTHROPIC_API_KEY") === undefined &&
      field(env, "ANTHROPIC_API_KEY") === undefined
    ) {
      result.apiKey = token;
      result.credentialScheme = "bearer";
    } else {
      result.warnings.push(
        "Claude bearer authentication requires a literal token and an explicit loopback base URL from the same source, without custom headers, other credentials or an API key helper.",
      );
    }
    return;
  }
  if (endpoint === ANTHROPIC_URL) {
    result.apiKey = text(setting("ANTHROPIC_API_KEY"));
  } else if (configuredUrl !== undefined) {
    result.apiKey =
      text(field(configuredEnv, "ANTHROPIC_API_KEY")) ??
      (baseUrl(envUrl) === endpoint ? text(env.ANTHROPIC_API_KEY) : undefined);
  } else {
    result.apiKey = text(env.ANTHROPIC_API_KEY);
  }
}

const PI_PROTOCOLS = new Map<string, AiConnectionProtocol>([
  ["openai-completions", "openai-compatible"],
  ["openai-responses", "openai-responses"],
  ["anthropic-messages", "anthropic"],
]);
// Small allowlist of built-in providers whose default endpoint and API key are known.
const PI_BUILTINS = new Map<string, readonly [string, string, string]>([
  ["openai", ["openai-responses", OPENAI_URL, "OPENAI_API_KEY"]],
  ["anthropic", ["anthropic-messages", ANTHROPIC_URL, "ANTHROPIC_API_KEY"]],
  ["deepseek", ["openai-completions", "https://api.deepseek.com", "DEEPSEEK_API_KEY"]],
  ["groq", ["openai-completions", "https://api.groq.com/openai/v1", "GROQ_API_KEY"]],
  ["cerebras", ["openai-completions", "https://api.cerebras.ai/v1", "CEREBRAS_API_KEY"]],
  ["openrouter", ["openai-completions", "https://openrouter.ai/api/v1", "OPENROUTER_API_KEY"]],
  ["xai", ["openai-completions", "https://api.x.ai/v1", "XAI_API_KEY"]],
] as const);

function detectPi(dir: string, env: NodeJS.ProcessEnv, result: LocalAiConnection): void {
  const settings = readConfig(dir, "settings.json", result.warnings);
  if (!settings.ok) return;
  const providerId = text(field(settings.value, "defaultProvider"));
  result.model = text(field(settings.value, "defaultModel"));
  if (!providerId) {
    result.warnings.push("Pi has no explicitly selected default provider.");
    return;
  }
  const models = readConfig(dir, "models.json", result.warnings);
  if (!models.ok) return;
  const providerEntry = field(object(field(models.value, "providers")), providerId);
  const provider = object(providerEntry);
  const candidates = field(provider, "models");
  const model =
    result.model && Array.isArray(candidates)
      ? object(candidates.find((entry) => field(object(entry), "id") === result.model))
      : undefined;
  const builtin = PI_BUILTINS.get(providerId);
  const providerApi = field(provider, "api") ?? builtin?.[0];
  const api = field(model, "api") ?? providerApi;
  const protocol = typeof api === "string" ? PI_PROTOCOLS.get(api) : undefined;
  const providerUrl = field(provider, "baseUrl") ?? builtin?.[1];
  const modelUrl = field(model, "baseUrl");
  const endpoint = baseUrl(modelUrl ?? providerUrl);
  if (!protocol || !endpoint || (providerEntry !== undefined && !provider)) {
    result.warnings.push("The selected Pi provider has no supported API protocol or base URL.");
    return;
  }
  result.protocol = protocol;
  result.baseUrl = endpoint;
  if (
    field(provider, "headers") !== undefined ||
    field(model, "headers") !== undefined ||
    field(provider, "authHeader") === true ||
    field(provider, "oauth") !== undefined
  ) {
    result.warnings.push("Pi custom headers and OAuth configuration are not imported.");
    return;
  }
  if (modelUrl !== undefined && endpoint !== baseUrl(providerUrl)) {
    result.warnings.push(
      "Pi provider credentials are not carried over to a model-specific endpoint.",
    );
    return;
  }
  const configuredKey = field(provider, "apiKey");
  const key = text(configuredKey);
  const envRef = key && /^\$(?:([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$/.exec(key);
  const literal = key && !key.startsWith("!") && !key.includes("$") ? key : undefined;
  const ordinaryEndpoint = !builtin || (api === builtin[0] && endpoint === builtin[1]);
  if (ordinaryEndpoint) {
    const auth = readConfig(dir, "auth.json", result.warnings);
    const entry = auth.ok ? object(field(auth.value, providerId)) : undefined;
    if (field(entry, "type") === "api_key") {
      const key = text(field(entry, "key"));
      if (key && !/^[!$]/.test(key)) result.apiKey = key;
      else result.warnings.push("Pi auth.json does not contain a supported literal API key.");
    } else if (entry) {
      result.warnings.push("Pi non-API-key authentication is not imported.");
    }
  } else {
    result.warnings.push(
      "Pi built-in provider credentials are not carried over to an overridden connection.",
    );
  }
  if (configuredKey !== undefined) {
    if (!literal && !envRef) {
      result.warnings.push(
        "Pi models.json command and unsupported API key expressions are not imported.",
      );
    }
    result.apiKey ??= envRef ? text(field(env, (envRef[1] ?? envRef[2])!)) : literal;
  } else if (builtin && ordinaryEndpoint) {
    result.apiKey ??= text(field(env, builtin[2]));
  }
}

/** Main-process only: returns a credential for this exact detected connection, never a login token. */
export function detectLocalAiConnection(
  agent: AiAgentKind,
  options?: { homeDir?: string; env?: NodeJS.ProcessEnv },
): LocalAiConnection {
  const env = options?.env ?? process.env;
  const home = options?.homeDir ?? os.homedir();
  const warnings: string[] = [];
  const result: LocalAiConnection = {
    agent,
    protocol:
      agent === "codex"
        ? "openai-responses"
        : agent === "claude"
          ? "anthropic"
          : "openai-compatible",
    baseUrl: "",
    warnings,
  };
  const locations = {
    codex: [env.CODEX_HOME, ".codex", detectCodex],
    claude: [env.CLAUDE_CONFIG_DIR, ".claude", detectClaude],
    pi: [env.PI_CODING_AGENT_DIR, path.join(".pi", "agent"), detectPi],
  } as const satisfies Record<
    AiAgentKind,
    readonly [string | undefined, string, typeof detectCodex]
  >;
  const [override, fallback, detect] = locations[agent];
  const dir = configDirectory(override, home, fallback, warnings);
  if (dir) detect(dir, env, result);
  return result;
}
