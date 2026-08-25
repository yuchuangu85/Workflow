import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { readThemePreference, saveThemePreference, type ThemePreference } from "../theme";
import type { IpcBridge } from "../bridge";
import { changeAppLanguage, normalizeLanguage, type AppLanguage } from "../i18n";

type SettingsModuleId =
  "general" | "appearance" | "jira-mcp" | "integrations" | "notifications" | "data" | "advanced";

const SETTINGS_MODULES: Array<{
  id: SettingsModuleId;
  label: string;
  description: string;
  icon: string;
}> = [
  { id: "general", label: "通用", description: "工作区与启动行为", icon: "⚙" },
  { id: "appearance", label: "外观", description: "主题与显示方式", icon: "◐" },
  { id: "jira-mcp", label: "Jira MCP", description: "工单数据源（必填）", icon: "J" },
  { id: "integrations", label: "集成", description: "MCP、Skill 与 Jira", icon: "⌘" },
  { id: "notifications", label: "通知", description: "提醒与任务状态", icon: "♢" },
  { id: "data", label: "数据与隐私", description: "本地数据与凭证", icon: "▣" },
  { id: "advanced", label: "高级", description: "诊断与开发选项", icon: "⌁" },
];

const OPTIONS: Array<{
  value: ThemePreference;
  label: string;
  description: string;
  icon: string;
}> = [
  { value: "system", label: "跟随系统", description: "自动匹配 macOS 外观", icon: "◐" },
  { value: "light", label: "亮色模式", description: "始终使用浅色外观", icon: "☼" },
  { value: "dark", label: "暗色模式", description: "始终使用深色外观", icon: "◑" },
];

interface SettingsPageProps {
  bridge?: IpcBridge;
  onNavigate?: (page: string) => void;
}

interface JiraMcpDraft {
  version: 1;
  serverId: string;
}

interface McpServerItem {
  id: string;
  name?: string;
  state: string;
}

const EMPTY_JIRA_MCP: JiraMcpDraft = {
  version: 1,
  serverId: "",
};

