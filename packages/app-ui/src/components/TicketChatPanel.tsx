import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  TICKET_CHAT_MAX_PROMPT,
  type TicketChatModels,
  type TicketChatSession,
  type TicketChatView,
} from "@jira/shared-ipc";
import type { IpcBridge } from "../bridge";
import { ticketChatApi, TicketChatError } from "../ticket-chat-api";
import { RichText } from "./RichText";

const POLL_MS = 450;
type ChatApi = ReturnType<typeof ticketChatApi>;

interface Props {
  bridge: IpcBridge;
  ticketKey?: string;
  connectionsRevision?: number;
  onClose: () => void;
}

export function TicketChatPanel({ bridge, ticketKey, connectionsRevision = 0, onClose }: Props) {
  const { t } = useTranslation();
  const titleId = useId();
  const api = useMemo(() => ticketChatApi(bridge), [bridge]);
  const [manualTicket, setManualTicket] = useState("");
  const [ticketInput, setTicketInput] = useState("");
  const [invalidKey, setInvalidKey] = useState(false);
  const [modelResult, setModelResult] = useState<{ api: ChatApi; data?: TicketChatModels }>();
  const [modelRefresh, setModelRefresh] = useState(0);
  const [chosenProfile, setChosenProfile] = useState("");
  const activeTicket = ticketKey?.trim().toUpperCase() || manualTicket;
  const currentModels = modelResult?.api === api ? modelResult : undefined;
  const models = currentModels?.data;
  const profile =
    models?.models.find((item) => item.id === chosenProfile) ??
    models?.models.find((item) => item.id === models.selectedId) ??
    models?.models[0];

  useEffect(() => {
    let active = true;
    void api.models().then(
      (data) => {
        if (active) setModelResult({ api, data });
      },
      () => {
        if (active) setModelResult({ api });
      },
    );
    return () => {
      active = false;
    };
  }, [api, connectionsRevision, modelRefresh]);

  return (
    <section className="ticket-chat-panel" aria-labelledby={titleId}>
      <header className="ticket-chat-header">
        <div className="ticket-chat-row ticket-chat-heading">
          <h2 id={titleId}>{t("ticketChat.title")}</h2>
          <button
            type="button"
            className="icon-button"
            aria-label={t("ticketChat.close")}
            onClick={onClose}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
        {ticketKey ? (
          <strong>{activeTicket}</strong>
        ) : (
          <form
            className="ticket-chat-row"
            onSubmit={(event) => {
              event.preventDefault();
              const key = ticketInput.trim().toUpperCase();
              if (!/^[A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,19}$/.test(key)) {
                setInvalidKey(true);
                return;
              }
              setManualTicket(key);
              setTicketInput(key);
              setInvalidKey(false);
            }}
          >
            <input
              aria-label={t("ticketChat.ticketKey")}
              aria-invalid={invalidKey}
              maxLength={71}
              placeholder="PROJECT-123"
              value={ticketInput}
              onChange={(event) => {
                setTicketInput(event.target.value);
                setInvalidKey(false);
              }}
            />
            <button type="submit">{t("ticketChat.useTicket")}</button>
          </form>
        )}
        {invalidKey && !ticketKey && <p role="alert">{t("ticketChat.invalidTicket")}</p>}
        {!ticketKey && activeTicket && <strong>{activeTicket}</strong>}
        <div className="ticket-chat-row">
          <select
            aria-label={t("ticketChat.provider")}
            value={profile?.id ?? ""}
            disabled={!profile}
            onChange={(event) => setChosenProfile(event.target.value)}
          >
            {!profile && (
              <option value="">
                {t(currentModels ? "ticketChat.noProvider" : "ticketChat.loading")}
              </option>
            )}
            {models?.models.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name} · {item.model}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => {
              setModelResult(undefined);
              setModelRefresh((value) => value + 1);
            }}
          >
            {t("ticketChat.refreshProviders")}
          </button>
        </div>
        {currentModels && !models && <p role="alert">{t("ticketChat.modelsError")}</p>}
        {models && !profile && <p className="muted">{t("ticketChat.settingsGuidance")}</p>}
      </header>
      {activeTicket ? (
        <TicketSessions
          key={activeTicket}
          api={api}
          ticketKey={activeTicket}
          profileId={profile?.id}
        />
      ) : (
        <div className="ticket-chat-empty muted">{t("ticketChat.pickTicket")}</div>
      )}
    </section>
  );
}

