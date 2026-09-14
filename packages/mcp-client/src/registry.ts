// ToolRegistry：命名空间拼装、冲突检测、策略过滤、inspect 模式（MCP 分册 §5）。
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import type { McpServerConfig, McpToolInfo, McpToolQuota } from "./types";

const MAX_SCHEMA_DEPTH = 32;
const MAX_SCHEMA_NODES = 2048;
const MAX_SCHEMA_STRING = 16_384;
const MAX_ARGUMENT_DEPTH = 64;
const MAX_ARGUMENT_NODES = 20_000;
const MAX_ARGUMENT_STRING = 1_000_000;

export interface ToolEntry {
  /** Monotonic host registration identity; server-provided metadata cannot choose this value. */
  registrationId: number;
  qualifiedName: string;
  serverId: string;
  tool: string;
  description?: string;
  inputSchema?: unknown;
  enabled: boolean;
  source: "mcp" | "rest";
  policyAllowed: boolean;
  schemaValid: boolean;
  schemaError?: string;
  requiresApproval: boolean;
  quota?: McpToolQuota;
}

export interface RegisterResult {
  registered: number;
  conflicts: Array<{ serverId: string; qualifiedName: string }>;
  invalidSchemas: Array<{ serverId: string; qualifiedName: string; reason: string }>;
}

interface StoredTool {
  entry: ToolEntry;
  defaultEnabled: boolean;
  validator?: ValidateFunction;
}

interface BoundCheck {
  valid: boolean;
  error?: string;
}

function boundedJson(
  value: unknown,
  limits: { depth: number; nodes: number; string: number },
): BoundCheck {
  let nodes = 0;
  const visiting = new Set<object>();
  const visit = (current: unknown, depth: number): string | undefined => {
    nodes += 1;
    if (nodes > limits.nodes) return `结构节点超过限制 ${limits.nodes}`;
    if (depth > limits.depth) return `结构深度超过限制 ${limits.depth}`;
    if (typeof current === "string" && current.length > limits.string) {
      return `字符串长度超过限制 ${limits.string}`;
    }
    if (current === null || typeof current !== "object") return undefined;
    if (visiting.has(current)) return "结构包含循环引用";
    visiting.add(current);
    const values = Array.isArray(current)
      ? current
      : Object.values(current as Record<string, unknown>);
    for (const child of values) {
      const error = visit(child, depth + 1);
      if (error) return error;
    }
    visiting.delete(current);
    return undefined;
  };
  const error = visit(value, 0);
  return error ? { valid: false, error } : { valid: true };
}

export type ArgsSnapshotResult = { valid: true; value: unknown } | { valid: false; error: string };

/** Copies JSON-compatible arguments once and freezes that exact dispatch payload. */
export function snapshotToolArgs(value: unknown): ArgsSnapshotResult {
  let nodes = 0;
  const visiting = new Set<object>();

  const copy = (current: unknown, depth: number): ArgsSnapshotResult => {
    nodes += 1;
    if (nodes > MAX_ARGUMENT_NODES) {
      return { valid: false, error: `参数结构节点超过限制 ${MAX_ARGUMENT_NODES}` };
    }
    if (depth > MAX_ARGUMENT_DEPTH) {
      return { valid: false, error: `参数结构深度超过限制 ${MAX_ARGUMENT_DEPTH}` };
    }
    if (current === null || typeof current === "boolean") return { valid: true, value: current };
    if (typeof current === "string") {
      return current.length <= MAX_ARGUMENT_STRING
        ? { valid: true, value: current }
        : { valid: false, error: `参数字符串长度超过限制 ${MAX_ARGUMENT_STRING}` };
    }
    if (typeof current === "number") {
      return Number.isFinite(current)
        ? { valid: true, value: current }
        : { valid: false, error: "参数包含非有限数字" };
    }
    if (typeof current !== "object") {
      return { valid: false, error: `参数包含非 JSON 类型: ${typeof current}` };
    }
    if (visiting.has(current)) return { valid: false, error: "参数包含循环引用" };
    visiting.add(current);

    if (Array.isArray(current)) {
      const out: unknown[] = [];
      for (let index = 0; index < current.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(current, String(index));
        if (!descriptor || !("value" in descriptor)) {
          visiting.delete(current);
          return { valid: false, error: "参数数组包含空洞或访问器" };
        }
        const child = copy(descriptor.value, depth + 1);
        if (!child.valid) {
          visiting.delete(current);
          return child;
        }
        out.push(child.value);
      }
      visiting.delete(current);
      return { valid: true, value: Object.freeze(out) };
    }

    const prototype = Object.getPrototypeOf(current);
    if (prototype !== Object.prototype && prototype !== null) {
      visiting.delete(current);
      return { valid: false, error: "参数必须由普通 JSON object/array 组成" };
    }
    if (Object.getOwnPropertySymbols(current).length > 0) {
      visiting.delete(current);
      return { valid: false, error: "参数 object 不允许 Symbol 键" };
    }
    const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(current)) {
      const descriptor = Object.getOwnPropertyDescriptor(current, key);
      if (!descriptor || !("value" in descriptor)) {
        visiting.delete(current);
        return { valid: false, error: `参数字段 ${key} 不允许访问器` };
      }
      const child = copy(descriptor.value, depth + 1);
      if (!child.valid) {
        visiting.delete(current);
        return child;
      }
      Object.defineProperty(out, key, {
        value: child.value,
        enumerable: true,
        configurable: false,
        writable: false,
      });
    }
    visiting.delete(current);
    return { valid: true, value: Object.freeze(out) };
  };

  return copy(value, 0);
}

