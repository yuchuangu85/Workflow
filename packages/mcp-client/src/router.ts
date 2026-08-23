// ToolRouter：全限定/裸名解析、priority、歧义、熔断、能力降级链（MCP 分册 §6）。
import { createLogger } from "@mx/shared-telemetry";
import type { McpConnection } from "./connection";
import type { ToolEntry, ToolRegistry } from "./registry";

const log = createLogger("mcp.router");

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
}

export interface ToolCallRequest {
  serverId?: string;
  tool: string;
  args?: unknown;
}

export interface ToolCallResult {
  ok: boolean;
  data?: unknown;
  serverId?: string;
  latencyMs: number;
  fallbackUsed: string[];
  error?: { code: string; message: string };
}

// 熔断器（MCP 分册 §4.3：OPEN 拒绝 → 冷却 → HALF_OPEN 探测）。
export class CircuitBreaker {
  private state: "CLOSED" | "OPEN" | "HALF_OPEN" = "CLOSED";
  private failures = 0;
  private openedAt = 0;

  constructor(
    private readonly threshold = 5,
    private readonly cooldownMs = 30000,
  ) {}

  allow(): boolean {
    if (this.state === "CLOSED") return true;
    if (this.state === "OPEN" && Date.now() - this.openedAt >= this.cooldownMs) {
      this.state = "HALF_OPEN";
      return true;
    }
    return this.state === "HALF_OPEN";
  }

  recordFailure(): void {
    this.failures += 1;
    if (this.failures >= this.threshold) {
      this.state = "OPEN";
      this.openedAt = Date.now();
    }
  }

  recordSuccess(): void {
    this.failures = 0;
    this.state = "CLOSED";
  }

  get currentState(): string {
    return this.state;
  }
}

function breakerFor(ctx: RouterContext, id: string): CircuitBreaker {
  let b = ctx.breakers.get(id);
  if (!b) {
    b = new CircuitBreaker();
    ctx.breakers.set(id, b);
  }
  return b;
}

async function callMcp(
  ctx: RouterContext,
  entry: ToolEntry,
  args: unknown,
): Promise<ToolCallResult> {
  const start = Date.now();
  const conn = ctx.connections.get(entry.serverId);
  if (!conn) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      fallbackUsed: [],
      error: { code: "E_NOT_FOUND", message: "服务器不在线: " + entry.serverId },
    };
  }
  if (conn.currentState !== "READY") {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      fallbackUsed: [],
      error: { code: "E_SERVER", message: "服务器状态: " + conn.currentState },
    };
  }
  const breaker = breakerFor(ctx, entry.serverId);
  if (!breaker.allow()) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      fallbackUsed: [],
      error: { code: "E_CIRCUIT_OPEN", message: "熔断中: " + entry.serverId },
    };
  }
  try {
    const data = await conn.callTool(entry.tool, args);
    breaker.recordSuccess();
    return {
      ok: true,
      data,
      serverId: entry.serverId,
      latencyMs: Date.now() - start,
      fallbackUsed: [],
    };
  } catch (err) {
    breaker.recordFailure();
    const msg = err instanceof Error ? err.message : String(err);
    const code =
      msg.includes("not found") || msg.includes("Unknown tool") ? "E_NOT_FOUND" : "E_SERVER";
    return {
      ok: false,
      latencyMs: Date.now() - start,
      fallbackUsed: [],
      error: { code, message: msg },
    };
  }
}

async function callRest(
  provider: RestProvider,
  tool: string,
  args: unknown,
): Promise<ToolCallResult> {
  const start = Date.now();
  try {
    const data = await provider.call(tool, args);
    return {
      ok: true,
      data,
      serverId: "rest:" + provider.id,
      latencyMs: Date.now() - start,
      fallbackUsed: ["rest:" + provider.id],
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      fallbackUsed: [],
      error: { code: "E_SERVER", message: err instanceof Error ? err.message : String(err) },
    };
  }
}

