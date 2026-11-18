import Ajv from "ajv";
import {
  assertIpcPayloadSchema,
  assertJsonSize,
  MAX_IPC_PAYLOAD_BYTES,
  MAX_IPC_RESPONSE_BYTES,
  TypedError,
  type FixControlReceipt,
  type FixCancelRequest,
  type FixDecisionRequest,
  type FixTaskSummary,
  type FixSnapshot,
  type FixEventPage,
} from "@jira/shared-ipc";
import type { AgentActor } from "./agent-run-service";
import type { IpcMainHandlePort } from "./ipc-security";

const id = { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$", maxLength: 256 };
const key = { type: "string", pattern: "^[A-Z][A-Z0-9_]*-[1-9][0-9]*$", maxLength: 120 };
const integer = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const obj = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const revision = { ...integer, minimum: 1 };
const change = { taskId: id, commandId: id, expectedRevision: revision };
const response = {
  ...change,
  requestId: id,
  requestRevision: revision,
  intentHash: { type: "string", pattern: "^[a-f0-9]{64}$", maxLength: 64 },
  decision: { type: "boolean" },
};
export const FIX_OPERATION_SCHEMAS = {
  "fix.start": obj({ ticketKey: key, commandId: id, reviewBeforeFetch: { type: "boolean" } }, [
    "ticketKey",
    "commandId",
  ]),
  "fix.cancel": obj(change, Object.keys(change)),
  "fix.answer": obj(response, Object.keys(response)),
  "fix.permit": obj(response, Object.keys(response)),
  "fix.list": obj({ ticketKey: key }, []),
  "fix.snapshot": obj({ taskId: id }, ["taskId"]),
  "fix.events": obj(
    { taskId: id, after: integer, limit: { type: "integer", minimum: 1, maximum: 100 } },
    ["taskId"],
  ),
};
interface FixOperations {
  start(
    p: { ticketKey: string; commandId: string; reviewBeforeFetch?: boolean },
    actor: AgentActor,
  ): FixTaskSummary | Promise<FixTaskSummary>;
  answer(p: FixDecisionRequest, actor: AgentActor): FixControlReceipt | Promise<FixControlReceipt>;
  permit(p: FixDecisionRequest, actor: AgentActor): FixControlReceipt | Promise<FixControlReceipt>;
  cancel(p: FixCancelRequest, actor: AgentActor): FixControlReceipt | Promise<FixControlReceipt>;
  list(p: { ticketKey?: string }, actor: AgentActor): FixTaskSummary[] | Promise<FixTaskSummary[]>;
  snapshot(p: { taskId: string }, actor: AgentActor): FixSnapshot | Promise<FixSnapshot>;
  events(
    p: { taskId: string; after?: number; limit?: number },
    actor: AgentActor,
  ): FixEventPage | Promise<FixEventPage>;
}
export function registerJiraFixHandlers(
  port: IpcMainHandlePort,
  service: FixOperations,
  getActor: (event: unknown) => AgentActor,
) {
  const ajv = new Ajv({ strict: false });
  function register<K extends keyof FixOperations>(
    name: K,
    grant: "control" | "approve" | "read",
    call: (payload: Parameters<FixOperations[K]>[0], actor: AgentActor) => unknown,
  ) {
    const channel = `fix.${name}` as const;
    const valid = ajv.compile(FIX_OPERATION_SCHEMAS[channel]);
    port.handle(channel, async (event, input) => {
      assertIpcPayloadSchema(input);
      assertJsonSize(input, MAX_IPC_PAYLOAD_BYTES, "Jira Fix request");
      if (!valid(input)) throw new TypedError("E_VALIDATION", ajv.errorsText(valid.errors));
      const actor = getActor(event);
      if (!actor?.id || !actor.capabilities.includes(grant))
        throw new TypedError("E_PERMISSION", `Jira Fix requires ${grant}`);
      const result = await call(input as Parameters<FixOperations[K]>[0], actor);
      assertJsonSize(result, MAX_IPC_RESPONSE_BYTES, "Jira Fix response");
      return result;
    });
  }
  register("start", "control", (p, a) => service.start(p, a));
  register("answer", "control", (p, a) => service.answer(p, a));
  register("permit", "approve", (p, a) => service.permit(p, a));
  register("cancel", "control", (p, a) => service.cancel(p, a));
  register("list", "read", (p, a) => service.list(p, a));
  register("snapshot", "read", (p, a) => service.snapshot(p, a));
  register("events", "read", (p, a) => service.events(p, a));
}