function schemaSafety(schema: unknown): BoundCheck {
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    return { valid: false, error: "inputSchema 必须是 JSON Schema object" };
  }
  const bounded = boundedJson(schema, {
    depth: MAX_SCHEMA_DEPTH,
    nodes: MAX_SCHEMA_NODES,
    string: MAX_SCHEMA_STRING,
  });
  if (!bounded.valid) return bounded;

  const stack: unknown[] = [schema];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || typeof current !== "object") continue;
    if (!Array.isArray(current)) {
      for (const [key, value] of Object.entries(current as Record<string, unknown>)) {
        if (key === "$ref") {
          return {
            valid: false,
            error: "安全 JSON Schema 子集不支持 $ref（避免递归/外部引用）",
          };
        }
        if (key === "pattern" || key === "patternProperties") {
          return {
            valid: false,
            error: `安全 JSON Schema 子集不支持 ${key}（避免正则 CPU 风险）`,
          };
        }
        stack.push(value);
      }
    } else {
      stack.push(...current);
    }
  }
  return { valid: true };
}

export class ToolRegistry {
  private readonly entries = new Map<string, StoredTool>();
  private readonly enabledOverrides = new Map<string, boolean>();
  private registrationGeneration = 0;
  private readonly ajv = new Ajv2020({
    allErrors: true,
    strict: true,
    validateSchema: true,
    loopEnum: 100,
    loopRequired: 100,
  });

  registerServer(serverId: string, config: McpServerConfig, tools: McpToolInfo[]): RegisterResult {
    const ns = config.namespace ?? serverId;
    const policy = config.toolPolicy;
    const conflicts: Array<{ serverId: string; qualifiedName: string }> = [];
    const invalidSchemas: Array<{ serverId: string; qualifiedName: string; reason: string }> = [];
    let registered = 0;
    for (const t of tools) {
      const qualified = ns + "." + t.name;
      const policyAllowed =
        policy?.mode === "allow"
          ? (policy.list ?? []).includes(t.name)
          : !(policy?.list ?? []).includes(t.name);
      const existing = this.entries.get(qualified)?.entry;
      if (existing && existing.serverId !== serverId) {
        conflicts.push({ serverId, qualifiedName: qualified });
        continue;
      }

      let validator: ValidateFunction | undefined;
      let schemaError: string | undefined;
      const safe = schemaSafety(t.inputSchema);
      if (!safe.valid) {
        schemaError = safe.error ?? "inputSchema 非法";
      } else {
        try {
          validator = this.ajv.compile(t.inputSchema as object);
        } catch (error) {
          schemaError = error instanceof Error ? error.message : "inputSchema 编译失败";
        }
      }
      if (schemaError)
        invalidSchemas.push({ serverId, qualifiedName: qualified, reason: schemaError });

      const schemaValid = validator !== undefined;
      const defaultEnabled = config.status !== "inspect";
      const entry: ToolEntry = {
        registrationId: ++this.registrationGeneration,
        qualifiedName: qualified,
        serverId,
        tool: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        enabled: defaultEnabled && policyAllowed && schemaValid,
        source: "mcp",
        policyAllowed,
        schemaValid,
        schemaError,
        requiresApproval: policy?.requiresApproval?.includes(t.name) ?? false,
        quota: config.quota,
      };
      this.entries.set(qualified, { entry, defaultEnabled, validator });
      registered += 1;
    }
    return { registered, conflicts, invalidSchemas };
  }

