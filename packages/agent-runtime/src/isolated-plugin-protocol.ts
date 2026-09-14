import type { AgentContext, AgentDescriptor, AgentResult, ToolPolicy } from "./types";

export interface PluginToolBroker {
  call(toolName: string, input: unknown): Promise<unknown>;
}

export interface PluginHostExecutionPolicy {
  /** Host-owned allow-list. Empty by default, so every tool is denied. */
  allow?: readonly string[];
  /** Host-owned deny-list. Deny always wins, including over descriptor allow. */
  deny?: readonly string[];
}

export interface LoadPluginFileOptions {
  /** Required identity binding for the untrusted descriptor and every result. */
  expectedAgentId: string;
  /** Explicit host tool policy. Safe default is allow none and deny all. */
  tools?: PluginHostExecutionPolicy;
  /** Optional trusted host broker. Without it every tool call is denied. */
  toolBroker?: PluginToolBroker;
  /** Additional host-selected roots exposed read-only to the sandbox. */
  readOnlyRoots?: readonly string[];
  /** Absolute sandbox executable override, primarily for fail-closed tests. */
  sandboxExecutable?: string;
  /** Absolute Node executable override. Defaults to the current trusted host Node. */
  nodeExecutable?: string;
  /** Wall-clock limit for metadata import and each analyze call. */
  timeoutMs?: number;
  /** Maximum bytes accepted from plugin stdout/stderr independently. */
  outputLimitBytes?: number;
  /** Maximum plugin source bytes copied into the host-owned snapshot. */
  sourceLimitBytes?: number;
  /** Maximum tool requests, including denied requests, per analyze execution. */
  maxToolCalls?: number;
  /** Maximum concurrent trusted broker calls per analyze execution. */
  maxInflightToolCalls?: number;
  /** Strict result validator supplied by the trusted integration boundary. */
  validateResult?: (result: AgentResult, context: AgentContext) => AgentResult;
}

export interface SandboxExecutionRequest {
  operation: "describe" | "analyze";
  pluginFile: string;
  expectedAgentId: string;
  context?: AgentContext;
}

export type SandboxChildMessage =
  | { type: "descriptor"; descriptor: unknown }
  | { type: "result"; descriptor: unknown; result: unknown }
  | { type: "toolCall"; id: string; toolName: unknown; input: unknown }
  | { type: "error"; message: string };

export type SandboxHostMessage =
  | SandboxExecutionRequest
  | { type: "toolResult"; id: string; ok: true; value: unknown }
  | { type: "toolResult"; id: string; ok: false; error: string };

export function deepFreezePluginValue<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreezePluginValue(child);
  }
  return Object.freeze(value);
}

const DESCRIPTOR_STRING_FIELDS = ["id", "name", "version", "description"] as const;

function fail(message: string): never {
  throw new Error(`插件 descriptor 校验失败: ${message}`);
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);
}

function validateToolPolicy(value: unknown): void {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("tools 必须是对象");
  const policy = value as ToolPolicy;
  for (const key of ["allow", "deny", "requiresApproval", "capabilities"] as const) {
    if (policy[key] !== undefined && !stringArray(policy[key]))
      fail(`tools.${key} 必须是非空字符串数组`);
  }
}

export function validatePluginDescriptor(value: unknown, expectedAgentId: string): AgentDescriptor {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("descriptor 不是对象");
  const descriptor = value as AgentDescriptor;
  for (const field of DESCRIPTOR_STRING_FIELDS) {
    if (typeof descriptor[field] !== "string" || !descriptor[field].trim())
      fail(`${field} 不能为空`);
  }
  if (descriptor.id !== expectedAgentId)
    fail(`id ${descriptor.id} 与宿主期望 ${expectedAgentId} 不一致`);
  if (!stringArray(descriptor.category) || descriptor.category.length === 0)
    fail("category 必须是非空字符串数组");
  if (!descriptor.match || typeof descriptor.match !== "object" || Array.isArray(descriptor.match))
    fail("match 必须是对象");
  if (typeof descriptor.parallelizable !== "boolean") fail("parallelizable 必须是 boolean");
  if (
    !descriptor.handoff ||
    !stringArray(descriptor.handoff.accepts) ||
    !stringArray(descriptor.handoff.emits)
  ) {
    if (
      !descriptor.handoff ||
      !Array.isArray(descriptor.handoff.accepts) ||
      !Array.isArray(descriptor.handoff.emits)
    ) {
      fail("handoff.accepts/emits 必须是字符串数组");
    }
    if (
      !descriptor.handoff.accepts.every((item) => typeof item === "string") ||
      !descriptor.handoff.emits.every((item) => typeof item === "string")
    ) {
      fail("handoff.accepts/emits 必须是字符串数组");
    }
  }
  if (!Number.isInteger(descriptor.manifestVersion) || descriptor.manifestVersion < 1)
    fail("manifestVersion 无效");
  validateToolPolicy(descriptor.tools);
  return deepFreezePluginValue(structuredClone(descriptor));
}

export function assertExpectedAgentResult(
  result: AgentResult,
  expectedAgentId: string,
): AgentResult {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("插件 result 校验失败: 结果不是对象");
  }
  if (result.agentId !== expectedAgentId) {
    throw new Error(
      `插件 result 校验失败: agentId ${String(result.agentId)} 与宿主期望 ${expectedAgentId} 不一致`,
    );
  }
  return result;
}

function matches(patterns: readonly string[] | undefined, toolName: string): boolean {
  return patterns?.some((pattern) => pattern === "*" || pattern === toolName) ?? false;
}

export function toolAllowed(
  hostPolicy: PluginHostExecutionPolicy | undefined,
  descriptorPolicy: ToolPolicy | undefined,
  toolName: string,
): boolean {
  if (!hostPolicy?.allow?.length || !descriptorPolicy?.allow?.length) return false;
  if (matches(hostPolicy.deny, toolName) || matches(descriptorPolicy.deny, toolName)) return false;
  if (matches(descriptorPolicy.requiresApproval, toolName)) return false;
  return matches(hostPolicy.allow, toolName) && matches(descriptorPolicy.allow, toolName);
}
