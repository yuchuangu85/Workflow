import {
  APPLICATION_SKILL_CHANNELS,
  type ApplicationSkillActivationDto,
  type ApplicationSkillCatalogEntryDto,
  type ApplicationSkillResourceReadDto,
  type LoadApplicationSkillDto,
  type ReadApplicationSkillResourceDto,
} from "@jira/shared-ipc";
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

/** Progressive Application Skill activation surface; no raw source path is exposed to the renderer. */
export interface ApplicationSkillActivationApi {
  list(): Promise<ApplicationSkillCatalogEntryDto[]>;
  load(payload: LoadApplicationSkillDto): Promise<ApplicationSkillActivationDto>;
  readResource(payload: ReadApplicationSkillResourceDto): Promise<ApplicationSkillResourceReadDto>;
  testActivate(skillId: string): Promise<ApplicationSkillActivationDto>;
}

export function applicationSkillActivationApi(bridge: IpcBridge): ApplicationSkillActivationApi {
  return {
    list: () => invoke(bridge, APPLICATION_SKILL_CHANNELS.list, {}),
    load: (payload) => invoke(bridge, APPLICATION_SKILL_CHANNELS.load, payload),
    readResource: (payload) => invoke(bridge, APPLICATION_SKILL_CHANNELS.readResource, payload),
    testActivate: (skillId) => invoke(bridge, APPLICATION_SKILL_CHANNELS.testActivate, { skillId }),
  };
}
