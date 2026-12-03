import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AI_SETTINGS_CHANNELS,
  type AiAgentKind,
  type AiConnectionDetection,
  type AiConnectionProfile,
  type AiConnectionProtocol,
  type AiConnectionSaveRequest,
  type AiSettingsView,
} from "@jira/shared-ipc";
import type { IpcBridge } from "../bridge";

const agents: Record<AiAgentKind, { label: string; protocol: AiConnectionProtocol }> = {
  codex: { label: "Codex", protocol: "openai-responses" },
  claude: { label: "Claude", protocol: "anthropic" },
  pi: { label: "Pi", protocol: "openai-compatible" },
};
const protocols: Record<AiConnectionProtocol, string> = {
  "openai-responses": "OpenAI Responses",
  "openai-compatible": "OpenAI-compatible",
  anthropic: "Anthropic",
};

type Draft = Pick<AiConnectionSaveRequest, "name" | "agent" | "protocol" | "baseUrl" | "model">;
type Action = keyof typeof AI_SETTINGS_CHANNELS;
const failures: Record<Action, string> = {
  get: "无法读取 AI 连接。",
  detect: "无法检测本地 AI 配置。",
  save: "无法保存 AI 连接。",
  select: "无法切换使用中的 AI 连接。",
  test: "连接测试失败。请检查 API 地址、模型和凭证。",
  remove: "无法删除 AI 连接。",
};

function draftFrom(profile?: AiConnectionProfile): Draft {
  return profile
    ? {
        name: profile.name,
        agent: profile.agent,
        protocol: profile.protocol,
        baseUrl: profile.baseUrl,
        model: profile.model,
      }
    : { name: "", agent: "codex", protocol: agents.codex.protocol, baseUrl: "", model: "" };
}

function sameDestination(left: Draft, right: Pick<Draft, "agent" | "protocol" | "baseUrl">) {
  return (
    left.agent === right.agent &&
    left.protocol === right.protocol &&
    left.baseUrl.trim() === right.baseUrl.trim()
  );
}

function endpointKind(value: string): "loopback" | "external" | undefined {
  try {
    const trimmed = value.trim();
    const url = new URL(trimmed);
    if (url.username || url.password || trimmed.includes("?") || trimmed.includes("#")) return;
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (loopback && (url.protocol === "http:" || url.protocol === "https:")) return "loopback";
    if (url.protocol === "https:") return "external";
  } catch {
    return undefined;
  }
}

async function invoke<T>(bridge: IpcBridge, action: Action, payload: unknown): Promise<T> {
  const result = await bridge.invoke(AI_SETTINGS_CHANNELS[action], payload).catch(() => undefined);
  if (result?.ok) return result.data as T;
  // Never display raw errors/details from connection or provider requests.
  const code = result?.error?.code;
  if (action === "get") {
    if (code === "E_CHANNEL_UNKNOWN") {
      const protocol = await bridge.invoke("protocol.version", {}).catch(() => undefined);
      const mode = protocol?.data as { transport?: unknown; eventMode?: unknown } | undefined;
      if (protocol?.ok && mode?.transport === "electron" && mode.eventMode === "snapshot") {
        throw new Error(
          "AI 连接只能在桌面主宿主中设置。请退出占用此工作区的宿主后重新启动 Workflow。",
        );
      }
    }
    // Reading the local profile list does not test the endpoint or resolve its credential.
    throw new Error(failures.get);
  }
  if (code === "E_PERMISSION")
    throw new Error("Workflow 未授权此 API 地址。请检查外发确认与允许列表。");
  if (code === "E_AUTH") throw new Error("凭证缺失或无效。请重新检测或输入 API Key。");
  if (code === "E_CONFLICT" && action === "save")
    throw new Error("连接已更改或导入凭证已过期。请重新检测或输入 API Key 后重试。");
  throw new Error(failures[action]);
}

