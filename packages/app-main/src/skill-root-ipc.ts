import { SkillRootStore } from "@mx/core-config";
import type { SkillRootView } from "@mx/core-config";
import {
  APPLICATION_SKILL_TOPICS,
  SKILL_ROOT_CHANNELS,
  type SaveApplicationSkillRootDto,
} from "@mx/shared-ipc";
import { TypedError } from "@mx/shared-ipc";
import { ApplicationSkillCatalog } from "./application-skill-catalog";

export interface SkillRootIpcMain {
  handle(
    channel: string,
    listener: (event: unknown, payload: unknown) => unknown | Promise<unknown>,
  ): void;
}

function payloadObject(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypedError("E_VALIDATION", "Skill Root IPC 载荷必须是对象");
  }
  return payload as Record<string, unknown>;
}

export function createSkillRootHandlers(store: SkillRootStore) {
  const catalog = new ApplicationSkillCatalog(store);
  return {
    list(): SkillRootView[] {
      return store.list();
    },
    save(payload: unknown): SkillRootView {
      const root = payloadObject(payload).root as SaveApplicationSkillRootDto | undefined;
      if (!root) throw new TypedError("E_VALIDATION", "缺少 Skill Root 配置");
      return store.save(root);
    },
    delete(payload: unknown): { ok: true } {
      return store.delete(payloadObject(payload).id);
    },
    rescan(): SkillRootView[] {
      catalog.scan();
      return store.list();
    },
    catalog() {
      return catalog.scan();
    },
  };
}

export function registerSkillRootIpcHandlers(
  ipcMain: SkillRootIpcMain,
  configFile: string,
  broadcast: (topic: string, payload: unknown) => void = () => undefined,
): void {
  const handlers = createSkillRootHandlers(new SkillRootStore(configFile));
  ipcMain.handle(SKILL_ROOT_CHANNELS.list, () => handlers.list());
  ipcMain.handle(SKILL_ROOT_CHANNELS.save, (_event, payload) => {
    const root = handlers.save(payload);
    broadcast(APPLICATION_SKILL_TOPICS.catalogChanged, { reason: "save", rootId: root.id });
    return root;
  });
  ipcMain.handle(SKILL_ROOT_CHANNELS.delete, (_event, payload) => {
    const id = payloadObject(payload).id;
    const result = handlers.delete(payload);
    broadcast(APPLICATION_SKILL_TOPICS.catalogChanged, { reason: "delete", rootId: id });
    return result;
  });
  ipcMain.handle(SKILL_ROOT_CHANNELS.rescan, () => {
    const roots = handlers.rescan();
    broadcast(APPLICATION_SKILL_TOPICS.catalogChanged, { reason: "rescan" });
    return roots;
  });
  ipcMain.handle(SKILL_ROOT_CHANNELS.catalog, () => handlers.catalog());
}
