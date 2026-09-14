// ToolRouter：全限定/裸名解析、priority、歧义、熔断、能力降级链（MCP 分册 §6）。
import { KeyedSemaphore } from "@jira/core-config";
import { createLogger } from "@jira/shared-telemetry";
import type { McpConnection } from "./connection";
import { ToolQuotaController, type ToolQuotaStore } from "./quota";
import { snapshotToolArgs, type ToolEntry, type ToolRegistry } from "./registry";

const log = createLogger("mcp.router");
const dispatchSemaphore = new KeyedSemaphore();

export interface RestProvider {
  id: string;
  has(tool: string): boolean;
  call(tool: string, args: unknown): Promise<unknown>;
}

export interface RouterContext {
  connections: Map<string, McpConnection>;
  registry: ToolRegistry;
  restProviders: Map<string, RestProvider>;
  capabilities: Record<string, { providers: string[] }>;
  breakers: Map<string, CircuitBreaker>;
  authorizeToolCall?: (req: {
    serverId: string;
    tool: string;
    args: unknown;
    approvalId?: string;
  }) => Promise<boolean>;
  /** Required when a server config sets quota.dailyLimit; implementations must consume atomically. */
  quotaStore?: ToolQuotaStore;
  /** Host-owned non-mutating health probe used to close a HALF_OPEN breaker. */
  probeServer?: (serverId: string) => Promise<unknown>;
}

export interface ToolCallRequest {
  serverId?: string;
  tool: string;
  args?: unknown;
  approvalId?: string;
  signal?: AbortSignal;
}

export interface ToolCallResult {
  ok: boolean;
  data?: unknown;
  serverId?: string;
  latencyMs: number;
  fallbackUsed: string[];
  error?: { code: string; message: string };
}

type AttemptPhase = "predispatch" | "dispatched" | "policy";
type AttemptResult = ToolCallResult & { phase: AttemptPhase };

// 熔断器（MCP 分册 §4.3：OPEN 拒绝 → 冷却 → HALF_OPEN 单一受控探针）。
export class CircuitBreaker {
  private state: "CLOSED" | "OPEN" | "HALF_OPEN" = "CLOSED";
  private failures = 0;
  private openedAt = 0;
  private halfOpenProbeInFlight = false;

  constructor(
    private readonly threshold = 5,
    private readonly cooldownMs = 30000,
  ) {}

  allow(): boolean {
    if (this.state === "CLOSED") return true;
    if (this.state === "OPEN" && Date.now() - this.openedAt >= this.cooldownMs) {
      this.state = "HALF_OPEN";
      this.halfOpenProbeInFlight = true;
      return true;
    }
    if (this.state === "HALF_OPEN") return false;
    return false;
  }

  recordFailure(): void {
    this.halfOpenProbeInFlight = false;
    this.failures += 1;
    if (this.state === "HALF_OPEN" || this.failures >= this.threshold) {
      this.state = "OPEN";
      this.openedAt = Date.now();
    }
  }

  recordSuccess(): void {
    this.halfOpenProbeInFlight = false;
    this.failures = 0;
    this.state = "CLOSED";
  }

  get currentState(): "CLOSED" | "OPEN" | "HALF_OPEN" {
    return this.state;
  }

  get probeInFlight(): boolean {
    return this.halfOpenProbeInFlight;
  }
}

function breakerFor(ctx: RouterContext, id: string): CircuitBreaker {
  let breaker = ctx.breakers.get(id);
  if (!breaker) {
    breaker = new CircuitBreaker();
    ctx.breakers.set(id, breaker);
  }
  return breaker;
}

function failed(start: number, code: string, message: string, phase: AttemptPhase): AttemptResult {
  return {
    ok: false,
    latencyMs: Date.now() - start,
    fallbackUsed: [],
    error: { code, message },
    phase,
  };
}

