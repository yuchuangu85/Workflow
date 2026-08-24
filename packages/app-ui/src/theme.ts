export type ThemePreference = "system" | "light" | "dark";

export const THEME_STORAGE_KEY = "mx.ui.theme";

function isThemePreference(value: string | null): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

export function readThemePreference(
  storage: Pick<Storage, "getItem"> = window.localStorage,
): ThemePreference {
  try {
    const stored = storage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(stored) ? stored : "system";
  } catch {
    return "system";
  }
}

export function applyThemePreference(
  preference: ThemePreference,
  root: HTMLElement = document.documentElement,
): void {
  if (preference === "system") {
    delete root.dataset.theme;
    root.style.colorScheme = "light dark";
    return;
  }

  root.dataset.theme = preference;
  root.style.colorScheme = preference;
}

export function saveThemePreference(
  preference: ThemePreference,
  storage: Pick<Storage, "setItem"> = window.localStorage,
): void {
  try {
    storage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Storage may be unavailable in restricted renderer contexts; the live theme still applies.
  }
  applyThemePreference(preference);
}

export function initializeTheme(): ThemePreference {
  const preference = readThemePreference();
  applyThemePreference(preference);
  return preference;
}
