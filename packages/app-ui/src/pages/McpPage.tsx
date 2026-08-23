// MCP 管理页（MCP 分册 §10）：服务器列表 / 添加表单 / 测试连接 / 工具开关。
import { useEffect, useState } from "react";
import type { IpcBridge } from "../bridge";
import { StatusBadge } from "../components/StatusBadge";

interface ServerItem {
  id: string;
  name?: string;
  state: string;
  toolsCount: number;
}

interface ToolItem {
  qualifiedName: string;
  serverId: string;
  description?: string;
  enabled: boolean;
  source: string;
}

const STATE_TONE: Record<string, "green" | "yellow" | "red" | "gray"> = {
  READY: "green",
  DEGRADED: "yellow",
  RECONNECTING: "yellow",
  INITIALIZING: "yellow",
  SPAWNING: "yellow",
  CONNECTING: "yellow",
  FAILED: "red",
  DISABLED: "gray",
  IDLE: "gray",
};

export function McpPage({ bridge }: { bridge: IpcBridge }): JSX.Element {
  const [servers, setServers] = useState<ServerItem[]>([]);
  const [tools, setTools] = useState<ToolItem[]>([]);
  const [draft, setDraft] = useState({
    id: "",
    name: "",
    transport: "stdio",
    command: "",
    url: "",
  });
  const [testResult, setTestResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = async (): Promise<void> => {
    const r = await bridge.invoke("mcp.list", {});
    if (r.ok) setServers(r.data as ServerItem[]);
    const t = await bridge.invoke("mcp.tools", {});
    if (t.ok) setTools(t.data as ToolItem[]);
  };

  useEffect(() => {
    void refresh();
    const off = bridge.on("mcp.status_changed", () => void refresh());
    return off;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const add = async (): Promise<void> => {
    const payload = {
      id: draft.id,
      name: draft.name || undefined,
      enabled: true,
      transport: draft.transport,
      command: draft.transport === "stdio" ? draft.command : undefined,
      url: draft.transport !== "stdio" ? draft.url : undefined,
      status: "inspect",
    };
    const r = await bridge.invoke("mcp.add", payload);
    if (r.ok) {
      setError(null);
      await refresh();
    } else {
      setError(r.error?.message ?? "添加失败");
    }
  };

  const remove = async (id: string): Promise<void> => {
    await bridge.invoke("mcp.remove", { id });
    await refresh();
  };

  const test = async (): Promise<void> => {
    const payload = {
      id: draft.id || "test-draft",
      enabled: true,
      transport: draft.transport,
      command: draft.transport === "stdio" ? draft.command : undefined,
      url: draft.transport !== "stdio" ? draft.url : undefined,
    };
    const r = await bridge.invoke("mcp.test", payload);
    if (r.ok) {
      const t = r.data as { protocolVersion: string; tools: unknown[]; latencyMs: number };
      setTestResult(
        "协议 " + t.protocolVersion + " · 工具 " + t.tools.length + " · 延迟 " + t.latencyMs + "ms",
      );
      setError(null);
    } else {
      setTestResult(null);
      setError(r.error?.message ?? "测试失败");
    }
  };

  const toggle = async (tool: ToolItem): Promise<void> => {
    await bridge.invoke(tool.enabled ? "mcp.disableTool" : "mcp.enableTool", {
      tool: tool.qualifiedName,
    });
    await refresh();
  };

  return (
    <div>
      <h2>MCP 管理</h2>
      {error && <div style={{ color: "#c62828" }}>{error}</div>}
      <table style={{ borderCollapse: "collapse", width: "100%" }}>
        <thead>
          <tr>
            <th style={{ textAlign: "left" }}>id</th>
            <th style={{ textAlign: "left" }}>名称</th>
            <th style={{ textAlign: "left" }}>状态</th>
            <th style={{ textAlign: "left" }}>工具数</th>
            <th style={{ textAlign: "left" }}>操作</th>
          </tr>
        </thead>
        <tbody>
          {servers.map((s) => (
            <tr key={s.id}>
              <td>{s.id}</td>
              <td>{s.name ?? "-"}</td>
              <td>
                <StatusBadge text={s.state} tone={STATE_TONE[s.state] ?? "gray"} />
              </td>
              <td>{s.toolsCount}</td>
              <td>
                <button onClick={() => void remove(s.id)}>删除</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3>添加服务器（新服务器 inspect：工具默认禁用）</h3>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input
          placeholder="id"
          value={draft.id}
          onChange={(e) => setDraft({ ...draft, id: e.target.value })}
          aria-label="服务器 id"
        />
        <input
          placeholder="名称"
          value={draft.name}
          onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          aria-label="服务器名称"
        />
        <select
          value={draft.transport}
          onChange={(e) => setDraft({ ...draft, transport: e.target.value })}
          aria-label="传输方式"
        >
          <option value="stdio">stdio</option>
          <option value="http">http</option>
          <option value="sse">sse</option>
        </select>
        {draft.transport === "stdio" ? (
          <input
            placeholder="command（如 npx）"
            value={draft.command}
            onChange={(e) => setDraft({ ...draft, command: e.target.value })}
            aria-label="command"
          />
        ) : (
          <input
            placeholder="url（https://…）"
            value={draft.url}
            onChange={(e) => setDraft({ ...draft, url: e.target.value })}
            aria-label="url"
          />
        )}
        <button onClick={() => void add()}>添加</button>
        <button onClick={() => void test()}>测试连接</button>
      </div>
      {testResult && <div style={{ color: "#2e7d32" }}>{testResult}</div>}

      <h3>工具浏览（inspect 模式默认禁用，逐个启用）</h3>
      <ul>
        {tools.map((t) => (
          <li key={t.qualifiedName}>
            <label>
              <input type="checkbox" checked={t.enabled} onChange={() => void toggle(t)} />
              {t.qualifiedName}（{t.source === "rest" ? "REST" : t.serverId}）
              {t.description ? " · " + t.description : ""}
            </label>
          </li>
        ))}
      </ul>
      <p style={{ color: "#666", fontSize: 12 }}>
        日志抽屉在 S17 流程页接入（记录流/审计抽屉同源）。
      </p>
    </div>
  );
}
