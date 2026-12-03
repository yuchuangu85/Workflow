import {
  TICKET_CHAT_CHANNELS,
  type TicketChatIdentity,
  type TicketChatModels,
  type TicketChatSession,
  type TicketChatStartRequest,
  type TicketChatStopRequest,
  type TicketChatView,
} from "@jira/shared-ipc";
import type { IpcBridge } from "./bridge";

export class TicketChatError extends Error {
  constructor(readonly code?: string) {
    super("Ticket chat request failed");
  }
}

// Keep pending writes on the bridge so a reopened panel reads after an in-flight command.
const writesByBridge = new WeakMap<IpcBridge, Map<string, Set<Promise<unknown>>>>();

export function ticketChatApi(bridge: IpcBridge) {
  const pending = writesByBridge.get(bridge) ?? new Map<string, Set<Promise<unknown>>>();
  writesByBridge.set(bridge, pending);

  async function invoke<T>(
    action: keyof typeof TICKET_CHAT_CHANNELS,
    payload: unknown,
  ): Promise<T> {
    const result = await bridge.invoke(TICKET_CHAT_CHANNELS[action], payload);
    if (!result.ok || result.data === undefined) throw new TicketChatError(result.error?.code);
    return result.data as T;
  }

  async function read<T>(action: "list" | "get", payload: { ticketKey: string }): Promise<T> {
    const writes = pending.get(payload.ticketKey);
    if (writes?.size) await Promise.allSettled(writes);
    return invoke<T>(action, payload);
  }

  async function write<T>(
    action: "create" | "start" | "stop" | "rename" | "remove",
    payload: { ticketKey: string },
  ): Promise<T> {
    const writes = pending.get(payload.ticketKey) ?? new Set<Promise<unknown>>();
    pending.set(payload.ticketKey, writes);
    const request = invoke<T>(action, payload);
    writes.add(request);
    try {
      return await request;
    } finally {
      writes.delete(request);
      if (!writes.size) pending.delete(payload.ticketKey);
    }
  }

  return {
    models: () => invoke<TicketChatModels>("models", {}),
    list: (ticketKey: string) => read<TicketChatSession[]>("list", { ticketKey }),
    create: (ticketKey: string) => write<TicketChatView>("create", { ticketKey }),
    get: (identity: TicketChatIdentity) => read<TicketChatView>("get", identity),
    start: (request: TicketChatStartRequest) => write<TicketChatView>("start", request),
    stop: (request: TicketChatStopRequest) => write<TicketChatView>("stop", request),
    rename: (identity: TicketChatIdentity & { title: string }) =>
      write<TicketChatView>("rename", identity),
    remove: (identity: TicketChatIdentity) => write<{ ok: true }>("remove", identity),
  };
}
