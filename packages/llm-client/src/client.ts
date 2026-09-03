// LlmClient：Provider 注册表 + 调用 + 重试 + 超时 + 降级链 + 合规开关（主设计 §10.4）。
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

export interface LlmClientOptions {
  providers: LlmProvider[];
  defaultProviderId?: string;
  allowExternalApi?: boolean;
  resolveVault?: (ref: string) => Promise<string>;
}

interface ProviderRuntime {
  apiKey?: string;
  env: Record<string, string>;
  timeoutMs: number;
}

const EXTERNAL_HOSTS = ["api.openai.com", "api.anthropic.com"];

function isExternal(baseUrl?: string): boolean {
  if (!baseUrl) return true; // 官方默认域名
  try {
    const host = new URL(baseUrl).hostname;
    return EXTERNAL_HOSTS.some((h) => host === h || host.endsWith("." + h));
  } catch {
    return false;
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
      } else if (provider.kind === "sdk" && provider.sdk === "@anthropic-ai/sdk") {
        out = await callAnthropic({
          provider: { ...provider, apiKey: runtime.apiKey, timeoutMs: runtime.timeoutMs },
          messages,
          temperature: opts.temperature,
          maxTokens: opts.maxTokens ?? provider.maxTokens,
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
    return { ...response.value, providerId: response.providerId, fallbackUsed: response.fallbackUsed };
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
      } else if (provider.kind === "sdk" && provider.sdk === "@anthropic-ai/sdk") {
        out = await callAnthropicToolTurn({
          provider: { ...provider, apiKey: runtime.apiKey, timeoutMs: runtime.timeoutMs },
          messages,
          tools,
          temperature: opts.temperature,
          maxTokens: opts.maxTokens ?? provider.maxTokens,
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
    return { ...response.value, providerId: response.providerId, fallbackUsed: response.fallbackUsed };
  }

  private async callWithFallback<T>(
    opts: ChatOptions,
    call: (provider: LlmProvider, runtime: ProviderRuntime) => Promise<T>,
  ): Promise<{ value: T; providerId: string; fallbackUsed: string[] }> {
    const primaryId = opts.providerId ?? this.options.defaultProviderId ?? this.order[0];
    if (!primaryId) throw new TypedError("E_VALIDATION", "未配置任何 LLM provider");
    const chain = [primaryId, ...this.order.filter((id) => id !== primaryId)];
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
        log.warn({ id, err }, "provider 失败，尝试降级链下一级");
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
      this.options.allowExternalApi === false &&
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
