// 全局布局（UI 分册 §2/§3）：顶栏（Logo/搜索/MCP 灯/队列角标）+ 左导航 + 主区域。
import type { IpcBridge } from "../bridge";
import { GlobalSearch } from "./GlobalSearch";
import { StatusBadge } from "./StatusBadge";
import { useTranslation } from "react-i18next";

interface Props {
  bridge: IpcBridge;
  active: string;
  onNavigate: (item: string) => void;
  onSearchSelect?: (key: string) => void;
  children: React.ReactNode;
}

const NAV = [
  { id: "tickets", label: "工单中心", icon: "▤" },
  { id: "tasks", label: "任务中心", icon: "◷" },
  { id: "history", label: "历史归档", icon: "▣" },
  { id: "mcp", label: "MCP 管理", icon: "⌘" },
  { id: "skills", label: "Skill 管理", icon: "◇" },
  { id: "settings", label: "设置", icon: "⚙" },
] as const;

export function AppLayout({
  bridge,
  active,
  onNavigate,
  onSearchSelect,
  children,
}: Props): JSX.Element {
  const { t } = useTranslation();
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
