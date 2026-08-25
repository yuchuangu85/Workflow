// MCP 服务器可视化编辑弹窗：地址/请求头/凭证分区编辑。
// 安全约定：Token 只经 mcp.setSecret 写入 vault，不回显、不进配置文件（主设计 §2 D8）。
import { useCallback, useEffect, useMemo, useState } from "react";
import type { IpcBridge } from "../bridge";
import { useTranslation } from "react-i18next";

export interface McpSecretField {
  header: string;
  entry: string;
  label: string;
  hint?: string;
  configured: boolean;
  /** 已配置 Token 的尾部掩码（如 ****ab12），仅供辨认，不是完整值。 */
  preview?: string;
}

/** 内置模板的地址位：应用不内置服务地址，全部由用户手填（全为必填）。 */
export interface McpEndpointField {
  /** url = MCP 服务端地址本身；header = 写进请求头的站点地址。 */
  kind: "url" | "header";
  header?: string;
  label: string;
  hint?: string;
  /** 值映射键：url 用 "url"，请求头用头名。 */
  key: string;
  value: string;
}

export interface McpServerDetail {
  server: {
    id: string;
    name?: string;
    enabled: boolean;
    transport: string;
    command?: string;
    args?: string[];
    url?: string;
    headers?: Record<string, string>;
    status?: string;
  };
  builtin: boolean;
  description?: string;
  secrets: McpSecretField[];
  endpoints?: McpEndpointField[];
}

interface Props {
  bridge: IpcBridge;
  serverId: string;
  onClose: () => void;
  /** 保存成功后通知父级刷新列表。 */
  onSaved: (message: string) => void;
}

/** vault:// 引用位不可在请求头表格里改值，避免用户误把明文写进配置。 */
function isVaultRef(value: string): boolean {
  return /^vault:\/\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
}

