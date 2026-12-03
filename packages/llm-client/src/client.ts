// Model transport policy and lifecycle shared by chat and Tool Loop turns.
import { isIP } from "node:net";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import { KeyedSemaphore } from "@jira/core-config";
import { TypedError } from "@jira/shared-ipc";
import { LlmTransportError, throwIfAborted } from "./errors";
import { assertLoopbackBearerEndpoint } from "./anthropic-bearer";
import type {
  LlmProvider,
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
  callOpenAiResponses,
  callOpenAiResponsesToolTurn,
  portableToolAliases,
} from "./providers";
import { callCli, callCliToolTurn } from "./cli";
import {
  ContextBudgetError,
  prepareChatContext,
  prepareToolContext,
  validateContextBudgetOptions,
  type LlmContextBudgetEvidence,
  type LlmContextBudgetOptions,
} from "./context-budget";

export interface LlmFallbackPolicy {
  enabled: boolean;
  providerIds: string[];
  requireExplicitApproval: true;
}
export interface LlmUsageEvent {
  providerId: string;
  model: string | null;
  usage: ChatUsage;
  latencyMs: number;
  fallbackUsed: string[];
  contextBudget?: LlmContextBudgetEvidence;
}
export interface LlmAuditEvent {
  type:
    | "llm.context.trimmed"
    | "llm.context.rejected"
    | "llm.egress"
    | "llm.started"
    | "llm.completed"
    | "llm.failed"
    | "llm.retry"
    | "llm.fallback";
  requestId: string;
  providerId: string;
  kind: "api" | "cli";
  attempt: number;
  destination: "local" | "private" | "external" | "unknown-cli";
  /** Sanitized outbound target: URL origin for HTTP or command basename for CLI. */
  target?: string;
  permitted?: boolean;
  errorCode?: string;
  durationMs?: number;
  usage?: ChatUsage;
  contextBudget?: LlmContextBudgetEvidence;
}
export interface LlmClientOptions {
  providers: LlmProvider[];
  defaultProviderId?: string;
  allowExternalApi?: boolean;
  allowedExternalOrigins?: string[];
  /** Explicit command trust, independent of network/data egress approval. */
  allowedCliCommands?: string[];
  resolveVault?: (ref: string) => Promise<string>;
  fallback?: LlmFallbackPolicy;
  onUsage?: (event: LlmUsageEvent) => void;
  /** Metadata only; synchronous persistence errors fail before dispatch, never trigger replay. */
  onAudit?: (event: LlmAuditEvent) => void;
  pricingUsdPerMillionTokens?: Record<string, { prompt: number; completion: number }>;
  contextBudget?: LlmContextBudgetOptions;
  /** Encode host-only names (e.g. jira.search) for strict HTTP Tool APIs. */
  portableToolNames?: boolean;
}
const PROVIDER_CONCURRENCY_LIMIT = 4;
const providerSemaphore = new KeyedSemaphore();

interface ProviderRuntime {
  apiKey?: string;
  env: Record<string, string>;
  timeoutMs: number;
}

function privateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost") return true;
  if (isIP(host) === 4) {
    const [a, b] = host.split(".").map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  return host === "::1" || (isIP(host) === 6 && /^(fc|fd)/.test(host));
}
function endpoint(provider: LlmProvider): URL {
  let url: URL;
  try {
    url = new URL(
      provider.baseUrl ??
        (provider.protocol === "anthropic"
          ? "https://api.anthropic.com"
          : "https://api.openai.com/v1"),
    );
  } catch {
    throw new TypedError("E_VALIDATION", "LLM endpoint URL invalid");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash)
    throw new TypedError(
      "E_VALIDATION",
      "LLM endpoint must be HTTP(S) without embedded credentials",
    );
  return url;
}
function safeFailure(error: unknown): TypedError {
  if (error instanceof LlmTransportError || error instanceof TypedError) return error;
  return new LlmTransportError("E_VALIDATION", "LLM response or local configuration invalid");
}
function providerSemaphoreKey(provider: LlmProvider): string {
  const providerName = provider.provider?.trim() || provider.protocol || provider.kind;
  if (provider.kind === "cli") return `llm:cli:${providerName}:${provider.command ?? ""}`;
  return `llm:api:${providerName}:${endpoint(provider).href.replace(/\/+$/, "")}`;
}
function delay(ms: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(new LlmTransportError("E_ABORTED", "LLM retry cancelled"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
export class LlmClient implements LlmToolTurnClient {
  private readonly byId = new Map<string, LlmProvider>();
  private readonly order: string[];
  private readonly options: LlmClientOptions;
  constructor(options: LlmClientOptions) {
    // Never re-read caller-mutated policies or provider argv/env after registration.
    this.options = {
      ...structuredClone({
        ...options,
        resolveVault: undefined,
        onUsage: undefined,
        onAudit: undefined,
      }),
      resolveVault: options.resolveVault,
      onUsage: options.onUsage,
      onAudit: options.onAudit,
    };
    for (const p of this.options.providers) {
      if (!p.id || this.byId.has(p.id))
        throw new TypedError("E_VALIDATION", "provider id missing or duplicate");
      this.byId.set(p.id, p);
    }
    this.order = [...this.byId.keys()];
    if (options.defaultProviderId && !this.byId.has(options.defaultProviderId))
      throw new TypedError("E_VALIDATION", "默认 provider 不存在");
    if (
      options.fallback?.enabled &&
      (options.fallback.requireExplicitApproval !== true ||
        !options.fallback.providerIds.length ||
        options.fallback.providerIds.some((id) => !this.byId.has(id)))
    )
      throw new TypedError("E_VALIDATION", "fallback 必须显式批准并列出已注册 providerIds");
    for (const command of this.options.allowedCliCommands ?? [])
      if (!isAbsolute(command))
        throw new TypedError("E_VALIDATION", "CLI trust requires absolute executable paths");
    for (const origin of this.options.allowedExternalOrigins ?? []) {
      const url = endpoint({ id: "origin", kind: "api", baseUrl: origin });
      if (url.origin !== origin)
        throw new TypedError(
          "E_VALIDATION",
          "allowedExternalOrigins must contain canonical origins",
        );
    }
    for (const price of Object.values(this.options.pricingUsdPerMillionTokens ?? {}))
      if (![price.prompt, price.completion].every((n) => Number.isFinite(n) && n >= 0))
        throw new TypedError("E_VALIDATION", "LLM pricing must be finite nonnegative rates");
    validateContextBudgetOptions(this.options.contextBudget);
  }
  async chat(messages: ChatMessage[], opts: ChatOptions = {}): Promise<ChatResult> {
    return this.runChat(messages, opts);
  }

  async streamChat(
    messages: ChatMessage[],
    opts: ChatOptions & { onDelta: (delta: string) => void },
  ): Promise<ChatResult> {
    throwIfAborted(opts.signal);
    if (typeof opts.onDelta !== "function")
      throw new TypedError("E_VALIDATION", "LLM streaming requires an onDelta callback");
    return this.runChat(messages, { ...opts, retries: 0 }, opts.onDelta);
  }

  private async runChat(
    messages: ChatMessage[],
    opts: ChatOptions,
    onDelta?: (delta: string) => void,
  ): Promise<ChatResult> {
    const requestId = opts.requestId ?? randomUUID();
    const response = await this.callWithFallback(
      { ...opts, requestId },
      (provider) =>
        this.prepareContext(
          "chat",
          messages,
          undefined,
          provider,
          requestId,
          opts.maxTokens ?? provider.maxTokens ?? (provider.protocol === "anthropic" ? 4096 : 0),
        ),
      async (provider, runtime, prepared) => {
        const start = Date.now();
        let out: { content: string; model: string | null; usage: ChatUsage };
        if (provider.kind === "cli") {
          if (!provider.command) throw new TypedError("E_VALIDATION", "cli provider 缺少 command");
          out = await callCli({
            command: provider.command,
            model: provider.model,
            args: provider.args,
            env: runtime.env,
            messages: prepared.messages as ChatMessage[],
            inputFormat: provider.cliInputFormat,
            outputFormat: provider.cliOutputFormat,
            promptArgument: provider.cliPromptArgument,
            timeoutMs: runtime.timeoutMs,
            signal: opts.signal,
          });
        } else {
          const call =
            provider.protocol === "anthropic"
              ? callAnthropic
              : provider.protocol === "openai-responses"
                ? callOpenAiResponses
                : callOpenAiCompatible;
          out = await call({
            provider: { ...provider, apiKey: runtime.apiKey, timeoutMs: runtime.timeoutMs },
            messages: prepared.messages as ChatMessage[],
            temperature: opts.temperature,
            maxTokens: opts.maxTokens ?? provider.maxTokens,
            signal: opts.signal,
            onDelta,
          });
        }
        return { ...out, latencyMs: Date.now() - start };
      },
      onDelta ? "http-stream" : undefined,
    );
    const result = {
      ...response.value,
      providerId: response.providerId,
      fallbackUsed: response.fallbackUsed,
    };
    return this.recordUsage(result, response.contextBudget);
  }

  async nextToolTurn(
    messages: readonly ToolChatMessage[],
    tools: readonly LlmToolDefinition[],
    opts: ToolChatOptions,
  ): Promise<LlmToolTurnResult> {
    const requestId = opts.requestId ?? `${opts.runId}:turn:${opts.turn}`;
    const response = await this.callWithFallback(
      { ...opts, requestId },
      (provider) =>
        this.prepareContext(
          "tool",
          messages,
          tools,
          provider,
          requestId,
          opts.maxTokens ?? provider.maxTokens ?? (provider.protocol === "anthropic" ? 4096 : 0),
        ),
      async (provider, runtime, prepared) => {
        const start = Date.now();
        let out: Omit<LlmToolTurnResult, "providerId" | "latencyMs" | "fallbackUsed">;
        if (provider.kind === "cli") {
          if (!provider.command) throw new TypedError("E_VALIDATION", "cli provider 缺少 command");
          out = await callCliToolTurn({
            command: provider.command,
            model: provider.model,
            args: provider.args,
            env: runtime.env,
            runId: opts.runId,
            turn: opts.turn,
            messages: prepared.messages as ToolChatMessage[],
            tools,
            inputFormat: provider.cliInputFormat,
            outputFormat: provider.cliOutputFormat,
            promptArgument: provider.cliPromptArgument,
            timeoutMs: runtime.timeoutMs,
            signal: opts.signal,
          });
        } else {
          const call =
            provider.protocol === "anthropic"
              ? callAnthropicToolTurn
              : provider.protocol === "openai-responses"
                ? callOpenAiResponsesToolTurn
                : callOpenAiCompatibleToolTurn;
          const aliases =
            this.options.portableToolNames && provider.protocol !== "openai-responses"
              ? portableToolAliases(tools)
              : undefined;
          const wireName = (name: string) => aliases?.get(name) ?? name;
          const messages = prepared.messages as ToolChatMessage[];
          out = await call({
            provider: { ...provider, apiKey: runtime.apiKey, timeoutMs: runtime.timeoutMs },
            messages: aliases
              ? messages.map((message) =>
                  message.toolCalls
                    ? {
                        ...message,
                        toolCalls: message.toolCalls.map((call) => ({
                          ...call,
                          name: wireName(call.name),
                        })),
                      }
                    : message,
                )
              : messages,
            tools: aliases ? tools.map((tool) => ({ ...tool, name: wireName(tool.name) })) : tools,
            temperature: opts.temperature,
            maxTokens: opts.maxTokens ?? provider.maxTokens,
            signal: opts.signal,
          });
          if (aliases) {
            const hostNames = new Map([...aliases].map(([host, wire]) => [wire, host]));
            out.toolCalls = out.toolCalls.map((tool) => ({
              ...tool,
              name: hostNames.get(tool.name) ?? tool.name,
            }));
          }
        }
        return { ...out, latencyMs: Date.now() - start };
      },
    );
    const result = {
      ...response.value,
      providerId: response.providerId,
      fallbackUsed: response.fallbackUsed,
    };
    return this.recordUsage(result, response.contextBudget);
  }

  private pricedUsage(model: string | null | undefined, raw: ChatUsage): ChatUsage {
    const usage = { ...raw };
    const rates = this.options.pricingUsdPerMillionTokens;
    const pricing = model && rates && Object.hasOwn(rates, model) ? rates[model] : undefined;
    if (pricing && usage.usageKnown !== false) {
      const cost =
        (usage.promptTokens * pricing.prompt + usage.completionTokens * pricing.completion) /
        1_000_000;
      if (Number.isFinite(cost)) usage.estimatedCostUsd = cost;
    }
    return usage;
  }

  private recordUsage<T extends LlmUsageEvent>(
    result: T,
    contextBudget: LlmContextBudgetEvidence,
  ): T {
    const usage = this.pricedUsage(result.model, result.usage);
    // Construct an allowlisted DTO; passing result would leak content/tool calls despite its TS type.
    this.options.onUsage?.(
      Object.freeze({
        providerId: result.providerId,
        // Remote metadata is untrusted too: only host-configured model IDs enter audit.
        model: this.byId.get(result.providerId)?.model ?? null,
        usage: Object.freeze({ ...usage }),
        latencyMs: result.latencyMs,
        fallbackUsed: Object.freeze([...result.fallbackUsed]) as string[],
        ...(contextBudget.trimmedMessageCount > 0
          ? { contextBudget: Object.freeze({ ...contextBudget }) }
          : {}),
      }),
    );
    return { ...result, usage };
  }

  private prepareContext(
    inputKind: "chat" | "tool",
    messages: readonly ChatMessage[] | readonly ToolChatMessage[],
    tools: readonly LlmToolDefinition[] | undefined,
    provider: LlmProvider,
    requestId: string,
    reservedOutputTokens: number,
  ): { messages: ChatMessage[] | ToolChatMessage[]; evidence: LlmContextBudgetEvidence } {
    try {
      const prepared =
        inputKind === "tool"
          ? prepareToolContext(
              messages as readonly ToolChatMessage[],
              tools ?? [],
              this.options.contextBudget,
              { providerId: provider.id, model: provider.model ?? null },
              reservedOutputTokens,
            )
          : prepareChatContext(
              messages as readonly ChatMessage[],
              this.options.contextBudget,
              {
                providerId: provider.id,
                model: provider.model ?? null,
              },
              reservedOutputTokens,
            );
      if (prepared.evidence.trimmedMessageCount > 0) {
        this.emit({
          type: "llm.context.trimmed",
          requestId,
          providerId: provider.id,
          kind: provider.kind,
          attempt: 0,
          destination: "local",
          contextBudget: prepared.evidence,
        });
      }
      return prepared;
    } catch (error) {
      if (error instanceof LlmTransportError) {
        this.emit({
          type: "llm.context.rejected",
          requestId,
          providerId: provider.id,
          kind: provider.kind,
          attempt: 0,
          destination: "local",
          errorCode: error.code,
          ...(error instanceof ContextBudgetError ? { contextBudget: error.evidence } : {}),
        });
      }
      throw error;
    }
  }

  private auditTarget(provider: LlmProvider): string {
    if (provider.kind === "cli") {
      return `cli:${basename(provider.command ?? "unknown") || "unknown"}`;
    }
    try {
      return endpoint(provider).origin;
    } catch {
      return "invalid-endpoint";
    }
  }

  private permit(provider: LlmProvider): LlmAuditEvent["destination"] {
    if (
      provider.credentialScheme !== undefined &&
      (provider.credentialScheme !== "bearer" ||
        provider.kind !== "api" ||
        provider.protocol !== "anthropic")
    )
      throw new TypedError("E_VALIDATION", "Bearer credentials require an Anthropic API provider");
    if (provider.kind === "cli") {
      if (
        !provider.command ||
        !isAbsolute(provider.command) ||
        !this.options.allowedCliCommands?.includes(provider.command)
      )
        throw new TypedError("E_PERMISSION", "CLI provider 命令未获信任授权");
      // Command allow-list is NOT a network sandbox. Unknown CLI egress requires explicit approval.
      if (this.options.allowExternalApi !== true)
        throw new TypedError("E_PERMISSION", "CLI 外发目标未知，必须显式允许外发");
      if (this.options.allowedExternalOrigins !== undefined)
        throw new TypedError("E_PERMISSION", "CLI 无法证明 origin 限制，拒绝执行");
      return "unknown-cli";
    }
    const url = endpoint(provider);
    if (provider.credentialScheme === "bearer") {
      assertLoopbackBearerEndpoint(url);
      if (!provider.apiKey) throw new TypedError("E_AUTH", "LLM credential unavailable");
    }
    if (privateHost(url.hostname)) return "private";
    if (
      this.options.allowExternalApi !== true ||
      (this.options.allowedExternalOrigins &&
        !this.options.allowedExternalOrigins.includes(url.origin))
    )
      throw new TypedError(
        "E_PERMISSION",
        "官方 API 或未知公网端点外发未授权（allowExternalApi/origin）",
      );
    return "external";
  }

  private emit(event: LlmAuditEvent): void {
    this.options.onAudit?.(Object.freeze(event));
  }

  private async callWithFallback<T extends { usage: ChatUsage }>(
    opts: ChatOptions,
    prepareContext: (provider: LlmProvider) => {
      messages: ChatMessage[] | ToolChatMessage[];
      evidence: LlmContextBudgetEvidence;
    },
    call: (
      provider: LlmProvider,
      runtime: ProviderRuntime,
      context: { messages: ChatMessage[] | ToolChatMessage[]; evidence: LlmContextBudgetEvidence },
    ) => Promise<T>,
    mode?: "http-stream",
  ): Promise<{
    value: T;
    providerId: string;
    fallbackUsed: string[];
    contextBudget: LlmContextBudgetEvidence;
  }> {
    throwIfAborted(opts.signal);
    const primaryId = opts.providerId ?? this.options.defaultProviderId ?? this.order[0];
    if (!primaryId || !this.byId.has(primaryId))
      throw new TypedError("E_VALIDATION", "未配置请求的 LLM provider");
    const retries = opts.retries ?? 1;
    if (!Number.isSafeInteger(retries) || retries < 0 || retries > 5)
      throw new TypedError("E_VALIDATION", "retries must be 0..5");
    const chain = [
      ...new Set([
        primaryId,
        ...(mode !== "http-stream" && this.options.fallback?.enabled
          ? this.options.fallback.providerIds
          : []),
      ]),
    ];
    const fallbackUsed: string[] = [];
    const requestId = opts.requestId ?? randomUUID();
    for (const id of chain) {
      const provider = this.byId.get(id)!;
      if (mode === "http-stream" && provider.kind !== "api")
        throw new TypedError("E_VALIDATION", "LLM streaming requires an HTTP API provider");
      const context = prepareContext(provider);
      const timeoutMs = opts.timeoutMs ?? provider.timeoutMs ?? 60_000;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 3_600_000)
        throw new TypedError("E_VALIDATION", "timeoutMs invalid");
      let destination: LlmAuditEvent["destination"] =
        provider.kind === "cli" ? "unknown-cli" : "external";
      const target = this.auditTarget(provider);
      try {
        destination = this.permit(provider);
      } catch (error) {
        this.emit({
          type: "llm.egress",
          requestId,
          providerId: id,
          kind: provider.kind,
          attempt: 0,
          destination,
          target,
          permitted: false,
          errorCode: safeFailure(error).code,
        });
        throw error; // Policy rejection must not become a cross-provider fallback.
      }
      this.emit({
        type: "llm.egress",
        requestId,
        providerId: id,
        kind: provider.kind,
        attempt: 0,
        destination,
        target,
        permitted: true,
      });
      let release: (() => void) | undefined;
      try {
        release = await providerSemaphore.acquire(providerSemaphoreKey(provider), {
          limit: PROVIDER_CONCURRENCY_LIMIT,
          signal: opts.signal,
        });
      } catch (error) {
        if (opts.signal?.aborted) {
          throw new LlmTransportError("E_ABORTED", "LLM request cancelled");
        }
        throw safeFailure(error);
      }
      try {
        throwIfAborted(opts.signal);
        const env: Record<string, string> = {};
        const credentialSignal = mode === "http-stream" ? opts.signal : undefined;
        const apiKey = provider.apiKey
          ? await this.resolveKey(provider.apiKey, credentialSignal)
          : undefined;
        for (const [key, value] of Object.entries(provider.env ?? {}))
          env[key] = value.startsWith("vault://")
            ? await this.resolveKey(value, credentialSignal)
            : value;
        for (let attempt = 0; attempt <= retries; attempt++) {
          throwIfAborted(opts.signal);
          const base = {
            requestId,
            providerId: id,
            kind: provider.kind,
            attempt,
            destination,
            target,
          };
          this.emit({ ...base, type: "llm.started" });
          throwIfAborted(opts.signal);
          const started = Date.now();
          let value: T;
          try {
            value = await call(provider, { apiKey, env, timeoutMs }, context);
          } catch (error) {
            const failure = opts.signal?.aborted
              ? new LlmTransportError("E_ABORTED", "LLM request cancelled")
              : safeFailure(error);
            this.emit({
              ...base,
              type: "llm.failed",
              errorCode: failure.code,
              durationMs: Date.now() - started,
            });
            if (
              !(failure instanceof LlmTransportError) ||
              !failure.retryable ||
              failure.code === "E_ABORTED"
            )
              throw failure;
            if (attempt < retries) {
              this.emit({ ...base, type: "llm.retry", errorCode: failure.code });
              await delay(
                Math.min(30_000, failure.retryAfterMs ?? 500 * 2 ** attempt),
                opts.signal,
              );
              continue;
            }
            if (id === chain.at(-1)) throw failure;
            fallbackUsed.push(id);
            this.emit({ ...base, type: "llm.fallback", errorCode: failure.code });
            break;
          }
          // Outside retry catch: accounting failure must never replay a completed request.
          const usage = this.pricedUsage(
            (value as T & { model?: string | null }).model,
            value.usage,
          );
          this.emit({
            ...base,
            type: "llm.completed",
            durationMs: Date.now() - started,
            usage: Object.freeze(usage),
          });
          throwIfAborted(opts.signal);
          return { value, providerId: id, fallbackUsed, contextBudget: context.evidence };
        }
      } finally {
        release();
      }
    }
    throw new LlmTransportError("E_SERVER", "LLM providers exhausted");
  }

  private async resolveKey(ref: string, signal?: AbortSignal): Promise<string> {
    throwIfAborted(signal);
    if (!ref.startsWith("vault://")) return ref;
    if (!this.options.resolveVault) throw new TypedError("E_AUTH", "vault 解析器未注入");
    let onAbort: (() => void) | undefined;
    try {
      const pending = this.options.resolveVault(ref);
      if (!signal) return await pending;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(new LlmTransportError("E_ABORTED", "LLM request cancelled"));
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
      return await Promise.race([pending, aborted]);
    } catch {
      throwIfAborted(signal);
      throw new TypedError("E_AUTH", "LLM credential unavailable");
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }
  listProviders(): string[] {
    return [...this.order];
  }
}