export class ToolRouter {
  async call(ctx: RouterContext, req: ToolCallRequest): Promise<ToolCallResult> {
    const start = Date.now();
    const fallbackUsed: string[] = [];

    // 1) 解析目标：全限定 → 直连；裸名 → 候选集（启用 + 暴露该工具）。
    let entry: ToolEntry | undefined;
    if (req.serverId) {
      entry = ctx.registry.list({ serverId: req.serverId }).find((e) => e.tool === req.tool);
    } else {
      const candidates = ctx.registry
        .list({ enabledOnly: true })
        .filter((e) => e.tool === req.tool || e.qualifiedName === req.tool);
      if (candidates.length === 1) {
        entry = candidates[0];
      } else if (candidates.length > 1) {
        const priorities = new Map(
          candidates.map((c) => [c.serverId, this.priorityOf(ctx, c.serverId)]),
        );
        const min = Math.min(...priorities.values());
        const mins = candidates.filter((c) => priorities.get(c.serverId) === min);
        if (mins.length === 1) entry = mins[0];
        else {
          return {
            ok: false,
            latencyMs: Date.now() - start,
            fallbackUsed,
            error: { code: "E_VALIDATION", message: "工具歧义，请指定服务器: " + req.tool },
          };
        }
      }
    }

    if (!entry) {
      // 2) 无候选 → 能力降级链（capabilities providers）。
      return this.fallback(ctx, req.tool, req.args, fallbackUsed, start);
    }

    // 3) 白名单与 Schema 校验。
    if (!entry.enabled) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        fallbackUsed,
        error: { code: "E_PERMISSION", message: "工具被禁用: " + entry.qualifiedName },
      };
    }
    const argsCheck = ctx.registry.validateArgs(entry, req.args ?? {});
    if (!argsCheck.valid) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        fallbackUsed,
        error: { code: "E_VALIDATION", message: argsCheck.errors.join("; ") },
      };
    }

    // 4) MCP 执行（熔断/降级到候选链与能力链）。
    let result = await callMcp(ctx, entry, req.args);
    if (result.ok) return result;
    if (
      result.error?.code === "E_NOT_FOUND" ||
      result.error?.code === "E_SERVER" ||
      result.error?.code === "E_CIRCUIT_OPEN"
    ) {
      fallbackUsed.push(entry.serverId);
      const fb = await this.fallback(ctx, req.tool, req.args, fallbackUsed, start);
      if (fb.ok) return fb;
      return { ...fb, error: result.error };
    }
    return result;
  }

  private priorityOf(ctx: RouterContext, serverId: string): number {
    const conn = ctx.connections.get(serverId);
    // 连接层不持有配置优先级：由 manager 注入 priority 映射。
    return (
      (ctx as RouterContext & { priorities?: Map<string, number> }).priorities?.get(serverId) ?? 100
    );
  }

  private async fallback(
    ctx: RouterContext,
    tool: string,
    args: unknown,
    fallbackUsed: string[],
    start: number,
  ): Promise<ToolCallResult> {
    const providers = ctx.capabilities[tool]?.providers ?? [];
    for (const p of providers) {
      if (p.startsWith("rest:")) {
        const provider = ctx.restProviders.get(p.slice(5));
        if (provider?.has(tool)) {
          const result = await callRest(provider, tool, args);
          if (result.ok)
            return { ...result, fallbackUsed: [...fallbackUsed, ...result.fallbackUsed] };
        }
      } else if (p.startsWith("mcp:")) {
        const serverId = p.slice(4);
        const entry = ctx.registry.list({ serverId }).find((e) => e.tool === tool && e.enabled);
        if (entry) {
          const result = await callMcp(ctx, entry, args);
          if (result.ok) return { ...result, fallbackUsed: [...fallbackUsed, entry.serverId] };
        }
      }
    }
    return {
      ok: false,
      latencyMs: Date.now() - start,
      fallbackUsed,
      error: { code: "E_NOT_FOUND", message: "无可用提供者: " + tool },
    };
  }
}

export function routerLog(): void {
  log.debug("router ready");
}
