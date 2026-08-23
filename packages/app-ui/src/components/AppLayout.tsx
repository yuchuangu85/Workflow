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

const NAV = ["工单中心", "任务中心", "历史归档", "MCP 管理", "Skill 管理", "设置"] as const;

export function AppLayout({
  bridge,
  active,
  onNavigate,
  onSearchSelect,
  children,
}: Props): JSX.Element {
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
      <header
        style={{
          display: "flex",
          alignItems: "center",
          gap: 16,
          padding: "8px 16px",
          borderBottom: "1px solid #e0e0e0",
        }}
      >
        <strong>Jira 故障自愈 Agent 客户端</strong>
        <GlobalSearch bridge={bridge} onSelect={(key) => onSearchSelect?.(key)} />
        <span style={{ marginLeft: "auto", display: "flex", gap: 8, alignItems: "center" }}>
          <StatusBadge text="MCP" tone="gray" />
        </span>
      </header>
      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        <nav style={{ width: 140, borderRight: "1px solid #e0e0e0", padding: 8 }}>
          {NAV.map((item) => (
            <div
              key={item}
              onClick={() => onNavigate(item)}
              style={{
                padding: "8px 10px",
                cursor: "pointer",
                background: active === item ? "#e3f2fd" : "transparent",
                borderRadius: 4,
              }}
            >
              {item}
            </div>
          ))}
        </nav>
        <main style={{ flex: 1, overflow: "auto", padding: 16 }}>{children}</main>
      </div>
    </div>
  );
}
