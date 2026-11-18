import Ajv from "ajv";
import {
  assertIpcPayloadSchema,
  assertJsonSize,
  MAX_IPC_PAYLOAD_BYTES,
  MAX_IPC_RESPONSE_BYTES,
  TypedError,
  FIX_WRITE_STAGES,
  type ConversationChange, type ConversationCreate, type ConversationGet, type ConversationList,
  type ConversationSend,
  type FixWritePlanRequest,
  type FixWriteExecuteRequest,
  type FixWriteStatusRequest,
  type FixWritePlan,
  type FixWriteStatus,
  type FixControlReceipt,
  type FixCancelRequest,
  type FixDecisionRequest,
  type FixTaskSummary,
  type FixSnapshot,
  type FixEventPage,
} from "@jira/shared-ipc";
import type { AgentActor } from "./agent-run-service";
import type { JiraFixConversationService } from "./jira-fix-conversation-service";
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
  "fix.writePlan": obj({ taskId: id, stage: { enum: FIX_WRITE_STAGES } }, ["taskId", "stage"]),
  "fix.writeStatus": obj({ taskId: id }, ["taskId"]),
  "fix.writeExecute": obj(
    { ...change, stage: { enum: FIX_WRITE_STAGES }, intentHash: response.intentHash },
    ["taskId", "stage", "commandId", "expectedRevision", "intentHash"],
  ),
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
/** Native confirmation lives in the write service, not in the caller, transport, or payload. */
export interface FixWriteOperations {
  plan(input: FixWritePlanRequest, actor: AgentActor): FixWritePlan | Promise<FixWritePlan>;
  execute(
    input: FixWriteExecuteRequest,
    actor: AgentActor,
  ): FixWriteStatus | Promise<FixWriteStatus>;
  status(input: FixWriteStatusRequest, actor: AgentActor): FixWriteStatus | Promise<FixWriteStatus>;
}
const page = { before: revision, limit: { type: "integer", minimum: 1, maximum: 20 } };
const conversation = { conversationId: id, commandId: id, expectedRevision: revision };
export const CONVERSATION_SCHEMAS = {
  "conversation.create": obj({ taskId: id, commandId: id, mode: { enum: ["evidence", "local-model"] } }, ["taskId", "commandId"]),
  "conversation.list": obj({ taskId: id, ...page }, ["taskId"]),
  "conversation.get": obj({ conversationId: id, ...page }, ["conversationId"]),
  "conversation.send": obj({ ...conversation, question: { type: "string", minLength: 1, maxLength: 2048, pattern: "\\S" }, useHistory: { type: "boolean" } },
    [...Object.keys(conversation), "question"]),
  "conversation.archive": obj(conversation, Object.keys(conversation)),
};
function registrar<N extends string>(port: IpcMainHandlePort, getActor: (event: unknown) => AgentActor, schemas: Record<N, object>) {
  const ajv = new Ajv({ strict: false });
  return function register<P>(
    name: N,
    grant: "control" | "approve" | "read",
    call: (payload: P, actor: AgentActor) => unknown,
  ) {
    const valid = ajv.compile(schemas[name]);
    port.handle(name, async (event, input) => {
      assertIpcPayloadSchema(input);
      assertJsonSize(input, MAX_IPC_PAYLOAD_BYTES, "Jira Fix request");
      if (!valid(input)) throw new TypedError("E_VALIDATION", ajv.errorsText(valid.errors));
      const actor = getActor(event);
      if (!actor?.id || !actor.capabilities.includes(grant))
        throw new TypedError("E_PERMISSION", `Jira Fix requires ${grant}`);
      const result = await call(input as P, actor);
      assertJsonSize(result, MAX_IPC_RESPONSE_BYTES, "Jira Fix response");
      return result;
    });
  };
}

export function registerJiraFixWriteHandlers(
  port: IpcMainHandlePort,
  ops: FixWriteOperations,
  getActor: (event: unknown) => AgentActor,
) {
  const register = registrar(port, getActor, FIX_OPERATION_SCHEMAS);
  register<FixWritePlanRequest>("fix.writePlan", "read", (p, a) => ops.plan(p, a));
  register<FixWriteExecuteRequest>("fix.writeExecute", "approve", (p, a) => {
    if (!a.capabilities.includes("read"))
      throw new TypedError("E_PERMISSION", "Write execution requires read and approve");
    return ops.execute(p, { ...a, human: false }); // permission to ask the owner, never pre-attested human approval
  });
  register<FixWriteStatusRequest>("fix.writeStatus", "read", (p, a) => ops.status(p, a));
}
export function registerJiraFixHandlers(
  port: IpcMainHandlePort,
  service: FixOperations,
  getActor: (event: unknown) => AgentActor,
) {
  const handle = registrar(port, getActor, FIX_OPERATION_SCHEMAS);
  function register<K extends keyof FixOperations>(
    name: K,
    grant: "control" | "approve" | "read",
    call: (p: Parameters<FixOperations[K]>[0], actor: AgentActor) => unknown,
  ) {
    handle(`fix.${name}`, grant, call);
  }
  register("start", "control", (p, a) => service.start(p, a));
  register("answer", "control", (p, a) => service.answer(p, a));
  register("permit", "approve", (p, a) => service.permit(p, a));
  register("cancel", "control", (p, a) => service.cancel(p, a));
  register("list", "read", (p, a) => service.list(p, a));
  register("snapshot", "read", (p, a) => service.snapshot(p, a));
  register("events", "read", (p, a) => service.events(p, a));
}

/** The bridge can propose questions, not answer them, supply history, resume a provider or dispatch a business command. */
export function registerConversationHandlers(
  port: IpcMainHandlePort,
  service: Pick<JiraFixConversationService,
    "create" | "list" | "get" | "send" | "archive">,
  getActor: (event: unknown) => AgentActor,
) {
  const register = registrar(port, getActor, CONVERSATION_SCHEMAS);
  register<ConversationCreate>("conversation.create", "control", (p, a) => service.create(p, a));
  register<ConversationList>("conversation.list", "read", (p, a) => service.list(p, a));
  register<ConversationGet>("conversation.get", "read", (p, a) => service.get(p, a));
  register<ConversationSend>("conversation.send", "control", (p, a) => service.send(p, a));
  register<ConversationChange>("conversation.archive", "control", (p, a) => service.archive(p, a));
}
