// MCP 协议与配置类型（MCP 分册 §3.2 / 协议 JSON-RPC 消息）。
export type McpTransportKind = "stdio" | "http" | "sse";

export interface McpToolPolicy {
  mode: "allow" | "deny";
  list: string[];
  /** Host-authored tool names that require an approval callback before dispatch. */
  requiresApproval?: string[];
}

export interface McpToolQuota {
  qps?: number;
  dailyLimit?: number;
  maxConcurrent?: number;
}

export interface McpServerConfig {
  id: string;
  name?: string;
  enabled: boolean;
  transport: McpTransportKind;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  envFile?: string;
  url?: string;
  headers?: Record<string, string>;
  auth?: string;
  namespace?: string;
  toolPolicy?: McpToolPolicy;
  quota?: McpToolQuota;
  status?: "active" | "inspect";
  timeout?: { connectMs?: number; requestMs?: number };
  retry?: { max?: number; backoffMs?: number };
  healthCheck?: { enabled?: boolean; intervalMs?: number };
  priority?: number;
  fallbackFor?: string[];
  tags?: string[];
}

export interface McpConfig {
  version: 1;
  defaults?: {
    timeout?: { connectMs?: number; requestMs?: number };
    retry?: { max?: number; backoffMs?: number };
    healthCheck?: { enabled?: boolean; intervalMs?: number };
  };
  servers: McpServerConfig[];
  routing?: {
    capabilities: Record<string, { providers: string[] }>;
  };
  /** 被用户删除的内置服务器 id：阻止启动播种反复复活（见 config-store.seedBuiltins）。 */
  removedBuiltins?: string[];
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface InitResult {
  protocolVersion: string;
  capabilities: unknown;
  serverInfo?: unknown;
}

export interface TestConnectionResult {
  protocolVersion: string;
  capabilities: unknown;
  tools: McpToolInfo[];
  latencyMs: number;
}
