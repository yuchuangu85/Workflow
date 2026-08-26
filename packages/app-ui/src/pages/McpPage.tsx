// MCP 管理页（MCP 分册 §10）：服务器列表 / 添加表单 / 测试连接 / 工具开关。
import { useEffect, useState } from "react";
import type { IpcBridge } from "../bridge";
import { McpServerEditor } from "../components/McpServerEditor";
import { StatusBadge } from "../components/StatusBadge";
import { formatMcpJson, parseMcpJson } from "../mcp-json";
import { useTranslation } from "react-i18next";

interface ServerItem {
  id: string;
  name?: string;
  state: string;
  toolsCount: number;
  lastError?: string;
}

/** 内置模板地址位：应用不内置服务地址，添加时由用户手填。 */
interface BuiltinEndpoint {
  kind: "url" | "header";
  header?: string;
  label: string;
  hint?: string;
  key: string;
  value: string;
}

interface BuiltinItem {
  server: {
    id: string;
    name?: string;
    enabled?: boolean;
    transport?: string;
    url?: string;
    headers?: Record<string, string>;
    status?: string;
  };
  description?: string;
  endpoints?: BuiltinEndpoint[];
  present: boolean;
}

interface ToolItem {
  qualifiedName: string;
  serverId: string;
  description?: string;
  enabled: boolean;
  source: string;
}

interface JiraMcpDraft {
  version: 1;
  serverId: string;
}

const EMPTY_JIRA_MCP: JiraMcpDraft = {
  version: 1,
  serverId: "",
};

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

const EMPTY_DRAFT = {
  id: "",
  name: "",
  transport: "stdio",
  command: "",
  url: "",
};

function readLocalFile(file: File): Promise<string> {
  if (typeof file.text === "function") return file.text();

  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("读取本地文件失败"));
    reader.readAsText(file);
  });
}

