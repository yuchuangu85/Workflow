import { randomUUID } from "node:crypto";
import { closeSync, constants, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChatMessage } from "@jira/llm-client";
import {
  TICKET_CHAT_CHANNELS,
  TICKET_CHAT_MAX_PROMPT,
  TypedError,
  type AiAgentKind,
  type TicketChatMessage,
  type TicketChatMessageStatus,
  type TicketChatModels,
  type TicketChatSession,
  type TicketChatView,
} from "@jira/shared-ipc";
import type { IpcMainHandlePort } from "./ipc-security";

const TICKET = /^[A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,19}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const PROFILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LIMIT = { sessions: 60, turns: 24, active: 4, reply: 16_000, history: 32_000 };
const SAFE_MODEL_ERRORS = new Set([
  "E_AUTH",
  "E_PERMISSION",
  "E_RATE_LIMIT",
  "E_TIMEOUT",
  "E_VALIDATION",
  "E_UNAVAILABLE",
]);

interface ChatRuntime {
  connectionName: string;
  agent: AiAgentKind;
  model: string;
  generate(input: {
    messages: ChatMessage[];
    signal: AbortSignal;
    requestId: string;
    onDelta: (delta: string) => void;
  }): Promise<string>;
}

interface Options {
  file: string;
  models: () => TicketChatModels;
  resolve: (profileId: string, model?: string) => ChatRuntime;
}

interface Turn {
  requestId: string;
  profileId: string;
  userContent: string;
  reply: string;
  status: TicketChatMessageStatus;
  createdAt: string;
  model: string;
  modelOverride: string | null;
  agent: AiAgentKind;
  connectionName: string;
  errorCode: string | null;
}

interface Flight {
  sessionId: string;
  requestId: string;
  controller: AbortController;
  text: string;
  done?: Promise<void>;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypedError("E_VALIDATION", "聊天请求格式无效");
  return value as Record<string, unknown>;
}

function id(value: unknown, pattern = UUID): string {
  if (typeof value !== "string" || !pattern.test(value))
    throw new TypedError("E_VALIDATION", "聊天标识无效");
  return value;
}

function ticket(value: unknown): string {
  const key = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!TICKET.test(key)) throw new TypedError("E_VALIDATION", "请输入有效的 Jira 工单号");
  return key;
}

