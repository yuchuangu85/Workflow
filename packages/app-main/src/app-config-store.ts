import * as path from "node:path";
import { ConfigStore, type AppConfig, type ConfigLoadResult } from "@jira/core-config";
import { TypedError } from "@jira/shared-ipc";

const stores = new Map<string, ConfigStore>();

/** One validated ConfigStore per application config path for hot reads and in-memory last-good state. */
export function appConfigStore(configFile: string): ConfigStore {
  const file = path.resolve(configFile);
  let store = stores.get(file);
  if (!store) {
    store = new ConfigStore({ userFile: file, defaults: { version: 1 } });
    stores.set(file, store);
  }
  return store;
}

export function loadAppConfig(configFile: string): ConfigLoadResult {
  return appConfigStore(configFile).load();
}

export function readAppConfig(configFile: string): AppConfig {
  return loadAppConfig(configFile).config;
}

export function updateAppConfig(
  configFile: string,
  update: (config: AppConfig) => AppConfig,
): AppConfig {
  const store = appConfigStore(configFile);
  const next = update(store.load().config);
  const saved = store.save(next);
  if (saved.source === "fallback" || saved.warnings.length > 0) {
    throw new TypedError(
      "E_VALIDATION",
      saved.warnings.map((issue) => `${issue.path} ${issue.message}`).join("; ") ||
        "配置校验失败",
    );
  }
  return saved.config;
}
