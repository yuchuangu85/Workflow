// IPC handlers（S15/S14）：ticket.searchLocal / ticket.searchJira / app.getState + ticket 业务闭环。
// electron 注册为薄封装；纯函数 create*Handlers 供单测。
import * as fs from "fs";
import * as path from "path";
import { agentHome, workspacePaths } from "@mx/core-config";
import {
  AuditWriter,
  decodeJson,
  encodeJson,
  openDatabase,
  TicketDao,
  TicketSearch,
} from "@mx/core-storage";
import type { TicketRow } from "@mx/core-storage";
import { JiraRestClient } from "@mx/jira-client";
import type { JiraTicket } from "@mx/jira-client";
import { McpConfigStore, McpManager } from "@mx/mcp-client";
import type { McpServerConfig, TestConnectionResult } from "@mx/mcp-client";
import { TypedError } from "@mx/shared-ipc";
import { GateManager, JiraWorkflowService } from "@mx/task-core";
import type { PullPageResult, WalkOrderRequest, WalkOrderResult } from "@mx/task-core";

export interface SearchResult {
  key: string;
  title: string;
  status: string | null;
  source: "local" | "jira";
  updatedAt?: string;
}

export interface SearchHandlersDeps {
  search: TicketSearch;
  tickets: TicketDao;
  jira?: JiraRestClient;
}

export function createSearchHandlers(deps: SearchHandlersDeps) {
  return {
    async searchLocal(payload: unknown): Promise<SearchResult[]> {
      const p = (payload ?? {}) as { query?: string };
      if (!p.query) return [];
      return deps.search.search(p.query, 20).map((r) => ({
        key: r.key,
        title: r.title,
        status: r.status,
        source: "local" as const,
      }));
    },
    async searchJira(payload: unknown): Promise<SearchResult[]> {
      const p = (payload ?? {}) as { mode?: string; jql?: string; conditions?: { text?: string } };
      if (!deps.jira) throw new TypedError("E_AUTH", "未配置 Jira 实例或凭证");
      let tickets: JiraTicket[];
      if (p.mode === "jql" && p.jql) {
        tickets = await deps.jira.search(p.jql);
      } else {
        const text = p.conditions?.text ?? "";
        tickets = await deps.jira.search('text ~ "' + text + '" ORDER BY updated DESC');
      }
      return tickets.map((t) => ({
        key: t.key,
        title: t.title,
        status: t.status,
        source: "jira" as const,
        updatedAt: t.updatedAt,
      }));
    },
  };
}

// —— S14 ticket 业务闭环 handlers（纯函数，供单测；electron 薄封装）——

function ticketToRow(t: JiraTicket): TicketRow {
  return {
    key: t.key,
    title: t.title,
    type: t.type,
    status: t.status,
    priority: t.priority,
    assignee: t.assignee,
    reporter: t.reporter,
    project: t.project,
    components: encodeJson(t.components),
    labels: encodeJson(t.labels),
    fix_versions: encodeJson(t.fixVersions),
    affects_versions: encodeJson(t.affectsVersions),
    description_md: t.descriptionMd,
    environment: t.environment,
    url: t.url,
    updated_at: t.updatedAt,
  };
}

export interface TicketHandlersDeps {
  tickets: TicketDao;
  jira?: JiraRestClient;
  workflow?: JiraWorkflowService;
}

