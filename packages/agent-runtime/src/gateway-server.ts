import { randomBytes } from "node:crypto";
import Ajv, { type ValidateFunction } from "ajv";
import * as net from "node:net";
import {
  WORKFLOW_GATEWAY_CHILD_SOURCE,
} from "./gateway-child-source";
import {
  WORKFLOW_GATEWAY_PROTOCOL_VERSION,
  assertWorkflowGatewayIdentity,
  isPlainGatewayInput,
  normalizeWorkflowGatewayRoute,
  isWorkflowGatewayApprovalGate,
  isWorkflowGatewayCapability,
  workflowGatewayCapabilityGates,
  type WorkflowGatewayApprovalGate,
  type WorkflowGatewayCapability,
  type WorkflowGatewayClientMessage,
  type WorkflowGatewayHostMessage,
  type WorkflowGatewayIdentity,
  type WorkflowGatewayRegisteredRoute,
  type WorkflowGatewayRequestIdentity,
  type WorkflowGatewayRouteDefinition,
  type WorkflowGatewayRouteHandler,
  type WorkflowGatewayRpcError,
} from "./gateway-protocol";
import type { WorkflowToolGateway } from "./runtime";

const DEFAULT_MAX_MESSAGE_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_ALLOWED_CAPABILITIES: readonly WorkflowGatewayCapability[] = ["read"];
const DEFAULT_APPROVED_CAPABILITIES: readonly WorkflowGatewayCapability[] = ["read"];

export interface WorkflowGatewayHostPortOptions {
  /** Effects this host installation is prepared to execute. Safe default is read-only. */
  allowedCapabilities?: readonly WorkflowGatewayCapability[];
  /** Task-approved effects. Agent/model declarations never populate this authority. */
  approvedCapabilities?: readonly WorkflowGatewayCapability[];
  /** Approved task gates used to authorize elevated effects. */
  approvedGates?: readonly WorkflowGatewayApprovalGate[];
  /** Tool names whose descriptor policy explicitly requires task approval. */
  approvalRequiredTools?: readonly string[];
  /** Read-only tools approved by a host-attested, run-scoped approval. */
  approvedTools?: readonly string[];
}

interface NormalizedRoute extends WorkflowGatewayRegisteredRoute {
  capabilities: readonly WorkflowGatewayCapability[];
  validateInput: ValidateFunction<Record<string, unknown>>;
}

/** Generic host-owned registration port. It contains handlers and never crosses into the child. */
export class WorkflowGatewayHostPort {
  private readonly routes = new Map<string, NormalizedRoute>();
  private readonly allowedCapabilities: ReadonlySet<WorkflowGatewayCapability>;
  private approvedCapabilities: ReadonlySet<WorkflowGatewayCapability>;
  private approvedGates: ReadonlySet<WorkflowGatewayApprovalGate>;
  private readonly approvalRequiredTools: ReadonlySet<string>;
  private readonly approvedTools: ReadonlySet<string>;
  private readonly schemaValidator = new Ajv({ allErrors: true, strict: false });

  constructor(options: WorkflowGatewayHostPortOptions = {}) {
    const allowedCapabilities =
      options.allowedCapabilities ?? DEFAULT_ALLOWED_CAPABILITIES;
    const approvedCapabilities =
      options.approvedCapabilities ?? DEFAULT_APPROVED_CAPABILITIES;
    const approvedGates = options.approvedGates ?? [];
    if (
      allowedCapabilities.some((capability) => !isWorkflowGatewayCapability(capability)) ||
      approvedCapabilities.some((capability) => !isWorkflowGatewayCapability(capability))
    ) {
      throw new Error("E_GATEWAY_INVALID_CAPABILITY");
    }
    if (approvedGates.some((gate) => !isWorkflowGatewayApprovalGate(gate))) {
      throw new Error("E_GATEWAY_INVALID_GATE");
    }
    this.allowedCapabilities = new Set(allowedCapabilities);
    this.approvedCapabilities = new Set(["read", ...approvedCapabilities]);
    this.approvedGates = new Set(approvedGates);
    this.approvalRequiredTools = new Set(options.approvalRequiredTools ?? []);
    this.approvedTools = new Set(options.approvedTools ?? []);
  }

  register(route: WorkflowGatewayRouteDefinition, handler: WorkflowGatewayRouteHandler): void {
    if (typeof handler !== "function") throw new Error("E_GATEWAY_INVALID_HANDLER");
    const normalized = normalizeWorkflowGatewayRoute(route);
    if (this.routes.has(normalized.name)) throw new Error("E_GATEWAY_DUPLICATE_ROUTE");
    let validateInput: ValidateFunction<Record<string, unknown>>;
    try {
      validateInput = this.schemaValidator.compile<Record<string, unknown>>(
        normalized.inputSchema,
      );
    } catch {
      throw new Error("E_GATEWAY_INVALID_INPUT_SCHEMA");
    }
    this.routes.set(
      normalized.name,
      Object.freeze({ ...normalized, handler, validateInput }),
    );
  }

