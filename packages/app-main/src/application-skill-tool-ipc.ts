import { SkillRootStore } from "@jira/core-config";
import {
  APPLICATION_SKILL_CHANNELS,
  TypedError,
  type TestApplicationSkillToolDto,
} from "@jira/shared-ipc";
import { ApplicationSkillRuntimeService } from "./application-skill-runtime";
import { ApplicationSkillToolRunner } from "./application-skill-tool-runner";

export interface ApplicationSkillToolIpcMain {
  handle(
    channel: string,
    listener: (event: unknown, payload: unknown) => unknown | Promise<unknown>,
  ): void;
}

export interface ApplicationSkillToolRunnerPort {
  run(input: TestApplicationSkillToolDto): Promise<unknown>;
}

export interface ApplicationSkillToolHandlersOptions {
  runner?: ApplicationSkillToolRunnerPort;
}

function payloadObject(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypedError("E_VALIDATION", "Application Skill Tool IPC 载荷必须是对象");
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

/** Enforce a JSON value before the runner serializes its single stdin envelope. */
function jsonValue(payload: Record<string, unknown>): unknown {
  if (!("input" in payload)) {
    throw new TypedError("E_VALIDATION", "缺少 input");
  }
  try {
    const serialized = JSON.stringify(payload.input);
    if (serialized === undefined) throw new Error("not-json");
    return JSON.parse(serialized) as unknown;
  } catch {
    throw new TypedError("E_VALIDATION", "input 必须是可序列化的 JSON 值");
  }
}

export function createApplicationSkillToolHandlers(
  store: SkillRootStore,
  snapshotsRoot: string,
  grantsFile: string,
  environmentsRoot: string,
  artifactsRoot: string,
  options: ApplicationSkillToolHandlersOptions = {},
) {
  const runtime = new ApplicationSkillRuntimeService(store, snapshotsRoot, grantsFile, environmentsRoot);
  const runner = options.runner ?? new ApplicationSkillToolRunner(runtime, artifactsRoot);
  return {
    testTool(payload: unknown) {
      const value = payloadObject(payload);
      return runner.run({
        taskId: requiredString(value, "taskId"),
        skillId: requiredString(value, "skillId"),
        toolName: requiredString(value, "toolName"),
        input: jsonValue(value),
      } satisfies TestApplicationSkillToolDto);
    },
  };
}

export function registerApplicationSkillToolIpcHandlers(
  ipcMain: ApplicationSkillToolIpcMain,
  configFile: string,
  snapshotsRoot: string,
  grantsFile: string,
  environmentsRoot: string,
  artifactsRoot: string,
): void {
  const handlers = createApplicationSkillToolHandlers(
    new SkillRootStore(configFile),
    snapshotsRoot,
    grantsFile,
    environmentsRoot,
    artifactsRoot,
  );
  ipcMain.handle(APPLICATION_SKILL_CHANNELS.testTool, (_event, payload) => handlers.testTool(payload));
}
