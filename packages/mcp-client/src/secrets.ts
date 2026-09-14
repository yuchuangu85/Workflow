// 凭证解析（主设计 §2 D8「凭证不入配置」）：配置只存 vault:// 引用，连接前注入真实值。
import { assertMcpUrl } from "./transport/security";
import type { McpServerConfig } from "./types";

const VAULT_VALUE = /^vault:\/\/([A-Za-z0-9][A-Za-z0-9._-]*)$/;

export type SecretResolver = (entry: string) => Promise<string>;
export type SecretWriter = (entry: string, value: string) => Promise<void>;

export function parseVaultRef(value: string): string | null {
  const match = VAULT_VALUE.exec(value);
  // JavaScript's $ also matches before a final newline; persistence requires an exact reference.
  return match?.[0] === value ? match[1]! : null;
}

/** Name-based persistence guard, not a general detector of secrets hidden in arbitrary values. */
export function isCredentialFieldName(name: string): boolean {
  const forms = [name.toLowerCase(), name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()];
  return forms.some(
    (normalized) =>
      /authorization|cookie|token|password|passwd|secret|credential/.test(normalized) ||
      /(?:^|[^a-z0-9])(?:key|auth|pass|pwd|pat|jwt|bearer)(?:$|[^a-z0-9])/.test(normalized) ||
      /(?:api|access|private|client|signing|encryption)[_-]?key/.test(normalized),
  );
}

export interface HeaderSecretMigration {
  serverId: string;
  header: string;
  entry: string;
}

function collectVaultEntry(value: string | undefined, out: string[]): void {
  if (value === undefined) return;
  const entry = parseVaultRef(value);
  if (entry && !out.includes(entry)) out.push(entry);
}

/** headers、env 与 auth 中引用到的 vault 条目名（去重，按出现顺序）。 */
export function vaultEntriesOf(config: McpServerConfig): string[] {
  const out: string[] = [];
  for (const value of Object.values(config.headers ?? {})) collectVaultEntry(value, out);
  for (const value of Object.values(config.env ?? {})) collectVaultEntry(value, out);
  collectVaultEntry(config.auth, out);
  return out;
}

async function resolveValue(
  location: string,
  value: string,
  resolve: SecretResolver | undefined,
): Promise<string> {
  const entry = parseVaultRef(value);
  if (!entry) {
    if (value.startsWith("vault://")) throw new Error(`${location} 包含无效 vault 引用`);
    return value;
  }
  if (!resolve) throw new Error(`${location} 需要 vault 条目 ${entry}，当前没有可用的凭证读取通道`);
  let secret: string;
  try {
    secret = await resolve(entry);
  } catch {
    throw new Error(`${location} 的 vault 条目 ${entry} 未配置`);
  }
  if (!secret) throw new Error(`${location} 的 vault 条目 ${entry} 为空`);
  return secret;
}

/**
 * 解析 headers、env 与 auth 中的 vault 引用。envFile 当前没有受控加载器，因此显式拒绝，
 * 避免配置看似生效却被 transport 静默忽略。原配置永不改写，解析值也不持久化或记录日志。
 */
export async function resolveServerSecrets(
  config: McpServerConfig,
  resolve?: SecretResolver,
): Promise<McpServerConfig> {
  if (config.envFile !== undefined) {
    throw new Error(`服务器 ${config.id} 的 envFile 不受支持；请使用逐项 env vault 引用`);
  }
  if ((config.transport === "http" || config.transport === "sse") && config.url) {
    // Reject an unsafe endpoint before invoking a credential resolver.
    assertMcpUrl(config.url);
  }

  let changed = false;
  let headers: Record<string, string> | undefined;
  if (config.headers) {
    headers = {};
    for (const [name, value] of Object.entries(config.headers)) {
      const next = await resolveValue(`请求头 ${name}`, value, resolve);
      headers[name] = next;
      changed ||= next !== value;
    }
  }

  let env: Record<string, string> | undefined;
  if (config.env) {
    env = {};
    for (const [name, value] of Object.entries(config.env)) {
      const next = await resolveValue(`环境变量 ${name}`, value, resolve);
      env[name] = next;
      changed ||= next !== value;
    }
  }

  if (config.auth !== undefined) {
    const authorizationHeader = Object.keys(headers ?? {}).find(
      (name) => name.toLowerCase() === "authorization",
    );
    if (authorizationHeader) {
      throw new Error(`服务器 ${config.id} 同时配置 auth 与 ${authorizationHeader} 请求头`);
    }
    const token = await resolveValue("auth", config.auth, resolve);
    headers = { ...(headers ?? {}), Authorization: `Bearer ${token}` };
    changed = true;
  }

  if (!changed) return config;
  return { ...config, headers, env, auth: undefined };
}

/**
 * 把 headers 里的遗留明文凭证搬进 vault，配置里换成 vault:// 引用。
 * 已是引用、或 vault 里已有同名条目时不覆盖。
 */
export async function migrateHeaderSecrets(
  config: McpServerConfig,
  fields: readonly { header: string; entry: string }[],
  write: SecretWriter,
  existingEntries: readonly string[] = [],
): Promise<{ config: McpServerConfig; migrated: HeaderSecretMigration[] }> {
  const headers = config.headers;
  if (!headers || fields.length === 0) return { config, migrated: [] };
  const next: Record<string, string> = { ...headers };
  const migrated: HeaderSecretMigration[] = [];
  for (const field of fields) {
    const value = next[field.header];
    if (typeof value !== "string" || value.length === 0) continue;
    if (parseVaultRef(value) !== null) continue;
    if (!existingEntries.includes(field.entry)) await write(field.entry, value);
    next[field.header] = `vault://${field.entry}`;
    migrated.push({ serverId: config.id, header: field.header, entry: field.entry });
  }
  if (migrated.length === 0) return { config, migrated: [] };
  return { config: { ...config, headers: next }, migrated };
}
