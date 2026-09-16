// IPC 契约（docs/contracts/ipc-protocol-spec.md §3/§7）的协议类型定义。
// 本文件是 main/renderer 通信的唯一事实源（编码规范 §5：契约同步）。

export type IpcErrorCode =
  | "E_CHANNEL_UNKNOWN"
  | "E_TIMEOUT"
  | "E_VALIDATION"
  | "E_AUTH"
  | "E_PERMISSION"
  | "E_NOT_FOUND"
  | "E_CONFLICT"
  | "E_TASK_STATE"
  | "E_GATE_REQUIRED"
  | "E_SERVER"
  | "E_CIRCUIT_OPEN"
  | "E_PAYLOAD_TOO_LARGE"
  | "E_ABORTED"
  | "E_INTERNAL"
  | "E_SANDBOX_DENIED"
  | "E_DISK_FULL"
  | "E_SKILL_SOURCE_CHANGED"
  | "E_SKILL_UNSAFE_PATH"
  | "E_SKILL_LIMIT"
  | "E_SKILL_ACTIVATION_NOT_FOUND"
  | "E_SKILL_NOT_FOUND"
  | "E_SKILL_RESOURCE_NOT_FOUND"
  | "E_SKILL_GRANT_REQUIRED"
  | "E_SKILL_GRANT_INVALID"
  | "E_SKILL_PYTHON_NOT_CONFIGURED"
  | "E_SKILL_PYTHON_INVALID"
  | "E_SKILL_RUNTIME_UNAVAILABLE"
  | "E_SKILL_ENVIRONMENT_BUSY"
  | "E_SKILL_ENVIRONMENT_FAILED"
  | "E_SKILL_ENVIRONMENT_REQUIRED"
  | "E_SKILL_TOOL_NOT_DECLARED"
  | "E_SKILL_TOOL_INPUT_INVALID"
  | "E_SKILL_TOOL_OUTPUT_INVALID"
  | "E_SKILL_TOOL_PROTOCOL_INVALID"
  | "E_SKILL_TOOL_TIMEOUT"
  | "E_SKILL_TOOL_CANCELLED"
  | "E_SKILL_TOOL_OUTPUT_LIMIT"
  | "E_SKILL_TOOL_EXIT_NONZERO"
  | "E_SKILL_TOOL_ARTIFACT_INVALID"
  | "E_SKILL_TOOL_RUNTIME_UNAVAILABLE";

export const SKILL_LEVELS = ["builtin", "user", "project"] as const;
export type SkillLevel = (typeof SKILL_LEVELS)[number];

export const SKILL_BIND_TO_VALUES = [
  "n2.log-download",
  "n3.log-analysis",
  "n8.code-fix",
  "n12.commit",
  "n16.transition",
] as const;
export type SkillBindTo = (typeof SKILL_BIND_TO_VALUES)[number];

export interface SkillIdentityPayload {
  id: string;
  level: SkillLevel;
}

export interface SkillSavePayload {
  manifest: unknown;
  level: SkillLevel;
}

export interface SkillRebindPayload extends SkillIdentityPayload {
  bindTo: SkillBindTo;
}

export interface SkillSetDefaultPayload extends SkillIdentityPayload {
  bindTo: SkillBindTo;
}

export interface SkillSetEnabledPayload extends SkillIdentityPayload {
  enabled: boolean;
}

export interface SkillChannelPayloads {
  "skill.save": SkillSavePayload;
  "skill.rebind": SkillRebindPayload;
  "skill.delete": SkillIdentityPayload;
  "skill.restore": SkillIdentityPayload;
  "skill.purge": SkillIdentityPayload;
  "skill.setDefault": SkillSetDefaultPayload;
  "skill.setEnabled": SkillSetEnabledPayload;
  "skill.export": SkillIdentityPayload;
}

export function isSkillLevel(value: unknown): value is SkillLevel {
  return typeof value === "string" && (SKILL_LEVELS as readonly string[]).includes(value);
}

export function isSkillIdentityPayload(value: unknown): value is SkillIdentityPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const payload = value as Record<string, unknown>;
  return (
    typeof payload.id === "string" && payload.id.trim().length > 0 && isSkillLevel(payload.level)
  );
}

