// LlmClient：Provider 注册表 + 调用 + 重试 + 超时 + 降级链 + 合规开关（主设计 §10.4）。
import { isIP } from "node:net";
import { TypedError } from "@mx/shared-ipc";
import { createLogger } from "@mx/shared-telemetry";
import type { LlmProvider } from "./types";
import type {
  ChatMessage,
  ChatOptions,
  ChatResult,
  ChatUsage,
  LlmToolDefinition,
  LlmToolTurnClient,
  LlmToolTurnResult,
  ToolChatMessage,
  ToolChatOptions,
} from "./types";
import {
  callAnthropic,
  callAnthropicToolTurn,
  callOpenAiCompatible,
  callOpenAiCompatibleToolTurn,
} from "./providers";
import { callCli, callCliToolTurn } from "./cli";

const log = createLogger("llm.client");

export interface LlmFallbackPolicy {
  enabled: boolean;
  providerIds: string[];
  requireExplicitApproval: true;
}

export interface LlmClientOptions {
  providers: LlmProvider[];
  defaultProviderId?: string;
  allowExternalApi?: boolean;
  resolveVault?: (ref: string) => Promise<string>;
  /** Fallback is disabled unless the caller explicitly supplies providerIds. */
  fallback?: LlmFallbackPolicy;
}

interface ProviderRuntime {
  apiKey?: string;
  env: Record<string, string>;
  timeoutMs: number;
}

function isLoopbackOrPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost") return true;
  const version = isIP(host);
  if (version === 4) {
    const octets = host.split(".").map(Number);
    return (
      octets[0] === 127 ||
      octets[0] === 10 ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168)
    );
  }
  if (version === 6) {
    return (
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe8") ||
      host.startsWith("fe9") ||
      host.startsWith("fea") ||
      host.startsWith("feb")
    );
  }
  return false;
}

