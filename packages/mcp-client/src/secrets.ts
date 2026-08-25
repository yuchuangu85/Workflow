// 请求头凭证解析（主设计 §2 D8「凭证不入配置」）：headers 里只存 vault:// 引用，连接前解析成真实值。
import type { McpServerConfig } from "./types";

/** headers 值形如 vault://entry 时按 vault 条目解析；其他值原样透传。 */
const VAULT_VALUE = /^vault:\/\/([A-Za-z0-9][A-Za-z0-9._-]*)$/;

export type SecretResolver = (entry: string) => Promise<string>;

/** vault 写入通道（迁移遗留明文用；只需要 set，值不回传调用方）。 */
export type SecretWriter = (entry: string, value: string) => Promise<void>;

export function parseVaultRef(value: string): string | null {
  return VAULT_VALUE.exec(value)?.[1] ?? null;
}

/** 待迁移的明文凭证位：只带 header 名与目标条目名，绝不带值。 */
export interface HeaderSecretMigration {
  serverId: string;
  header: string;
  entry: string;
}

/** 服务器 headers 中引用到的 vault 条目名（去重，按出现顺序）。 */
export function vaultEntriesOf(config: McpServerConfig): string[] {
  const out: string[] = [];
  for (const value of Object.values(config.headers ?? {})) {
    const entry = parseVaultRef(value);
    if (entry && !out.includes(entry)) out.push(entry);
  }
  return out;
}

/**
 * 解析 headers 中的 vault 引用；无引用时返回原配置（不复制）。
 * 解析失败按缺失凭证报错：错误信息只带条目名，绝不带值。
 */
export async function resolveServerSecrets(
  config: McpServerConfig,
  resolve?: SecretResolver,
): Promise<McpServerConfig> {
  const headers = config.headers;
  if (!headers) return config;
  const entries = Object.entries(headers);
  if (!entries.some(([, value]) => parseVaultRef(value) !== null)) return config;
  const resolved: Record<string, string> = {};
  for (const [name, value] of entries) {
    const entry = parseVaultRef(value);
    if (!entry) {
      resolved[name] = value;
      continue;
    }
    if (!resolve) {
      throw new Error(`请求头 ${name} 需要 vault 条目 ${entry}，当前没有可用的凭证读取通道`);
    }
    let secret: string;
    try {
      secret = await resolve(entry);
    } catch {
      throw new Error(`请求头 ${name} 的 vault 条目 ${entry} 未配置`);
    }
    if (!secret) throw new Error(`请求头 ${name} 的 vault 条目 ${entry} 为空`);
    resolved[name] = secret;
  }
  return { ...config, headers: resolved };
}

/**
 * 把 headers 里的遗留明文凭证搬进 vault，配置里换成 vault:// 引用。
 * 用于旧版本/手工编辑写下的明文：值只经 write 落 vault，返回结果只含条目名。
 * 已是引用、或 vault 里已有同名条目时不动，避免覆盖用户后来填的值。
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
    if (!existingEntries.includes(field.entry)) {
      await write(field.entry, value);
    }
    next[field.header] = `vault://${field.entry}`;
    migrated.push({ serverId: config.id, header: field.header, entry: field.entry });
  }
  if (migrated.length === 0) return { config, migrated: [] };
  return { config: { ...config, headers: next }, migrated };
}
