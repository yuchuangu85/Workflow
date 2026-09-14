import {
  LOCAL_AGENT_CHANNELS,
  type LocalAgentDiscoverRequest,
  type LocalAgentDiscoveryDto,
  type LocalAgentImportRequest,
  type LocalAgentListRequest,
  type LocalAgentPreviewDto,
  type LocalAgentPreviewImportRequest,
  type LocalAgentRecordDto,
  type LocalAgentRefreshDto,
  type LocalAgentTestDto,
  type LocalAgentTestRequest,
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

/** Renderer receives only the shared redacted DTOs; it never reads local config files. */
export interface LocalAgentApi {
  discover(request?: LocalAgentDiscoverRequest): Promise<LocalAgentDiscoveryDto>;
  previewImport(request: LocalAgentPreviewImportRequest): Promise<LocalAgentPreviewDto>;
  import(request: LocalAgentImportRequest): Promise<LocalAgentRecordDto>;
  refresh(id: string): Promise<LocalAgentRefreshDto>;
  remove(id: string): Promise<{ ok: true }>;
  test(request: LocalAgentTestRequest): Promise<LocalAgentTestDto>;
  list(request?: LocalAgentListRequest): Promise<LocalAgentRecordDto[]>;
}

export function localAgentApi(bridge: IpcBridge): LocalAgentApi {
  return {
    discover: (request = {}) => invoke(bridge, LOCAL_AGENT_CHANNELS.discover, request),
    previewImport: (request) => invoke(bridge, LOCAL_AGENT_CHANNELS.previewImport, request),
    import: (request) => invoke(bridge, LOCAL_AGENT_CHANNELS.import, request),
    refresh: (id) => invoke(bridge, LOCAL_AGENT_CHANNELS.refresh, { id }),
    remove: (id) => invoke(bridge, LOCAL_AGENT_CHANNELS.remove, { id }),
    test: (request) => invoke(bridge, LOCAL_AGENT_CHANNELS.test, request),
    list: (request = {}) => invoke(bridge, LOCAL_AGENT_CHANNELS.list, request),
  };
}
