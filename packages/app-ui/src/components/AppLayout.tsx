// 全局布局（UI 分册 §2/§3）：顶栏（Logo/搜索/MCP 灯/队列角标）+ 左导航 + 主区域。
import { useCallback, useEffect, useMemo, useState } from "react";
import { taskApi } from "../bridge";
import type { IpcBridge, QueueCounts } from "../bridge";
import { GlobalSearch } from "./GlobalSearch";
import { StatusBadge } from "./StatusBadge";
import { useTranslation } from "react-i18next";

interface Props {
  bridge: IpcBridge;
  active: string;
  onNavigate: (item: string) => void;
  onSearchSelect?: (key: string) => void;
  /** 点击队列角标跳任务中心（UI §14 N1）。 */
  onQueueBadgeClick?: () => void;
  children: React.ReactNode;
}

const NAV = [
  { id: "tickets", label: "工单中心", icon: "▤" },
  { id: "tasks", label: "任务中心", icon: "◷" },
  { id: "history", label: "历史归档", icon: "▣" },
  { id: "mcp", label: "MCP 管理", icon: "⌘" },
  { id: "skills", label: "Skill 管理", icon: "◇" },
  { id: "agents", label: "Agent 管理", icon: "◈" },
  { id: "settings", label: "设置", icon: "⚙" },
] as const;

export function AppLayout({
  bridge,
  active,
  onNavigate,
  onSearchSelect,
  onQueueBadgeClick,
  children,
}: Props): JSX.Element {
  const { t } = useTranslation();
  const counts = useQueueCounts(bridge);
  // 角标显示等待人工的任务数（UI §14 N1）；没有待人工时退回显示运行数。
  const waiting = counts?.waitingHuman ?? 0;
  const running = counts?.running ?? 0;
  return (
    <div className="app-shell">
      <header className="app-toolbar">
        <div className="app-brand">
          <span className="app-brand-mark" aria-hidden="true">
            MX
          </span>
          <span>{t("Jira 故障自愈 Agent 客户端")}</span>
        </div>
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
          <StatusBadge text="MCP" tone="gray" />
        </span>
      </header>
      <div className="app-body">
        <nav className="app-sidebar" aria-label={t("主导航")}>
          <div className="sidebar-label">{t("工作区")}</div>
          {NAV.map((item) => (
            <button
              type="button"
              key={item.label}
              className={`sidebar-item${active === item.label ? " active" : ""}`}
              aria-pressed={active === item.label}
              onClick={() => onNavigate(item.label)}
            >
              <span className="sidebar-icon" aria-hidden="true">
                {item.icon}
              </span>
              <span className="sidebar-item-label">{t(`nav.${item.id}`)}</span>
            </button>
          ))}
        </nav>
        <main className="app-content">{children}</main>
      </div>
    </div>
  );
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
