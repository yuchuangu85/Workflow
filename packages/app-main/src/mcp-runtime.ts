import type { Db } from "@jira/core-storage";
import { GateManager, approvalPayloadHash, type GateAuditRecord } from "@jira/task-core";
import type { McpToolInfo, RestProvider, ToolQuotaStore } from "@jira/mcp-client";
import type { JiraRestClient } from "@jira/jira-client";
import { TypedError } from "@jira/shared-ipc";

export class SqliteMcpQuotaStore implements ToolQuotaStore {
  constructor(private readonly db: Db) {}
  async consumeDaily(input: {
    serverId: string;
    utcDate: string;
    limit: number;
  }): Promise<{ allowed: boolean; used: number }> {
    if (
      !input.serverId ||
      !/^\d{4}-\d{2}-\d{2}$/.test(input.utcDate) ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1
    )
      throw new TypedError("E_VALIDATION", "MCP 配额参数无效");
    const changed = this.db
      .prepare(
        "INSERT INTO mcp_daily_quota(server_id, utc_date, used) VALUES (?, ?, 1) ON CONFLICT(server_id, utc_date) DO UPDATE SET used=used+1 WHERE used < ? RETURNING used",
      )
      .get(input.serverId, input.utcDate, input.limit) as { used: number } | undefined;
    if (changed) return { allowed: true, used: changed.used };
    const row = this.db
      .prepare("SELECT used FROM mcp_daily_quota WHERE server_id=? AND utc_date=?")
      .get(input.serverId, input.utcDate) as { used: number };
    return { allowed: false, used: row.used };
  }
}
export interface McpToolConfirmation {
  serverId: string;
  tool: string;
  argumentsJson: string;
  payloadHash: string;
}
export type ConfirmMcpTool = (request: McpToolConfirmation) => Promise<boolean>;
export function createMcpToolAuthorizer(
  confirm: ConfirmMcpTool | undefined,
  audit?: (event: GateAuditRecord) => void,
) {
  // Standalone native confirmations do not invent task_session rows or reuse task approvals.
  const gate = new GateManager({ approvalTtlSeconds: 300, audit });
  let confirmationActive = false;
  return async (request: {
    serverId: string;
    tool: string;
    args: unknown;
    approvalId?: string;
  }): Promise<boolean> => {
    if (!confirm || confirmationActive) return false;
    const payload = structuredClone({
      serverId: request.serverId,
      tool: request.tool,
      args: request.args,
    });
    const argumentsJson = JSON.stringify(payload.args, null, 2);
    if (typeof argumentsJson !== "string" || Buffer.byteLength(argumentsJson) > 8192) return false;
    const binding = {
      taskId: "mcp-tool:" + payload.serverId,
      kind: "MCP_TOOL" as const,
      payloadHash: approvalPayloadHash(payload),
    };
    const approval = gate.request(
      binding.taskId,
      binding.kind,
      { serverId: payload.serverId, tool: payload.tool, payloadHash: binding.payloadHash },
      binding,
    );
    confirmationActive = true;
    try {
      const approved = await confirm({
        serverId: payload.serverId,
        tool: payload.tool,
        argumentsJson,
        payloadHash: binding.payloadHash,
      });
      if (!approved) {
        gate.reject(approval.approvalId, "用户拒绝 MCP 工具调用");
        return false;
      }
      gate.approve(approval.approvalId, "主进程原生确认", binding);
      gate.consume(approval.approvalId, binding);
      return true;
    } catch {
      return false;
    } finally {
      confirmationActive = false;
    }
  };
}

const keySchema = {
  type: "object",
  required: ["key"],
  properties: { key: { type: "string", minLength: 1 } },
  additionalProperties: false,
};
const paging = {
  startAt: { type: "integer", minimum: 0 },
  maxResults: { type: "integer", minimum: 1, maximum: 50 },
};
export const JIRA_REST_READ_TOOLS: McpToolInfo[] = [
  ...["getIssue", "listComments", "listAttachments", "getTransitions"].map((tool) => ({
    name: "jira." + tool,
    inputSchema: keySchema,
  })),
  ...["search", "searchPage"].map((tool) => ({
    name: "jira." + tool,
    inputSchema: {
      type: "object",
      required: ["jql"],
      properties: { jql: { type: "string" }, ...paging, nextPageToken: { type: "string" } },
      additionalProperties: false,
    },
  })),
  {
    name: "jira.listProjects",
    inputSchema: { type: "object", properties: paging, additionalProperties: false },
  },
  {
    name: "jira.getProject",
    inputSchema: {
      type: "object",
      required: ["key"],
      properties: { key: { type: "string", minLength: 1 } },
      additionalProperties: false,
    },
  },
  {
    name: "jira.listStatuses",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "jira.searchUsers",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: { query: { type: "string" }, ...paging },
      additionalProperties: false,
    },
  },
];
export function createJiraRestProvider(
  currentClient: () => JiraRestClient | undefined,
): RestProvider {
  const names = new Set(JIRA_REST_READ_TOOLS.map((tool) => tool.name));
  return {
    id: "jira-rest",
    has: (tool) => names.has(tool),
    async call(tool, args) {
      if (!names.has(tool))
        throw new TypedError("E_PERMISSION", "REST fallback 仅允许已登记的 Jira 只读能力");
      const client = currentClient();
      if (!client) throw new TypedError("E_AUTH", "Jira REST fallback 尚未配置");
      return client.call(tool, args);
    },
  };
}