function TicketSessions({
  api,
  ticketKey,
  profileId,
}: {
  api: ChatApi;
  ticketKey: string;
  profileId?: string;
}) {
  const { t } = useTranslation();
  const [sessions, setSessions] = useState<TicketChatSession[]>();
  const [selected, setSelected] = useState<{ id: string; initial?: TicketChatView }>();
  const [listError, setListError] = useState(false);
  const [reload, setReload] = useState(0);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string>();
  const createLock = useRef(false);

  useEffect(() => {
    let active = true;
    void api.list(ticketKey).then(
      (next) => {
        if (!active) return;
        setSessions(next);
        setSelected((previous) =>
          previous && next.some((item) => item.id === previous.id)
            ? previous
            : next[0] && { id: next[0].id },
        );
      },
      () => {
        if (active) setListError(true);
      },
    );
    return () => {
      active = false;
    };
  }, [api, ticketKey, reload]);

  function updateSession(session: TicketChatSession) {
    setSessions((previous) =>
      [session, ...(previous ?? []).filter((item) => item.id !== session.id)].sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt),
      ),
    );
  }

  async function create() {
    if (createLock.current || !sessions) return;
    createLock.current = true;
    setCreating(true);
    setCreateError(undefined);
    try {
      const next = await api.create(ticketKey);
      updateSession(next.session);
      setSelected({ id: next.session.id, initial: next });
    } catch (error) {
      setCreateError(chatErrorKey(error, "ticketChat.createError"));
    } finally {
      createLock.current = false;
      setCreating(false);
    }
  }

  return (
    <>
      <div className="ticket-chat-history">
        <div className="ticket-chat-row">
          <select
            aria-label={t("ticketChat.history")}
            value={selected?.id ?? ""}
            disabled={!sessions?.length || creating}
            onChange={(event) => {
              setCreateError(undefined);
              setSelected({ id: event.target.value });
            }}
          >
            {!selected && <option value="">{t("ticketChat.noHistory")}</option>}
            {sessions?.map((item) => (
              <option key={item.id} value={item.id}>
                {item.title || t("ticketChat.new")}
              </option>
            ))}
          </select>
          <button type="button" disabled={!sessions || creating} onClick={() => void create()}>
            {t("ticketChat.new")}
          </button>
        </div>
        {listError && (
          <p role="alert">
            {t("ticketChat.listError")}{" "}
            <button
              type="button"
              onClick={() => {
                setListError(false);
                setReload((value) => value + 1);
              }}
            >
              {t("ticketChat.retry")}
            </button>
          </p>
        )}
        {createError && <p role="alert">{t(createError)}</p>}
      </div>
      {selected ? (
        <TicketSession
          key={selected.id}
          api={api}
          ticketKey={ticketKey}
          sessionId={selected.id}
          initial={selected.initial}
          profileId={profileId}
          onUpdate={updateSession}
          onRemove={() => {
            const fallback = sessions?.find((item) => item.id !== selected.id);
            setSessions((previous) => previous?.filter((item) => item.id !== selected.id));
            setSelected((previous) =>
              previous?.id === selected.id ? fallback && { id: fallback.id } : previous,
            );
          }}
        />
      ) : (
        <div className="ticket-chat-empty muted">
          {sessions ? t("ticketChat.emptyHistory") : !listError && t("ticketChat.loading")}
        </div>
      )}
    </>
  );
}

