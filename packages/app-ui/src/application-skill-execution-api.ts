import {
  APPLICATION_SKILL_CHANNELS,
  type ApplicationSkillArtifactChunkDto,
  type ApplicationSkillEnvironmentDto,
  type ApplicationSkillProviderListDto,
  type ApplicationSkillRunDto,
  type ApplicationSkillRunEventDto,
  type ImportApplicationSkillDto,
  type ImportedApplicationSkillDto,
  type InvokeApplicationSkillDto,
  type RunApplicationSkillToolDto,
  type SaveApplicationSkillProviderDto,
} from "@jira/shared-ipc";
import type { IpcBridge } from "./bridge";

export interface ApplicationSkillExecutionApi {
  import(payload: ImportApplicationSkillDto): Promise<ImportedApplicationSkillDto>;
  invoke(payload: InvokeApplicationSkillDto): Promise<ApplicationSkillRunDto>;
  listProviders(): Promise<ApplicationSkillProviderListDto>;
  saveProvider(
    payload: SaveApplicationSkillProviderDto,
  ): Promise<ApplicationSkillProviderListDto["providers"][number]>;
  runTool(payload: RunApplicationSkillToolDto): Promise<ApplicationSkillRunDto>;
  prepareToolEnvironment(
    skillId: string,
    toolName: string,
  ): Promise<ApplicationSkillEnvironmentDto>;
  listRuns(): Promise<{ runs: ApplicationSkillRunDto[] }>;
  getRun(id: string): Promise<ApplicationSkillRunDto>;
  runEvents(id: string, afterSequence?: number): Promise<{ events: ApplicationSkillRunEventDto[] }>;
  cancelRun(id: string): Promise<ApplicationSkillRunDto>;
  readArtifact(payload: {
    id: string;
    handle: string;
    offset?: number;
    length?: number;
  }): Promise<ApplicationSkillArtifactChunkDto>;
  downloadArtifact(
    id: string,
    handle: string,
    signal?: AbortSignal,
  ): Promise<{ path: string; blob: Blob }>;
}

const ARTIFACT_CHUNK_BYTES = 256 * 1024;

function invalidArtifact(): Error {
  const error = new Error("产物读取响应无效或文件已变化，下载已停止");
  (error as Error & { code?: string }).code = "E_SKILL_ARTIFACT_RESPONSE";
  return error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function isRun(value: unknown): value is ApplicationSkillRunDto {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.skillId === "string" &&
    (value.kind === "invoke" || value.kind === "tool") &&
    ["queued", "running", "completed", "failed", "cancelled", "interrupted"].includes(
      String(value.status),
    )
  );
}

function isEvent(value: unknown): value is ApplicationSkillRunEventDto {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.sequence) &&
    typeof value.at === "string" &&
    typeof value.type === "string"
  );
}