function isExternal(baseUrl?: string): boolean {
  if (!baseUrl) return true; // 默认官方端点，必须显式允许公网外发。
  try {
    return !isLoopbackOrPrivateHost(new URL(baseUrl).hostname);
  } catch {
    return true; // 非法/不可解析端点 fail-closed。
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export class LlmClient implements LlmToolTurnClient {
  private readonly byId = new Map<string, LlmProvider>();
  private readonly order: string[];

  constructor(private readonly options: LlmClientOptions) {
    for (const p of options.providers) {
      if (this.byId.has(p.id)) throw new Error("provider id 重复: " + p.id);
      this.byId.set(p.id, p);
    }
    this.order = options.providers.map((p) => p.id);
    if (options.defaultProviderId && !this.byId.has(options.defaultProviderId)) {
      throw new TypedError("E_VALIDATION", "默认 provider 不存在: " + options.defaultProviderId);
    }
    if (options.fallback?.enabled) {
      if (options.fallback.providerIds.length === 0) {
        throw new TypedError("E_VALIDATION", "启用 fallback 时必须显式列出 providerIds");
      }
      for (const id of options.fallback.providerIds) {
        if (!this.byId.has(id))
          throw new TypedError("E_VALIDATION", "fallback provider 不存在: " + id);
      }
    }
  }

  async chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<ChatResult> {
    const response = await this.callWithFallback(opts, async (provider, runtime) => {
      const start = Date.now();
      let out: { content: string; model: string | null; usage: ChatUsage };
      if (provider.kind === "cli") {
        if (!provider.command) throw new TypedError("E_VALIDATION", "cli provider 缺少 command");
        out = await callCli({
          command: provider.command,
          args: provider.args,
          env: runtime.env,
          messages,
          timeoutMs: runtime.timeoutMs,
        });
      } else if (provider.protocol === "anthropic") {
        out = await callAnthropic({
          provider: { ...provider, apiKey: runtime.apiKey, timeoutMs: runtime.timeoutMs },
          messages,
          temperature: opts.temperature,
          maxTokens: opts.maxTokens ?? provider.maxTokens,
        });
      } else {
        out = await callOpenAiCompatible({
          provider: { ...provider, apiKey: runtime.apiKey, timeoutMs: runtime.timeoutMs },
          messages,
          temperature: opts.temperature,
          maxTokens: opts.maxTokens ?? provider.maxTokens,
        });
      }
      return { ...out, latencyMs: Date.now() - start };
    });
    return {
      ...response.value,
      providerId: response.providerId,
      fallbackUsed: response.fallbackUsed,
    };
  }

  async nextToolTurn(
    messages: readonly ToolChatMessage[],
    tools: readonly LlmToolDefinition[],
    opts: ToolChatOptions,
  ): Promise<LlmToolTurnResult> {
    const response = await this.callWithFallback(opts, async (provider, runtime) => {
      const start = Date.now();
      let out: Omit<LlmToolTurnResult, "providerId" | "latencyMs" | "fallbackUsed">;
      if (provider.kind === "cli") {
        if (!provider.command) throw new TypedError("E_VALIDATION", "cli provider 缺少 command");
        out = await callCliToolTurn({
          command: provider.command,
          args: provider.args,
          env: runtime.env,
          runId: opts.runId,
          turn: opts.turn,
          messages,
          tools,
          timeoutMs: runtime.timeoutMs,
        });
      } else if (provider.protocol === "anthropic") {
        out = await callAnthropicToolTurn({
          provider: { ...provider, apiKey: runtime.apiKey, timeoutMs: runtime.timeoutMs },
          messages,
          tools,
          temperature: opts.temperature,
          maxTokens: opts.maxTokens ?? provider.maxTokens,
        });
      } else {
        out = await callOpenAiCompatibleToolTurn({
          provider: { ...provider, apiKey: runtime.apiKey, timeoutMs: runtime.timeoutMs },
          messages,
          tools,
          temperature: opts.temperature,
          maxTokens: opts.maxTokens ?? provider.maxTokens,
        });
      }
      return { ...out, latencyMs: Date.now() - start };
    });
    return {
      ...response.value,
      providerId: response.providerId,
      fallbackUsed: response.fallbackUsed,
    };
  }

  private async callWithFallback<T>(
    opts: ChatOptions,
    call: (provider: LlmProvider, runtime: ProviderRuntime) => Promise<T>,
  ): Promise<{ value: T; providerId: string; fallbackUsed: string[] }> {
    const primaryId = opts.providerId ?? this.options.defaultProviderId ?? this.order[0];
    if (!primaryId) throw new TypedError("E_VALIDATION", "未配置任何 LLM provider");
    const configuredFallback = this.options.fallback;
    const fallbackIds = configuredFallback?.enabled ? configuredFallback.providerIds : [];
    const chain = [primaryId, ...fallbackIds.filter((id) => id !== primaryId)];
    const fallbackUsed: string[] = [];
    let lastErr: Error | null = null;
    for (const id of chain) {
      const provider = this.byId.get(id);
      if (!provider) continue;
      try {
        const value = await this.callProviderWithRetries(provider, opts, call);
        return { value, providerId: id, fallbackUsed };
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        fallbackUsed.push(id);
        if (fallbackUsed.length < chain.length) {
          log.warn({ id, err }, "provider 失败，尝试降级链下一级");
        }
      }
    }
    throw new TypedError("E_SERVER", "全部 provider 失败: " + (lastErr?.message ?? "unknown"));
  }

  private async callProviderWithRetries<T>(
    provider: LlmProvider,
    opts: ChatOptions,
    call: (provider: LlmProvider, runtime: ProviderRuntime) => Promise<T>,
  ): Promise<T> {
    // 合规开关：allowExternalApi=false 拒绝官方外发（主设计 §10.4）。
    if (
      provider.kind !== "cli" &&
      this.options.allowExternalApi !== true &&
      isExternal(provider.baseUrl)
    ) {
      throw new TypedError("E_PERMISSION", "官方 API 直连未开启（allowExternalApi=false）");
    }
    const apiKey = provider.apiKey ? await this.resolveKey(provider.apiKey) : undefined;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(provider.env ?? {})) {
      env[key] = value && value.startsWith("vault://") ? await this.resolveKey(value) : value;
    }
    const retries = opts.retries ?? 1;
    const runtime = { apiKey, env, timeoutMs: opts.timeoutMs ?? provider.timeoutMs ?? 60000 };
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        return await call(provider, runtime);
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (attempt < retries) await sleep(500 * Math.pow(2, attempt));
      }
    }
    throw lastErr ?? new Error("unknown");
  }

  private async resolveKey(ref: string): Promise<string> {
    if (!ref.startsWith("vault://")) return ref;
    if (!this.options.resolveVault) throw new TypedError("E_AUTH", "vault 解析器未注入");
    return this.options.resolveVault(ref);
  }

  listProviders(): string[] {
    return [...this.order];
  }
}