function TicketSession({
  api,
  ticketKey,
  sessionId,
  initial,
  profileId,
  onUpdate,
  onRemove,
}: {
  api: ChatApi;
  ticketKey: string;
  sessionId: string;
  initial?: TicketChatView;
  profileId?: string;
  onUpdate: (session: TicketChatSession) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const [view, setView] = useState(initial);
  const [draft, setDraft] = useState("");
  const [override, setOverride] = useState("");
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [edit, setEdit] = useState<"rename" | "remove">();
  const [title, setTitle] = useState("");
  const writeLock = useRef(false);
  const attempt = useRef<{ requestId: string; signature: string }>();
  const transcript = useRef<HTMLDivElement>(null);
  const followTail = useRef(true);
  const identity = useMemo(() => ({ ticketKey, sessionId }), [ticketKey, sessionId]);
  const runningMessage = view?.messages.find(
    (message) => message.role === "assistant" && message.status === "running",
  );
  const running = Boolean(runningMessage);
  const needsInitial = !view;
  const canSend = Boolean(view && profileId && draft.trim() && !running && !busy && !edit);

  useEffect(() => {
    if (readError || busy || (!needsInitial && !running)) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function get() {
      try {
        const next = await api.get(identity);
        if (!active || writeLock.current) return;
        setView(next);
        if (next.messages.some((message) => message.status === "running")) {
          timer = setTimeout(() => void get(), POLL_MS);
        }
      } catch (error) {
        if (active && !writeLock.current) setReadError(chatErrorKey(error, "ticketChat.readError"));
      }
    }
    if (needsInitial) void get();
    else timer = setTimeout(() => void get(), POLL_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [api, identity, needsInitial, running, busy, readError]);

  useEffect(() => {
    const node = transcript.current;
    if (node && followTail.current) node.scrollTop = node.scrollHeight;
  }, [view]);

  async function mutate(errorKey: string, action: () => Promise<void>) {
    if (writeLock.current) return;
    writeLock.current = true;
    setBusy(true);
    setActionError(undefined);
    try {
      await action();
      setReadError(undefined);
    } catch (error) {
      setActionError(chatErrorKey(error, errorKey));
    } finally {
      writeLock.current = false;
      setBusy(false);
    }
  }

  function accept(next: TicketChatView) {
    setView(next);
    onUpdate(next.session);
  }

  function send() {
    if (!canSend || !profileId) return;
    const content = draft.trim();
    const model = override.trim();
    const signature = JSON.stringify([profileId, model, content]);
    const requestId =
      attempt.current?.signature === signature ? attempt.current.requestId : crypto.randomUUID();
    attempt.current = { signature, requestId };
    void mutate("ticketChat.startError", async () => {
      const next = await api.start({
        ...identity,
        requestId,
        profileId,
        content,
        ...(model ? { model } : {}),
      });
      attempt.current = undefined;
      followTail.current = true;
      accept(next);
      setDraft("");
    });
  }

  return (
    <>
      {view && (
        <div className="ticket-chat-manage">
          {edit === "rename" ? (
            <form
              className="ticket-chat-row"
              onSubmit={(event) => {
                event.preventDefault();
                if (!title.trim()) return;
                void mutate("ticketChat.renameError", async () => {
                  accept(await api.rename({ ...identity, title: title.trim() }));
                  setEdit(undefined);
                });
              }}
            >
              <input
                aria-label={t("ticketChat.chatName")}
                value={title}
                maxLength={100}
                disabled={busy}
                onChange={(event) => setTitle(event.target.value)}
              />
              <button type="submit" disabled={busy || !title.trim()}>
                {t("ticketChat.save")}
              </button>
              <button type="button" disabled={busy} onClick={() => setEdit(undefined)}>
                {t("ticketChat.cancel")}
              </button>
            </form>
          ) : edit === "remove" ? (
            <>
              <p>{t("ticketChat.deletePrompt")}</p>
              <div className="ticket-chat-row">
                <button
                  type="button"
                  className="danger"
                  disabled={busy}
                  onClick={() => {
                    void mutate("ticketChat.removeError", async () => {
                      await api.remove(identity);
                      onRemove();
                    });
                  }}
                >
                  {t("ticketChat.confirmDelete")}
                </button>
                <button type="button" disabled={busy} onClick={() => setEdit(undefined)}>
                  {t("ticketChat.cancel")}
                </button>
              </div>
            </>
          ) : (
            <div className="ticket-chat-row">
              <button
                type="button"
                disabled={running || busy}
                onClick={() => {
                  setTitle(view.session.title);
                  setActionError(undefined);
                  setEdit("rename");
                }}
              >
                {t("ticketChat.rename")}
              </button>
              <button
                type="button"
                disabled={running || busy}
                onClick={() => {
                  setActionError(undefined);
                  setEdit("remove");
                }}
              >
                {t("ticketChat.delete")}
              </button>
            </div>
          )}
        </div>
      )}
      <div
        className="ticket-chat-transcript"
        ref={transcript}
        role="region"
        aria-label={t("ticketChat.transcript")}
        tabIndex={0}
        onScroll={(event) => {
          const node = event.currentTarget;
          followTail.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
        }}
      >
        {!view && !readError && (
          <p className="ticket-chat-empty muted">{t("ticketChat.loading")}</p>
        )}
        {view?.messages.length === 0 && (
          <p className="ticket-chat-empty muted">{t("ticketChat.emptyTranscript")}</p>
        )}
        {view?.messages.map((message) => (
          <article
            key={message.id}
            className={`ticket-chat-message ticket-chat-message--${message.role}`}
          >
            <div className="ticket-chat-message-label muted">
              {t(message.role === "user" ? "ticketChat.you" : "ticketChat.assistant")}
              {message.connectionName && <> · {message.connectionName}</>}
              {message.model && <> · {message.model}</>}
            </div>
            {message.role === "assistant" ? (
              message.content && <RichText format="markdown" value={message.content} emptyText="" />
            ) : (
              <div className="ticket-chat-user-text">{message.content}</div>
            )}
            {message.status === "running" && (
              <div className="muted" role="status">
                {t("ticketChat.running")}
              </div>
            )}
            {message.status === "stopped" && <div className="muted">{t("ticketChat.stopped")}</div>}
            {message.status === "failed" && (
              <div role="alert">
                {t(
                  chatErrorKey(new TicketChatError(message.errorCode), "ticketChat.responseError"),
                )}
              </div>
            )}
          </article>
        ))}
      </div>
      <form
        className="ticket-chat-composer"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        {readError && (
          <p role="alert">
            {t(readError)}{" "}
            <button type="button" onClick={() => setReadError(undefined)}>
              {t("ticketChat.retry")}
            </button>
          </p>
        )}
        {actionError && <p role="alert">{t(actionError)}</p>}
        <p className="muted">{t("ticketChat.privacy")}</p>
        <textarea
          aria-label={t("ticketChat.message")}
          placeholder={t("ticketChat.message")}
          rows={3}
          maxLength={TICKET_CHAT_MAX_PROMPT}
          value={draft}
          disabled={!view || busy}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing &&
              event.keyCode !== 229
            ) {
              event.preventDefault();
              if (!event.repeat) send();
            }
          }}
        />
        <div className="ticket-chat-row">
          <input
            aria-label={t("ticketChat.modelOverride")}
            placeholder={t("ticketChat.modelOverride")}
            value={override}
            maxLength={256}
            disabled={!profileId || busy}
            onChange={(event) => setOverride(event.target.value)}
          />
          {runningMessage ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const requestId = runningMessage.id.split(":")[0]!;
                void mutate("ticketChat.stopError", async () =>
                  accept(await api.stop({ ...identity, requestId })),
                );
              }}
            >
              {t("ticketChat.stop")}
            </button>
          ) : (
            <button type="submit" className="primary" disabled={!canSend}>
              {t("ticketChat.send")}
            </button>
          )}
        </div>
      </form>
    </>
  );
}

function chatErrorKey(error: unknown, fallback: string) {
  if (error instanceof TicketChatError) {
    if (error.code === "E_AUTH") return "ticketChat.authError";
    if (error.code === "E_PERMISSION") return "ticketChat.permissionError";
    if (error.code === "E_RATE_LIMIT") return "ticketChat.rateError";
    if (error.code === "E_TIMEOUT") return "ticketChat.timeoutError";
    if (error.code === "E_CONFLICT" && fallback === "ticketChat.createError")
      return "ticketChat.createConflict";
    if (error.code === "E_CONFLICT" && fallback === "ticketChat.startError")
      return "ticketChat.startConflict";
  }
  return fallback;
}
