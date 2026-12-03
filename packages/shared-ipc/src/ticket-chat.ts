import { CHANNELS } from "./channels";
import type { AiAgentKind } from "./ai-settings";

export const TICKET_CHAT_CHANNELS = CHANNELS.ticketChat;
export const TICKET_CHAT_MAX_PROMPT = 12_000;

export interface TicketChatModel {
  id: string;
  name: string;
  agent: AiAgentKind;
  model: string;
}

export interface TicketChatModels {
  selectedId: string | null;
  models: TicketChatModel[];
}

export interface TicketChatSession {
  id: string;
  ticketKey: string;
  title: string;
  updatedAt: string;
}

export type TicketChatMessageStatus = "running" | "completed" | "stopped" | "failed";

export interface TicketChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  status: TicketChatMessageStatus;
  createdAt: string;
  model?: string;
  agent?: AiAgentKind;
  connectionName?: string;
  errorCode?: string;
}

export interface TicketChatView {
  session: TicketChatSession;
  messages: TicketChatMessage[];
}

export interface TicketChatIdentity {
  ticketKey: string;
  sessionId: string;
}

export interface TicketChatStopRequest extends TicketChatIdentity {
  requestId: string;
}

export interface TicketChatStartRequest extends TicketChatIdentity {
  requestId: string;
  profileId: string;
  content: string;
  /** Uses the saved profile's model unless an explicit model override is supplied. */
  model?: string;
}