export function createTicketHandlers(deps: TicketHandlersDeps) {
  const requireWorkflow = (): JiraWorkflowService => {
    if (!deps.workflow) throw new TypedError("E_AUTH", "未配置 Jira 实例或凭证");
    return deps.workflow;
  };
  return {
    /** 工单详情：本地优先，缺失时远程兜底并 upsert 本地库。 */
    async get(payload: unknown): Promise<JiraTicket> {
      const p = (payload ?? {}) as { key?: string };
      if (!p.key) throw new TypedError("E_VALIDATION", "缺少工单 key");
      const local = deps.tickets.get(p.key);
      if (local) {
        return {
          key: local.key,
          title: local.title,
          type: local.type,
          status: local.status,
          priority: local.priority,
          assignee: local.assignee,
          reporter: local.reporter,
          project: local.project,
          components: decodeJson<string[]>(local.components),
          labels: decodeJson<string[]>(local.labels),
          fixVersions: decodeJson<string[]>(local.fix_versions),
          affectsVersions: decodeJson<string[]>(local.affects_versions),
          descriptionMd: local.description_md ?? "",
          environment: local.environment,
          url: local.url ?? "",
          updatedAt: local.updated_at,
        };
      }
      if (!deps.jira) throw new TypedError("E_AUTH", "未配置 Jira 实例或凭证");
      const remote = await deps.jira.getIssue(p.key);
      deps.tickets.upsert(ticketToRow(remote));
      return remote;
    },
    /** 增量拉取（契约 rest-api §1：startAt 游标），拉到的单入库。 */
    async pull(payload: unknown): Promise<PullPageResult> {
      const p = (payload ?? {}) as { jql?: string; cursor?: number; pageSize?: number };
      if (!p.jql) throw new TypedError("E_VALIDATION", "缺少 JQL");
      const page = await requireWorkflow().pullPage(p.jql, p.cursor ?? 0, p.pageSize ?? 50);
      for (const t of page.issues) deps.tickets.upsert(ticketToRow(t));
      return page;
    },
    /** 刷新单条状态：远程回查并更新本地。 */
    async refreshStatus(payload: unknown): Promise<JiraTicket> {
      const p = (payload ?? {}) as { key?: string };
      if (!p.key) throw new TypedError("E_VALIDATION", "缺少工单 key");
      if (!deps.jira) throw new TypedError("E_AUTH", "未配置 Jira 实例或凭证");
      const remote = await deps.jira.getIssue(p.key);
      deps.tickets.upsert(ticketToRow(remote));
      return remote;
    },
    /** 走单闭环（N16/N17）：G4 凭证校验在 workflow 内。 */
    async transition(payload: unknown): Promise<WalkOrderResult> {
      return requireWorkflow().transition(payload as WalkOrderRequest);
    },
    /** 评论回写（只增）。 */
    async comment(payload: unknown): Promise<{ commentId: string }> {
      const p = (payload ?? {}) as { key?: string; body?: string };
      if (!p.key || typeof p.body !== "string") {
        throw new TypedError("E_VALIDATION", "缺少工单 key 或评论内容");
      }
      return requireWorkflow().comment(p.key, p.body);
    },
    /** 克隆创建新单（create_issue 兜底）。 */
    async clone(payload: unknown): Promise<{ key: string; sourceKey: string }> {
      const p = (payload ?? {}) as { sourceKey?: string; overrides?: Record<string, unknown> };
      if (!p.sourceKey) throw new TypedError("E_VALIDATION", "缺少源工单 key");
      return requireWorkflow().clone(p.sourceKey, p.overrides ?? {});
    },
    /** 重复确认/关联：relation=duplicate 时 fromKey duplicates toKey。 */
    async duplicateConfirm(payload: unknown): Promise<{ ok: true }> {
      const p = (payload ?? {}) as {
        fromKey?: string;
        toKey?: string;
        relation?: string;
      };
      if (!p.fromKey || !p.toKey) throw new TypedError("E_VALIDATION", "缺少链接两端工单 key");
      const wf = requireWorkflow();
      if (p.relation === "relates") return wf.relate(p.fromKey, p.toKey);
      if (p.relation === "duplicate") return wf.markDuplicate(p.fromKey, p.toKey);
      // 默认重复（渠道契约 duplicateConfirm 主语义）。
      return wf.markDuplicate(p.fromKey, p.toKey);
    },
  };
}

// MCP 管理 handlers（纯函数，供单测；electron 薄封装）。
export interface McpHandlersDeps {
  store: McpConfigStore;
  manager: McpManager;
}

export interface McpListItem {
  id: string;
  name?: string;
  state: string;
  toolsCount: number;
}

export function createMcpHandlers(deps: McpHandlersDeps) {
  return {
    list(): McpListItem[] {
      const status = deps.manager.listServers();
      const cfg = deps.store.load().config;
      return status.map((s) => {
        const server = cfg.servers.find((x) => x.id === s.id);
        return { id: s.id, name: server?.name, state: s.state, toolsCount: s.toolsCount };
      });
    },
    tools(): Array<{
      qualifiedName: string;
      serverId: string;
      description?: string;
      enabled: boolean;
      source: string;
    }> {
      return deps.manager.listTools().map((t) => ({
        qualifiedName: t.qualifiedName,
        serverId: t.serverId,
        description: t.description,
        enabled: t.enabled,
        source: t.source,
      }));
    },
    add(payload: unknown): { id: string } {
      const p = payload as McpServerConfig;
      deps.store.upsertServer(p);
      deps.manager.sync();
      return { id: p.id };
    },
    update(payload: unknown): { id: string } {
      const p = payload as McpServerConfig;
      deps.store.upsertServer(p);
      deps.manager.sync();
      return { id: p.id };
    },
    remove(payload: unknown): { id: string } {
      const p = payload as { id: string };
      deps.store.removeServer(p.id);
      deps.manager.sync();
      return { id: p.id };
    },
    async test(payload: unknown): Promise<TestConnectionResult> {
      return deps.manager.test(payload as McpServerConfig);
    },
    enableTool(payload: unknown): { ok: true } {
      const p = payload as { tool: string };
      deps.manager.setToolEnabled(p.tool, true);
      return { ok: true };
    },
    disableTool(payload: unknown): { ok: true } {
      const p = payload as { tool: string };
      deps.manager.setToolEnabled(p.tool, false);
      return { ok: true };
    },
  };
}

