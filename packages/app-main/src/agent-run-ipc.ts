import Ajv from "ajv";
import {
  CHANNELS, TypedError, assertIpcPayloadSchema, assertJsonSize,
  MAX_IPC_PAYLOAD_BYTES, MAX_IPC_RESPONSE_BYTES,
  type AgentRequest, type AgentInputReply, type AgentInteraction,
} from "@jira/shared-ipc";
import type { AgentActor, AgentRunService } from "./agent-run-service";
import type { IpcMainHandlePort } from "./ipc-security";

const identifier = { type: "string", minLength: 1, maxLength: 256, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$" };
const positiveInteger = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required, additionalProperties: false });
const run = object({ agentRunId: identifier }, ["agentRunId"]);
const reply = object({ commandId: identifier, agentRunId: identifier, requestId: identifier, revision: positiveInteger, value: {} }, ["commandId", "agentRunId", "requestId", "revision", "value"]);

/** The same strict protocol is applied before GUI IPC and CLI/MCP registry dispatch. */
export const AGENT_RUN_OPERATION_SCHEMAS: Readonly<Record<string, Record<string, unknown>>> = {
  "agentRun.catalog": object({}),
  "agentRun.list": object({}),
  "agentRun.start": object({
    schemaVersion: { const: 1 }, commandId: identifier,
    goal: { type: "string", minLength: 1, maxLength: 8192, pattern: "\\S" },
    definition: object({ id: identifier, version: identifier }, ["id", "version"]),
    profile: object({ id: identifier, revision: positiveInteger, configHash: { type: "string", minLength: 1, maxLength: 256 } }, ["id", "revision", "configHash"]),
    inputSchemaVersion: { const: 1 }, outputSchemaVersion: { const: 1 }, input: {},
    budget: object({ maxCalls: { type: "integer", minimum: 1, maximum: 128 }, maxDepth: { type: "integer", minimum: 0, maximum: 8 }, maxParallel: { type: "integer", minimum: 1, maximum: 8 }, timeoutMs: { type: "integer", minimum: 1, maximum: 3_600_000 } }, ["maxCalls", "maxDepth", "maxParallel", "timeoutMs"]),
    correlation: object({ businessRunId: identifier, stepId: identifier }, ["businessRunId", "stepId"]),
    authorizationRef: identifier,
  }, ["schemaVersion", "commandId", "goal", "definition", "profile", "inputSchemaVersion", "outputSchemaVersion", "input", "budget"]),
  "agentRun.get": run,
  "agentRun.events": object({ agentRunId: identifier, cursor: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER } }, ["agentRunId"]),
  "agentRun.cancel": run,
  "agentRun.interactions": object({}),
  "agentRun.provideInput": reply,
  "agentRun.respondPermission": reply,
  "agentRun.readArtifact": object({ agentRunId: identifier, artifactId: identifier }, ["agentRunId", "artifactId"]),
};

export interface AgentRunHandlerOptions {
  /** Trusted host context only. Entry origin is not a human attestation. */
  actor(event: unknown): AgentActor;
  /** Only a host-owned native user-confirmation surface may supply attestation. */
  confirmPermission?(interaction: AgentInteraction, reply: AgentInputReply): Promise<boolean>;
}
export type AgentRunHandlerService = Pick<AgentRunService, "catalog" | "list" | "start" | "get" | "events" | "cancel" | "interactions" | "provideInput" | "artifact">;

export function registerAgentRunHandlers(port: IpcMainHandlePort, service: AgentRunHandlerService, options: AgentRunHandlerOptions): void {
  const ajv = new Ajv({ allErrors: true, strict: false });
  const validators = new Map(Object.entries(AGENT_RUN_OPERATION_SCHEMAS).map(([name, schema]) => [name, ajv.compile(schema)]));
  const register = (name: string, capability: "read" | "control" | "approve", action: (payload: Record<string, unknown>, actor: AgentActor) => unknown): void => {
    port.handle(name, async (event, input) => {
      const payload = input === undefined ? {} : input;
      assertIpcPayloadSchema(payload);
      assertJsonSize(payload, MAX_IPC_PAYLOAD_BYTES, "Agent request");
      const validator = validators.get(name)!;
      if (!validator(payload)) throw new TypedError("E_VALIDATION", ajv.errorsText(validator.errors));
      const actor = options.actor(event);
      if (!actor || typeof actor.id !== "string" || !actor.id || !Array.isArray(actor.capabilities) || typeof actor.human !== "boolean" || !actor.capabilities.includes(capability))
        throw new TypedError("E_PERMISSION", `Agent operation requires trusted ${capability} authority`);
      const result = await action(payload as Record<string, unknown>, actor);
      assertJsonSize(result, MAX_IPC_RESPONSE_BYTES, "Agent response");
      return result;
    });
  };
  const channels = CHANNELS.agentRun;
  register(channels.catalog, "read", () => service.catalog());
  register(channels.list, "read", (_payload, actor) => service.list(actor));
  register(channels.start, "control", (payload, actor) => service.start(payload as unknown as AgentRequest, actor));
  register(channels.get, "read", (payload, actor) => service.get(payload.agentRunId as string, actor));
  register(channels.events, "read", (payload, actor) => service.events(payload.agentRunId as string, payload.cursor as number ?? 0, actor));
  register(channels.cancel, "control", (payload, actor) => service.cancel(payload.agentRunId as string, actor));
  register(channels.interactions, "read", (_payload, actor) => service.interactions(actor));
  register(channels.provideInput, "control", (payload, actor) => service.provideInput(payload as unknown as AgentInputReply, { ...actor, capabilities: actor.capabilities.filter((capability) => capability !== "approve"), human: false }));
  register(channels.respondPermission, "approve", async (payload, actor) => {
    const reply = payload as unknown as AgentInputReply;
    const interaction = service.interactions(actor).find((candidate) =>
      candidate.id === reply.requestId && candidate.agentRunId === reply.agentRunId && candidate.revision === reply.revision);
    if (interaction?.kind === "permission" && interaction.humanOnly && !actor.human && options.confirmPermission) {
      if (!(await options.confirmPermission(interaction, reply)))
        throw new TypedError("E_PERMISSION", "Native permission confirmation was declined; interaction remains pending");
      return service.provideInput(reply, { ...actor, human: true });
    }
    return service.provideInput(reply, actor);
  });
  register(channels.readArtifact, "read", (payload, actor) => service.artifact(payload.agentRunId as string, payload.artifactId as string, actor));
}