export interface IpcMeta {
  taskId?: string;
  traceId?: string;
  correlationId?: string;
  ts: number;
}

export interface IpcError {
  code: IpcErrorCode;
  message: string;
  detail?: string;
}

export type IpcEnvelope =
  | { kind: "req"; requestId: string; channel: string; payload: unknown; meta: IpcMeta }
  | { kind: "res"; requestId: string; ok: true; data: unknown; meta: IpcMeta }
  | { kind: "err"; requestId: string; ok: false; error: IpcError; meta: IpcMeta }
  | { kind: "evt"; eventId: string; topic: string; payload: unknown; meta: IpcMeta };

export const IPC_ERROR_CODES: readonly IpcErrorCode[] = [
  "E_CHANNEL_UNKNOWN",
  "E_TIMEOUT",
  "E_VALIDATION",
  "E_AUTH",
  "E_PERMISSION",
  "E_NOT_FOUND",
  "E_CONFLICT",
  "E_TASK_STATE",
  "E_GATE_REQUIRED",
  "E_SERVER",
  "E_CIRCUIT_OPEN",
  "E_PAYLOAD_TOO_LARGE",
  "E_ABORTED",
  "E_INTERNAL",
  "E_SANDBOX_DENIED",
  "E_DISK_FULL",
  "E_SKILL_SOURCE_CHANGED",
  "E_SKILL_UNSAFE_PATH",
  "E_SKILL_LIMIT",
  "E_SKILL_ACTIVATION_NOT_FOUND",
  "E_SKILL_NOT_FOUND",
  "E_SKILL_RESOURCE_NOT_FOUND",
  "E_SKILL_GRANT_REQUIRED",
  "E_SKILL_GRANT_INVALID",
  "E_SKILL_PYTHON_NOT_CONFIGURED",
  "E_SKILL_PYTHON_INVALID",
  "E_SKILL_RUNTIME_UNAVAILABLE",
  "E_SKILL_ENVIRONMENT_BUSY",
  "E_SKILL_ENVIRONMENT_FAILED",
  "E_SKILL_ENVIRONMENT_REQUIRED",
  "E_SKILL_TOOL_NOT_DECLARED",
  "E_SKILL_TOOL_INPUT_INVALID",
  "E_SKILL_TOOL_OUTPUT_INVALID",
  "E_SKILL_TOOL_PROTOCOL_INVALID",
  "E_SKILL_TOOL_TIMEOUT",
  "E_SKILL_TOOL_CANCELLED",
  "E_SKILL_TOOL_OUTPUT_LIMIT",
  "E_SKILL_TOOL_EXIT_NONZERO",
  "E_SKILL_TOOL_ARTIFACT_INVALID",
  "E_SKILL_TOOL_RUNTIME_UNAVAILABLE",
] as const;

export function isIpcErrorCode(v: unknown): v is IpcErrorCode {
  return typeof v === "string" && (IPC_ERROR_CODES as readonly string[]).includes(v);
}

export function isIpcEnvelope(v: unknown): v is IpcEnvelope {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  if (typeof o.kind !== "string" || !o.meta || typeof o.meta !== "object") return false;
  const meta = o.meta as Record<string, unknown>;
  if (typeof meta.ts !== "number" || !Number.isFinite(meta.ts)) return false;
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);
  if (o.kind === "req") {
    return (
      typeof o.requestId === "string" &&
      o.requestId.trim().length > 0 &&
      typeof o.channel === "string" &&
      o.channel.trim().length > 0 &&
      has("payload")
    );
  }
  if (o.kind === "res") {
    return (
      o.ok === true &&
      typeof o.requestId === "string" &&
      o.requestId.trim().length > 0 &&
      has("data")
    );
  }
  if (o.kind === "err") {
    const error = o.error;
    return (
      o.ok === false &&
      typeof o.requestId === "string" &&
      o.requestId.trim().length > 0 &&
      !!error &&
      typeof error === "object" &&
      isIpcErrorCode((error as IpcError).code) &&
      typeof (error as IpcError).message === "string"
    );
  }
  if (o.kind === "evt") {
    return (
      typeof o.eventId === "string" &&
      o.eventId.trim().length > 0 &&
      typeof o.topic === "string" &&
      o.topic.trim().length > 0 &&
      has("payload")
    );
  }
  return false;
}