async function callMcp(
  ctx: RouterContext,
  entry: ToolEntry,
  args: unknown,
  conn: McpConnection | undefined,
  signal: AbortSignal | undefined,
  beforeDispatch: () => Promise<AttemptResult | undefined>,
): Promise<AttemptResult> {
  const start = Date.now();
  if (!ctx.registry.isCurrent(entry)) {
    return failed(start, "E_PERMISSION", "工具注册或策略已变更: " + entry.qualifiedName, "policy");
  }
  if (!conn) {
    return failed(start, "E_NOT_FOUND", "服务器不在线: " + entry.serverId, "predispatch");
  }
  if (ctx.connections.get(entry.serverId) !== conn) {
    return failed(start, "E_PERMISSION", "工具连接端点已变更: " + entry.serverId, "policy");
  }
  if (conn.currentState !== "READY") {
    return failed(start, "E_SERVER_UNAVAILABLE", "服务器状态: " + conn.currentState, "predispatch");
  }

  const breaker = breakerFor(ctx, entry.serverId);
  if (!breaker.allow()) {
    return failed(start, "E_CIRCUIT_OPEN", "熔断中: " + entry.serverId, "predispatch");
  }
  if (breaker.currentState === "HALF_OPEN") {
    if (!ctx.probeServer) {
      breaker.recordFailure();
      return failed(
        start,
        "E_CIRCUIT_OPEN",
        "HALF_OPEN 缺少受控健康探针: " + entry.serverId,
        "predispatch",
      );
    }
    let healthy = false;
    try {
      healthy = (await ctx.probeServer(entry.serverId)) === true;
    } catch {
      healthy = false;
    }
    if (!healthy) {
      breaker.recordFailure();
      return failed(start, "E_CIRCUIT_OPEN", "健康探针失败: " + entry.serverId, "predispatch");
    }
    if (!ctx.registry.isCurrent(entry) || ctx.connections.get(entry.serverId) !== conn) {
      breaker.recordFailure();
      return failed(
        start,
        "E_PERMISSION",
        "健康探针期间工具端点已变更: " + entry.serverId,
        "policy",
      );
    }
    breaker.recordSuccess();
  }

  if (!ctx.registry.isCurrent(entry) || ctx.connections.get(entry.serverId) !== conn) {
    return failed(start, "E_PERMISSION", "工具端点已变更: " + entry.serverId, "policy");
  }
  const admissionFailure = await beforeDispatch();
  if (admissionFailure) return admissionFailure;
  if (signal?.aborted) {
    return failed(start, "E_ABORTED", "MCP 工具调用已取消", "policy");
  }
  try {
    const data = signal
      ? await conn.callTool(entry.tool, args, { signal })
      : await conn.callTool(entry.tool, args);
    breaker.recordSuccess();
    return {
      ok: true,
      data,
      serverId: entry.serverId,
      latencyMs: Date.now() - start,
      fallbackUsed: [],
      phase: "dispatched",
    };
  } catch (error) {
    breaker.recordFailure();
    return failed(
      start,
      "E_SERVER",
      error instanceof Error ? error.message : String(error),
      "dispatched",
    );
  }
}

async function callRest(
  ctx: RouterContext,
  provider: RestProvider | undefined,
  entry: ToolEntry,
  args: unknown,
): Promise<AttemptResult> {
  const start = Date.now();
  if (!ctx.registry.isCurrent(entry)) {
    return failed(start, "E_PERMISSION", "工具注册或策略已变更: " + entry.qualifiedName, "policy");
  }
  if (!provider) {
    return failed(start, "E_NOT_FOUND", "REST provider 不在线: " + entry.serverId, "predispatch");
  }
  if (ctx.restProviders.get(entry.serverId) !== provider) {
    return failed(start, "E_PERMISSION", "REST provider 端点已变更: " + entry.serverId, "policy");
  }
  if (!provider.has(entry.tool)) {
    return failed(start, "E_NOT_FOUND", "REST provider 不支持工具: " + entry.tool, "predispatch");
  }
  try {
    const data = await provider.call(entry.tool, args);
    return {
      ok: true,
      data,
      serverId: "rest:" + provider.id,
      latencyMs: Date.now() - start,
      fallbackUsed: ["rest:" + provider.id],
      phase: "dispatched",
    };
  } catch (error) {
    return failed(
      start,
      "E_SERVER",
      error instanceof Error ? error.message : String(error),
      "dispatched",
    );
  }
}

export class ToolRouter {
  private readonly quotas = new ToolQuotaController();