export function SettingsPage({ bridge, onNavigate }: SettingsPageProps = {}): JSX.Element {
  const { t, i18n } = useTranslation();
  const language = normalizeLanguage(i18n.resolvedLanguage ?? i18n.language);
  const setLanguage = (next: AppLanguage): void => {
    void changeAppLanguage(next);
  };
  const [activeModule, setActiveModule] = useState<SettingsModuleId>("general");
  const [theme, setTheme] = useState<ThemePreference>(() => readThemePreference());
  const [systemDark, setSystemDark] = useState(() =>
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );
  const [jiraMcp, setJiraMcp] = useState<JiraMcpDraft>(EMPTY_JIRA_MCP);
  const [jiraConfigured, setJiraConfigured] = useState(false);
  const [mcpServers, setMcpServers] = useState<McpServerItem[]>([]);
  const [jiraMessage, setJiraMessage] = useState("");
  const [jiraBusy, setJiraBusy] = useState(false);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = (event: MediaQueryListEvent): void => setSystemDark(event.matches);
    setSystemDark(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (activeModule !== "jira-mcp" || !bridge) return;
    let active = true;
    void Promise.all([bridge.invoke("jiraMcp.getConfig", {}), bridge.invoke("mcp.list", {})]).then(
      ([configResult, serversResult]) => {
        if (!active) return;
        if (configResult.ok) {
          const value = configResult.data as { configured?: boolean; config?: JiraMcpDraft | null };
          setJiraConfigured(Boolean(value.configured));
          if (value.config) setJiraMcp(value.config);
        } else {
          setJiraMessage(configResult.error?.message ?? "读取 Jira MCP 配置失败");
        }
        if (serversResult.ok) setMcpServers(serversResult.data as McpServerItem[]);
      },
    );
    return () => {
      active = false;
    };
  }, [activeModule, bridge]);

  const selectTheme = (preference: ThemePreference): void => {
    setTheme(preference);
    saveThemePreference(preference);
  };

  const module = SETTINGS_MODULES.find((item) => item.id === activeModule)!;

  const saveJiraMcp = async (): Promise<void> => {
    if (!bridge) return;
    setJiraBusy(true);
    setJiraMessage("");
    const result = await bridge.invoke("jiraMcp.saveConfig", jiraMcp);
    if (result.ok) {
      setJiraConfigured(true);
      setJiraMessage("Jira MCP 配置已保存");
    } else {
      setJiraMessage(result.error?.message ?? "保存失败");
    }
    setJiraBusy(false);
  };

  const testJiraMcp = async (): Promise<void> => {
    if (!bridge) return;
    setJiraBusy(true);
    setJiraMessage("");
    const result = await bridge.invoke("jiraMcp.test", {});
    if (result.ok) {
      const data = result.data as { total?: number };
      setJiraMessage(`连接成功，可读取 ${data.total ?? 0} 条工单`);
    } else {
      setJiraMessage(result.error?.message ?? "测试失败");
    }
    setJiraBusy(false);
  };

  const renderModule = (): JSX.Element => {
    if (activeModule === "jira-mcp") {
      return (
        <section className="settings-view-card" aria-labelledby="jira-mcp-heading">
          <div className="settings-view-heading settings-heading-with-status">
            <div>
              <h3 id="jira-mcp-heading">Jira MCP</h3>
              <p>{t("工单中心的搜索、拉取、导入和状态刷新必须使用此独立数据源。")}</p>
            </div>
            <span className={`settings-status ${jiraConfigured ? "success" : "required"}`}>
              {jiraConfigured ? t("已配置") : t("必须配置")}
            </span>
          </div>
          <div className="jira-mcp-required-note">
            {t(
              "只需选择 Jira MCP 服务器。应用会自动发现其工单查询工具，并按工具的输入 Schema 适配 JQL、分页和工单键参数。",
            )}
          </div>
          <div className="settings-form">
            <label>
              <span>{t("MCP 服务器 *")}</span>
              <select
                aria-label={t("Jira MCP 服务器")}
                value={jiraMcp.serverId}
                onChange={(event) => setJiraMcp({ ...jiraMcp, serverId: event.target.value })}
              >
                <option value="">{t("请选择 MCP 服务器")}</option>
                {mcpServers.map((server) => (
                  <option key={server.id} value={server.id}>
                    {server.name ?? server.id} · {server.state}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {jiraMessage && (
            <p className="settings-feedback" role="status">
              {jiraMessage}
            </p>
          )}
          <div className="settings-actions">
            <button type="button" onClick={() => onNavigate?.("MCP 管理")}>
              {t("管理 MCP 服务器")}
            </button>
            <button
              type="button"
              className="primary"
              disabled={jiraBusy || !jiraMcp.serverId}
              onClick={() => void saveJiraMcp()}
            >
              {jiraBusy ? t("处理中…") : t("保存配置")}
            </button>
            <button
              type="button"
              disabled={jiraBusy || !jiraConfigured}
              onClick={() => void testJiraMcp()}
            >
              {t("测试读取")}
            </button>
          </div>
        </section>
      );
    }
    if (activeModule === "appearance") {
      return (
        <section className="settings-group" aria-labelledby="appearance-heading">
          <div className="settings-copy">
            <h3 id="appearance-heading">{t("外观")}</h3>
            <p className="muted">{t("选择应用主题。更改会立即生效，并在下次启动时保留。")}</p>
          </div>

          <fieldset className="theme-picker">
            <legend className="sr-only">{t("应用主题")}</legend>
            {OPTIONS.map((option) => (
              <label
                key={option.value}
                className={`theme-option${theme === option.value ? " selected" : ""}`}
              >
                <input
                  type="radio"
                  name="theme"
                  value={option.value}
                  checked={theme === option.value}
                  onChange={() => selectTheme(option.value)}
                />
                <span className={`theme-preview theme-preview-${option.value}`} aria-hidden="true">
                  <span className="theme-preview-sidebar" />
                  <span className="theme-preview-content">
                    <span />
                    <span />
                  </span>
                  <span className="theme-preview-icon">{option.icon}</span>
                </span>
                <span className="theme-option-label">{t(option.label)}</span>
                <span className="theme-option-description">{t(option.description)}</span>
              </label>
            ))}
          </fieldset>

          <p className="settings-footnote">
            {t("系统当前使用{{appearance}}外观{{mode}}", {
              appearance: systemDark ? t("暗色") : t("亮色"),
              mode:
                theme === "system" ? t("，应用会随系统自动切换。") : t("，当前已使用手动设置。"),
            })}
          </p>
        </section>
      );
    }

    if (activeModule === "integrations") {
      return (
        <section className="settings-view-card" aria-labelledby="integrations-heading">
          <div className="settings-view-heading">
            <h3 id="integrations-heading">{t("集成")}</h3>
            <p>{t("集中查看外部服务与扩展入口。")}</p>
          </div>
          <div className="settings-row-list">
            <div className="settings-row">
              <div>
                <strong>{t("MCP 服务器")}</strong>
                <p>{t("配置 stdio、HTTP 或 SSE 服务器，也可以批量导入 JSON。")}</p>
              </div>
              <button type="button" onClick={() => onNavigate?.("MCP 管理")}>
                {t("打开 MCP 管理")}
              </button>
            </div>
            <div className="settings-row">
              <div>
                <strong>{t("Skill 扩展")}</strong>
                <p>{t("管理内置、用户级和项目级 Skill。")}</p>
              </div>
              <button type="button" onClick={() => onNavigate?.("Skill 管理")}>
                {t("打开 Skill 管理")}
              </button>
            </div>
            <div className="settings-row">
              <div>
                <strong>{t("Jira 连接")}</strong>
                <p>{t("Jira 站点与凭证继续使用项目配置和系统钥匙串管理。")}</p>
              </div>
              <span className="settings-status">{t("项目配置")}</span>
            </div>
          </div>
        </section>
      );
    }

    if (activeModule === "notifications") {
      return (
        <section className="settings-view-card" aria-labelledby="notifications-heading">
          <div className="settings-view-heading">
            <h3 id="notifications-heading">{t("通知")}</h3>
            <p>{t("任务完成、人工确认与连接异常提醒将在此统一管理。")}</p>
          </div>
          <div className="settings-placeholder">
            <span aria-hidden="true">♢</span>
            <strong>{t("通知偏好尚未开放")}</strong>
            <p>{t("当前仅展示应用内状态，系统通知开关将在通知通道接入后提供。")}</p>
          </div>
        </section>
      );
    }

    if (activeModule === "data") {
      return (
        <section className="settings-view-card" aria-labelledby="data-heading">
          <div className="settings-view-heading">
            <h3 id="data-heading">{t("数据与隐私")}</h3>
            <p>{t("了解应用如何保存工作区数据、日志和凭证。")}</p>
          </div>
          <div className="settings-row-list">
            <div className="settings-row">
              <div>
                <strong>{t("工作区数据")}</strong>
                <p>{t("工单索引、任务状态和配置保存在本机工作区。")}</p>
              </div>
              <span className="settings-status">{t("仅本地")}</span>
            </div>
            <div className="settings-row">
              <div>
                <strong>{t("敏感凭证")}</strong>
                <p>{t("配置文件只保存 vault 引用，凭证由系统安全存储提供。")}</p>
              </div>
              <span className="settings-status">{t("受保护")}</span>
            </div>
            <div className="settings-row">
              <div>
                <strong>运行日志</strong>
                <p>日志遵循脱敏和保留策略，不在设置页展示敏感值。</p>
              </div>
              <span className="settings-status">已脱敏</span>
            </div>
          </div>
        </section>
      );
    }

    if (activeModule === "advanced") {
      return (
        <section className="settings-view-card" aria-labelledby="advanced-heading">
          <div className="settings-view-heading">
            <h3 id="advanced-heading">{t("高级")}</h3>
            <p>{t("面向调试、诊断和配置迁移的高级入口。")}</p>
          </div>
          <div className="settings-row-list">
            <div className="settings-row">
              <div>
                <strong>配置校验</strong>
                <p>应用启动和配置写入时会执行 Schema 与语义检查。</p>
              </div>
              <span className="settings-status">自动</span>
            </div>
            <div className="settings-row">
              <div>
                <strong>诊断包</strong>
                <p>诊断导出入口将在日志与诊断模块完成后提供。</p>
              </div>
              <span className="settings-status">计划中</span>
            </div>
          </div>
        </section>
      );
    }

    return (
      <section className="settings-view-card" aria-labelledby="general-heading">
        <div className="settings-view-heading">
          <h3 id="general-heading">{t("通用")}</h3>
          <p>{t("管理整个应用共享的基础行为。")}</p>
        </div>
        <div className="settings-row-list">
          <div className="settings-row">
            <div>
              <strong>{t("工作区")}</strong>
              <p>{t("配置、缓存和任务数据按当前工作区隔离保存。")}</p>
            </div>
            <span className="settings-status">{t("当前工作区")}</span>
          </div>
          <div className="settings-row">
            <div>
              <strong>{t("外观偏好")}</strong>
              <p>{t("主题设置会自动保存并在应用启动时恢复。")}</p>
            </div>
            <button type="button" onClick={() => setActiveModule("appearance")}>
              {t("设置主题")}
            </button>
          </div>
          <div className="settings-row">
            <div>
              <strong>{t("语言")}</strong>
              <p>{t("选择应用界面语言，更改会立即生效。")}</p>
            </div>
            <select
              aria-label={t("应用语言")}
              value={language}
              onChange={(event) => setLanguage(event.target.value === "en" ? "en" : "zh-CN")}
            >
              <option value="zh-CN">简体中文</option>
              <option value="en">English</option>
            </select>
          </div>
        </div>
      </section>
    );
  };

  return (
    <section className="page settings-page">
      <div className="page-toolbar">
        <h2>{t("设置")}</h2>
        <span className="page-context">{t(module.label)}</span>
      </div>
      <div className="settings-shell">
        <nav className="settings-module-nav" aria-label={t("设置分类")}>
          {SETTINGS_MODULES.map((item) => (
            <button
              type="button"
              key={item.id}
              className={`settings-module-button${activeModule === item.id ? " active" : ""}`}
              aria-current={activeModule === item.id ? "page" : undefined}
              onClick={() => setActiveModule(item.id)}
            >
              <span
                className={`settings-module-icon settings-module-icon-${item.id}`}
                aria-hidden="true"
              >
                {item.icon}
              </span>
              <span>
                <strong>{t(item.label)}</strong>
                <small>{t(item.description)}</small>
              </span>
            </button>
          ))}
        </nav>
        <div className="settings-view" key={activeModule}>
          {renderModule()}
        </div>
      </div>
    </section>
  );
}