  definitions(allowedTools: ReadonlySet<string>): WorkflowGatewayRouteDefinition[] {
    return [...this.routes.values()]
      .filter((route) => allowedTools.has(route.name) && this.permits(route))
      .map((route) =>
        structuredClone({
          name: route.name,
          kind: route.kind,
          description: route.description,
          inputSchema: route.inputSchema,
          capabilities: route.capabilities,
          ...(route.timeoutMs === undefined ? {} : { timeoutMs: route.timeoutMs }),
        }),
      );
  }

  route(name: string): NormalizedRoute | undefined {
    return this.routes.get(name);
  }

  authorizationError(route: NormalizedRoute): WorkflowGatewayRpcError["code"] | undefined {
    if (
      route.capabilities.some(
        (capability) =>
          !this.allowedCapabilities.has(capability) || !this.approvedCapabilities.has(capability),
      )
    ) {
      return "E_GATEWAY_CAPABILITY_DENIED";
    }
    if (
      this.approvalRequiredTools.has(route.name) &&
      route.capabilities.every((capability) => capability === "read") &&
      !this.approvedTools.has(route.name)
    ) {
      return "E_GATEWAY_GATE_REQUIRED";
    }
    for (const capability of route.capabilities) {
      const gates = workflowGatewayCapabilityGates(capability);
      if (gates.length > 0 && !gates.some((gate) => this.approvedGates.has(gate))) {
        return "E_GATEWAY_GATE_REQUIRED";
      }
    }
    return undefined;
  }

  permits(route: NormalizedRoute): boolean {
    return this.authorizationError(route) === undefined;
  }

  assertAuthorized(allowedTools: ReadonlySet<string>): void {
    for (const name of allowedTools) {
      const route = this.routes.get(name);
      if (!route) continue;
      const error = this.authorizationError(route);
      if (error) throw new Error(`${error}:${name}`);
    }
  }

  /** Host-only revocation/refresh seam; invocation always rechecks current authority. */
  updateTaskAuthority(input: {
    approvedCapabilities?: readonly WorkflowGatewayCapability[];
    approvedGates?: readonly WorkflowGatewayApprovalGate[];
  }): void {
    if (
      input.approvedCapabilities?.some((capability) => !isWorkflowGatewayCapability(capability))
    ) {
      throw new Error("E_GATEWAY_INVALID_CAPABILITY");
    }
    if (input.approvedGates?.some((gate) => !isWorkflowGatewayApprovalGate(gate))) {
      throw new Error("E_GATEWAY_INVALID_GATE");
    }
    if (input.approvedCapabilities) {
      this.approvedCapabilities = new Set(["read", ...input.approvedCapabilities]);
    }
    if (input.approvedGates) this.approvedGates = new Set(input.approvedGates);
  }
}

export interface WorkflowGatewayServerOptions {
  identity: WorkflowGatewayIdentity;
  hostPort: WorkflowGatewayHostPort;
  allowedTools: readonly string[];
  timeoutMs?: number;
  maxMessageBytes?: number;
  nodeExecutable?: string;
}

interface ActiveInvocation {
  controller: AbortController;
  connection: net.Socket;
}

interface ConnectionState {
  authenticated: boolean;
  buffer: string;
}