function text(value: unknown, max: number, message: string, singleLine = false): string {
  if (
    typeof value !== "string" ||
    value.length > max ||
    !value.trim() ||
    value.includes("\0") ||
    (singleLine && [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
  )
    throw new TypedError("E_VALIDATION", message);
  return value.trim();
}

function titleFor(content: string): string {
  return Array.from(content.replace(/\s+/g, " ")).slice(0, 42).join("");
}

function now(): string {
  return new Date().toISOString();
}

/** Separate from the approval-bound Jira repair conversation. Only explicit chat text goes to the model. */
export class TicketChatService {
  private readonly db: DatabaseSync;
  private readonly flights = new Map<string, Flight>();
  private closing = false;

  constructor(private readonly options: Options) {
    mkdirSync(dirname(options.file), { recursive: true, mode: 0o700 });
    closeSync(
      openSync(
        options.file,
        constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
        0o600,
      ),
    );
    this.db = new DatabaseSync(options.file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, ticketKey TEXT NOT NULL, title TEXT NOT NULL,
        createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_ticket ON sessions(ticketKey, updatedAt DESC);
      CREATE TABLE IF NOT EXISTS turns (
        seq INTEGER PRIMARY KEY, sessionId TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        requestId TEXT NOT NULL, profileId TEXT NOT NULL, userContent TEXT NOT NULL, reply TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('running','completed','stopped','failed')), createdAt TEXT NOT NULL,
        model TEXT NOT NULL, modelOverride TEXT, agent TEXT NOT NULL, connectionName TEXT NOT NULL, errorCode TEXT,
        UNIQUE (sessionId, requestId)
      );
      UPDATE turns SET status = 'stopped' WHERE status = 'running';
    `);
  }

  models(): TicketChatModels {
    return this.options.models();
  }

  private session(raw: unknown): TicketChatSession {
    const value = record(raw);
    const row = this.db
      .prepare("SELECT id,ticketKey,title,updatedAt FROM sessions WHERE id = ? AND ticketKey = ?")
      .get(id(value.sessionId), ticket(value.ticketKey)) as unknown as
      TicketChatSession | undefined;
    if (!row) throw new TypedError("E_NOT_FOUND", "该工单下没有此会话");
    return row;
  }

  private turns(sessionId: string): Turn[] {
    return this.db
      .prepare(
        "SELECT requestId,profileId,userContent,reply,status,createdAt,model,modelOverride,agent,connectionName,errorCode FROM turns WHERE sessionId = ? ORDER BY seq",
      )
      .all(sessionId) as unknown as Turn[];
  }

  list(raw: unknown): TicketChatSession[] {
    return this.db
      .prepare(
        "SELECT id,ticketKey,title,updatedAt FROM sessions WHERE ticketKey = ? ORDER BY updatedAt DESC, rowid DESC LIMIT ?",
      )
      .all(ticket(record(raw).ticketKey), LIMIT.sessions) as unknown as TicketChatSession[];
  }

  create(raw: unknown): TicketChatView {
    if (this.closing) throw new TypedError("E_CONFLICT", "聊天服务正在关闭");
    const ticketKey = ticket(record(raw).ticketKey);
    if (this.list({ ticketKey }).length >= LIMIT.sessions)
      throw new TypedError("E_CONFLICT", "工单会话已达到上限，请先删除不用的会话");
    const session = { id: randomUUID(), ticketKey, title: "", updatedAt: now() };
    this.db
      .prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)")
      .run(session.id, ticketKey, session.title, session.updatedAt, session.updatedAt);
    return { session, messages: [] };
  }

  get(raw: unknown): TicketChatView {
    const session = this.session(raw);
    const live = this.flights.get(session.id);
    const messages = this.turns(session.id).flatMap((turn): TicketChatMessage[] => [
      {
        id: `${turn.requestId}:user`,
        role: "user",
        content: turn.userContent,
        status: "completed",
        createdAt: turn.createdAt,
      },
      {
        id: `${turn.requestId}:assistant`,
        role: "assistant",
        createdAt: turn.createdAt,
        status: turn.status,
        content:
          turn.status === "running" && live?.requestId === turn.requestId ? live.text : turn.reply,
        model: turn.model,
        agent: turn.agent,
        connectionName: turn.connectionName,
        ...(turn.errorCode ? { errorCode: turn.errorCode } : {}),
      },
    ]);
    return { session, messages };
  }

  private transaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  start(raw: unknown): TicketChatView {
    if (this.closing) throw new TypedError("E_CONFLICT", "聊天服务正在关闭");
    const value = record(raw);
    const session = this.session(value);
    const requestId = id(value.requestId);
    const profileId = id(value.profileId, PROFILE);
    const content = text(value.content, TICKET_CHAT_MAX_PROMPT, "消息为空或超出长度限制");
    const modelOverride =
      value.model === undefined ? undefined : text(value.model, 256, "模型 ID 无效", true);
    const turns = this.turns(session.id);
    const previous = turns.find((row) => row.requestId === requestId);
    if (previous) {
      if (
        previous.userContent !== content ||
        previous.profileId !== profileId ||
        previous.modelOverride !== (modelOverride ?? null)
      )
        throw new TypedError("E_CONFLICT", "同一请求标识不能重用于不同消息或模型");
      return this.get(value);
    }
    if (this.flights.has(session.id) || this.flights.size >= LIMIT.active)
      throw new TypedError("E_CONFLICT", "当前有回复正在生成，请停止或等待后再发送");
    if (turns.length >= LIMIT.turns)
      throw new TypedError("E_CONFLICT", "此会话已达到消息上限，请新建会话");
    const runtime = this.options.resolve(profileId, modelOverride);
    const messages = this.history(turns, content);
    const stamp = now();
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO turns (sessionId,requestId,profileId,userContent,status,createdAt,model,modelOverride,agent,connectionName)
        VALUES (?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
        )
        .run(
          session.id,
          requestId,
          profileId,
          content,
          stamp,
          runtime.model,
          modelOverride ?? null,
          runtime.agent,
          runtime.connectionName,
        );
      this.db
        .prepare(
          "UPDATE sessions SET title=CASE WHEN title='' THEN ? ELSE title END,updatedAt=? WHERE id=?",
        )
        .run(titleFor(content), stamp, session.id);
    });
    const flight: Flight = {
      sessionId: session.id,
      requestId,
      controller: new AbortController(),
      text: "",
    };
    this.flights.set(session.id, flight);
    flight.done = this.run(flight, runtime, messages);
    // Persistence errors are not a reason to retry a potentially billable model request.
    void flight.done.catch(() => undefined);
    return this.get(value);
  }

  private history(turns: Turn[], content: string): ChatMessage[] {
    const messages: ChatMessage[] = [];
    let remaining = LIMIT.history - content.length;
    for (let index = turns.length - 1; index >= 0; index--) {
      const turn = turns[index]!;
      if (turn.status !== "completed" || !turn.reply) continue;
      remaining -= turn.userContent.length + turn.reply.length;
      if (remaining < 0) break;
      messages.unshift(
        { role: "user", content: turn.userContent },
        { role: "assistant", content: turn.reply },
      );
    }
    messages.push({ role: "user", content });
    return messages;
  }

  private async run(flight: Flight, runtime: ChatRuntime, messages: ChatMessage[]): Promise<void> {
    try {
      // Give synchronous start() time to project the persisted running turn before dispatch.
      await Promise.resolve();
      if (flight.controller.signal.aborted) return;
      let final: string;
      try {
        final = await runtime.generate({
          messages,
          signal: flight.controller.signal,
          requestId: flight.requestId,
          onDelta: (delta) => {
            if (!flight.controller.signal.aborted)
              flight.text = (flight.text + delta).slice(0, LIMIT.reply);
          },
        });
        if (!final.trim()) throw new TypedError("E_VALIDATION", "模型未返回文本");
      } catch (error) {
        if (!flight.controller.signal.aborted) {
          const code =
            error instanceof TypedError && SAFE_MODEL_ERRORS.has(error.code)
              ? error.code
              : "E_SERVER";
          this.finish(flight, "failed", flight.text, code);
        }
        return;
      }
      if (!flight.controller.signal.aborted) this.finish(flight, "completed", final);
    } finally {
      if (this.flights.get(flight.sessionId) === flight) this.flights.delete(flight.sessionId);
    }
  }

  private finish(
    flight: Flight,
    status: TicketChatMessageStatus,
    content: string,
    code?: string,
  ): void {
    this.transaction(() => {
      this.db
        .prepare(
          "UPDATE turns SET reply=?,status=?,errorCode=? WHERE sessionId=? AND requestId=? AND status='running'",
        )
        .run(
          content.slice(0, LIMIT.reply),
          status,
          code ?? null,
          flight.sessionId,
          flight.requestId,
        );
      this.db.prepare("UPDATE sessions SET updatedAt=? WHERE id=?").run(now(), flight.sessionId);
    });
  }

  stop(raw: unknown): TicketChatView {
    const value = record(raw);
    const session = this.session(value);
    const requested = id(value.requestId);
    const flight = this.flights.get(session.id);
    if (flight && !flight.controller.signal.aborted && requested === flight.requestId) {
      this.finish(flight, "stopped", flight.text);
      flight.controller.abort();
    }
    return this.get(raw);
  }

  rename(raw: unknown): TicketChatView {
    const session = this.session(raw);
    const title = text(record(raw).title, 100, "会话名称为空或超出长度限制", true);
    this.db
      .prepare("UPDATE sessions SET title=?,updatedAt=? WHERE id=?")
      .run(title, now(), session.id);
    return this.get(raw);
  }

  remove(raw: unknown): { ok: true } {
    const session = this.session(raw);
    const flight = this.flights.get(session.id);
    if (flight && !flight.controller.signal.aborted)
      throw new TypedError("E_CONFLICT", "请先停止正在生成的回复");
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(session.id);
    return { ok: true };
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const flights = [...this.flights.values()];
    for (const flight of flights) {
      if (flight.controller.signal.aborted) continue;
      try {
        this.finish(flight, "stopped", flight.text);
      } catch {
        /* On restart any unclosed running row is marked stopped; never restart it. */
      } finally {
        flight.controller.abort();
      }
    }
    await Promise.allSettled(flights.map((flight) => flight.done));
    this.db.close();
  }
}

export function registerTicketChatHandlers(ipc: IpcMainHandlePort, chat: TicketChatService): void {
  ipc.handle(TICKET_CHAT_CHANNELS.models, () => chat.models());
  ipc.handle(TICKET_CHAT_CHANNELS.list, (_event, raw) => chat.list(raw));
  ipc.handle(TICKET_CHAT_CHANNELS.create, (_event, raw) => chat.create(raw));
  ipc.handle(TICKET_CHAT_CHANNELS.get, (_event, raw) => chat.get(raw));
  ipc.handle(TICKET_CHAT_CHANNELS.start, (_event, raw) => chat.start(raw));
  ipc.handle(TICKET_CHAT_CHANNELS.stop, (_event, raw) => chat.stop(raw));
  ipc.handle(TICKET_CHAT_CHANNELS.rename, (_event, raw) => chat.rename(raw));
  ipc.handle(TICKET_CHAT_CHANNELS.remove, (_event, raw) => chat.remove(raw));
}