  unregisterServer(serverId: string): void {
    // Advance even when no entry exists so a caller cannot infer/reuse an old registration epoch.
    this.registrationGeneration += 1;
    for (const [name, stored] of this.entries) {
      if (stored.entry.serverId === serverId) {
        this.entries.delete(name);
        this.enabledOverrides.delete(name);
      }
    }
  }

  registerRest(
    serverId: string,
    tools: McpToolInfo[],
    namespace = "rest-" + serverId,
    policy?: Pick<McpServerConfig, "toolPolicy" | "quota" | "status">,
  ): RegisterResult {
    const fake: McpServerConfig = {
      id: serverId,
      enabled: true,
      transport: "http",
      url: "https://internal.invalid",
      namespace,
      status: policy?.status ?? "active",
      toolPolicy: policy?.toolPolicy,
      quota: policy?.quota,
    };
    const result = this.registerServer(serverId, fake, tools);
    for (const stored of this.entries.values()) {
      if (stored.entry.serverId === serverId) stored.entry.source = "rest";
    }
    return result;
  }

  setToolEnabled(qualifiedName: string, enabled: boolean): void {
    this.enabledOverrides.set(qualifiedName, enabled);
  }

  list(filter?: { serverId?: string; enabledOnly?: boolean }): ToolEntry[] {
    const out: ToolEntry[] = [];
    for (const [name, stored] of this.entries) {
      const entry = stored.entry;
      if (filter?.serverId && entry.serverId !== filter.serverId) continue;
      const requestedEnabled = this.enabledOverrides.has(name)
        ? this.enabledOverrides.get(name)!
        : stored.defaultEnabled;
      const enabled = requestedEnabled && entry.policyAllowed && entry.schemaValid;
      if (filter?.enabledOnly && !enabled) continue;
      out.push({ ...entry, enabled });
    }
    return out;
  }

  find(qualifiedName: string): ToolEntry | undefined {
    return this.list().find((entry) => entry.qualifiedName === qualifiedName);
  }

  /** True only while the exact captured registration is still current and effectively enabled. */
  isCurrent(entry: ToolEntry): boolean {
    const stored = this.entries.get(entry.qualifiedName);
    if (!stored) return false;
    const current = stored.entry;
    if (
      current.registrationId !== entry.registrationId ||
      current.serverId !== entry.serverId ||
      current.tool !== entry.tool ||
      current.source !== entry.source
    ) {
      return false;
    }
    const requestedEnabled = this.enabledOverrides.has(entry.qualifiedName)
      ? this.enabledOverrides.get(entry.qualifiedName)!
      : stored.defaultEnabled;
    return requestedEnabled && current.policyAllowed && current.schemaValid;
  }

  validateArgs(
    entry: ToolEntry,
    args: unknown,
    options: { alreadyBounded?: boolean } = {},
  ): { valid: boolean; errors: string[] } {
    const stored = this.entries.get(entry.qualifiedName);
    if (!stored || stored.entry.serverId !== entry.serverId || !stored.validator) {
      return { valid: false, errors: [entry.schemaError ?? "inputSchema 缺失或非法"] };
    }
    if (!options.alreadyBounded) {
      const bounded = boundedJson(args, {
        depth: MAX_ARGUMENT_DEPTH,
        nodes: MAX_ARGUMENT_NODES,
        string: MAX_ARGUMENT_STRING,
      });
      if (!bounded.valid) return { valid: false, errors: [bounded.error ?? "参数结构越界"] };
    }
    if (stored.validator(args)) return { valid: true, errors: [] };
    return {
      valid: false,
      errors: (stored.validator.errors ?? []).map(
        (error) => (error.instancePath || "/") + " " + (error.message ?? ""),
      ),
    };
  }
}