export function McpServerEditor({ bridge, serverId, onClose, onSaved }: Props): JSX.Element {
  const { t } = useTranslation();
  const [detail, setDetail] = useState<McpServerDetail | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [command, setCommand] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [statusMode, setStatusMode] = useState("inspect");
  const [headerRows, setHeaderRows] = useState<Array<{ key: string; value: string }>>([]);
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  /** 内置模板地址位的当前输入值，键为 endpoint.key（"url" 或请求头名）。 */
  const [endpointInputs, setEndpointInputs] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError("");
    const result = await bridge.invoke("mcp.get", { id: serverId });
    if (!result.ok) {
      setError(result.error?.message ?? t("读取服务器配置失败"));
      setLoading(false);
      return;
    }
    const data = result.data as McpServerDetail;
    setDetail(data);
    setName(data.server.name ?? "");
    setUrl(data.server.url ?? "");
    setCommand(data.server.command ?? "");
    setEnabled(data.server.enabled !== false);
    setStatusMode(data.server.status ?? "inspect");
    setHeaderRows(
      Object.entries(data.server.headers ?? {}).map(([key, value]) => ({ key, value })),
    );
    setSecretInputs({});
    setEndpointInputs(
      Object.fromEntries((data.endpoints ?? []).map((field) => [field.key, field.value])),
    );
    setLoading(false);
  }, [bridge, serverId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  // 弹窗 Escape 关闭：与工单查询提示弹窗一致挂全局监听。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const transport = detail?.server.transport ?? "http";
  const isStdio = transport === "stdio";
  const endpoints = detail?.endpoints ?? [];
  // 内置模板的地址位在专门的「地址」分区里编辑，不再由通用 url 输入框和请求头表格重复承载。
  const hasEndpoints = endpoints.length > 0;
  const endpointHeaderKeys = useMemo(
    () => new Set(endpoints.filter((f) => f.kind === "header").map((f) => f.key)),
    [endpoints],
  );
  const ready = useMemo(() => {
    if (isStdio) return command.trim().length > 0;
    // 地址位全部必填：任一为空就不让保存，避免存下连不上的空地址。
    if (hasEndpoints) {
      return endpoints.every((field) => (endpointInputs[field.key] ?? "").trim().length > 0);
    }
    return url.trim().length > 0;
  }, [isStdio, command, hasEndpoints, endpoints, endpointInputs, url]);

  const save = useCallback(async (): Promise<void> => {
    if (!detail || saving) return;
    setSaving(true);
    setError("");
    try {
      // 先写凭证：Token 与配置分开落盘，配置校验失败也不该丢掉已填的 Token。
      const written: string[] = [];
      for (const field of detail.secrets) {
        const value = secretInputs[field.entry];
        if (value === undefined || value.trim().length === 0) continue;
        const secretResult = await bridge.invoke("mcp.setSecret", {
          entry: field.entry,
          value: value.trim(),
        });
        if (!secretResult.ok) {
          setError(secretResult.error?.message ?? t("凭证保存失败"));
          return;
        }
        written.push(field.label);
      }
      const headers: Record<string, string> = {};
      for (const row of headerRows) {
        const key = row.key.trim();
        if (key) headers[key] = row.value;
      }
      // 地址位以「地址」分区的输入为准，覆盖请求头表格里的同名旧值。
      for (const field of endpoints) {
        if (field.kind === "header" && field.header) {
          headers[field.header] = (endpointInputs[field.key] ?? "").trim();
        }
      }
      const payload: Record<string, unknown> = {
        id: serverId,
        name: name.trim() || undefined,
        enabled,
        status: statusMode,
      };
      if (isStdio) payload.command = command.trim();
      else {
        const urlField = endpoints.find((field) => field.kind === "url");
        payload.url = urlField ? (endpointInputs[urlField.key] ?? "").trim() : url.trim();
        payload.headers = headers;
      }
      const result = await bridge.invoke("mcp.update", payload);
      if (!result.ok) {
        setError(result.error?.message ?? t("保存失败"));
        return;
      }
      onSaved(
        written.length > 0
          ? t("服务器 {{id}} 已保存，{{fields}} 已写入本机凭证库", {
              id: serverId,
              fields: written.join("、"),
            })
          : t("服务器 {{id}} 已保存", { id: serverId }),
      );
      onClose();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSaving(false);
    }
  }, [
    detail,
    saving,
    secretInputs,
    headerRows,
    endpoints,
    endpointInputs,
    serverId,
    name,
    enabled,
    statusMode,
    isStdio,
    command,
    url,
    bridge,
    onSaved,
    onClose,
    t,
  ]);

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="modal-sheet mcp-editor-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={t("编辑 MCP 服务器")}
      >
        <div className="card-heading-row">
          <h3>
            {t("编辑 MCP 服务器")}: {serverId}
          </h3>
          <button type="button" aria-label={t("关闭")} onClick={onClose}>
            {t("关闭")}
          </button>
        </div>

        {loading && <p className="muted">{t("加载中…")}</p>}
        {error && <div className="error-message">{error}</div>}

        {detail && !loading && (
          <>
            {detail.builtin && (
              <p className="field-help">
                {t("内置服务器")}
                {detail.description ? `：${detail.description}` : ""}
              </p>
            )}

            <div className="mcp-editor-grid">
              <label>
                {t("名称")}
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  aria-label={t("名称")}
                />
              </label>
              {isStdio ? (
                <label>
                  command
                  <input
                    value={command}
                    onChange={(e) => setCommand(e.target.value)}
                    aria-label="command"
                  />
                </label>
              ) : (
                // 内置模板的 url 归到下方「地址」分区，这里不重复渲染。
                !hasEndpoints && (
                  <label>
                    url
                    <input value={url} onChange={(e) => setUrl(e.target.value)} aria-label="url" />
                  </label>
                )
              )}
              <label>
                {t("启用")}
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                  aria-label={t("启用")}
                />
              </label>
              <label>
                {t("工具默认策略")}
                <select
                  value={statusMode}
                  onChange={(e) => setStatusMode(e.target.value)}
                  aria-label={t("工具默认策略")}
                >
                  <option value="inspect">{t("inspect（工具默认禁用）")}</option>
                  <option value="active">{t("active（工具默认启用）")}</option>
                </select>
              </label>
            </div>

            {hasEndpoints && (
              <div className="mcp-editor-section">
                <h4>{t("地址")}</h4>
                <p className="field-help">
                  {t("应用不内置任何服务地址，请填写你所在环境的地址。全部为必填项。")}
                </p>
                {endpoints.map((field) => (
                  <label key={field.key} className="mcp-secret-row">
                    <span>{t(field.label)}</span>
                    <input
                      aria-label={t(field.label)}
                      placeholder={t("手动输入")}
                      value={endpointInputs[field.key] ?? ""}
                      onChange={(e) =>
                        setEndpointInputs({ ...endpointInputs, [field.key]: e.target.value })
                      }
                    />
                    {field.hint && <span className="caption">{t(field.hint)}</span>}
                  </label>
                ))}
              </div>
            )}

            {detail.secrets.length > 0 && (
              <div className="mcp-editor-section">
                <h4>{t("凭证")}</h4>
                <p className="field-help">
                  {t(
                    "Token 只保存在本机加密凭证库，不写入配置文件，也不会回显。留空表示保持不变。",
                  )}
                </p>
                {detail.secrets.map((field) => (
                  <label key={field.entry} className="mcp-secret-row">
                    <span>
                      {field.label}
                      {field.configured
                        ? `（${t("已配置")}${field.preview ? ` ${field.preview}` : ""}）`
                        : `（${t("未配置")}）`}
                    </span>
                    <input
                      type="password"
                      autoComplete="off"
                      aria-label={field.label}
                      placeholder={field.configured ? t("留空保持不变") : t("粘贴 Token")}
                      value={secretInputs[field.entry] ?? ""}
                      onChange={(e) =>
                        setSecretInputs({ ...secretInputs, [field.entry]: e.target.value })
                      }
                    />
                    {field.hint && <span className="caption">{field.hint}</span>}
                  </label>
                ))}
              </div>
            )}

            {!isStdio && (
              <div className="mcp-editor-section">
                <h4>{t("请求头")}</h4>
                <table className="mcp-header-table">
                  <tbody>
                    {headerRows
                      .filter((row) => !endpointHeaderKeys.has(row.key))
                      .map((row) => ({ row, index: headerRows.indexOf(row) }))
                      .map(({ row, index }) => (
                        <tr key={`${row.key}-${index}`}>
                          <td>
                            <input
                              value={row.key}
                              aria-label={t("请求头名称 {{index}}", { index: index + 1 })}
                              onChange={(e) => {
                                const next = [...headerRows];
                                next[index] = { ...row, key: e.target.value };
                                setHeaderRows(next);
                              }}
                            />
                          </td>
                          <td>
                            {isVaultRef(row.value) ? (
                              <span
                                className="mcp-vault-ref"
                                title={t("凭证引用，请在上方凭证区填写")}
                              >
                                {row.value}
                              </span>
                            ) : (
                              <input
                                value={row.value}
                                aria-label={t("请求头值 {{index}}", { index: index + 1 })}
                                onChange={(e) => {
                                  const next = [...headerRows];
                                  next[index] = { ...row, value: e.target.value };
                                  setHeaderRows(next);
                                }}
                              />
                            )}
                          </td>
                          <td>
                            {!isVaultRef(row.value) && (
                              <button
                                type="button"
                                aria-label={t("删除请求头 {{name}}", { name: row.key })}
                                onClick={() =>
                                  setHeaderRows(headerRows.filter((_, i) => i !== index))
                                }
                              >
                                ✕
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
                <button
                  type="button"
                  onClick={() => setHeaderRows([...headerRows, { key: "", value: "" }])}
                >
                  {t("＋ 添加请求头")}
                </button>
              </div>
            )}

            <div className="json-actions">
              <button
                type="button"
                className="primary"
                disabled={!ready || saving}
                onClick={() => void save()}
              >
                {saving ? t("保存中…") : t("保存")}
              </button>
              <button type="button" onClick={onClose}>
                {t("取消")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
