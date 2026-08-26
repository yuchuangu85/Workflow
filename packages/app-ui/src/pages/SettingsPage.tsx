import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { readThemePreference, saveThemePreference, type ThemePreference } from "../theme";
import type { IpcBridge } from "../bridge";
import { changeAppLanguage, normalizeLanguage, type AppLanguage } from "../i18n";

type SettingsModuleId =
  | "general"
  | "source"
  | "appearance"
  | "jira-mcp"
  | "integrations"
  | "notifications"
  | "logs"
  | "data"
  | "advanced";

const SETTINGS_MODULES: Array<{
  id: SettingsModuleId;
  label: string;
  description: string;
  icon: string;
}> = [
  { id: "general", label: "通用", description: "工作区与启动行为", icon: "⚙" },
  { id: "source", label: "源码", description: "本地源码路径与定位", icon: "⌘" },
  { id: "appearance", label: "外观", description: "主题与显示方式", icon: "◐" },
  { id: "jira-mcp", label: "Jira MCP", description: "工单数据源（必填）", icon: "J" },
  { id: "integrations", label: "集成", description: "MCP、Skill 与 Jira", icon: "⌘" },
  { id: "notifications", label: "通知", description: "提醒与任务状态", icon: "♢" },
  { id: "logs", label: "日志下载与管理", description: "下载路径与日志文件", icon: "▤" },
  { id: "data", label: "数据与隐私", description: "本地数据、凭证与备份", icon: "▣" },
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
  initialModule?: SettingsModuleId;
  onBackToFlow?: () => void;
}

interface SourceRepository {
  id: string;
  name?: string;
  path: string;
  enabled: boolean;
}

interface DownloadLogConfig {
  root: string;
  configured: boolean;
}

interface DownloadLogFile {
  id: string;
  ticketKey: string;
  name: string;
  relativePath: string;
  size: number;
  modifiedAt: string;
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

export function SettingsPage({
  bridge,
  onNavigate,
  initialModule,
  onBackToFlow,
}: SettingsPageProps = {}): JSX.Element {
  const { t, i18n } = useTranslation();
  const language = normalizeLanguage(i18n.resolvedLanguage ?? i18n.language);
  const setLanguage = (next: AppLanguage): void => {
    void changeAppLanguage(next);
  };
  const [activeModule, setActiveModule] = useState<SettingsModuleId>(initialModule ?? "general");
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
  const [sourceRepositories, setSourceRepositories] = useState<SourceRepository[]>([]);
  const [sourcePath, setSourcePath] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [sourceMessage, setSourceMessage] = useState("");
  const [sourceBusy, setSourceBusy] = useState(false);
  const [downloadLogRoot, setDownloadLogRoot] = useState("");
  const [downloadLogs, setDownloadLogs] = useState<DownloadLogFile[]>([]);
  const [selectedDownloadLogs, setSelectedDownloadLogs] = useState<Set<string>>(new Set());
  const [downloadLogMessage, setDownloadLogMessage] = useState("");
  const [downloadLogBusy, setDownloadLogBusy] = useState(false);
  const [dataBackupMessage, setDataBackupMessage] = useState("");
  const [dataBackupBusy, setDataBackupBusy] = useState(false);

  useEffect(() => {
    if (initialModule) setActiveModule(initialModule);
  }, [initialModule]);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = (event: MediaQueryListEvent): void => setSystemDark(event.matches);
    setSystemDark(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    if (activeModule !== "source" || !bridge) return;
    let active = true;
    void bridge.invoke("repo.list", {}).then((result) => {
      if (!active) return;
      if (result.ok) setSourceRepositories(result.data as SourceRepository[]);
      else setSourceMessage(result.error?.message ?? "读取源码配置失败");
    });
    return () => {
      active = false;
    };
  }, [activeModule, bridge]);

