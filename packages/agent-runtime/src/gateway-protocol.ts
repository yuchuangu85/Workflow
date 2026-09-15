export const WORKFLOW_GATEWAY_PROTOCOL_VERSION = 1 as const;

export type WorkflowGatewayRouteKind = "jira" | "skill" | "python" | "source";
export type WorkflowGatewayCapability =
  | "read"
  | "workspace-write"
  | "command"
  | "network"
  | "jira-write"
  | "python-external-process";
export type WorkflowGatewayApprovalGate = "G1" | "G2" | "G3" | "G4" | "VERIFY";

export interface WorkflowGatewayIdentity {
  gatewayId: string;
  taskId: string;
  runId: string;
}

export interface WorkflowGatewayRequestIdentity extends WorkflowGatewayIdentity {
  requestId: string;
}

export interface WorkflowGatewayRouteDefinition {
  name: string;
  kind: WorkflowGatewayRouteKind;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Security effects enforced by the host. Defaults to read-only. */
  capabilities?: readonly WorkflowGatewayCapability[];
  /** Per-route ceiling. The server-wide timeout still wins when lower. */
  timeoutMs?: number;
}

export interface WorkflowGatewayRequestContext {
  identity: WorkflowGatewayRequestIdentity;
  signal: AbortSignal;
}

export type WorkflowGatewayRouteHandler = (
  input: Record<string, unknown>,
  context: WorkflowGatewayRequestContext,
) => Promise<unknown> | unknown;

export interface WorkflowGatewayRegisteredRoute extends WorkflowGatewayRouteDefinition {
  handler: WorkflowGatewayRouteHandler;
}

export type WorkflowGatewayClientMessage =
  | {
      type: "hello";
      protocolVersion: typeof WORKFLOW_GATEWAY_PROTOCOL_VERSION;
      token: string;
      identity: WorkflowGatewayIdentity;
    }
  | { type: "list"; id: string; identity: WorkflowGatewayRequestIdentity }
  | {
      type: "invoke";
      id: string;
      identity: WorkflowGatewayRequestIdentity;
      toolName: string;
      input: Record<string, unknown>;
    }
  | { type: "cancel"; identity: WorkflowGatewayRequestIdentity };

export type WorkflowGatewayHostMessage =
  | { type: "ready"; protocolVersion: typeof WORKFLOW_GATEWAY_PROTOCOL_VERSION }
  | { type: "result"; id: string; ok: true; value: unknown }
  | { type: "result"; id: string; ok: false; error: WorkflowGatewayRpcError };

export interface WorkflowGatewayRpcError {
  code:
    | "E_GATEWAY_AUTH_FAILED"
    | "E_GATEWAY_IDENTITY_MISMATCH"
    | "E_GATEWAY_INVALID_REQUEST"
    | "E_GATEWAY_REQUEST_TOO_LARGE"
    | "E_GATEWAY_RESPONSE_TOO_LARGE"
    | "E_GATEWAY_ROUTE_DENIED"
    | "E_GATEWAY_CAPABILITY_DENIED"
    | "E_GATEWAY_GATE_REQUIRED"
    | "E_GATEWAY_TIMEOUT"
    | "E_GATEWAY_CANCELLED"
    | "E_GATEWAY_HANDLER_FAILED";
  message: string;
}

const ROUTE_NAME = /^(jira|skill|python|source)\.[A-Za-z][A-Za-z0-9._-]*$/;
const IDENTITY_VALUE = /^[A-Za-z0-9._:-]{1,160}$/;
export const WORKFLOW_GATEWAY_CAPABILITIES = Object.freeze([
  "read",
  "workspace-write",
  "command",
  "network",
  "jira-write",
  "python-external-process",
] as const satisfies readonly WorkflowGatewayCapability[]);
export const WORKFLOW_GATEWAY_APPROVAL_GATES = Object.freeze([
  "G1",
  "G2",
  "G3",
  "G4",
  "VERIFY",
] as const satisfies readonly WorkflowGatewayApprovalGate[]);

const CAPABILITIES = new Set<WorkflowGatewayCapability>(WORKFLOW_GATEWAY_CAPABILITIES);
const APPROVAL_GATES = new Set<WorkflowGatewayApprovalGate>(WORKFLOW_GATEWAY_APPROVAL_GATES);
const CAPABILITY_GATE_AUTHORITY = {
  read: [],
  "workspace-write": ["G1", "G2"],
  command: ["G2", "VERIFY"],
  network: ["G3"],
  "jira-write": ["G4"],
  "python-external-process": ["G2", "VERIFY"],
} as const satisfies Readonly<
  Record<WorkflowGatewayCapability, readonly WorkflowGatewayApprovalGate[]>
>;

function plainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function workflowGatewayCapabilityGates(
  capability: WorkflowGatewayCapability,
): readonly WorkflowGatewayApprovalGate[] {
  return CAPABILITY_GATE_AUTHORITY[capability];
}

export function isWorkflowGatewayCapability(value: unknown): value is WorkflowGatewayCapability {
  return typeof value === "string" && CAPABILITIES.has(value as WorkflowGatewayCapability);
}

export function isWorkflowGatewayApprovalGate(value: unknown): value is WorkflowGatewayApprovalGate {
  return typeof value === "string" && APPROVAL_GATES.has(value as WorkflowGatewayApprovalGate);
}

export function assertWorkflowGatewayIdentity(identity: WorkflowGatewayIdentity): void {
  for (const key of ["gatewayId", "taskId", "runId"] as const) {
    const value = identity[key];
    if (typeof value !== "string" || !IDENTITY_VALUE.test(value)) {
      throw new Error(`E_GATEWAY_INVALID_IDENTITY:${key}`);
    }
  }
}

export function normalizeWorkflowGatewayRoute(
  route: WorkflowGatewayRouteDefinition,
): Required<Omit<WorkflowGatewayRouteDefinition, "timeoutMs">> & { timeoutMs?: number } {
  if (!ROUTE_NAME.test(route.name) || !route.name.startsWith(`${route.kind}.`)) {
    throw new Error("E_GATEWAY_INVALID_ROUTE_NAME");
  }
  if (!route.description.trim() || route.description.length > 512) {
    throw new Error("E_GATEWAY_INVALID_ROUTE_DESCRIPTION");
  }
  if (!plainObject(route.inputSchema)) throw new Error("E_GATEWAY_INVALID_INPUT_SCHEMA");
  const capabilities = [...new Set(route.capabilities ?? ["read"])] as WorkflowGatewayCapability[];
  if (capabilities.length === 0 || capabilities.some((item) => !CAPABILITIES.has(item))) {
    throw new Error("E_GATEWAY_INVALID_CAPABILITY");
  }
  if (
    route.timeoutMs !== undefined &&
    (!Number.isInteger(route.timeoutMs) || route.timeoutMs <= 0 || route.timeoutMs > 300_000)
  ) {
    throw new Error("E_GATEWAY_INVALID_TIMEOUT");
  }
  return Object.freeze({
    name: route.name,
    kind: route.kind,
    description: route.description,
    inputSchema: structuredClone(route.inputSchema),
    capabilities: Object.freeze(capabilities),
    ...(route.timeoutMs === undefined ? {} : { timeoutMs: route.timeoutMs }),
  });
}

export function isPlainGatewayInput(value: unknown): value is Record<string, unknown> {
  return plainObject(value);
}
