import {
  APPLICATION_SKILL_TOPICS,
  SKILL_ROOT_CHANNELS,
  type ApplicationSkillCatalogDto,
  type ApplicationSkillRootViewDto,
  type SaveApplicationSkillRootDto,
} from "@mx/shared-ipc";
import type { IpcBridge } from "./bridge";

async function invoke<T>(bridge: IpcBridge, channel: string, payload: unknown): Promise<T> {
  const result = await bridge.invoke(channel, payload);
  if (!result.ok) {
    const error = new Error(result.error?.message ?? "IPC 调用失败");
    (error as Error & { code?: string }).code = result.error?.code;
    throw error;
  }
  return result.data as T;
}

export interface ApplicationSkillRootApi {
  list(): Promise<ApplicationSkillRootViewDto[]>;
  save(root: SaveApplicationSkillRootDto): Promise<ApplicationSkillRootViewDto>;
  delete(id: string): Promise<{ ok: true }>;
  rescan(): Promise<ApplicationSkillRootViewDto[]>;
  catalog(): Promise<ApplicationSkillCatalogDto>;
  onCatalogChanged(handler: () => void): () => void;
}

export function applicationSkillRootApi(bridge: IpcBridge): ApplicationSkillRootApi {
  return {
    list: () => invoke(bridge, SKILL_ROOT_CHANNELS.list, {}),
    save: (root) => invoke(bridge, SKILL_ROOT_CHANNELS.save, { root }),
    delete: (id) => invoke(bridge, SKILL_ROOT_CHANNELS.delete, { id }),
    rescan: () => invoke(bridge, SKILL_ROOT_CHANNELS.rescan, {}),
    catalog: () => invoke(bridge, SKILL_ROOT_CHANNELS.catalog, {}),
    onCatalogChanged: (handler) =>
      bridge.on(APPLICATION_SKILL_TOPICS.catalogChanged, () => handler()),
  };
}