  useEffect(() => {
    if (activeModule !== "logs" || !bridge) return;
    let active = true;
    void Promise.all([bridge.invoke("logDownload.getConfig", {}), bridge.invoke("logDownload.list", {})]).then(
      ([configResult, filesResult]) => {
        if (!active) return;
        if (configResult.ok) setDownloadLogRoot((configResult.data as DownloadLogConfig).root);
        else setDownloadLogMessage(configResult.error?.message ?? "读取日志下载路径失败");
        if (filesResult.ok) setDownloadLogs(filesResult.data as DownloadLogFile[]);
        else setDownloadLogMessage(filesResult.error?.message ?? "读取已下载日志失败");
      },
    );
    return () => {
      active = false;
    };
  }, [activeModule, bridge]);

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

  const loadSourceRepositories = async (): Promise<void> => {
    if (!bridge) return;
    const result = await bridge.invoke("repo.list", {});
    if (result.ok) setSourceRepositories(result.data as SourceRepository[]);
    else setSourceMessage(result.error?.message ?? "读取源码配置失败");
  };

  const selectSourceDirectory = async (): Promise<void> => {
    if (!bridge) return;
    setSourceBusy(true);
    setSourceMessage("");
    const result = await bridge.invoke("repo.selectDirectory", {});
    if (result.ok) {
      const selectedPath = typeof result.data === "string" ? result.data : "";
      if (selectedPath) {
        setSourcePath(selectedPath);
        setSourceMessage(`已选择源码目录：${selectedPath}`);
      }
    } else {
      setSourceMessage(result.error?.message ?? "打开系统目录选择器失败");
    }
    setSourceBusy(false);
  };

  const addSourceRepository = async (): Promise<void> => {
    if (!bridge) return;
    setSourceBusy(true);
    setSourceMessage("");
    const result = await bridge.invoke("repo.add", { path: sourcePath, name: sourceName });
    if (result.ok) {
      setSourcePath("");
      setSourceName("");
      setSourceMessage("源码路径已保存");
      await loadSourceRepositories();
    } else {
      setSourceMessage(result.error?.message ?? "保存源码路径失败");
    }
    setSourceBusy(false);
  };

  const removeSourceRepository = async (id: string): Promise<void> => {
    if (!bridge) return;
    setSourceBusy(true);
    setSourceMessage("");
    const result = await bridge.invoke("repo.remove", { id });
    if (result.ok) {
      setSourceMessage("源码路径已移除");
      await loadSourceRepositories();
    } else {
      setSourceMessage(result.error?.message ?? "移除源码路径失败");
    }
    setSourceBusy(false);
  };

  const loadDownloadLogs = async (): Promise<void> => {
    if (!bridge) return;
    const result = await bridge.invoke("logDownload.list", {});
    if (result.ok) setDownloadLogs(result.data as DownloadLogFile[]);
    else setDownloadLogMessage(result.error?.message ?? "读取已下载日志失败");
  };

  const saveDownloadLogRoot = async (): Promise<void> => {
    if (!bridge) return;
    setDownloadLogBusy(true);
    setDownloadLogMessage("");
    const result = await bridge.invoke("logDownload.saveConfig", { root: downloadLogRoot });
    if (result.ok) {
      setDownloadLogRoot((result.data as DownloadLogConfig).root);
      setDownloadLogMessage("日志下载路径已保存");
      setSelectedDownloadLogs(new Set());
      await loadDownloadLogs();
    } else {
      setDownloadLogMessage(result.error?.message ?? "保存日志下载路径失败");
    }
    setDownloadLogBusy(false);
  };

  const toggleDownloadLog = (relativePath: string): void => {
    setSelectedDownloadLogs((current) => {
      const next = new Set(current);
      if (next.has(relativePath)) next.delete(relativePath);
      else next.add(relativePath);
      return next;
    });
  };

  const toggleAllDownloadLogs = (): void => {
    setSelectedDownloadLogs((current) =>
      current.size === downloadLogs.length
        ? new Set()
        : new Set(downloadLogs.map((file) => file.relativePath)),
    );
  };

