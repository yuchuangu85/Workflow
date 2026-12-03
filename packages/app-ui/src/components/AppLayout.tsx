// 全局布局（UI 分册 §2/§3）：固定左侧导航 + 顶栏（搜索/MCP 灯/队列角标）+ 主区域。
import { useCallback, useEffect, useMemo, useState } from "react";
import { taskApi } from "../bridge";
import type { IpcBridge, QueueCounts } from "../bridge";
import { GlobalSearch } from "./GlobalSearch";
import { ErrorNotificationCenter } from "./ErrorNotificationCenter";
import { StatusBadge } from "./StatusBadge";
import type { BadgeTone } from "./StatusBadge";
import { useTranslation } from "react-i18next";

interface Props {
  bridge: IpcBridge;
  active: string;
  showMenuLabels?: boolean;
  onNavigate: (item: string) => void;
  onSearchSelect?: (key: string) => void;
  /** 点击队列角标跳任务中心（UI §14 N1）。 */
  onQueueBadgeClick?: () => void;
  ticketChat?: { open: boolean; onToggle: () => void; panel: React.ReactNode };
  children: React.ReactNode;
}

const NAV_MAIN = [
  { id: "tickets", label: "工单中心", icon: "▤" },
  { id: "tasks", label: "任务中心", icon: "◷" },
  { id: "history", label: "历史归档", icon: "▣" },
  { id: "mcp", label: "MCP 管理", icon: "⌘" },
  { id: "skills", label: "Skill 管理", icon: "◇" },
  { id: "agents", label: "Agent 管理", icon: "◈" },
  { id: "jira-logs", label: "日志管理", icon: "⇩" },
] as const;

const NAV_BOTTOM = [
  { id: "runtime-logs", label: "日志查看", icon: "≡" },
  { id: "settings", label: "设置", icon: "⚙" },
] as const;

export function AppLayout({
  bridge,
  active,
  showMenuLabels = false,
  onNavigate,
  onSearchSelect,
  onQueueBadgeClick,
  ticketChat,
  children,
}: Props): JSX.Element {
  const { t } = useTranslation();
  const counts = useQueueCounts(bridge);
  const mcpStatus = useMcpStatus(bridge, active);
  // 角标显示等待人工的任务数（UI §14 N1）；没有待人工时退回显示运行数。
  const waiting = counts?.waitingHuman ?? 0;
  const running = counts?.running ?? 0;
  const renderNavItem = (item: (typeof NAV_MAIN)[number] | (typeof NAV_BOTTOM)[number]) => (
    <button
      type="button"
      key={item.id}
      className={`sidebar-item${active === item.label ? " active" : ""}`}
      aria-pressed={active === item.label}
      aria-label={t(`nav.${item.id}`)}
      title={showMenuLabels ? undefined : t(`nav.${item.id}`)}
      onClick={() => onNavigate(item.label)}
    >
      <span className="sidebar-icon" aria-hidden="true">
        {item.icon}
      </span>
      {showMenuLabels && <span className="sidebar-item-label">{t(`nav.${item.id}`)}</span>}
    </button>
  );
  return (
    <div className="app-shell">
      <div className={`app-sidebar${showMenuLabels ? "" : " icon-only"}`}>
        <div className="app-sidebar-brand">
          <span className="app-brand-mark" aria-hidden="true">
            MX
          </span>
        </div>
        <nav
          id="main-navigation"
          className="app-navigation-menu"
          aria-label={t("主导航")}
        >
          {showMenuLabels && <div className="sidebar-label">{t("工作区")}</div>}
          <div className="sidebar-nav-main">{NAV_MAIN.map(renderNavItem)}</div>
          <div className="sidebar-nav-divider" role="separator" />
          <div className="sidebar-nav-bottom">{NAV_BOTTOM.map(renderNavItem)}</div>
        </nav>
      </div>
      <div className="app-main">
        <header className="app-toolbar">
          <GlobalSearch bridge={bridge} onSelect={(key) => onSearchSelect?.(key)} />
          <span className="toolbar-status">
            <button
              type="button"
              className={`queue-badge${waiting > 0 ? " waiting" : ""}`}
              aria-label={t("任务队列：{{waiting}} 个待人工，{{running}} 个进行中", {
                waiting,
                running,
              })}
              onClick={() => onQueueBadgeClick?.()}
            >
              <span aria-hidden="true">⏳</span>
              {waiting > 0 ? waiting : running}
            </button>
            <StatusBadge text={mcpStatus.text} tone={mcpStatus.tone} />
            {ticketChat && (
              <button
                type="button"
                className="toolbar-chat-toggle"
                aria-expanded={ticketChat.open}
                aria-controls="ticket-chat-aside"
                onClick={ticketChat.onToggle}
              >
                {t("ticketChat.toggle")}
              </button>
            )}
            <ErrorNotificationCenter moduleName={active} />
          </span>
        </header>
        <div className="app-body">
          <main className="app-content">{children}</main>
          {ticketChat && (
            <aside
              id="ticket-chat-aside"
              className="ticket-chat-aside"
              aria-label={t("ticketChat.title")}
              hidden={!ticketChat.open}
            >
              {ticketChat.panel}
            </aside>
          )}
        </div>
      </div>
    </div>
  );
}

