import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";

export type AppLanguage = "zh-CN" | "en";

export const LANGUAGE_STORAGE_KEY = "mx.language";
export const SUPPORTED_LANGUAGES: readonly AppLanguage[] = ["zh-CN", "en"];

export function readLanguagePreference(): AppLanguage {
  if (typeof localStorage === "undefined") return "zh-CN";
  return localStorage.getItem(LANGUAGE_STORAGE_KEY) === "en" ? "en" : "zh-CN";
}

export function normalizeLanguage(language?: string): AppLanguage {
  return language?.toLowerCase().startsWith("en") ? "en" : "zh-CN";
}

function persistLanguage(language: string): void {
  const normalized = normalizeLanguage(language);
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, normalized);
  }
  if (typeof document !== "undefined") {
    document.documentElement.lang = normalized;
  }
}

void i18n.use(initReactI18next).init({
  resources: {
    "zh-CN": { translation: zhCN },
    en: { translation: en },
  },
  lng: readLanguagePreference(),
  fallbackLng: "zh-CN",
  supportedLngs: [...SUPPORTED_LANGUAGES],
  keySeparator: false,
  interpolation: { escapeValue: false },
  react: { useSuspense: false },
});

i18n.on("languageChanged", persistLanguage);
persistLanguage(i18n.resolvedLanguage ?? i18n.language);

export async function changeAppLanguage(language: AppLanguage): Promise<void> {
  await i18n.changeLanguage(language);
}

export default i18n;