  async call(ctx: RouterContext, req: ToolCallRequest): Promise<ToolCallResult> {
    const start = Date.now();
    const fallbackUsed: string[] = [];
    const snapshot = snapshotToolArgs(req.args ?? {});
    if (!snapshot.valid) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        fallbackUsed,
        error: { code: "E_VALIDATION", message: snapshot.error },
      };
    }
    const args = snapshot.value;

    const resolved = this.resolve(ctx, req);
    if (resolved.error) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        fallbackUsed,
        error: resolved.error,
      };
    }
    if (!resolved.entry)
      return this.fallback(ctx, req.tool, args, req.approvalId, req.signal, fallbackUsed, start);

    const result = await this.attempt(ctx, resolved.entry, args, req.approvalId, req.signal);
    if (result.ok) return this.publicResult(result);
    if (result.phase !== "predispatch") return this.publicResult(result);

    fallbackUsed.push(this.providerLabel(resolved.entry));
    const fallback = await this.fallback(
      ctx,
      req.tool,
      args,
      req.approvalId,
      req.signal,
      fallbackUsed,
      start,
    );
    if (fallback.ok) return fallback;
    return fallback.error?.code === "E_NOT_FOUND"
      ? this.publicResult(result, fallbackUsed)
      : fallback;
  }

  private resolve(
    ctx: RouterContext,
    req: ToolCallRequest,
  ): { entry?: ToolEntry; error?: { code: string; message: string } } {
    if (req.serverId) {
      const entry = ctx.registry
        .list({ serverId: req.serverId })
        .find((item) => item.tool === req.tool);
      return entry ? { entry } : {};
    }

    const matches = ctx.registry
      .list()
      .filter((entry) => entry.tool === req.tool || entry.qualifiedName === req.tool);
    const candidates = matches.filter((entry) => entry.enabled);
    if (candidates.length === 1) return { entry: candidates[0] };
    if (candidates.length > 1) {
      const min = Math.min(...candidates.map((entry) => this.priorityOf(ctx, entry.serverId)));
      const preferred = candidates.filter((entry) => this.priorityOf(ctx, entry.serverId) === min);
      if (preferred.length === 1) return { entry: preferred[0] };
      return {
        error: { code: "E_AMBIGUOUS", message: "工具歧义，请指定服务器: " + req.tool },
      };
    }

    if (matches.length > 0) {
      const blocked = matches[0];
      return {
        error: blocked.schemaValid
          ? {
              code: "E_PERMISSION",
              message: "工具被策略或 inspect 状态禁用: " + blocked.qualifiedName,
            }
          : {
              code: "E_INVALID_SCHEMA",
              message: `工具 ${blocked.qualifiedName} 的 inputSchema 无效: ${blocked.schemaError ?? "unknown"}`,
            },
      };
    }
    return {};
  }

  private async attempt(
    ctx: RouterContext,
    entry: ToolEntry,
    args: unknown,
    approvalId: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<AttemptResult> {
    const start = Date.now();
    if (!ctx.registry.isCurrent(entry)) {
      return failed(
        start,
        "E_PERMISSION",
        "工具注册或策略已变更: " + entry.qualifiedName,
        "policy",
      );
    }
    const capturedConnection =
      entry.source === "mcp" ? ctx.connections.get(entry.serverId) : undefined;
    const capturedRestProvider =
      entry.source === "rest" ? ctx.restProviders.get(entry.serverId) : undefined;
    if (!entry.schemaValid) {
      return failed(
        start,
        "E_INVALID_SCHEMA",
        `工具 ${entry.qualifiedName} 的 inputSchema 无效: ${entry.schemaError ?? "unknown"}`,
        "policy",
      );
    }
    if (!entry.policyAllowed || !entry.enabled) {
      return failed(start, "E_PERMISSION", "工具被禁用: " + entry.qualifiedName, "policy");
    }

    const argsCheck = ctx.registry.validateArgs(entry, args, { alreadyBounded: true });
    if (!argsCheck.valid) {
      return failed(start, "E_VALIDATION", argsCheck.errors.join("; "), "policy");
    }

    if (entry.requiresApproval) {
      if (!ctx.authorizeToolCall) {
        return failed(
          start,
          "E_APPROVAL_REQUIRED",
          "工具需要审批: " + entry.qualifiedName,
          "policy",
        );
      }
      let allowed = false;
      try {
        allowed = await ctx.authorizeToolCall({
          serverId: entry.serverId,
          tool: entry.tool,
          args,
          approvalId,
        });
      } catch {
        allowed = false;
      }
      if (!allowed) {
        return failed(start, "E_PERMISSION", "工具审批被拒绝: " + entry.qualifiedName, "policy");
      }
      if (!ctx.registry.isCurrent(entry)) {
        return failed(
          start,
          "E_PERMISSION",
          "审批期间工具注册或策略已变更: " + entry.qualifiedName,
          "policy",
        );
      }
      if (
        (entry.source === "mcp" && ctx.connections.get(entry.serverId) !== capturedConnection) ||
        (entry.source === "rest" && ctx.restProviders.get(entry.serverId) !== capturedRestProvider)
      ) {
        return failed(start, "E_PERMISSION", "审批期间工具端点已变更: " + entry.serverId, "policy");
      }
    }

    let release: (() => void) | undefined;
    try {
      release = await dispatchSemaphore.acquire(`mcp-tool:${entry.serverId}`, {
        limit: entry.quota?.maxConcurrent ?? 4,
        signal,
      });
    } catch {
      return signal?.aborted
        ? failed(start, "E_ABORTED", "MCP 工具调用在等待并发槽时取消", "policy")
        : failed(start, "E_QUOTA", "MCP 工具调用等待队列已满", "policy");
    }
    try {
      const recheck = (): AttemptResult | undefined => {
        if (signal?.aborted) {
          return failed(start, "E_ABORTED", "MCP 工具调用已取消", "policy");
        }
        if (!ctx.registry.isCurrent(entry)) {
          return failed(
            start,
            "E_PERMISSION",
            "并发等待期间工具注册或策略已变更: " + entry.qualifiedName,
            "policy",
          );
        }
        if (
          (entry.source === "mcp" && ctx.connections.get(entry.serverId) !== capturedConnection) ||
          (entry.source === "rest" &&
            ctx.restProviders.get(entry.serverId) !== capturedRestProvider)
        ) {
          return failed(
            start,
            "E_PERMISSION",
            "并发等待期间工具端点已变更: " + entry.serverId,
            "policy",
          );
        }
        return undefined;
      };
      const waitingFailure = recheck();
      if (waitingFailure) return waitingFailure;

      const consumeQuota = async (): Promise<AttemptResult | undefined> => {
        const policyFailure = recheck();
        if (policyFailure) return policyFailure;
        const quota = await this.quotas.acquire(entry.serverId, entry.quota, ctx.quotaStore);
        if (!quota.allowed) return failed(start, quota.code, quota.message, "policy");
        return recheck();
      };

      if (entry.source === "rest") {
        const quotaFailure = await consumeQuota();
        if (quotaFailure) return quotaFailure;
        return await callRest(ctx, capturedRestProvider, entry, args);
      }
      return await callMcp(ctx, entry, args, capturedConnection, signal, consumeQuota);
    } finally {
      release();
    }
  }

  private priorityOf(ctx: RouterContext, serverId: string): number {
    return (
      (ctx as RouterContext & { priorities?: Map<string, number> }).priorities?.get(serverId) ?? 100
    );
  }

  private async fallback(
    ctx: RouterContext,
    tool: string,
    args: unknown,
    approvalId: string | undefined,
    signal: AbortSignal | undefined,
    fallbackUsed: string[],
    start: number,
  ): Promise<ToolCallResult> {
    const providers = ctx.capabilities[tool]?.providers ?? [];
    let lastPredispatch: AttemptResult | undefined;
    for (const providerName of providers) {
      if (fallbackUsed.includes(providerName)) continue;
      const entry = this.fallbackEntry(ctx, providerName, tool);
      if (!entry) {
        fallbackUsed.push(providerName);
        continue;
      }
      const result = await this.attempt(ctx, entry, args, approvalId, signal);
      if (result.ok) {
        return this.publicResult(result, [...fallbackUsed, this.providerLabel(entry)]);
      }
      if (result.phase !== "predispatch") {
        return this.publicResult(result, [...fallbackUsed, this.providerLabel(entry)]);
      }
      lastPredispatch = result;
      fallbackUsed.push(this.providerLabel(entry));
    }
    if (lastPredispatch) return this.publicResult(lastPredispatch, fallbackUsed);
    return {
      ok: false,
      latencyMs: Date.now() - start,
      fallbackUsed,
      error: { code: "E_NOT_FOUND", message: "无可用提供者: " + tool },
    };
  }

  private fallbackEntry(
    ctx: RouterContext,
    providerName: string,
    tool: string,
  ): ToolEntry | undefined {
    const separator = providerName.indexOf(":");
    if (separator <= 0) return undefined;
    const kind = providerName.slice(0, separator);
    const serverId = providerName.slice(separator + 1);
    if (kind !== "mcp" && kind !== "rest") return undefined;
    return ctx.registry
      .list({ serverId })
      .find((entry) => entry.tool === tool && entry.source === kind);
  }

  private providerLabel(entry: ToolEntry): string {
    return entry.source === "rest" ? "rest:" + entry.serverId : "mcp:" + entry.serverId;
  }

  private publicResult(result: AttemptResult, fallbackUsed = result.fallbackUsed): ToolCallResult {
    return {
      ok: result.ok,
      data: result.data,
      serverId: result.serverId,
      latencyMs: result.latencyMs,
      fallbackUsed,
      error: result.error,
    };
  }
}

export function routerLog(): void {
  log.debug("router ready");
}