export function applicationSkillExecutionApi(bridge: IpcBridge): ApplicationSkillExecutionApi {
  async function invoke<T>(
    channel: string,
    payload: unknown,
    valid: (data: unknown) => boolean,
  ): Promise<T> {
    const response = await bridge.invoke(channel, payload);
    if (!response.ok) {
      const error = new Error(response.error?.message ?? "IPC 调用失败");
      (error as Error & { code?: string }).code = response.error?.code;
      throw error;
    }
    // Older hosts and test bridges may return an empty success for unknown channels.
    if (!valid(response.data)) {
      const error = new Error("Skill 执行接口不可用或响应无效，请检查宿主版本");
      (error as Error & { code?: string }).code = "E_SKILL_EXECUTION_RESPONSE";
      throw error;
    }
    return response.data as T;
  }

  const api: ApplicationSkillExecutionApi = {
    import: (payload) =>
      invoke(
        APPLICATION_SKILL_CHANNELS.import,
        payload,
        (data) =>
          isRecord(data) &&
          typeof data.skillId === "string" &&
          typeof data.name === "string" &&
          Array.isArray(data.warnings) &&
          data.warnings.every((warning) => typeof warning === "string"),
      ),
    invoke: (payload) => invoke(APPLICATION_SKILL_CHANNELS.invoke, payload, isRun),
    listProviders: () =>
      invoke(
        APPLICATION_SKILL_CHANNELS.listProviders,
        {},
        (data) =>
          isRecord(data) &&
          (data.defaultId === undefined || typeof data.defaultId === "string") &&
          Array.isArray(data.providers) &&
          data.providers.every(
            (provider) =>
              isRecord(provider) &&
              typeof provider.id === "string" &&
              typeof provider.name === "string" &&
              typeof provider.enabled === "boolean" &&
              ["none", "in-process", "codex-sdk", "claude-agent-sdk"].includes(
                String(provider.runtime),
              ),
          ),
      ),
    saveProvider: async (payload) => {
      if (payload.apiKey !== undefined && payload.credentialRef !== undefined) {
        throw new Error("credentialRef 与 apiKey 不能同时提供");
      }
      const saved = await invoke<ApplicationSkillProviderListDto["providers"][number]>(
        APPLICATION_SKILL_CHANNELS.saveProvider,
        payload,
        (data) =>
          isRecord(data) &&
          typeof data.id === "string" &&
          typeof data.name === "string" &&
          (data.runtime === "codex-sdk" || data.runtime === "claude-agent-sdk") &&
          typeof data.enabled === "boolean",
      );
      return { id: saved.id, name: saved.name, runtime: saved.runtime, enabled: saved.enabled };
    },
    runTool: ({ skillId, toolName, input, commandId }) =>
      invoke(APPLICATION_SKILL_CHANNELS.runTool, { skillId, toolName, input, commandId }, isRun),
    prepareToolEnvironment: (skillId, toolName) =>
      invoke(
        APPLICATION_SKILL_CHANNELS.prepareEnvironment,
        { skillId, toolName },
        (data) => isRecord(data) && (data.state === "ready" || data.state === "failed"),
      ),
    listRuns: () =>
      invoke(
        APPLICATION_SKILL_CHANNELS.listRuns,
        {},
        (data) => isRecord(data) && Array.isArray(data.runs) && data.runs.every(isRun),
      ),
    getRun: (id) => invoke(APPLICATION_SKILL_CHANNELS.getRun, { id }, isRun),
    runEvents: (id, afterSequence) =>
      invoke(
        APPLICATION_SKILL_CHANNELS.runEvents,
        {
          id,
          ...(afterSequence === undefined ? {} : { afterSequence }),
        },
        (data) => isRecord(data) && Array.isArray(data.events) && data.events.every(isEvent),
      ),
    cancelRun: (id) => invoke(APPLICATION_SKILL_CHANNELS.cancelRun, { id }, isRun),
    readArtifact: (payload) =>
      invoke(
        APPLICATION_SKILL_CHANNELS.readArtifact,
        payload,
        (data) =>
          isRecord(data) &&
          typeof data.path === "string" &&
          data.encoding === "base64" &&
          Number.isSafeInteger(data.totalBytes) &&
          Number.isSafeInteger(data.offset) &&
          Number.isSafeInteger(data.bytes) &&
          typeof data.content === "string" &&
          typeof data.eof === "boolean",
      ),
    downloadArtifact: async (id, handle, signal) => {
      signal?.throwIfAborted();
      const run = await api.getRun(id);
      signal?.throwIfAborted();
      const result = run.result;
      const tools = result && "artifacts" in result ? [result] : (result?.toolRuns ?? []);
      const artifact = tools
        .flatMap((tool) => tool.artifacts)
        .find((item) => item.handle === handle);
      if (!artifact || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 0) {
        throw new Error("产物句柄不属于当前宿主运行结果");
      }
      const parts: ArrayBuffer[] = [];
      let offset = 0;
      do {
        const chunk = await api.readArtifact({ id, handle, offset, length: ARTIFACT_CHUNK_BYTES });
        signal?.throwIfAborted();
        if (
          chunk.path !== artifact.path ||
          chunk.totalBytes !== artifact.bytes ||
          chunk.offset !== offset ||
          chunk.bytes < 0 ||
          chunk.bytes > ARTIFACT_CHUNK_BYTES ||
          offset + chunk.bytes > artifact.bytes ||
          chunk.eof !== (offset + chunk.bytes === artifact.bytes) ||
          (!chunk.eof && !chunk.bytes) ||
          chunk.content.length !== 4 * Math.ceil(chunk.bytes / 3)
        ) {
          throw invalidArtifact();
        }
        let binary: string;
        try {
          binary = atob(chunk.content);
        } catch {
          throw invalidArtifact();
        }
        if (binary.length !== chunk.bytes) throw invalidArtifact();
        const buffer = new ArrayBuffer(chunk.bytes);
        const bytes = new Uint8Array(buffer);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        parts.push(buffer);
        offset += chunk.bytes;
        if (chunk.eof)
          return {
            path: artifact.path,
            blob: new Blob(parts, { type: "application/octet-stream" }),
          };
      } while (offset < artifact.bytes);
      throw invalidArtifact();
    },
  };
  return api;
}