// Electron 组装：工作区 DB + 配置里的 Jira 实例（凭证经 vault 解析，S15 无凭证时返回 E_AUTH 提示）。
export function registerIpcHandlers(
  ipcMain: Electron.IpcMain,
  broadcast: (topic: string, payload: unknown) => void,
): void {
  const home = agentHome();
  const paths = workspacePaths(home);
  const db = openDatabase(path.join(paths.root, "storage.db"));
  const deps: SearchHandlersDeps = {
    search: new TicketSearch(db),
    tickets: new TicketDao(db),
  };
  // Jira 客户端：读配置 jira.instanceUrl；PAT 待 S16 配置向导接入 vault。
  const configFile = paths.userConfigFile;
  if (fs.existsSync(configFile)) {
    const cfg = JSON.parse(fs.readFileSync(configFile, "utf8")) as {
      jira?: { instanceUrl?: string };
    };
    if (cfg.jira?.instanceUrl) {
      deps.jira = new JiraRestClient({
        baseUrl: cfg.jira.instanceUrl.replace(/\/$/, ""),
        tokenProvider: async () => {
          throw new TypedError("E_AUTH", "PAT 未配置（S16 配置向导接入）");
        },
      });
    }
  }
  const handlers = createSearchHandlers(deps);

  // S14 业务闭环：GateManager（G4）+ 审计写入（先脱敏）+ workflow 装配。
  const gate = new GateManager();
  const audit = new AuditWriter(db);
  const workflow = deps.jira
    ? new JiraWorkflowService({
        jira: deps.jira,
        gate,
        audit: (event, payload) => audit.append({ actor: "ui", action: event, payload }),
      })
    : undefined;
  const ticket = createTicketHandlers({
    tickets: deps.tickets,
    jira: deps.jira,
    workflow,
  });

  // MCP 管理面（S6）：McpManager + 配置 store 装配。
  const mcpStore = new McpConfigStore(path.join(paths.root, "mcp-servers.json"));
  const mcpManager = new McpManager(mcpStore);
  mcpManager.sync();
  const mcp = createMcpHandlers({ store: mcpStore, manager: mcpManager });
  mcpManager.on("serverStateChanged", (e: { id: string; to: string }) => {
    broadcast("mcp.status_changed", { serverId: e.id, state: e.to });
  });

  ipcMain.handle("ticket.searchLocal", (_e, payload: unknown) => handlers.searchLocal(payload));
  ipcMain.handle("ticket.searchJira", (_e, payload: unknown) => handlers.searchJira(payload));
  ipcMain.handle("ticket.get", (_e, payload: unknown) => ticket.get(payload));
  ipcMain.handle("ticket.pull", (_e, payload: unknown) => ticket.pull(payload));
  ipcMain.handle("ticket.refreshStatus", (_e, payload: unknown) => ticket.refreshStatus(payload));
  ipcMain.handle("ticket.transition", (_e, payload: unknown) => ticket.transition(payload));
  ipcMain.handle("ticket.comment", (_e, payload: unknown) => ticket.comment(payload));
  ipcMain.handle("ticket.clone", (_e, payload: unknown) => ticket.clone(payload));
  ipcMain.handle("ticket.duplicateConfirm", (_e, payload: unknown) =>
    ticket.duplicateConfirm(payload),
  );
  ipcMain.handle("app.getState", () => ({ mcpAggStatus: "gray", queueCount: 0, version: "0.1.0" }));
  ipcMain.handle("mcp.list", () => mcp.list());
  ipcMain.handle("mcp.tools", () => mcp.tools());
  ipcMain.handle("mcp.add", (_e, payload: unknown) => mcp.add(payload));
  ipcMain.handle("mcp.update", (_e, payload: unknown) => mcp.update(payload));
  ipcMain.handle("mcp.remove", (_e, payload: unknown) => mcp.remove(payload));
  ipcMain.handle("mcp.test", (_e, payload: unknown) => mcp.test(payload));
  ipcMain.handle("mcp.enableTool", (_e, payload: unknown) => mcp.enableTool(payload));
  ipcMain.handle("mcp.disableTool", (_e, payload: unknown) => mcp.disableTool(payload));
}
