import { useEffect, useState } from "react";
import { readThemePreference, saveThemePreference, type ThemePreference } from "../theme";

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

export function SettingsPage(): JSX.Element {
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

  return (
    <section className="page settings-page">
      <div className="page-toolbar">
        <h2>设置</h2>
      </div>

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
    </section>
  );
}
