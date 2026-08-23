export type { LlmProvider } from "@mx/core-config";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  retries?: number;
  providerId?: string;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
}

export interface ChatResult {
  providerId: string;
  model: string | null;
  content: string;
  usage: ChatUsage;
  latencyMs: number;
  fallbackUsed: string[];
}

export type ProviderKind = "api" | "sdk" | "cli";