interface McpServerStatus {
  state?: unknown;
}

interface McpStatusSummary {
  text: string;
  tone: BadgeTone;
}

function summarizeMcpStatus(servers: McpServerStatus[]): McpStatusSummary {
  if (servers.length === 0) return { text: "MCP 未配置", tone: "gray" };

  const states = servers.map((server) =>
    typeof server.state === "string" ? server.state.toUpperCase() : "UNKNOWN",
  );
  const count = (state: string): number => states.filter((value) => value === state).length;
  const ready = count("READY");
  const failed = count("FAILED");
  const degraded = count("DEGRADED");

  if (failed > 0) return { text: `MCP 异常 ${failed}/${servers.length}`, tone: "red" };
  if (degraded > 0) return { text: `MCP 降级 ${degraded}/${servers.length}`, tone: "yellow" };
  if (ready === servers.length)
    return { text: `MCP 就绪 ${ready}/${servers.length}`, tone: "green" };
  if (count("DISABLED") === servers.length) return { text: "MCP 已禁用", tone: "gray" };
  return { text: `MCP 连接中 ${ready}/${servers.length}`, tone: "yellow" };
}

/**
 * 顶栏 MCP 状态灯：挂载、导航切换和主进程状态广播时读取完整连接快照。
 * 广播内容可能只含单台服务，故不能据其片段直接判定全局健康度。
 */
function useMcpStatus(bridge: IpcBridge, active: string): McpStatusSummary {
  const [status, setStatus] = useState<McpStatusSummary>({ text: "MCP 状态未知", tone: "gray" });

  useEffect(() => {
    let disposed = false;
    let revision = 0;
    const refresh = async (): Promise<void> => {
      const current = ++revision;
      try {
        const result = await bridge.invoke("mcp.list", {});
        if (disposed || current !== revision) return;
        if (!result.ok || !Array.isArray(result.data)) {
          setStatus({ text: "MCP 状态未知", tone: "gray" });
          return;
        }
        setStatus(summarizeMcpStatus(result.data as McpServerStatus[]));
      } catch {
        if (!disposed && current === revision) {
          setStatus({ text: "MCP 状态未知", tone: "gray" });
        }
      }
    };
    const unsubscribe = bridge.on("mcp.status_changed", () => void refresh());
    void refresh();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [bridge, active]);

  return status;
}

/**
 * 队列计数：挂载时取一次快照，之后靠 queue.changed 事件增量更新（§8.2 推送优先，不轮询）。
 * 取不到就返回 null，角标按 0 渲染——顶栏不能因为这一个计数失败而整体报错。
 */
function useQueueCounts(bridge: IpcBridge): QueueCounts | null {
  const tasks = useMemo(() => taskApi(bridge), [bridge]);
  const [counts, setCounts] = useState<QueueCounts | null>(null);

  const load = useCallback(async () => {
    try {
      setCounts(await tasks.queueCounts());
    } catch {
      setCounts(null);
    }
  }, [tasks]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    return bridge.on("queue.changed", (payload) => {
      const p = payload as Partial<QueueCounts> | null;
      if (!p || typeof p.waitingHuman !== "number") return;
      setCounts({
        queued: p.queued ?? 0,
        running: p.running ?? 0,
        waitingHuman: p.waitingHuman,
        paused: p.paused ?? 0,
      });
    });
  }, [bridge]);

  return counts;
}
