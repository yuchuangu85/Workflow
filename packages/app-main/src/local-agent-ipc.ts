import {
  LOCAL_AGENT_CHANNELS,
  TypedError,
  type LocalAgentDiscoverRequest,
  type LocalAgentImportMode,
  type LocalAgentImportRequest,
  type LocalAgentPreviewImportRequest,
  type LocalAgentRefreshRequest,
  type LocalAgentRemoveRequest,
  type LocalAgentTestRequest,
} from "@jira/shared-ipc";
import { LocalAgentService } from "./local-agent-service";

export interface LocalAgentIpcMain {
  handle(
    channel: string,
    listener: (event: unknown, payload: unknown) => unknown | Promise<unknown>,
  ): void;
}

export interface LocalAgentIpcOptions {
  storageFile: string;
  homeDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  service?: LocalAgentService;
  /** Optional main-process sender check; renderer payloads are never an authority boundary. */
  isTrustedSender?: (event: unknown) => boolean;
}

function objectPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new TypedError("E_VALIDATION", "Local Agent IPC 载荷必须是对象");
  }
  return payload as Record<string, unknown>;
}

function optionalString(payload: Record<string, unknown>, field: string): string | undefined {
  const value = payload[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim()) throw new TypedError("E_VALIDATION", `${field} 必须是非空字符串`);
  return value.trim();
}

function requiredString(payload: Record<string, unknown>, field: string): string {
  const value = optionalString(payload, field);
  if (!value) throw new TypedError("E_VALIDATION", `缺少 ${field}`);
  return value;
}

function kind(payload: Record<string, unknown>) {
  const value = optionalString(payload, "kind");
  if (value !== undefined && value !== "codex" && value !== "claude") {
    throw new TypedError("E_VALIDATION", "kind 必须是 codex 或 claude");
  }
  return value;
}

function mode(payload: Record<string, unknown>): LocalAgentImportMode {
  const value = optionalString(payload, "mode") ?? "task-snapshot";
  if (value !== "reference" && value !== "import-safe-fields" && value !== "task-snapshot") {
    throw new TypedError("E_VALIDATION", "mode 必须是 reference、import-safe-fields 或 task-snapshot");
  }
  return value;
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new TypedError("E_VALIDATION", `${field} 必须是字符串数组`);
  }
  return value.map((item) => (item as string).trim());
}

export function createLocalAgentHandlers(service: LocalAgentService) {
  return {
    discover(payload: unknown) {
      const value = objectPayload(payload);
      return service.discover({
        ...(kind(value) ? { kind: kind(value) } : {}),
        ...(optionalString(value, "projectPath") ? { projectPath: optionalString(value, "projectPath") } : {}),
      } satisfies LocalAgentDiscoverRequest);
    },
    previewImport(payload: unknown) {
      const value = objectPayload(payload);
      return service.previewImport({
        candidateId: requiredString(value, "candidateId"),
        mode: mode(value),
        ...(optionalString(value, "projectPath") ? { projectPath: optionalString(value, "projectPath") } : {}),
      } satisfies LocalAgentPreviewImportRequest);
    },
    import(payload: unknown) {
      const value = objectPayload(payload);
      const confirmation = objectPayload(value.confirmation);
      const accepted = confirmation.accepted;
      if (typeof accepted !== "boolean") throw new TypedError("E_VALIDATION", "confirmation.accepted 必须是 boolean");
      return service.import({
        candidateId: requiredString(value, "candidateId"),
        confirmationToken: requiredString(value, "confirmationToken"),
        mode: mode(value),
        ...(optionalString(value, "projectPath") ? { projectPath: optionalString(value, "projectPath") } : {}),
        confirmation: { accepted, fields: stringArray(confirmation.fields, "confirmation.fields") },
      } satisfies LocalAgentImportRequest);
    },
    refresh(payload: unknown) {
      const value = objectPayload(payload);
      return service.refresh(requiredString(value, "id") satisfies LocalAgentRefreshRequest["id"]);
    },
    remove(payload: unknown) {
      const value = objectPayload(payload);
      return service.remove(requiredString(value, "id") satisfies LocalAgentRemoveRequest["id"]);
    },
    list(payload: unknown = {}) {
      const value = objectPayload(payload);
      const requestedKind = kind(value);
      return service.list(requestedKind ? { kind: requestedKind } : {});
    },
    test(payload: unknown) {
      const value = objectPayload(payload);
      const id = optionalString(value, "id");
      const candidateId = optionalString(value, "candidateId");
      if (!id && !candidateId) throw new TypedError("E_VALIDATION", "缺少 id 或 candidateId");
      return service.test({
        ...(id ? { id } : {}),
        ...(candidateId ? { candidateId } : {}),
        ...(optionalString(value, "projectPath") ? { projectPath: optionalString(value, "projectPath") } : {}),
      } satisfies LocalAgentTestRequest);
    },
  };
}

export function registerLocalAgentIpcHandlers(
  ipcMain: LocalAgentIpcMain,
  options: LocalAgentIpcOptions,
): void {
  const service = options.service ?? new LocalAgentService(options);
  const handlers = createLocalAgentHandlers(service);
  const authorized = <T>(handler: (payload: unknown) => T) => (event: unknown, payload: unknown): T => {
    if (options.isTrustedSender && !options.isTrustedSender(event)) {
      throw new TypedError("E_PERMISSION", "未授权的 Local Agent IPC 调用方");
    }
    return handler(payload);
  };
  ipcMain.handle(LOCAL_AGENT_CHANNELS.discover, authorized((payload) => handlers.discover(payload)));
  ipcMain.handle(LOCAL_AGENT_CHANNELS.previewImport, authorized((payload) => handlers.previewImport(payload)));
  ipcMain.handle(LOCAL_AGENT_CHANNELS.import, authorized((payload) => handlers.import(payload)));
  ipcMain.handle(LOCAL_AGENT_CHANNELS.refresh, authorized((payload) => handlers.refresh(payload)));
  ipcMain.handle(LOCAL_AGENT_CHANNELS.remove, authorized((payload) => handlers.remove(payload)));
  ipcMain.handle(LOCAL_AGENT_CHANNELS.test, authorized((payload) => handlers.test(payload)));
  ipcMain.handle(LOCAL_AGENT_CHANNELS.list, authorized((payload) => handlers.list(payload)));
}
