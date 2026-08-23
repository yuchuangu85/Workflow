// 全局布局（UI 分册 §2/§3）：顶栏（Logo/搜索/MCP 灯/队列角标）+ 左导航 + 主区域。
import { useState } from "react";
import type { IpcBridge } from "../bridge";
import { GlobalSearch } from "./GlobalSearch";
import { StatusBadge } from "./StatusBadge";

interface Props {
  bridge: IpcBridge;
  children: React.ReactNode;
}

const NAV = ["工单中心", "任务中心", "历史归档", "MCP 管理", "设置"] as const;

export function AppLayout({ bridge, children }: Props): JSX.Element {
  const [active, setActive] = useState<string>("工单中心");
  const [mcpStatus, setMcpStatus] = useState<string>("gray");
  const [queueCount, setQueueCount] = useState(0);

  void bridge;
  void setMcpStatus;
  void setQueueCount;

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
        <GlobalSearch bridge={bridge} onSelect={(key) => console.log("选择工单", key)} />
        <span style={{ marginLeft: "auto", display: "flex", gap: 8, alignItems: "center" }}>
          <StatusBadge
            text="MCP"
            tone={mcpStatus === "green" ? "green" : mcpStatus === "yellow" ? "yellow" : "gray"}
          />
          {queueCount > 0 && <span style={{ fontSize: 12 }}>队列 {queueCount}</span>}
        </span>
      </header>
      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        <nav style={{ width: 140, borderRight: "1px solid #e0e0e0", padding: 8 }}>
          {NAV.map((item) => (
            <div
              key={item}
              onClick={() => setActive(item)}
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