  const deleteSelectedDownloadLogs = async (): Promise<void> => {
    if (!bridge || selectedDownloadLogs.size === 0) return;
    setDownloadLogBusy(true);
    setDownloadLogMessage("");
    const paths = [...selectedDownloadLogs];
    const result = await bridge.invoke("logDownload.delete", { paths });
    if (result.ok) {
      const deleted = (result.data as { deleted?: string[] }).deleted ?? paths;
      setDownloadLogMessage(`已删除 ${deleted.length} 个日志文件`);
      setSelectedDownloadLogs(new Set());
      await loadDownloadLogs();
    } else {
      setDownloadLogMessage(result.error?.message ?? "删除日志文件失败");
    }
    setDownloadLogBusy(false);
  };

  const formatLogSize = (size: number): string => {
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  };

  const exportDataBackup = async (): Promise<void> => {
    if (!bridge) return;
    setDataBackupBusy(true);
    setDataBackupMessage("");
    const result = await bridge.invoke("dataBackup.export", {});
    if (result.ok) {
      const data = result.data as { canceled?: boolean; path?: string; fileCount?: number };
      setDataBackupMessage(
        data.canceled
          ? "已取消数据导出"
          : `已导出 ${data.fileCount ?? 0} 个应用数据文件：${data.path ?? ""}`,
      );
    } else {
      setDataBackupMessage(result.error?.message ?? "导出数据备份失败");
    }
    setDataBackupBusy(false);
  };

