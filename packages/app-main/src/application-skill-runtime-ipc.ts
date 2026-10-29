import { SkillRootStore } from "@jira/core-config";
import {
  APPLICATION_SKILL_CHANNELS,
  TypedError,
  type ApplicationSkillCapability,
  type ApplicationSkillToolRuntime,
  type CheckApplicationSkillPythonDto,
  type GrantApplicationSkillTrustDto,
  type PrepareApplicationSkillEnvironmentDto,
  type ReviewApplicationSkillTrustDto,
  type RevokeApplicationSkillTrustDto,
} from "@jira/shared-ipc";
import { ApplicationSkillRuntimeService } from "./application-skill-runtime";

export interface ApplicationSkillRuntimeIpcMain {
  handle(
    channel: string,
    listener: (event: unknown, payload: unknown) => unknown | Promise<unknown>,
  ): void;
}

function payloadObject(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypedError("E_VALIDATION", "Application Skill Runtime IPC 载荷必须是对象");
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

function capabilities(payload: Record<string, unknown>): ApplicationSkillCapability[] {
  const value = payload.capabilities;
  if (!Array.isArray(value) || value.some((capability) => typeof capability !== "string")) {
    throw new TypedError("E_VALIDATION", "capabilities 必须是 Capability 字符串数组");
  }
  return value as ApplicationSkillCapability[];
}

export function createApplicationSkillRuntimeHandlers(
  store: SkillRootStore,
  snapshotsRoot: string,
  grantsFile: string,
  environmentsRoot: string,
) {
  const service = new ApplicationSkillRuntimeService(
    store,
    snapshotsRoot,
    grantsFile,
    environmentsRoot,
  );
  return {
    reviewTrust(payload: unknown) {
      const value = payloadObject(payload);
      return service.review({
        skillId: requiredString(value, "skillId"),
        capabilities: capabilities(value),
      } satisfies ReviewApplicationSkillTrustDto);
    },
    grantTrust(payload: unknown) {
      const value = payloadObject(payload);
      return service.grant({
        skillId: requiredString(value, "skillId"),
        capabilities: capabilities(value),
      } satisfies GrantApplicationSkillTrustDto);
    },
    revokeTrust(payload: unknown) {
      const value = payloadObject(payload);
      return service.revoke({
        skillId: requiredString(value, "skillId"),
      } satisfies RevokeApplicationSkillTrustDto);
    },
    checkPython(payload: unknown) {
      const value = payloadObject(payload);
      return service.checkPython({
        skillId: requiredString(value, "skillId"),
      } satisfies CheckApplicationSkillPythonDto);
    },
    prepareEnvironment(payload: unknown) {
      const value = payloadObject(payload);
      const runtime = value.runtime;
      if (runtime !== undefined && !["python", "node", "shell"].includes(runtime as string)) {
        throw new TypedError("E_VALIDATION", "脚本 Runtime 无效");
      }
      return service.prepareEnvironment({
        skillId: requiredString(value, "skillId"),
        ...(value.toolName === undefined ? {} : { toolName: requiredString(value, "toolName") }),
        ...(runtime === undefined ? {} : { runtime: runtime as ApplicationSkillToolRuntime }),
      } satisfies PrepareApplicationSkillEnvironmentDto);
    },
  };
}

export function registerApplicationSkillRuntimeIpcHandlers(
  ipcMain: ApplicationSkillRuntimeIpcMain,
  configFile: string,
  snapshotsRoot: string,
  grantsFile: string,
  environmentsRoot: string,
): void {
  const handlers = createApplicationSkillRuntimeHandlers(
    new SkillRootStore(configFile),
    snapshotsRoot,
    grantsFile,
    environmentsRoot,
  );
  ipcMain.handle(APPLICATION_SKILL_CHANNELS.reviewTrust, (_event, payload) =>
    handlers.reviewTrust(payload),
  );
  ipcMain.handle(APPLICATION_SKILL_CHANNELS.grantTrust, (_event, payload) =>
    handlers.grantTrust(payload),
  );
  ipcMain.handle(APPLICATION_SKILL_CHANNELS.revokeTrust, (_event, payload) =>
    handlers.revokeTrust(payload),
  );
  ipcMain.handle(APPLICATION_SKILL_CHANNELS.checkPython, (_event, payload) =>
    handlers.checkPython(payload),
  );
  ipcMain.handle(APPLICATION_SKILL_CHANNELS.prepareEnvironment, (_event, payload) =>
    handlers.prepareEnvironment(payload),
  );
}
