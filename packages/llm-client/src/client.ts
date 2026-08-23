// LlmClient：Provider 注册表 + 调用 + 重试 + 超时 + 降级链 + 合规开关（主设计 §10.4）。
import { TypedError } from "@mx/shared-ipc";
import { createLogger } from "@mx/shared-telemetry";
import type { LlmProvider } from "./types";
import type { ChatMessage, ChatOptions, ChatResult, ChatUsage } from "./types";
import { callAnthropic, callOpenAiCompatible } from "./providers";
import { callCli } from "./cli";

const log = createLogger("llm.client");

export interface LlmClientOptions {
  providers: LlmProvider[];
  defaultProviderId?: string;
  allowExternalApi?: boolean;
  resolveVault?: (ref: string) => Promise<string>;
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

export class LlmClient {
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
    const primaryId = opts.providerId ?? this.options.defaultProviderId ?? this.order[0];
    if (!primaryId) throw new TypedError("E_VALIDATION", "未配置任何 LLM provider");
    const chain = [primaryId, ...this.order.filter((id) => id !== primaryId)];
    const fallbackUsed: string[] = [];
    let lastErr: Error | null = null;
    for (const id of chain) {
      const provider = this.byId.get(id);
      if (!provider) continue;
      try {
        const result = await this.chatWith(provider, messages, opts);
        return { ...result, providerId: id, fallbackUsed };
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        fallbackUsed.push(id);
        log.warn({ id, err }, "provider 失败，尝试降级链下一级");
      }
    }
    throw new TypedError("E_SERVER", "全部 provider 失败: " + (lastErr?.message ?? "unknown"));
  }

  private async chatWith(
    provider: LlmProvider,
    messages: ChatMessage[],
    opts: ChatOptions,
  ): Promise<Omit<ChatResult, "providerId" | "fallbackUsed">> {
    // 合规开关：allowExternalApi=false 拒绝官方外发（主设计 §10.4）。
    if (
      provider.kind !== "cli" &&
      this.options.allowExternalApi === false &&
      isExternal(provider.baseUrl)
    ) {
      throw new TypedError("E_PERMISSION", "官方 API 直连未开启（allowExternalApi=false）");
    }
    const apiKey = provider.apiKey ? await this.resolveKey(provider.apiKey) : undefined;
    const retries = opts.retries ?? 1;
    const timeoutMs = opts.timeoutMs ?? provider.timeoutMs ?? 60000;
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      const start = Date.now();
      try {
        let out: { content: string; model: string | null; usage: ChatUsage };
        if (provider.kind === "cli") {
          if (!provider.command) throw new TypedError("E_VALIDATION", "cli provider 缺少 command");
          const env: Record<string, string> = {};
          for (const [k, v] of Object.entries(provider.env ?? {})) {
            env[k] = v && v.startsWith("vault://") ? await this.resolveKey(v) : v;
          }
          out = await callCli({
            command: provider.command,
            args: provider.args,
            env,
            messages,
            timeoutMs,
          });
        } else if (provider.kind === "sdk" && provider.sdk === "@anthropic-ai/sdk") {
          out = await callAnthropic({
            provider: { ...provider, apiKey },
            messages,
            temperature: opts.temperature,
            maxTokens: opts.maxTokens ?? provider.maxTokens,
          });
        } else if (provider.kind === "api" && provider.protocol === "anthropic") {
          out = await callAnthropic({
            provider: { ...provider, apiKey },
            messages,
            temperature: opts.temperature,
            maxTokens: opts.maxTokens ?? provider.maxTokens,
          });
        } else {
          out = await callOpenAiCompatible({
            provider: { ...provider, apiKey },
            messages,
            temperature: opts.temperature,
            maxTokens: opts.maxTokens ?? provider.maxTokens,
          });
        }
        return {
          content: out.content,
          model: out.model,
          usage: out.usage,
          latencyMs: Date.now() - start,
        };
      } catch (err) {
        lastErr = err instanceof Error ? err : new Error(String(err));
        if (attempt < retries) {
          await sleep(500 * Math.pow(2, attempt));
        }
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