export function McpPage({ bridge }: { bridge: IpcBridge }): JSX.Element {
  const { t } = useTranslation();
  const [servers, setServers] = useState<ServerItem[]>([]);
  const [builtins, setBuiltins] = useState<BuiltinItem[]>([]);
  /** 内置模板地址输入：serverId → { endpointKey: 值 }。 */
  const [builtinInputs, setBuiltinInputs] = useState<Record<string, Record<string, string>>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [tools, setTools] = useState<ToolItem[]>([]);
  const [draft, setDraft] = useState(EMPTY_DRAFT);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [formResult, setFormResult] = useState<string | null>(null);
  const [addMode, setAddMode] = useState<"form" | "json">("form");
  const [jsonText, setJsonText] = useState("");
  const [jsonFileName, setJsonFileName] = useState("");
  const [jsonResult, setJsonResult] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);
  const [serverActionResult, setServerActionResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 工具试用面板（评估结论：自研 + 参考 Cline/5ire 交互，见 ADR-015）。
  const [trialServerId, setTrialServerId] = useState<string>("");
  const [trialTool, setTrialTool] = useState<string>("");
  const [trialArgs, setTrialArgs] = useState<string>("{}");
  const [trialResult, setTrialResult] = useState<string | null>(null);
  const [trialBusy, setTrialBusy] = useState(false);
  const [messages, setMessages] = useState<unknown[]>([]);
  const [jiraMcp, setJiraMcp] = useState<JiraMcpDraft>(EMPTY_JIRA_MCP);
  const [jiraConfigured, setJiraConfigured] = useState(false);
  const [jiraMessage, setJiraMessage] = useState<string | null>(null);
  const [jiraBusy, setJiraBusy] = useState(false);

  const refresh = async (): Promise<void> => {
    const r = await bridge.invoke("mcp.list", {});
    if (r.ok) setServers(r.data as ServerItem[]);
    const t = await bridge.invoke("mcp.tools", {});
    if (t.ok) setTools(t.data as ToolItem[]);
    const m = await bridge.invoke("mcp.messages", {});
    if (m.ok) setMessages(m.data as unknown[]);
    const b = await bridge.invoke("mcp.builtins", {});
    if (b.ok) setBuiltins(b.data as BuiltinItem[]);
    const j = await bridge.invoke("jiraMcp.getConfig", {});
    if (j.ok) {
      const value = j.data as { configured?: boolean; config?: JiraMcpDraft | null };
      setJiraConfigured(Boolean(value.configured));
      setJiraMcp(value.config ?? EMPTY_JIRA_MCP);
    }
  };

  /**
   * 按内置模板添加服务器：模板只提供结构，地址由用户手填后拼进配置。
   * Token 仍在「编辑」弹窗里填（只进 vault，不进配置文件）。
   */
  const addBuiltin = async (item: BuiltinItem): Promise<void> => {
    setServerActionResult(null);
    setError(null);
    const endpoints = item.endpoints ?? [];
    const values = builtinInputs[item.server.id] ?? {};
    const missing = endpoints.filter((f) => (values[f.key] ?? "").trim().length === 0);
    if (missing.length > 0) {
      setError(t("请先填写：{{fields}}", { fields: missing.map((f) => t(f.label)).join("、") }));
      return;
    }
    const headers = { ...(item.server.headers ?? {}) };
    let url = item.server.url;
    for (const field of endpoints) {
      const value = (values[field.key] ?? "").trim();
      if (field.kind === "url") url = value;
      else if (field.header) headers[field.header] = value;
    }
    const result = await bridge.invoke("mcp.add", { ...item.server, url, headers });
    if (!result.ok) {
      setError(result.error?.message ?? t("按模板添加服务器失败"));
      return;
    }
    setBuiltinInputs({ ...builtinInputs, [item.server.id]: {} });
    setServerActionResult(t("已按模板添加 {{id}}，请在“编辑”里填写 Token", { id: item.server.id }));
    await refresh();
  };

  const saveJiraMcp = async (): Promise<void> => {
    if (jiraBusy || !jiraMcp.serverId) return;
    setJiraBusy(true);
    setJiraMessage(null);
    const result = await bridge.invoke("jiraMcp.saveConfig", jiraMcp);
    if (result.ok) {
      setJiraConfigured(true);
      setJiraMessage("Jira MCP 配置已保存");
    } else {
      setJiraMessage(result.error?.message ?? "保存 Jira MCP 配置失败");
    }
    setJiraBusy(false);
  };

  const testJiraMcp = async (): Promise<void> => {
    if (jiraBusy || !jiraConfigured) return;
    setJiraBusy(true);
    setJiraMessage(null);
    const result = await bridge.invoke("jiraMcp.test", {});
    if (result.ok) {
      const data = result.data as { total?: number };
      setJiraMessage(`连接成功，可读取 ${data.total ?? 0} 条工单`);
    } else {
      setJiraMessage(result.error?.message ?? "测试 Jira MCP 失败");
    }
    setJiraBusy(false);
  };

  const runTrial = async (): Promise<void> => {
    if (trialBusy) return;
    setTrialBusy(true);
    setTrialResult(null);
    try {
      const r = await bridge.invoke("mcp.callTool", {
        serverId: trialServerId,
        tool: trialTool,
        args: trialArgs,
      });
      if (!r.ok) {
        setTrialResult("调用失败: " + (r.error?.message ?? "未知错误"));
        return;
      }
      const d = r.data as { ok: boolean; data?: unknown; latencyMs: number; error?: string };
      setTrialResult(
        (d.ok ? "✓ 成功" : "✗ 返回错误") +
          (d.latencyMs !== undefined ? " · " + d.latencyMs + "ms" : "") +
          (d.error ? " · " + d.error : "") +
          "\n" +
          JSON.stringify(d.data, null, 2),
      );
    } catch (trialError) {
      setTrialResult(trialError instanceof Error ? trialError.message : String(trialError));
    } finally {
      setTrialBusy(false);
      await refresh();
    }
  };

  const trialTools = tools.filter((t) => t.serverId === trialServerId);

  useEffect(() => {
    void refresh();
    const off = bridge.on("mcp.status_changed", () => void refresh());
    return off;
  }, []);

  const add = async (): Promise<void> => {
    const serverId = draft.id.trim();
    setFormResult(null);
    const payload = {
      id: serverId,
      name: draft.name || undefined,
      enabled: true,
      transport: draft.transport,
      command: draft.transport === "stdio" ? draft.command : undefined,
      url: draft.transport !== "stdio" ? draft.url : undefined,
      status: "inspect",
    };
    const r = await bridge.invoke("mcp.add", payload);
    if (r.ok) {
      setDraft(EMPTY_DRAFT);
      setTestResult(null);
      setFormResult(`服务器 ${serverId} 已保存并添加`);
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

  const reconnect = async (id: string): Promise<void> => {
    if (reconnectingId) return;
    setReconnectingId(id);
    setServerActionResult(null);
    setError(null);
    try {
      const result = await bridge.invoke("mcp.reconnect", { id });
      if (!result.ok) {
        setError(result.error?.message ?? `服务器 ${id} 重连失败`);
        return;
      }
      setServerActionResult(`服务器 ${id} 重连成功`);
    } catch (reconnectError) {
      setError(reconnectError instanceof Error ? reconnectError.message : String(reconnectError));
    } finally {
      await refresh();
      setReconnectingId(null);
    }
  };

  const selectJsonFile = async (file?: File): Promise<void> => {
    setJsonResult(null);
    if (!file) {
      setJsonFileName("");
      setJsonText("");
      return;
    }
    if (!file.name.toLowerCase().endsWith(".json")) {
      setJsonFileName("");
      setJsonText("");
      setError("请选择 .json 格式的 MCP 配置文件");
      return;
    }

    try {
      const content = await readLocalFile(file);
      parseMcpJson(content);
      setJsonText(formatMcpJson(content));
      setJsonFileName(file.name);
      setError(null);
    } catch (readError) {
      setJsonFileName("");
      setJsonText("");
      setError(
        `无法读取 MCP JSON 配置: ${readError instanceof Error ? readError.message : String(readError)}`,
      );
    }
  };

  const importJson = async (): Promise<void> => {
    if (!jsonFileName || !jsonText) {
      setError("请先选择本地 MCP JSON 文件");
      return;
    }
    try {
      const config = parseMcpJson(jsonText);
      const r = await bridge.invoke("mcp.importConfig", config);
      if (!r.ok) {
        setJsonResult(null);
        setError(r.error?.message ?? "导入失败");
        return;
      }
      const result = r.data as { imported: number; updated: number; total: number };
      setJsonResult(
        `已导入 ${result.imported} 个服务器，更新 ${result.updated} 个，当前共 ${result.total} 个。`,
      );
      setError(null);
      await refresh();
    } catch (importError) {
      setJsonResult(null);
      setError(importError instanceof Error ? importError.message : String(importError));
    }
  };

  const exportJson = async (): Promise<void> => {
    if (exporting) return;
    setExporting(true);
    setExportStatus("正在准备 MCP 配置…");
    try {
      const r = await bridge.invoke("mcp.exportConfig", {});
      if (!r.ok) {
        setJsonResult(null);
        setExportStatus(null);
        setError(r.error?.message ?? "导出失败");
        return;
      }
      const result = r.data as {
        content: string;
        path: string;
        count: number;
        canceled?: boolean;
      };
      if (result.canceled) {
        setExportStatus("已取消导出");
        setError(null);
        return;
      }
      const message = `已导出 ${result.count} 个服务器到 ${result.path}，JSON 已载入预览。`;
      setJsonText(result.content);
      setJsonFileName("");
      setAddMode("json");
      setJsonResult(message);
      setExportStatus(message);
      setError(null);
    } catch (exportError) {
      setJsonResult(null);
      setExportStatus(null);
      setError(exportError instanceof Error ? exportError.message : String(exportError));
    } finally {
      setExporting(false);
    }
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

  const formReady =
    draft.id.trim().length > 0 &&
    (draft.transport === "stdio" ? draft.command.trim().length > 0 : draft.url.trim().length > 0);

  return (
    <section className="page">
      <div className="page-toolbar">
        <h2>{t("MCP 管理")}</h2>
        <div className="toolbar-spacer">
          {exportStatus && (
            <span className="mcp-export-status" role="status">
              {exportStatus}
            </span>
          )}
          <button type="button" disabled={exporting} onClick={() => void exportJson()}>
            {exporting ? t("正在导出…") : t("导出配置")}
          </button>
        </div>
      </div>
      {error && <div className="error-message">{error}</div>}
      {serverActionResult && <div className="success-message">{serverActionResult}</div>}
      <table style={{ borderCollapse: "collapse", width: "100%" }}>
        <thead>
          <tr>
            <th style={{ textAlign: "left" }}>id</th>
            <th style={{ textAlign: "left" }}>{t("名称")}</th>
            <th style={{ textAlign: "left" }}>{t("状态")}</th>
            <th style={{ textAlign: "left" }}>{t("工具数")}</th>
            <th style={{ textAlign: "left" }}>{t("操作")}</th>
          </tr>
        </thead>
        <tbody>
          {servers.map((s) => (
            <tr key={s.id}>
              <td>{s.id}</td>
              <td>{s.name ?? "-"}</td>
              <td>
                <StatusBadge text={s.state} tone={STATE_TONE[s.state] ?? "gray"} />
                {s.lastError && (s.state === "FAILED" || s.state === "RECONNECTING") && (
                  <div className="mcp-status-error" title={s.lastError}>
                    {s.lastError}
                  </div>
                )}
              </td>
              <td>{s.toolsCount}</td>
              <td>
                {s.state === "FAILED" && (
                  <button
                    type="button"
                    className="primary"
                    disabled={reconnectingId !== null}
                    aria-label={reconnectingId === s.id ? `正在重连 ${s.id}` : `重连 ${s.id}`}
                    onClick={() => void reconnect(s.id)}
                  >
                    {reconnectingId === s.id ? t("重连中…") : t("重连")}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={t("编辑 {{id}}", { id: s.id })}
                  onClick={() => setEditingId(s.id)}
                >
                  {t("编辑")}
                </button>
                <button onClick={() => void remove(s.id)}>{t("删除")}</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="card jira-mcp-card" style={{ marginTop: 16 }}>
        <div className="card-heading-row">
          <div>
            <h3>Jira MCP</h3>
            <p className="field-help">
              工单中心的搜索、拉取、导入和状态刷新使用此独立数据源。请选择一个已配置的 MCP 服务器。
            </p>
          </div>
          <StatusBadge
            text={jiraConfigured ? "已配置" : "必须配置"}
            tone={jiraConfigured ? "green" : "yellow"}
          />
        </div>
        <div className="mcp-form-row">
          <label>
            MCP 服务器 *
            <select
              aria-label="Jira MCP 服务器"
              value={jiraMcp.serverId}
              onChange={(event) => setJiraMcp({ ...jiraMcp, serverId: event.target.value })}
            >
              <option value="">请选择 MCP 服务器</option>
              {servers.map((server) => (
                <option key={server.id} value={server.id}>
                  {server.name ?? server.id} · {server.state}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="primary"
            disabled={jiraBusy || !jiraMcp.serverId}
            onClick={() => void saveJiraMcp()}
          >
            {jiraBusy ? "处理中…" : "保存配置"}
          </button>
          <button
            type="button"
            disabled={jiraBusy || !jiraConfigured}
            onClick={() => void testJiraMcp()}
          >
            测试读取
          </button>
        </div>
        {jiraMessage && (
          <p className="settings-feedback" role="status">
            {jiraMessage}
          </p>
        )}
      </div>

      {builtins.some((item) => !item.present) && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="card-heading-row">
            <h3>{t("内置模板")}</h3>
          </div>
          <p className="field-help">
            {t(
              "模板只提供请求头与凭证结构，不含任何服务地址。填写你所在环境的地址后添加，再在“编辑”里填 Token。",
            )}
          </p>
          <ul className="mcp-builtin-list">
            {builtins
              .filter((item) => !item.present)
              .map((item) => (
                <li key={item.server.id} className="mcp-builtin-item">
                  <span>
                    {item.server.name ?? item.server.id}
                    {item.description ? ` · ${item.description}` : ""}
                  </span>
                  {(item.endpoints ?? []).map((field) => (
                    <label key={field.key} className="mcp-secret-row">
                      <span>
                        {t(field.label)}（{item.server.id}）
                      </span>
                      <input
                        aria-label={t("{{label}}（{{id}}）", {
                          label: t(field.label),
                          id: item.server.id,
                        })}
                        placeholder={t("手动输入")}
                        value={builtinInputs[item.server.id]?.[field.key] ?? ""}
                        onChange={(e) =>
                          setBuiltinInputs({
                            ...builtinInputs,
                            [item.server.id]: {
                              ...(builtinInputs[item.server.id] ?? {}),
                              [field.key]: e.target.value,
                            },
                          })
                        }
                      />
                      {field.hint && <span className="caption">{t(field.hint)}</span>}
                    </label>
                  ))}
                  <button
                    type="button"
                    aria-label={t("按模板添加 {{id}}", { id: item.server.id })}
                    onClick={() => void addBuiltin(item)}
                  >
                    {t("按模板添加")}
                  </button>
                </li>
              ))}
          </ul>
        </div>
      )}

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-heading-row">
          <h3>{t("添加服务器（新服务器 inspect：工具默认禁用）")}</h3>
          <div className="segmented-control" aria-label="MCP 配置方式">
            <button
              type="button"
              className={addMode === "form" ? "active" : undefined}
              aria-pressed={addMode === "form"}
              onClick={() => setAddMode("form")}
            >
              {t("表单配置")}
            </button>
            <button
              type="button"
              className={addMode === "json" ? "active" : undefined}
              aria-pressed={addMode === "json"}
              onClick={() => setAddMode("json")}
            >
              {t("JSON 配置")}
            </button>
          </div>
        </div>
        {addMode === "form" ? (
          <div className="mcp-form-row">
            <input
              placeholder="id"
              value={draft.id}
              onChange={(e) => setDraft({ ...draft, id: e.target.value })}
              aria-label="服务器 id"
            />
            <input
              placeholder={t("名称")}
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
            <button className="primary" disabled={!formReady} onClick={() => void add()}>
              {t("保存并添加")}
            </button>
            <button onClick={() => void test()}>{t("测试连接")}</button>
          </div>
        ) : (
          <div className="mcp-json-panel">
            <p className="field-help">
              从本机选择一个 JSON 文件，确认预览后导入并添加。支持常见的 <code>mcpServers</code>
              格式、项目的 <code>version/servers</code> 格式、以服务器名称为顶层 key
              的配置、服务器数组或单服务器对象。同 id 会更新，其他现有配置保留。
            </p>
            <div className="mcp-local-file-row">
              <input
                type="file"
                accept=".json,application/json"
                aria-label="选择本地 MCP JSON 文件"
                onChange={(event) => void selectJsonFile(event.target.files?.[0])}
              />
              {jsonFileName && <span>已选择本地文件：{jsonFileName}</span>}
            </div>
            <textarea
              className="json-editor"
              aria-label="MCP JSON 配置预览"
              spellCheck={false}
              readOnly
              placeholder="选择本地 JSON 文件后在此预览"
              value={jsonText}
            />
            <div className="json-actions">
              <button
                type="button"
                className="primary"
                disabled={!jsonFileName || !jsonText}
                onClick={() => void importJson()}
              >
                {t("导入并添加")}
              </button>
            </div>
          </div>
        )}
        {testResult && addMode === "form" && <div className="success-message">{testResult}</div>}
        {formResult && addMode === "form" && <div className="success-message">{formResult}</div>}
        {jsonResult && addMode === "json" && <div className="success-message">{jsonResult}</div>}
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="card-heading-row">
          <h3>{t("工具试用（调试）")}</h3>
        </div>
        <p className="field-help">
          指定服务器直连调用并查看原始消息流（请求/响应已脱敏）。走该服务器，不经业务路由/权限开关——仅用于调试服务器功能。
        </p>
        <div className="mcp-form-row">
          <select
            value={trialServerId}
            onChange={(e) => {
              setTrialServerId(e.target.value);
              setTrialTool("");
            }}
            aria-label="试用服务器"
          >
            <option value="">选择服务器…</option>
            {servers.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name ?? s.id}（{s.state}）
              </option>
            ))}
          </select>
          <select
            value={trialTool}
            onChange={(e) => setTrialTool(e.target.value)}
            aria-label="试用工具"
          >
            <option value="">选择工具…</option>
            {trialTools.map((t) => (
              <option key={t.qualifiedName} value={t.qualifiedName}>
                {t.qualifiedName}
              </option>
            ))}
          </select>
          <textarea
            value={trialArgs}
            onChange={(e) => setTrialArgs(e.target.value)}
            aria-label="工具参数(JSON)"
            style={{ flex: 1, minHeight: 36, fontFamily: "monospace", fontSize: 12 }}
          />
          <button
            className="primary"
            disabled={!trialServerId || !trialTool || trialBusy}
            onClick={() => void runTrial()}
          >
            {trialBusy ? t("调用中…") : t("调用工具")}
          </button>
        </div>
        {trialResult && (
          <pre
            className="mcp-trial-result"
            aria-label="调用结果"
            style={{ background: "#f5f5f5", padding: 8, fontSize: 12, whiteSpace: "pre-wrap" }}
          >
            {trialResult}
          </pre>
        )}
        {messages.length > 0 && (
          <div className="mcp-trial-messages">
            <p className="field-help">最近调用（新→旧）：</p>
            {messages.slice(0, 8).map((m, i) => (
              <pre
                key={i}
                style={{
                  background: "#fafafa",
                  padding: 6,
                  fontSize: 11,
                  whiteSpace: "pre-wrap",
                  borderBottom: "1px solid #eee",
                }}
              >
                {JSON.stringify(m, null, 2)}
              </pre>
            ))}
          </div>
        )}
      </div>

      <h3>{t("工具浏览（高级权限控制）")}</h3>
      <p className="field-help">
        Jira MCP 会使用上方选中的服务器自动识别并启用所需的只读查询工具；其他 MCP 工具仍可在这里逐个启用或禁用。
      </p>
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

      {editingId && (
        <McpServerEditor
          bridge={bridge}
          serverId={editingId}
          onClose={() => setEditingId(null)}
          onSaved={(message) => {
            setServerActionResult(message);
            setError(null);
            void refresh();
          }}
        />
      )}
    </section>
  );
}
