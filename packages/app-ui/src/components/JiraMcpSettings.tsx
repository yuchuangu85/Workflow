import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { IpcBridge } from "../bridge";

interface ServerChoice {
  id: string;
  name?: string;
}

export function JiraMcpSettings({ bridge }: { bridge?: IpcBridge }): JSX.Element {
  const { t } = useTranslation();
  const [servers, setServers] = useState<ServerChoice[]>([]);
  const [serverId, setServerId] = useState("");
  const [siteUrl, setSiteUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const selectionRevision = useRef(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void (async () => {
      try {
        if (!bridge) throw new Error(t("当前没有可用的应用连接"));
        const [list, saved] = await Promise.all([
          bridge.invoke("mcp.list", {}),
          bridge.invoke("jiraMcp.getConfig", {}),
        ]);
        if (!active) return;
        if (!list.ok || !saved.ok) {
          throw new Error(
            list.error?.message ?? saved.error?.message ?? t("读取 Jira MCP 设置失败"),
          );
        }
        const data = saved.data as { config?: { serverId: string; siteUrl?: string } | null };
        setServers(Array.isArray(list.data) ? (list.data as ServerChoice[]) : []);
        setServerId(data.config?.serverId ?? "");
        setSiteUrl(data.config?.siteUrl ?? "");
      } catch (error) {
        if (active)
          setMessage(error instanceof Error ? error.message : t("读取 Jira MCP 设置失败"));
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
      selectionRevision.current++;
    };
  }, [bridge, t]);

  const selectServer = async (id: string): Promise<void> => {
    const revision = ++selectionRevision.current;
    setServerId(id);
    setSiteUrl("");
    setMessage("");
    if (!id || !bridge) return;
    setBusy(true);
    try {
      const result = await bridge.invoke("mcp.get", { id });
      if (revision !== selectionRevision.current) return;
      if (!result.ok) throw new Error(result.error?.message ?? t("读取 Jira MCP 设置失败"));
      const data = result.data as { server: { headers?: Record<string, string> } };
      setSiteUrl(data.server.headers?.["X-JIRA-URL"] ?? "");
    } catch (error) {
      if (revision === selectionRevision.current)
        setMessage(error instanceof Error ? error.message : t("读取 Jira MCP 设置失败"));
    } finally {
      if (revision === selectionRevision.current) setBusy(false);
    }
  };

  const save = async (): Promise<void> => {
    if (!bridge || loading || busy || !serverId || !siteUrl.trim()) return;
    setBusy(true);
    setMessage("");
    try {
      const result = await bridge.invoke("jiraMcp.saveConfig", {
        version: 1,
        serverId,
        siteUrl: siteUrl.trim(),
      });
      if (!result.ok) throw new Error(result.error?.message ?? t("保存 Jira MCP 设置失败"));
      setSiteUrl(siteUrl.trim());
      setMessage(t("Jira MCP 设置已保存；连接将按新地址重建。"));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : t("保存 Jira MCP 设置失败"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-view-card" aria-labelledby="jira-mcp-heading">
      <div className="settings-view-heading">
        <h3 id="jira-mcp-heading">Jira MCP</h3>
        <p>{t("配置 Jira MCP 使用的站点地址。MCP 服务端地址和 Token 仍在“MCP 管理”中维护。")}</p>
      </div>
      <div className="settings-form">
        <label>
          <span>{t("Jira MCP 服务器")}</span>
          <select
            aria-label={t("Jira MCP 服务器")}
            value={serverId}
            disabled={loading || busy || !bridge}
            onChange={(event) => void selectServer(event.target.value)}
          >
            <option value="">{t("请选择 MCP 服务器")}</option>
            {servers.map((server) => (
              <option key={server.id} value={server.id}>
                {server.name ?? server.id}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{t("Jira 站点地址")} *</span>
          <input
            aria-label={t("Jira 站点地址")}
            value={siteUrl}
            disabled={loading || busy || !bridge}
            onChange={(event) => setSiteUrl(event.target.value)}
            placeholder="https://jira.example.com/"
            inputMode="url"
          />
        </label>
      </div>
      {message && (
        <p className="settings-feedback" role="status">
          {message}
        </p>
      )}
      <div className="settings-actions">
        <button
          type="button"
          className="primary"
          disabled={loading || busy || !bridge || !serverId || !siteUrl.trim()}
          onClick={() => void save()}
        >
          {busy ? t("保存中…") : t("保存 Jira MCP 设置")}
        </button>
      </div>
    </section>
  );
}
