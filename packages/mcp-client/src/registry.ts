// ToolRegistry：命名空间拼装、冲突检测、策略过滤、inspect 模式（MCP 分册 §5）。
import Ajv2020 from "ajv/dist/2020";
import type { McpServerConfig, McpToolInfo } from "./types";

export interface ToolEntry {
  qualifiedName: string;
  serverId: string;
  tool: string;
  description?: string;
  inputSchema?: unknown;
  enabled: boolean;
  source: "mcp" | "rest";
}

export interface RegisterResult {
  registered: number;
  conflicts: Array<{ serverId: string; qualifiedName: string }>;
}

export class ToolRegistry {
  private readonly entries = new Map<string, ToolEntry>();
  private readonly enabledOverrides = new Map<string, boolean>();

  registerServer(serverId: string, config: McpServerConfig, tools: McpToolInfo[]): RegisterResult {
    const ns = config.namespace ?? serverId;
    const policy = config.toolPolicy;
    const conflicts: Array<{ serverId: string; qualifiedName: string }> = [];
    let registered = 0;
    for (const t of tools) {
      const qualified = ns + "." + t.name;
      const policyAllowed =
        policy?.mode === "allow"
          ? (policy.list ?? []).includes(t.name)
          : !(policy?.list ?? []).includes(t.name);
      const existing = this.entries.get(qualified);
      if (existing && existing.serverId !== serverId) {
        conflicts.push({ serverId, qualifiedName: qualified });
        continue;
      }
      const entry: ToolEntry = {
        qualifiedName: qualified,
        serverId,
        tool: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        enabled: config.status !== "inspect" && policyAllowed,
        source: "mcp",
      };
      this.entries.set(qualified, entry);
      registered += 1;
    }
    return { registered, conflicts };
  }

  unregisterServer(serverId: string): void {
    for (const [name, entry] of this.entries) {
      if (entry.serverId === serverId) this.entries.delete(name);
    }
  }

  registerRest(
    serverId: string,
    tools: McpToolInfo[],
    namespace = "rest-" + serverId,
  ): RegisterResult {
    const fake: McpServerConfig = {
      id: serverId,
      enabled: true,
      transport: "http",
      url: "https://internal.invalid",
      namespace,
      status: "active",
    };
    const result = this.registerServer(serverId, fake, tools);
    for (const [name, entry] of this.entries) {
      if (entry.serverId === serverId) this.entries.set(name, { ...entry, source: "rest" });
    }
    return result;
  }

  setToolEnabled(qualifiedName: string, enabled: boolean): void {
    this.enabledOverrides.set(qualifiedName, enabled);
  }

  list(filter?: { serverId?: string; enabledOnly?: boolean }): ToolEntry[] {
    const out: ToolEntry[] = [];
    for (const [name, entry] of this.entries) {
      if (filter?.serverId && entry.serverId !== filter.serverId) continue;
      const enabled = this.enabledOverrides.has(name)
        ? this.enabledOverrides.get(name)!
        : entry.enabled;
      if (filter?.enabledOnly && !enabled) continue;
      out.push({ ...entry, enabled });
    }
    return out;
  }

  find(qualifiedName: string): ToolEntry | undefined {
    const entry = this.entries.get(qualifiedName);
    if (!entry) return undefined;
    return {
      ...entry,
      enabled: this.enabledOverrides.has(qualifiedName)
        ? this.enabledOverrides.get(qualifiedName)!
        : entry.enabled,
    };
  }

  // 参数 Schema 校验（契约：调用前校验，拒绝越界参数）。
  validateArgs(entry: ToolEntry, args: unknown): { valid: boolean; errors: string[] } {
    if (!entry.inputSchema || typeof entry.inputSchema !== "object")
      return { valid: true, errors: [] };
    try {
      const ajv = new Ajv2020({ allErrors: true, strict: false });
      const validate = ajv.compile(entry.inputSchema as object);
      if (validate(args)) return { valid: true, errors: [] };
      return {
        valid: false,
        errors: (validate.errors ?? []).map(
          (e) => (e.instancePath || "/") + " " + (e.message ?? ""),
        ),
      };
    } catch {
      // schema 非法：不阻断调用，交由服务器校验
      return { valid: true, errors: [] };
    }
  }
}
