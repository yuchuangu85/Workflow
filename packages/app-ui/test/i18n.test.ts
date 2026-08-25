import { afterEach, describe, expect, it } from "vitest";
import i18n, {
  changeAppLanguage,
  LANGUAGE_STORAGE_KEY,
  normalizeLanguage,
  readLanguagePreference,
} from "../src/i18n";
import en from "../src/i18n/locales/en.json";
import zhCN from "../src/i18n/locales/zh-CN.json";

describe("i18next 语言资源", () => {
  afterEach(async () => {
    await changeAppLanguage("zh-CN");
  });

  it("中英文资源键保持一致", () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zhCN).sort());
  });

  it("切换语言后翻译插值并同步持久化与 html lang", async () => {
    await changeAppLanguage("en");

    expect(i18n.t("筛选器「{{name}}」已保存", { name: "Crash" })).toBe("Filter “Crash” saved");
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(readLanguagePreference()).toBe("en");
  });

  it("仅将英文区域代码归一化为英文，其余回退中文", () => {
    expect(normalizeLanguage("en-US")).toBe("en");
    expect(normalizeLanguage("zh-CN")).toBe("zh-CN");
    expect(normalizeLanguage(undefined)).toBe("zh-CN");
  });
});