function rpcError(
  code: WorkflowGatewayRpcError["code"],
  message: string = code,
): WorkflowGatewayRpcError {
  return { code, message };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameIdentity(actual: unknown, expected: WorkflowGatewayIdentity): actual is WorkflowGatewayRequestIdentity {
  if (!isRecord(actual)) return false;
  return (
    actual.gatewayId === expected.gatewayId &&
    actual.taskId === expected.taskId &&
    actual.runId === expected.runId &&
    typeof actual.requestId === "string" &&
    /^[A-Za-z0-9._:-]{1,160}$/.test(actual.requestId)
  );
}

function safeHandlerMessage(error: unknown): string {
  if (error instanceof Error && error.name === "AbortError") return "E_GATEWAY_CANCELLED";
  return "Gateway route handler failed";
}

export class WorkflowGatewayServer {
  private readonly identity: WorkflowGatewayIdentity;
  private readonly hostPort: WorkflowGatewayHostPort;
  private readonly allowedTools: ReadonlySet<string>;
  private readonly timeoutMs: number;
  private readonly maxMessageBytes: number;
  private readonly nodeExecutable: string;
  private readonly token = randomBytes(32).toString("base64url");
  private readonly active = new Map<string, ActiveInvocation>();
  private readonly sockets = new Set<net.Socket>();
  private server?: net.Server;
  private address?: { host: "127.0.0.1"; port: number };

  constructor(options: WorkflowGatewayServerOptions) {
    assertWorkflowGatewayIdentity(options.identity);
    if (options.allowedTools.length === 0 || options.allowedTools.some((name) => !name.trim())) {
      throw new Error("E_GATEWAY_EMPTY_ALLOWLIST");
    }
    if (
      options.timeoutMs !== undefined &&
      (!Number.isInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 300_000)
    ) {
      throw new Error("E_GATEWAY_INVALID_TIMEOUT");
    }
    if (
      options.maxMessageBytes !== undefined &&
      (!Number.isInteger(options.maxMessageBytes) || options.maxMessageBytes < 1024)
    ) {
      throw new Error("E_GATEWAY_INVALID_SIZE_LIMIT");
    }
    this.identity = Object.freeze({ ...options.identity });
    this.hostPort = options.hostPort;
    this.allowedTools = new Set(options.allowedTools);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    this.nodeExecutable = options.nodeExecutable ?? process.execPath;
  }

  async start(): Promise<WorkflowToolGateway> {
    if (this.server && this.address) return this.gateway();
    this.hostPort.assertAuthorized(this.allowedTools);
    const server = net.createServer((socket) => this.accept(socket));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once("error", onError);
      server.listen({ host: "127.0.0.1", port: 0 }, () => {
        server.off("error", onError);
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("E_GATEWAY_LISTEN_FAILED"));
          return;
        }
        this.address = { host: "127.0.0.1", port: address.port };
        resolve();
      });
    });
    return this.gateway();
  }

  gateway(): WorkflowToolGateway {
    if (!this.address) throw new Error("E_GATEWAY_NOT_STARTED");
    return {
      id: this.identity.gatewayId,
      command: this.nodeExecutable,
      args: ["-e", WORKFLOW_GATEWAY_CHILD_SOURCE],
      env: {
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        WORKFLOW_GATEWAY_PORT: String(this.address.port),
        WORKFLOW_GATEWAY_TOKEN: this.token,
        WORKFLOW_GATEWAY_ID: this.identity.gatewayId,
        WORKFLOW_TASK_ID: this.identity.taskId,
        WORKFLOW_RUN_ID: this.identity.runId,
        WORKFLOW_ALLOWED_TOOLS: [...this.allowedTools].join(","),
        WORKFLOW_GATEWAY_MAX_BYTES: String(this.maxMessageBytes),
        WORKFLOW_GATEWAY_TIMEOUT_MS: String(this.timeoutMs),
      },
      allowedTools: [...this.allowedTools],
    };
  }

  async stop(): Promise<void> {
    for (const invocation of this.active.values()) invocation.controller.abort();
    this.active.clear();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    const server = this.server;
    this.server = undefined;
    this.address = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private accept(socket: net.Socket): void {
    socket.setNoDelay(true);
    this.sockets.add(socket);
    const state: ConnectionState = { authenticated: false, buffer: "" };
    socket.on("data", (chunk) => this.receive(socket, state, chunk));
    socket.on("close", () => {
      this.sockets.delete(socket);
      for (const [requestId, invocation] of this.active) {
        if (invocation.connection !== socket) continue;
        invocation.controller.abort();
        this.active.delete(requestId);
      }
    });
    socket.on("error", () => undefined);
  }

  private receive(socket: net.Socket, state: ConnectionState, chunk: Buffer): void {
    state.buffer += chunk.toString("utf8");
    for (;;) {
      const newline = state.buffer.indexOf("\n");
      if (newline < 0) {
        if (Buffer.byteLength(state.buffer) > this.maxMessageBytes) socket.destroy();
        return;
      }
      const line = state.buffer.slice(0, newline);
      state.buffer = state.buffer.slice(newline + 1);
      if (!line) continue;
      if (Buffer.byteLength(line) > this.maxMessageBytes) {
        socket.destroy();
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      void this.handle(socket, state, message);
    }
  }

  private async handle(socket: net.Socket, state: ConnectionState, value: unknown): Promise<void> {
    if (!state.authenticated) {
      if (!this.authenticate(value)) {
        socket.destroy();
        return;
      }
      state.authenticated = true;
      this.write(socket, {
        type: "ready",
        protocolVersion: WORKFLOW_GATEWAY_PROTOCOL_VERSION,
      });
      return;
    }
    if (!isRecord(value) || typeof value.type !== "string") {
      socket.destroy();
      return;
    }
    const message = value as unknown as WorkflowGatewayClientMessage;
    if (message.type === "cancel") {
      if (!sameIdentity(message.identity, this.identity)) return;
      this.active.get(message.identity.requestId)?.controller.abort();
      return;
    }
    if ((message.type !== "list" && message.type !== "invoke") || typeof message.id !== "string") {
      socket.destroy();
      return;
    }
    if (!sameIdentity(message.identity, this.identity)) {
      this.writeFailure(socket, message.id, "E_GATEWAY_IDENTITY_MISMATCH");
      return;
    }
    if (message.type === "list") {
      this.writeSuccess(socket, message.id, this.hostPort.definitions(this.allowedTools));
      return;
    }
    if (
      typeof message.toolName !== "string" ||
      !this.allowedTools.has(message.toolName) ||
      !isPlainGatewayInput(message.input)
    ) {
      this.writeFailure(socket, message.id, "E_GATEWAY_ROUTE_DENIED");
      return;
    }
    const route = this.hostPort.route(message.toolName);
    if (!route) {
      this.writeFailure(socket, message.id, "E_GATEWAY_ROUTE_DENIED");
      return;
    }
    const authorizationError = this.hostPort.authorizationError(route);
    if (authorizationError) {
      this.writeFailure(socket, message.id, authorizationError);
      return;
    }
    if (!route.validateInput(message.input)) {
      this.writeFailure(socket, message.id, "E_GATEWAY_INVALID_REQUEST");
      return;
    }
    await this.invoke(socket, message.id, message.identity, route, message.input);
  }

  private authenticate(value: unknown): boolean {
    if (!isRecord(value) || value.type !== "hello") return false;
    return (
      value.protocolVersion === WORKFLOW_GATEWAY_PROTOCOL_VERSION &&
      value.token === this.token &&
      isRecord(value.identity) &&
      value.identity.gatewayId === this.identity.gatewayId &&
      value.identity.taskId === this.identity.taskId &&
      value.identity.runId === this.identity.runId
    );
  }

  private async invoke(
    socket: net.Socket,
    responseId: string,
    identity: WorkflowGatewayRequestIdentity,
    route: NormalizedRoute,
    input: Record<string, unknown>,
  ): Promise<void> {
    if (this.active.has(identity.requestId)) {
      this.writeFailure(socket, responseId, "E_GATEWAY_INVALID_REQUEST");
      return;
    }
    const controller = new AbortController();
    this.active.set(identity.requestId, { controller, connection: socket });
    const timeoutMs = Math.min(route.timeoutMs ?? this.timeoutMs, this.timeoutMs);
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          controller.abort();
          reject(new Error("E_GATEWAY_TIMEOUT"));
        }, timeoutMs);
      });
      const value = await Promise.race([
        Promise.resolve(route.handler(structuredClone(input), { identity, signal: controller.signal })),
        timeout,
      ]);
      if (controller.signal.aborted) {
        this.writeFailure(socket, responseId, "E_GATEWAY_CANCELLED");
      } else {
        this.writeSuccess(socket, responseId, value);
      }
    } catch (error) {
      if (timedOut || (error instanceof Error && error.message === "E_GATEWAY_TIMEOUT")) {
        this.writeFailure(socket, responseId, "E_GATEWAY_TIMEOUT");
      } else if (controller.signal.aborted) {
        this.writeFailure(socket, responseId, "E_GATEWAY_CANCELLED");
      } else {
        this.write(socket, {
          type: "result",
          id: responseId,
          ok: false,
          error: rpcError("E_GATEWAY_HANDLER_FAILED", safeHandlerMessage(error)),
        });
      }
    } finally {
      if (timer) clearTimeout(timer);
      this.active.delete(identity.requestId);
    }
  }

  private writeSuccess(socket: net.Socket, id: string, value: unknown): void {
    this.write(socket, { type: "result", id, ok: true, value });
  }

  private writeFailure(
    socket: net.Socket,
    id: string,
    code: WorkflowGatewayRpcError["code"],
  ): void {
    this.write(socket, { type: "result", id, ok: false, error: rpcError(code) });
  }

  private write(socket: net.Socket, message: WorkflowGatewayHostMessage): void {
    let encoded: string;
    try {
      encoded = `${JSON.stringify(message)}\n`;
    } catch {
      encoded = `${JSON.stringify({
        type: "result",
        id: "invalid",
        ok: false,
        error: rpcError("E_GATEWAY_HANDLER_FAILED"),
      } satisfies WorkflowGatewayHostMessage)}\n`;
    }
    if (Buffer.byteLength(encoded) > this.maxMessageBytes) {
      encoded = `${JSON.stringify({
        type: "result",
        id: "id" in message ? message.id : "invalid",
        ok: false,
        error: rpcError("E_GATEWAY_RESPONSE_TOO_LARGE"),
      } satisfies WorkflowGatewayHostMessage)}\n`;
    }
    socket.write(encoded);
  }
}
