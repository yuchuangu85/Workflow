export interface JsonMcpServer {
  id: string;
  name?: string;
  enabled: boolean;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  envFile?: string;
  url?: string;
  headers?: Record<string, string>;
  auth?: string;
  namespace?: string;
  toolPolicy?: { mode: "allow" | "deny"; list?: string[] };
  status?: "active" | "inspect";
  timeout?: { connectMs?: number; requestMs?: number };
  retry?: { max?: number; backoffMs?: number };
  healthCheck?: { enabled?: boolean; intervalMs?: number };
  priority?: number;
  fallbackFor?: string[];
  tags?: string[];
}

export interface JsonMcpConfig {
  version: 1;
  defaults?: {
    timeout?: { connectMs?: number; requestMs?: number };
    retry?: { max?: number; backoffMs?: number };
    healthCheck?: { enabled?: boolean; intervalMs?: number };
  };
  servers: JsonMcpServer[];
}

export const MCP_JSON_EXAMPLE = JSON.stringify(
  {
    mcpServers: {
      filesystem: {
        disabled: true,
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-filesystem", "/Users/you/project"],
      },
      companyGateway: {
        disabled: true,
        url: "https://mcp.example.com/rpc",
        headers: { Authorization: "vault://company-mcp-token" },
      },
    },
  },
  null,
  2,
);

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function namedServerEntries(value: UnknownRecord): Array<[string, UnknownRecord]> | null {
  const entries = Object.entries(value);
  if (
    entries.length === 0 ||
    entries.some(
      ([id, server]) =>
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) ||
        !isRecord(server) ||
        !(
          typeof server.command === "string" ||
          typeof server.url === "string" ||
          typeof server.transport === "string" ||
          typeof server.type === "string"
        ),
    )
  ) {
    return null;
  }
  return entries as Array<[string, UnknownRecord]>;
}

function optionalString(record: UnknownRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function stringArray(record: UnknownRecord, key: string, path: string): string[] | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${path}.${key} 必须是字符串数组`);
  }
  return value;
}

function stringMap(
  record: UnknownRecord,
  key: string,
  path: string,
): Record<string, string> | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.values(value).some((item) => typeof item !== "string")) {
    throw new Error(`${path}.${key} 必须是字符串键值对象`);
  }
  return value as Record<string, string>;
}

function normalizeTransport(record: UnknownRecord, path: string): JsonMcpServer["transport"] {
  const raw = optionalString(record, "transport") ?? optionalString(record, "type");
  if (raw === "stdio" || raw === "http" || raw === "sse") return raw;
  if (raw === "streamable-http" || raw === "streamableHttp") return "http";
  if (raw !== undefined) throw new Error(`${path}.transport 不支持: ${raw}`);
  if (typeof record.command === "string") return "stdio";
  if (typeof record.url === "string") return "http";
  throw new Error(`${path} 无法推断 transport；请提供 command、url 或 transport`);
}

function normalizeServer(
  raw: unknown,
  fallbackId: string | undefined,
  path: string,
): JsonMcpServer {
  if (!isRecord(raw)) throw new Error(`${path} 必须是对象`);
  const id = optionalString(raw, "id") ?? fallbackId;
  if (!id || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
    throw new Error(`${path}.id 缺失或格式非法`);
  }

  const transport = normalizeTransport(raw, path);
  const command = optionalString(raw, "command");
  const url = optionalString(raw, "url");
  if (transport === "stdio" && !command) throw new Error(`${path}.command 为 stdio 必填`);
  if (transport !== "stdio" && !url) throw new Error(`${path}.url 为 ${transport} 必填`);
  if (url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error();
    } catch {
      throw new Error(`${path}.url 必须是有效的 http/https URL`);
    }
  }

  const enabled =
    typeof raw.enabled === "boolean"
      ? raw.enabled
      : typeof raw.disabled === "boolean"
        ? !raw.disabled
        : true;
  const status = raw.status === "active" ? "active" : "inspect";

  const normalized: JsonMcpServer = {
    id,
    name: optionalString(raw, "name"),
    enabled,
    transport,
    command,
    args: stringArray(raw, "args", path),
    env: stringMap(raw, "env", path),
    envFile: optionalString(raw, "envFile"),
    url,
    headers: stringMap(raw, "headers", path),
    auth: optionalString(raw, "auth"),
    namespace: optionalString(raw, "namespace"),
    toolPolicy: isRecord(raw.toolPolicy)
      ? (raw.toolPolicy as JsonMcpServer["toolPolicy"])
      : undefined,
    status,
    timeout: isRecord(raw.timeout) ? raw.timeout : undefined,
    retry: isRecord(raw.retry) ? raw.retry : undefined,
    healthCheck: isRecord(raw.healthCheck) ? raw.healthCheck : undefined,
    priority: typeof raw.priority === "number" ? raw.priority : undefined,
    fallbackFor: stringArray(raw, "fallbackFor", path),
    tags: stringArray(raw, "tags", path),
  };
  return Object.fromEntries(
    Object.entries(normalized).filter(([, value]) => value !== undefined),
  ) as unknown as JsonMcpServer;
}

export function parseMcpJson(text: string): JsonMcpConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(`JSON 语法错误: ${error instanceof Error ? error.message : String(error)}`);
  }

  let servers: JsonMcpServer[];
  let defaults: JsonMcpConfig["defaults"];
  if (isRecord(raw) && isRecord(raw.mcpServers)) {
    servers = Object.entries(raw.mcpServers).map(([id, server]) =>
      normalizeServer(server, id, `mcpServers.${id}`),
    );
  } else if (isRecord(raw) && Array.isArray(raw.servers)) {
    if (raw.version !== undefined && raw.version !== 1)
      throw new Error("仅支持 MCP 配置 version: 1");
    if (raw.defaults !== undefined && !isRecord(raw.defaults)) {
      throw new Error("defaults 必须是对象");
    }
    defaults = raw.defaults as JsonMcpConfig["defaults"];
    servers = raw.servers.map((server, index) =>
      normalizeServer(server, undefined, `servers[${index}]`),
    );
  } else if (Array.isArray(raw)) {
    servers = raw.map((server, index) => normalizeServer(server, undefined, `[${index}]`));
  } else if (isRecord(raw)) {
    const named = namedServerEntries(raw);
    servers = named
      ? named.map(([id, server]) => normalizeServer(server, id, id))
      : [normalizeServer(raw, undefined, "server")];
  } else {
    throw new Error("JSON 顶层必须是 MCP 配置对象、mcpServers 对象、服务器对象或数组");
  }

  if (servers.length === 0) throw new Error("配置中没有 MCP 服务器");
  const ids = new Set<string>();
  for (const server of servers) {
    if (ids.has(server.id)) throw new Error(`服务器 id 重复: ${server.id}`);
    ids.add(server.id);
  }
  return { version: 1, ...(defaults ? { defaults } : {}), servers };
}

export function formatMcpJson(text: string): string {
  return JSON.stringify(JSON.parse(text) as unknown, null, 2);
}