export function AiSettingsPanel({ bridge, onConnectionsChanged }: {
  bridge?: IpcBridge;
  onConnectionsChanged?: () => void;
}) {
  const { t } = useTranslation();
  const headingId = useId();
  const [view, setView] = useState<AiSettingsView>();
  const [editId, setEditId] = useState("");
  const [draft, setDraft] = useState<Draft>(draftFrom);
  const [apiKey, setApiKey] = useState("");
  const [detection, setDetection] = useState<AiConnectionDetection>();
  const [allowExternal, setAllowExternal] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [busy, setBusy] = useState<Action | null>("get");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  function edit(profile?: AiConnectionProfile) {
    setEditId(profile?.id ?? "");
    setDraft(draftFrom(profile));
    setApiKey("");
    setDetection(undefined);
    setAllowExternal(false);
    setConfirmRemove(false);
  }

  useEffect(() => {
    let current = true;
    setView(undefined);
    setError("");
    setStatus("");
    edit();
    if (!bridge) {
      setBusy(null);
      setError("当前无法访问 AI 设置服务。");
      return;
    }
    setBusy("get");
    void invoke<AiSettingsView>(bridge, "get", {})
      .then((next) => {
        if (!current) return;
        setView(next);
        edit(next.profiles.find((profile) => profile.id === next.selectedId));
      })
      .catch((reason: Error) => {
        if (current) setError(reason.message);
      })
      .finally(() => {
        if (current) setBusy(null);
      });
    return () => {
      current = false;
    };
  }, [bridge]);

  const saved = view?.profiles.find((profile) => profile.id === editId);
  const active = view?.profiles.find((profile) => profile.id === view.selectedId);
  const kind = endpointKind(draft.baseUrl);
  const hasSavedKey = Boolean(saved?.hasApiKey && sameDestination(draft, saved));
  const importToken =
    !apiKey.trim() && detection?.baseUrl && sameDestination(draft, detection)
      ? detection.importToken
      : undefined;
  const needsKey = !hasSavedKey && (kind === "external" || saved?.hasApiKey);
  const saveBlocker = !draft.name.trim() ? "请输入连接名称。"
    : !kind ? "请输入有效的 API 地址。"
    : !draft.model.trim() ? "请输入模型 ID。"
    : kind === "external" && !allowExternal ? "保存前请确认允许向此 API 地址发送数据。"
    : needsKey && !apiKey.trim() && !importToken ? "请为此连接提供 API Key。"
    : undefined;
  const disabled = busy !== null || !view;

  function updateDraft(patch: Partial<Draft>) {
    const next = { ...draft, ...patch };
    if (!sameDestination(next, draft)) {
      setDetection(undefined);
      setAllowExternal(false);
      setApiKey("");
    }
    setDraft(next);
    setStatus("");
    setError("");
    setConfirmRemove(false);
  }

  async function run(action: Action, operation: (port: IpcBridge) => Promise<void>) {
    if (!bridge || disabled) return;
    setBusy(action);
    setError("");
    setStatus("");
    setConfirmRemove(false);
    try {
      await operation(bridge);
    } catch (reason) {
      setError(
        reason instanceof Error && reason.message !== "" ? reason.message : failures[action],
      );
    } finally {
      setBusy(null);
    }
  }

  function detect() {
    void run("detect", async (port) => {
      const result = await invoke<AiConnectionDetection>(port, "detect", { agent: draft.agent });
      setDraft((current) => ({
        ...current,
        agent: result.agent,
        protocol: result.protocol,
        baseUrl: result.baseUrl,
        model: result.model ?? "",
        name: current.name.trim() || !result.baseUrl ? current.name : agents[result.agent].label,
      }));
      setDetection(result);
      setApiKey("");
      setAllowExternal(false);
    });
  }

  function save() {
    if (saveBlocker || !view) return;
    const key = apiKey.trim();
    const request: AiConnectionSaveRequest = {
      ...draft,
      name: draft.name.trim(),
      baseUrl: draft.baseUrl.trim(),
      model: draft.model.trim(),
      ...(saved ? { id: saved.id } : {}),
      ...(key ? { apiKey: key } : importToken ? { importToken } : {}),
      ...(kind === "external" && allowExternal ? { allowExternal: true } : {}),
    };
    void run("save", async (port) => {
      const next = await invoke<AiSettingsView>(port, "save", request);
      const created = next.profiles.filter(
        (profile) => !view.profiles.some(({ id }) => id === profile.id),
      );
      setView(next);
      edit(
        saved
          ? next.profiles.find(({ id }) => id === saved.id)
          : created.length === 1
            ? created[0]
            : undefined,
      );
      setStatus("连接已保存，可在 AI 聊天中选择。Workflow 默认连接未更改。");
      onConnectionsChanged?.();
    });
  }

  function select(id: string | null) {
    void run("select", async (port) => {
      setView(await invoke<AiSettingsView>(port, "select", { id }));
      setStatus(id === null ? "已恢复使用 Workflow 默认配置。" : "已启用所选连接。");
      onConnectionsChanged?.();
    });
  }

  function test(id: string) {
    void run("test", async (port) => {
      const result = await invoke<{ ok: true }>(port, "test", { id });
      if (result?.ok !== true) throw new Error(failures.test);
      setStatus("连接测试成功：模型已响应。");
    });
  }

  function remove(id: string) {
    void run("remove", async (port) => {
      setView(await invoke<AiSettingsView>(port, "remove", { id }));
      edit();
      setStatus("连接已删除。");
      onConnectionsChanged?.();
    });
  }

  return (
    <section className="settings-view-card" aria-labelledby={headingId}>
      <div className="settings-view-heading">
        <h3 id={headingId}>{t("AI 连接")}</h3>
        <p>
          {t(
            "Workflow 使用受控运行时，不运行原生 CLI，也不继承登录令牌或插件。Pi 通过兼容 API 连接。",
          )}
        </p>
      </div>
      {view && (
        <>
          <div className="settings-form">
            <p className="settings-feedback">
              {active
                ? t("使用中的连接：{{name}}", { name: active.name })
                : t("当前使用 Workflow 默认配置。")}
            </p>
            <label>
              <span>{t("已保存的连接")}</span>
              <select
                value={editId}
                disabled={disabled}
                onChange={(event) => {
                  edit(view.profiles.find(({ id }) => id === event.target.value));
                  setStatus("");
                  setError("");
                }}
              >
                <option value="">{t("添加连接")}</option>
                {view.profiles.map((profile) => (
                  <option key={profile.id} value={profile.id}>
                    {profile.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="settings-actions ai-settings-actions">
            <button
              type="button"
              disabled={disabled || !saved || saved.id === view.selectedId}
              onClick={() => saved && select(saved.id)}
            >
              {t("启用所选连接")}
            </button>
            <button
              type="button"
              disabled={disabled || view.selectedId === null}
              onClick={() => select(null)}
            >
              {t("使用 Workflow 默认配置")}
            </button>
            <button
              type="button"
              disabled={disabled || !saved}
              onClick={() => saved && test(saved.id)}
            >
              {t("测试已保存连接")}
            </button>
            <button
              type="button"
              disabled={disabled || !saved}
              onClick={() => setConfirmRemove(true)}
            >
              {t("删除连接")}
            </button>
          </div>
          {confirmRemove && saved && (
            <div className="settings-actions ai-settings-actions">
              <span>{t("删除此连接及其已保存的凭证？")}</span>
              <button type="button" onClick={() => remove(saved.id)}>
                {t("确认删除连接")}
              </button>
              <button type="button" onClick={() => setConfirmRemove(false)}>
                {t("取消")}
              </button>
            </div>
          )}
          <form
            className="settings-form"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <label>
              <span>{t("AI 助手")}</span>
              <select
                value={draft.agent}
                disabled={disabled}
                onChange={(event) => {
                  const agent = event.target.value as AiAgentKind;
                  updateDraft({ agent, protocol: agents[agent].protocol });
                }}
              >
                {Object.entries(agents).map(([agent, { label }]) => (
                  <option key={agent} value={agent}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <div>
              <button type="button" disabled={disabled} onClick={detect}>
                {t("自动检测本地配置")}
              </button>
            </div>
            {detection && (
              <div role="status">
                {!detection.baseUrl && <p>{t("未检测到可用的 API 地址，请手动输入。")}</p>}
                {detection.warnings.length > 0 && (
                  <ul>
                    {detection.warnings.map((warning, index) => (
                      <li key={index}>{t(warning)}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            <label>
              {t("连接名称")}
              <input
                value={draft.name}
                maxLength={120}
                required
                disabled={disabled}
                onChange={(event) => updateDraft({ name: event.target.value })}
              />
            </label>
            <label>
              <span>{t("API 协议")}</span>
              <select
                value={draft.protocol}
                disabled={disabled}
                onChange={(event) =>
                  updateDraft({ protocol: event.target.value as AiConnectionProtocol })
                }
              >
                {Object.entries(protocols).map(([protocol, label]) => (
                  <option key={protocol} value={protocol}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label>
              {t("API 地址")}
              <input
                type="url"
                value={draft.baseUrl}
                maxLength={2048}
                required
                disabled={disabled}
                onChange={(event) => updateDraft({ baseUrl: event.target.value })}
              />
            </label>
            {draft.baseUrl.trim() && !kind && (
              <p className="settings-feedback">
                {t("API 地址必须使用 HTTPS 或回环 HTTP，且不能包含凭证、查询或片段。")}
              </p>
            )}
            <label>
              {t("模型 ID")}
              <input
                value={draft.model}
                maxLength={256}
                required
                disabled={disabled}
                onChange={(event) => updateDraft({ model: event.target.value })}
              />
            </label>
            <label>
              API Key
              <input
                type="password"
                autoComplete="new-password"
                value={apiKey}
                maxLength={8192}
                disabled={disabled}
                onChange={(event) => {
                  const value = event.target.value;
                  setApiKey(value);
                  if (value.trim())
                    setDetection((prev) => prev && { ...prev, importToken: undefined });
                  setStatus("");
                  setError("");
                }}
              />
            </label>
            <p className="settings-feedback">
              {t("凭证仅写入，不会回显。")}{" "}
              {t(
                importToken && detection?.hasApiKey
                  ? detection?.credentialScheme === "bearer"
                    ? "检测到可导入的本地 Bearer 凭据。"
                    : "检测到可导入的 API Key。"
                  : hasSavedKey
                    ? "已保存 API Key；留空以保留。"
                    : "此配置没有可用的已保存或检测凭证。",
              )}
            </p>
            {needsKey && !apiKey.trim() && !importToken && (
              <p className="settings-feedback">{t("请为此连接提供 API Key。")}</p>
            )}
            {kind === "external" && (
              <label className="ai-settings-consent">
                <input
                  type="checkbox"
                  checked={allowExternal}
                  disabled={disabled}
                  onChange={(event) => setAllowExternal(event.target.checked)}
                />
                <span>
                  {t(
                    "允许数据外发：使用此连接时，任务内容（可能包含工单、日志或源码）可能发送到此非回环 API 地址。",
                  )}
                </span>
              </label>
            )}
            <div className="settings-actions ai-settings-actions">
              {!disabled && saveBlocker && saveBlocker !== "请为此连接提供 API Key。" && (
                <p className="settings-feedback">{t(saveBlocker)}</p>
              )}
              <button type="submit" disabled={disabled || !!saveBlocker}>
                {t("保存连接")}
              </button>
            </div>
          </form>
        </>
      )}
      {busy && (
        <p className="settings-feedback" role="status">
          {t(busy === "test" ? "正在测试 AI 连接…" : "正在处理 AI 连接…")}
        </p>
      )}
      {error && (
        <p className="settings-feedback" role="alert">
          {t(error)}
        </p>
      )}
      {status && (
        <p className="settings-feedback" role="status">
          {t(status)}
        </p>
      )}
    </section>
  );
}
