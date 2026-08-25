import { beforeEach } from "vitest";
import { changeAppLanguage } from "../src/i18n";

beforeEach(() => {
  void changeAppLanguage("zh-CN");
});
