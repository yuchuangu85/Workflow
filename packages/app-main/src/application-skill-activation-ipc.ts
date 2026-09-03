import { SkillRootStore } from "@mx/core-config";
import {
  APPLICATION_SKILL_CHANNELS,
  TypedError,
  type LoadApplicationSkillDto,
  type ReadApplicationSkillResourceDto,
} from "@mx/shared-ipc";
import { ApplicationSkillActivationService } from "./application-skill-activation";

export interface ApplicationSkillActivationIpcMain {
  handle(
    channel: string,
    listener: (event: unknown, payload: unknown) => unknown | Promise<unknown>,
  ): void;
}

function payloadObject(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypedError("E_VALIDATION", "Application Skill IPC 载荷必须是对象");
  }
  return payload as Record<string, unknown>;
}

function requiredString(payload: Record<string, unknown>, field: string): string {
  const value = payload[field];
  if (typeof value !== "string" || !value.trim()) {
    throw new TypedError("E_VALIDATION", `缺少 ${field}`);
  }
  return value.trim();
}

export function createApplicationSkillActivationHandlers(
  store: SkillRootStore,
  snapshotsRoot: string,
) {
  const service = new ApplicationSkillActivationService(store, snapshotsRoot);
  return {
    /** `list_skills`: catalog metadata only. */
    list() {
      return service.listSkills();
    },
    /** `load_skill`: a task/run caller supplies its already-authorized scope id. */
    load(payload: unknown) {
      const value = payloadObject(payload);
      return service.loadSkill({
        skillId: requiredString(value, "skillId"),
        scopeId: requiredString(value, "scopeId"),
      } satisfies LoadApplicationSkillDto);
    },
    /** `read_skill_resource`: snapshot-only progressive resource access. */
    readResource(payload: unknown) {
      const value = payloadObject(payload);
      return service.readSkillResource({
        activationId: requiredString(value, "activationId"),
        path: requiredString(value, "path"),
      } satisfies ReadApplicationSkillResourceDto);
    },
    /** UI diagnostic endpoint; callers cannot choose the snapshot scope. */
    testActivate(payload: unknown) {
      return service.testActivate(requiredString(payloadObject(payload), "skillId"));
    },
  };
}

export function registerApplicationSkillActivationIpcHandlers(
  ipcMain: ApplicationSkillActivationIpcMain,
  configFile: string,
  snapshotsRoot: string,
): void {
  const handlers = createApplicationSkillActivationHandlers(new SkillRootStore(configFile), snapshotsRoot);
  ipcMain.handle(APPLICATION_SKILL_CHANNELS.list, () => handlers.list());
  ipcMain.handle(APPLICATION_SKILL_CHANNELS.load, (_event, payload) => handlers.load(payload));
  ipcMain.handle(APPLICATION_SKILL_CHANNELS.readResource, (_event, payload) => handlers.readResource(payload));
  ipcMain.handle(APPLICATION_SKILL_CHANNELS.testActivate, (_event, payload) => handlers.testActivate(payload));
}
