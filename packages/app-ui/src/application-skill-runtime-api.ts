import {
  APPLICATION_SKILL_CHANNELS,
  type ApplicationSkillCapability,
  type ApplicationSkillEnvironmentDto,
  type ApplicationSkillPythonCheckDto,
  type ApplicationSkillToolRunDto,
  type ApplicationSkillTrustGrantDto,
  type TestApplicationSkillToolDto,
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

/** Explicit runtime-management operations; no agent path calls these automatically. */
export interface ApplicationSkillRuntimeApi {
  reviewTrust(skillId: string, capabilities: ApplicationSkillCapability[]): Promise<ApplicationSkillTrustGrantDto>;
  grantTrust(skillId: string, capabilities: ApplicationSkillCapability[]): Promise<ApplicationSkillTrustGrantDto>;
  revokeTrust(skillId: string): Promise<ApplicationSkillTrustGrantDto>;
  checkPython(skillId: string): Promise<ApplicationSkillPythonCheckDto>;
  prepareEnvironment(skillId: string): Promise<ApplicationSkillEnvironmentDto>;
  testTool(payload: TestApplicationSkillToolDto): Promise<ApplicationSkillToolRunDto>;
}

export function applicationSkillRuntimeApi(bridge: IpcBridge): ApplicationSkillRuntimeApi {
  return {
    reviewTrust: (skillId, capabilities) =>
      invoke(bridge, APPLICATION_SKILL_CHANNELS.reviewTrust, { skillId, capabilities }),
    grantTrust: (skillId, capabilities) =>
      invoke(bridge, APPLICATION_SKILL_CHANNELS.grantTrust, { skillId, capabilities }),
    revokeTrust: (skillId) => invoke(bridge, APPLICATION_SKILL_CHANNELS.revokeTrust, { skillId }),
    checkPython: (skillId) => invoke(bridge, APPLICATION_SKILL_CHANNELS.checkPython, { skillId }),
    prepareEnvironment: (skillId) => invoke(bridge, APPLICATION_SKILL_CHANNELS.prepareEnvironment, { skillId }),
    testTool: (payload) => invoke(bridge, APPLICATION_SKILL_CHANNELS.testTool, payload),
  };
}
