import { useEffect, useState } from "react";
import { readThemePreference, saveThemePreference, type ThemePreference } from "../theme";

type SettingsModuleId =
  "general" | "appearance" | "integrations" | "notifications" | "data" | "advanced";

const SETTINGS_MODULES: Array<{
  id: SettingsModuleId;
  label: string;
  description: string;
  icon: string;
}> = [
  { id: "general", label: "通用", description: "工作区与启动行为", icon: "⚙" },
  { id: "appearance", label: "外观", description: "主题与显示方式", icon: "◐" },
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
  onNavigate?: (page: string) => void;
}

export function SettingsPage({ onNavigate }: SettingsPageProps = {}): JSX.Element {
  const [activeModule, setActiveModule] = useState<SettingsModuleId>("general");
  const [theme, setTheme] = useState<ThemePreference>(() => readThemePreference());
  const [systemDark, setSystemDark] = useState(() =>
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = (event: MediaQueryListEvent): void => setSystemDark(event.matches);
    setSystemDark(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  const selectTheme = (preference: ThemePreference): void => {
    setTheme(preference);
    saveThemePreference(preference);
  };

  const module = SETTINGS_MODULES.find((item) => item.id === activeModule)!;

  const renderModule = (): JSX.Element => {
    if (activeModule === "appearance") {
      return (
        <section className="settings-group" aria-labelledby="appearance-heading">
          <div className="settings-copy">
            <h3 id="appearance-heading">外观</h3>
            <p className="muted">选择应用主题。更改会立即生效，并在下次启动时保留。</p>
          </div>

          <fieldset className="theme-picker">
            <legend className="sr-only">应用主题</legend>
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
                <span className="theme-option-label">{option.label}</span>
                <span className="theme-option-description">{option.description}</span>
              </label>
            ))}
          </fieldset>

          <p className="settings-footnote">
            系统当前使用<strong>{systemDark ? "暗色" : "亮色"}</strong>外观
            {theme === "system" ? "，应用会随系统自动切换。" : "，当前已使用手动设置。"}
          </p>
        </section>
      );
    }

    if (activeModule === "integrations") {
      return (
        <section className="settings-view-card" aria-labelledby="integrations-heading">
          <div className="settings-view-heading">
            <h3 id="integrations-heading">集成</h3>
            <p>集中查看外部服务与扩展入口。</p>
          </div>
          <div className="settings-row-list">
            <div className="settings-row">
              <div>
                <strong>MCP 服务器</strong>
                <p>配置 stdio、HTTP 或 SSE 服务器，也可以批量导入 JSON。</p>
              </div>
              <button type="button" onClick={() => onNavigate?.("MCP 管理")}>
                打开 MCP 管理
              </button>
            </div>
            <div className="settings-row">
              <div>
                <strong>Skill 扩展</strong>
                <p>管理内置、用户级和项目级 Skill。</p>
              </div>
              <button type="button" onClick={() => onNavigate?.("Skill 管理")}>
                打开 Skill 管理
              </button>
            </div>
            <div className="settings-row">
              <div>
                <strong>Jira 连接</strong>
                <p>Jira 站点与凭证继续使用项目配置和系统钥匙串管理。</p>
              </div>
              <span className="settings-status">项目配置</span>
            </div>
          </div>
        </section>
      );
    }

    if (activeModule === "notifications") {
      return (
        <section className="settings-view-card" aria-labelledby="notifications-heading">
          <div className="settings-view-heading">
            <h3 id="notifications-heading">通知</h3>
            <p>任务完成、人工确认与连接异常提醒将在此统一管理。</p>
          </div>
          <div className="settings-placeholder">
            <span aria-hidden="true">♢</span>
            <strong>通知偏好尚未开放</strong>
            <p>当前仅展示应用内状态，系统通知开关将在通知通道接入后提供。</p>
          </div>
        </section>
      );
    }

    if (activeModule === "data") {
      return (
        <section className="settings-view-card" aria-labelledby="data-heading">
          <div className="settings-view-heading">
            <h3 id="data-heading">数据与隐私</h3>
            <p>了解应用如何保存工作区数据、日志和凭证。</p>
          </div>
          <div className="settings-row-list">
            <div className="settings-row">
              <div>
                <strong>工作区数据</strong>
                <p>工单索引、任务状态和配置保存在本机工作区。</p>
              </div>
              <span className="settings-status">仅本地</span>
            </div>
            <div className="settings-row">
              <div>
                <strong>敏感凭证</strong>
                <p>配置文件只保存 vault 引用，凭证由系统安全存储提供。</p>
              </div>
              <span className="settings-status">受保护</span>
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
            <h3 id="advanced-heading">高级</h3>
            <p>面向调试、诊断和配置迁移的高级入口。</p>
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
          <h3 id="general-heading">通用</h3>
          <p>管理整个应用共享的基础行为。</p>
        </div>
        <div className="settings-row-list">
          <div className="settings-row">
            <div>
              <strong>工作区</strong>
              <p>配置、缓存和任务数据按当前工作区隔离保存。</p>
            </div>
            <span className="settings-status">当前工作区</span>
          </div>
          <div className="settings-row">
            <div>
              <strong>外观偏好</strong>
              <p>主题设置会自动保存并在应用启动时恢复。</p>
            </div>
            <button type="button" onClick={() => setActiveModule("appearance")}>
              设置主题
            </button>
          </div>
          <div className="settings-row">
            <div>
              <strong>语言</strong>
              <p>当前界面语言为简体中文。</p>
            </div>
            <span className="settings-status">简体中文</span>
          </div>
        </div>
      </section>
    );
  };

  return (
    <section className="page settings-page">
      <div className="page-toolbar">
        <h2>设置</h2>
        <span className="page-context">{module.label}</span>
      </div>
      <div className="settings-shell">
        <nav className="settings-module-nav" aria-label="设置分类">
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
                <strong>{item.label}</strong>
                <small>{item.description}</small>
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
