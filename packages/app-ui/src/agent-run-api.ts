import type { AgentArtifactRef, AgentInputReply, AgentInteraction, AgentRequest,
  AgentRun, AgentRunEvent } from "@jira/shared-ipc";
import type { IpcBridge } from "./bridge";

export interface AgentRunCatalogEntry {
  id: string;
  version: string;
  capabilities: { cancel: boolean; input: boolean; permission: boolean; resume: boolean; steer: boolean };
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  inputSchemaVersion: number;
  outputSchemaVersion: number;
}
export interface AgentRunApi {
  catalog(): Promise<AgentRunCatalogEntry[]>;
  list(): Promise<AgentRun[]>;
  start(request: AgentRequest): Promise<AgentRun>;
  get(agentRunId: string): Promise<AgentRun>;
  events(agentRunId: string, cursor?: number): Promise<{ events: AgentRunEvent[]; nextCursor: number }>;
  cancel(agentRunId: string): Promise<AgentRun>;
  interactions(): Promise<AgentInteraction[]>;
  provideInput(reply: AgentInputReply): Promise<AgentInteraction>;
  respondPermission(reply: AgentInputReply): Promise<AgentInteraction>;
  readArtifact(agentRunId: string, artifactId: string): Promise<{ ref: AgentArtifactRef; content: unknown }>;
}
/** Entry transport never creates human attestation or adds capability grants. */
export function agentRunApi(bridge: IpcBridge): AgentRunApi {
  async function invoke<T>(operation: string, payload: unknown): Promise<T> {
    const result = await bridge.invoke(`agentRun.${operation}`, payload);
    if (!result || !result.ok) throw new Error(result?.error?.message ?? "Agent Run 服务不可用");
    return result.data as T;
  }
  return {
    catalog: () => invoke("catalog", {}), list: () => invoke("list", {}),
    start: request => invoke("start", request), get: agentRunId => invoke("get", { agentRunId }),
    events: (agentRunId, cursor = 0) => invoke("events", { agentRunId, cursor }),
    cancel: agentRunId => invoke("cancel", { agentRunId }), interactions: () => invoke("interactions", {}),
    provideInput: reply => invoke("provideInput", reply), respondPermission: reply => invoke("respondPermission", reply),
    readArtifact: (agentRunId, artifactId) => invoke("readArtifact", { agentRunId, artifactId }),
  };
}

/** Defense-in-depth display redaction; the host remains the authoritative privacy boundary. */
export function agentRunDisplay(value: unknown): string {
  const clean = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(clean);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item)
      .filter(([key]) => !/^(reasoning|chainOfThought|rawPrompt|credential|apiKey|accessToken|password|secret|token|authorization)$/i.test(key))
      .map(([key, child]) => [key, clean(child)]));
    if (typeof item === "string") return item
      .replace(/file:\/\/[^\s"'<>]+/gi, "<host-path>")
      .replace(/\\\\[^\s"'<>]+/g, "<host-path>")
      .replace(/(^|[\s"'=(])(?:\/(?!\/)[^\s"'<>()[\]{},]+|[A-Z]:[\\/][^\s"'<>()[\]{},]+)/g,
        (_match, prefix: string) => `${prefix}<host-path>`)
      .replace(/\b(?:sk-[a-zA-Z0-9_-]{12,}|Bearer\s+[a-zA-Z0-9._-]+)\b/g, "<redacted>");
    return item;
  };
  const safe = clean(value);
  return typeof safe === "string" ? safe : JSON.stringify(safe, null, 2) ?? "";
}
