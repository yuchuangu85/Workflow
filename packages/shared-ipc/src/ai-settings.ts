import { CHANNELS } from "./channels";

export const AI_SETTINGS_CHANNELS = CHANNELS.aiSettings;
export type AiAgentKind = "codex" | "claude" | "pi";
export type AiConnectionProtocol = "openai-responses" | "openai-compatible" | "anthropic";

export interface AiConnectionProfile {
  id: string;
  name: string;
  agent: AiAgentKind;
  protocol: AiConnectionProtocol;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  /** Present only for the supported local Anthropic gateway import. */
  credentialScheme?: "bearer";
}

export interface AiSettingsView {
  selectedId: string | null;
  profiles: AiConnectionProfile[];
}

export interface AiConnectionDetection {
  agent: AiAgentKind;
  protocol: AiConnectionProtocol;
  baseUrl: string;
  model?: string;
  hasApiKey: boolean;
  /** Present only for the supported local Anthropic gateway import. */
  credentialScheme?: "bearer";
  /** Opaque, expiring main-process handle; never an API key. */
  importToken?: string;
  warnings: string[];
}

export interface AiConnectionSaveRequest {
  id?: string;
  name: string;
  agent: AiAgentKind;
  protocol: AiConnectionProtocol;
  baseUrl: string;
  model: string;
  apiKey?: string;
  importToken?: string;
  /** Explicit approval for this connection to send data to its non-loopback endpoint. */
  allowExternal?: boolean;
}
