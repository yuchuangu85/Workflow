// IPC handlers（S15 首批）：ticket.searchLocal / ticket.searchJira / app.getState。
// electron 注册为薄封装；纯函数 createSearchHandlers 供单测。
import { agentHome, workspacePaths } from "@mx/core-config";
import { openDatabase, TicketDao, TicketSearch } from "@mx/core-storage";
import { JiraRestClient } from "@mx/jira-client";
import type { JiraTicket } from "@mx/jira-client";
import { TypedError } from "@mx/shared-ipc";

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

// Electron 组装：工作区 DB + 配置里的 Jira 实例（凭证经 vault 解析，S15 无凭证时返回 E_AUTH 提示）。
export function registerIpcHandlers(ipcMain: Electron.IpcMain): void {
  const home = agentHome();
  const paths = workspacePaths(home);
  const db = openDatabase(require("path").join(paths.root, "storage.db"));
  const deps: SearchHandlersDeps = {
    search: new TicketSearch(db),
    tickets: new TicketDao(db),
  };
  // Jira 客户端：读配置 jira.instanceUrl；PAT 待 S16 配置向导接入 vault。
  const configFile = paths.userConfigFile;
  if (require("fs").existsSync(configFile)) {
    const cfg = JSON.parse(require("fs").readFileSync(configFile, "utf8")) as {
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
  ipcMain.handle("ticket.searchLocal", (_e, payload: unknown) => handlers.searchLocal(payload));
  ipcMain.handle("ticket.searchJira", (_e, payload: unknown) => handlers.searchJira(payload));
  ipcMain.handle("app.getState", () => ({ mcpAggStatus: "gray", queueCount: 0, version: "0.1.0" }));
}