  const importDataBackup = async (): Promise<void> => {
    if (!bridge) return;
    setDataBackupBusy(true);
    setDataBackupMessage("");
    const result = await bridge.invoke("dataBackup.import", {});
    if (result.ok) {
      const data = result.data as {
        canceled?: boolean;
        importedFiles?: number;
        restartRequired?: boolean;
      };
      setDataBackupMessage(
        data.canceled
          ? "已取消导入数据备份"
          : `已合并导入 ${data.importedFiles ?? 0} 个文件；本机未包含在备份中的数据已保留${data.restartRequired ? "，请重启应用以完整加载导入状态。" : "。"}`,
      );
    } else {
      setDataBackupMessage(result.error?.message ?? "导入数据备份失败");
    }
    setDataBackupBusy(false);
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
    if (activeModule === "source") {
      return (
        <section className="settings-view-card" aria-labelledby="source-heading">
          <div className="settings-view-heading">
            <h3 id="source-heading">源码路径</h3>
            <p>配置本地源码目录。N5 源码定位会使用此处保存的路径；配置多个目录时由任务选择。</p>
          </div>
          <div className="settings-form">
            <label>
              <span>源码名称（可选）</span>
              <input
                aria-label="源码名称"
                value={sourceName}
                placeholder="例如：主应用"
                onChange={(event) => setSourceName(event.target.value)}
              />
            </label>
            <label>
              <span>源码路径 *</span>
              <input
                aria-label="源码路径"
                value={sourcePath}
                placeholder="/Users/me/Workspace/project"
                onChange={(event) => setSourcePath(event.target.value)}
              />
            </label>
          </div>
          {sourceMessage && (
            <p className="settings-feedback" role="status">
              {sourceMessage}
            </p>
          )}
          <div className="settings-actions">
            <button
              type="button"
              disabled={sourceBusy || !bridge}
              onClick={() => void selectSourceDirectory()}
            >
              选择源码文件夹…
            </button>
            <button
              type="button"
              className="primary"
              disabled={sourceBusy || !sourcePath.trim()}
              onClick={() => void addSourceRepository()}
            >
              {sourceBusy ? "处理中…" : "添加源码路径"}
            </button>
          </div>
          <div className="settings-row-list" aria-label="已配置源码路径">
            {sourceRepositories.length === 0 ? (
              <p className="muted">尚未配置源码路径。</p>
            ) : (
              sourceRepositories.map((repository) => (
                <div className="settings-row" key={repository.id}>
                  <div>
                    <strong>{repository.name ?? repository.id}</strong>
                    <p>{repository.path}</p>
                  </div>
                  <button
                    type="button"
                    disabled={sourceBusy}
                    onClick={() => void removeSourceRepository(repository.id)}
                  >
                    移除
                  </button>
                </div>
              ))
            )}
          </div>
        </section>
      );
    }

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

    if (activeModule === "logs") {
      const allDownloadLogsSelected =
        downloadLogs.length > 0 && selectedDownloadLogs.size === downloadLogs.length;
      return (
        <section className="settings-view-card" aria-labelledby="logs-heading">
          <div className="settings-view-heading">
            <h3 id="logs-heading">日志下载与管理</h3>
            <p>管理附件日志的下载目录和已下载日志文件。路径保存后，后续下载会立即使用新目录。</p>
          </div>
          <div className="settings-form">
            <label>
              <span>日志下载路径 *</span>
              <input
                aria-label="日志下载路径"
                value={downloadLogRoot}
                placeholder="/Users/me/Downloads"
                onChange={(event) => setDownloadLogRoot(event.target.value)}
              />
            </label>
          </div>
          {downloadLogMessage && (
            <p className="settings-feedback" role="status">
              {downloadLogMessage}
            </p>
          )}
          <div className="settings-actions">
            <button
              type="button"
              className="primary"
              disabled={downloadLogBusy || !downloadLogRoot.trim()}
              onClick={() => void saveDownloadLogRoot()}
            >
              {downloadLogBusy ? "处理中…" : "保存日志下载路径"}
            </button>
            <button type="button" disabled={downloadLogBusy} onClick={() => void loadDownloadLogs()}>
              刷新日志列表
            </button>
            <button
              type="button"
              disabled={downloadLogBusy || selectedDownloadLogs.size === 0}
              onClick={() => void deleteSelectedDownloadLogs()}
            >
              删除选中（{selectedDownloadLogs.size}）
            </button>
          </div>
          <div className="settings-row-list" aria-label="已下载日志文件">
            {downloadLogs.length === 0 ? (
              <p className="muted">当前下载路径下没有可管理的工单日志文件。</p>
            ) : (
              <>
                <label className="settings-row">
                  <input
                    type="checkbox"
                    aria-label="全选日志文件"
                    checked={allDownloadLogsSelected}
                    onChange={toggleAllDownloadLogs}
                  />
                  <strong>全选日志文件（{downloadLogs.length}）</strong>
                </label>
                {downloadLogs.map((file) => (
                  <label className="settings-row" key={file.id}>
                    <input
                      type="checkbox"
                      aria-label={`选择日志文件 ${file.relativePath}`}
                      checked={selectedDownloadLogs.has(file.relativePath)}
                      onChange={() => toggleDownloadLog(file.relativePath)}
                    />
                    <div>
                      <strong>{file.name}</strong>
                      <p>
                        {file.ticketKey} · {file.relativePath} · {formatLogSize(file.size)} · {new Date(file.modifiedAt).toLocaleString()}
                      </p>
                    </div>
                  </label>
                ))}
              </>
            )}
          </div>

        </section>
      );
    }

    if (activeModule === "data") {
      return (
        <section className="settings-view-card" aria-labelledby="data-heading">
          <div className="settings-view-heading">
            <h3 id="data-heading">{t("数据与隐私")}</h3>
            <p>{t("了解应用如何保存工作区数据、凭证与备份。")}</p>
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
          </div>

          <div className="settings-view-heading">
            <h4>完整数据备份</h4>
            <p>
              导出应用托管的配置、工单与任务数据、报告、Skill 和 Agent 文件。普通备份不包含凭证、运行日志、源码缓存、任务工作区、备份目录和外部日志下载路径。
            </p>
          </div>
          {dataBackupMessage && (
            <p className="settings-feedback" role="status">
              {dataBackupMessage}
            </p>
          )}
          <div className="settings-actions">
            <button
              type="button"
              className="primary"
              disabled={dataBackupBusy}
              onClick={() => void exportDataBackup()}
            >
              {dataBackupBusy ? "处理中…" : "导出完整数据备份"}
            </button>
            <button
              type="button"
              disabled={dataBackupBusy}
              onClick={() => void importDataBackup()}
            >
              导入备份并合并
            </button>
          </div>
          <p className="muted">合并导入只新增或更新备份中的数据，不会删除本机备份中没有的数据。</p>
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
        {onBackToFlow && (
          <button type="button" onClick={onBackToFlow}>
            ← 返回分析流程
          </button>
        )}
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
