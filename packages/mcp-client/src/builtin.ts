// 内置 MCP 模板：只带结构（请求头名、凭证位与地址位声明），不带任何服务地址。
// 约定一：应用不内置站点/服务端 URL，地址一律由用户在 UI 手动填写（模板 url 缺省即代表待填）。
// 约定二：headers 里的 vault:// 引用在连接前由 secrets.resolveServerSecrets 解析，配置文件里不落明文。
import type { McpServerConfig } from "./types";

/** 内置模板需要用户填写的凭证位（UI 编辑弹窗按此渲染 Token 输入框）。 */
export interface BuiltinSecretField {
  /** headers 里的字段名，例如 X-JIRA-TOKEN。 */
  header: string;
  /** vault 条目名，例如 mcp-jira-token。 */
  entry: string;
  label: string;
  hint?: string;
}

/** 内置模板需要用户填写的地址位（UI 按此渲染地址输入框，全部必填）。 */
export interface BuiltinEndpointField {
  /** url = MCP 服务端地址本身；header = 写进请求头的站点地址（如 X-JIRA-URL）。 */
  kind: "url" | "header";
  /** kind 为 header 时的请求头名。 */
  header?: string;
  label: string;
  hint?: string;
}

export interface BuiltinServerPreset {
  server: McpServerConfig;
  secrets: BuiltinSecretField[];
  endpoints: BuiltinEndpointField[];
  description: string;
}

/** 地址位在“用户填写值”映射里的键：url 用 "url"，请求头用头名。 */
export function endpointKey(field: BuiltinEndpointField): string {
  return field.kind === "url" ? "url" : (field.header ?? "");
}

export const BUILTIN_SERVER_PRESETS: readonly BuiltinServerPreset[] = [
  {
    description: "Confluence 文档检索（地址与 Token 均需自行填写）",
    secrets: [
      {
        header: "X-Confluence-TOKEN",
        entry: "mcp-confluence-token",
        label: "Confluence Token",
        hint: "Confluence 个人访问令牌，只保存在本机 vault",
      },
    ],
    endpoints: [
      {
        kind: "url",
        label: "MCP 服务端地址",
        hint: "Confluence MCP 服务端的 HTTP 地址，由你所在环境提供",
      },
      {
        kind: "header",
        header: "X-Confluence-URL",
        label: "Confluence 站点地址",
        hint: "Confluence 站点根地址，随请求头发给 MCP 服务端",
      },
    ],
    server: {
      id: "mcp-confluence",
      name: "Confluence MCP",
      enabled: true,
      transport: "http",
      headers: {
        "X-Confluence-TOKEN": "vault://mcp-confluence-token",
      },
      status: "inspect",
    },
  },
  {
    description: "Jira 工单查询（地址与 Token 均需自行填写）",
    secrets: [
      {
        header: "X-JIRA-TOKEN",
        entry: "mcp-jira-token",
        label: "Jira Token",
        hint: "Jira 个人访问令牌，只保存在本机 vault",
      },
    ],
    endpoints: [
      {
        kind: "url",
        label: "MCP 服务端地址",
        hint: "Jira MCP 服务端的 HTTP 地址，由你所在环境提供",
      },
      {
        kind: "header",
        header: "X-JIRA-URL",
        label: "Jira 站点地址",
        hint: "Jira 站点根地址，随请求头发给 MCP 服务端",
      },
    ],
    server: {
      id: "mcp-jira",
      name: "Jira MCP",
      enabled: true,
      transport: "http",
      headers: {
        "X-JIRA-TOKEN": "vault://mcp-jira-token",
      },
      status: "inspect",
    },
  },
] as const;

export const BUILTIN_SERVER_IDS: readonly string[] = BUILTIN_SERVER_PRESETS.map((p) => p.server.id);

export function isBuiltinServerId(id: string): boolean {
  return BUILTIN_SERVER_IDS.includes(id);
}

export function builtinPreset(id: string): BuiltinServerPreset | undefined {
  return BUILTIN_SERVER_PRESETS.find((preset) => preset.server.id === id);
}

/**
 * 内置模板的配置副本（深拷贝，调用方可安全改写）。
 * 注意这是不完整草稿：地址位为空，直接保存会被 schema 判为 http 缺 url。
 */
export function builtinServerDefaults(id: string): McpServerConfig | undefined {
  const preset = builtinPreset(id);
  if (!preset) return undefined;
  return { ...preset.server, headers: { ...preset.server.headers } };
}

/** 未填写的地址位标签（用于提示用户还缺什么）。 */
export function missingEndpoints(
  preset: BuiltinServerPreset,
  values: Record<string, string | undefined>,
): string[] {
  return preset.endpoints
    .filter((field) => (values[endpointKey(field)] ?? "").trim().length === 0)
    .map((field) => field.label);
}

/**
 * 把用户手填的地址合并进内置模板，得到可保存的配置。
 * 凭证位一律写成 vault:// 引用，避免调用方把明文 Token 塞进 headers。
 */
export function applyBuiltinEndpoints(
  preset: BuiltinServerPreset,
  values: Record<string, string | undefined>,
): McpServerConfig {
  const config = { ...preset.server, headers: { ...preset.server.headers } };
  for (const field of preset.endpoints) {
    const value = (values[endpointKey(field)] ?? "").trim();
    if (value.length === 0) continue;
    if (field.kind === "url") config.url = value;
    else if (field.header) config.headers = { ...config.headers, [field.header]: value };
  }
  for (const field of preset.secrets) {
    config.headers = { ...config.headers, [field.header]: `vault://${field.entry}` };
  }
  return config;
}
