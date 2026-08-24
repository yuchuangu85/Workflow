// 全局布局（UI 分册 §2/§3）：顶栏（Logo/搜索/MCP 灯/队列角标）+ 左导航 + 主区域。
import type { IpcBridge } from "../bridge";
import { GlobalSearch } from "./GlobalSearch";
import { StatusBadge } from "./StatusBadge";

interface Props {
  bridge: IpcBridge;
  active: string;
  onNavigate: (item: string) => void;
  onSearchSelect?: (key: string) => void;
  children: React.ReactNode;
}

const NAV = [
  { label: "工单中心", icon: "▤" },
  { label: "任务中心", icon: "◷" },
  { label: "历史归档", icon: "▣" },
  { label: "MCP 管理", icon: "⌘" },
  { label: "Skill 管理", icon: "◇" },
  { label: "设置", icon: "⚙" },
] as const;

export function AppLayout({
  bridge,
  active,
  onNavigate,
  onSearchSelect,
  children,
}: Props): JSX.Element {
  return (
    <div className="app-shell">
      <header className="app-toolbar">
        <div className="app-brand">
          <span className="app-brand-mark" aria-hidden="true">
            MX
          </span>
          <span>Jira 故障自愈 Agent 客户端</span>
        </div>
        <GlobalSearch bridge={bridge} onSelect={(key) => onSearchSelect?.(key)} />
        <span className="toolbar-status">
          <StatusBadge text="MCP" tone="gray" />
        </span>
      </header>
      <div className="app-body">
        <nav className="app-sidebar" aria-label="主导航">
          <div className="sidebar-label">工作区</div>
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
              <span className="sidebar-item-label">{item.label}</span>
            </button>
          ))}
        </nav>
        <main className="app-content">{children}</main>
      </div>
    </div>
  );
}
