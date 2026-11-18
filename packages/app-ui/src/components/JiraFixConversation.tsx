import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ConversationChange,
  ConversationListPage,
  ConversationMode,
  ConversationReceipt,
  ConversationTurn,
  ConversationView,
} from "@jira/shared-ipc";
import type { fixApi } from "../bridge";

type Api = Pick<
  ReturnType<typeof fixApi>,
  "chatList" | "chatGet" | "chatCreate" | "chatSend" | "chatArchive"
>;
type Props = { api: Api; taskId: string };
const unique = <T,>(rows: T[], id: (x: T) => string) => [
  ...new Map(rows.map((r) => [id(r), r])).values(),
];
const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function JiraFixConversation({ api, taskId }: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <section aria-label={t("fix.chat.title")}>
      <button
        type="button"
        aria-expanded={open}
        data-testid="fix-chat-open"
        onClick={() => setOpen(!open)}
      >
        {t(open ? "fix.chat.close" : "fix.chat.open")}
      </button>
      {open && <Conversations key={taskId} api={api} taskId={taskId} />}
    </section>
  );
}

function Conversations({ api, taskId }: Props) {
  const { t } = useTranslation();
  const [list, setList] = useState<ConversationListPage>(),
    [id, select] = useState(""),
    [mode, setMode] = useState<ConversationMode>("evidence");
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [refresh, setRefresh] = useState(0);
  const flight = useRef(false),
    read = useRef(0),
    createAttempt = useRef<{ mode: ConversationMode; commandId: string }>();
  const load = useCallback(
    async (before?: number) => {
      const token = ++read.current;
      try {
        const data = await api.chatList({ taskId, limit: 20, ...(before ? { before } : {}) });
        if (
          !Array.isArray(data.sessions) ||
          data.sessions.some((c) => c.taskId !== taskId || !c.conversationId)
        )
          throw Error(t("fix.chat.mismatch"));
        if (read.current === token) {
          setList((old) =>
            before
              ? {
                  ...data,
                  sessions: unique(
                    [...(old?.sessions ?? []), ...data.sessions],
                    (c) => c.conversationId,
                  ),
                }
              : data,
          );
          setError("");
        }
      } catch (e) {
        if (read.current === token) setError(describe(e));
      }
    },
    [api, taskId, t],
  );
  useEffect(() => {
    void load();
    return () => {
      ++read.current;
    };
  }, [load, refresh]);
  async function create() {
    if (flight.current) return;
    flight.current = true;
    setBusy(true);
    setError("");
    if (createAttempt.current?.mode !== mode)
      createAttempt.current = { mode, commandId: crypto.randomUUID() };
    const { commandId } = createAttempt.current;
    try {
      const r = await api.chatCreate({ taskId, commandId, mode });
      if (r.commandId !== commandId || !r.conversationId) throw Error(t("fix.chat.mismatch"));
      createAttempt.current = undefined;
      select(r.conversationId);
      setRefresh((n) => n + 1);
    } catch (e) {
      setError(describe(e));
    } finally {
      flight.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="task-automation">
      <h4>{t("fix.chat.title")}</h4>
      <p className="muted">{t("fix.chat.scope")}</p>
      <label>
        {t("fix.chat.mode")}{" "}
        <select
          disabled={busy}
          value={mode}
          onChange={(e) => setMode(e.target.value as ConversationMode)}
        >
          <option value="evidence">{t("fix.chat.evidence")}</option>
          <option value="local-model">{t("fix.chat.local-model")}</option>
        </select>
      </label>{" "}
      <button
        type="button"
        disabled={busy}
        data-testid="fix-chat-create"
        onClick={() => void create()}
      >
        {t("fix.chat.create")}
      </button>{" "}
      <button type="button" data-testid="fix-chat-refresh" onClick={() => setRefresh((n) => n + 1)}>
        {t("fix.chat.refresh")}
      </button>
      {mode === "local-model" && <p>{t("fix.chat.modelNotice")}</p>}
      {error && <p role="alert">{error}</p>}
      <nav aria-label={t("fix.chat.sessions")}>
        {list && !list.sessions.length && <p>{t("fix.chat.empty")}</p>}
        {list?.sessions.map((s) => (
          <button
            type="button"
            key={s.conversationId}
            aria-current={id === s.conversationId}
            data-testid={"fix-chat-select-" + s.conversationId}
            onClick={() => select(s.conversationId)}
          >
            {s.ticketKey} · {s.conversationId} · {t("fix.chat." + s.mode)}{" "}
            {s.archived ? t("fix.chat.archived") : ""}
          </button>
        ))}
        {list?.nextBefore !== undefined && (
          <button type="button" onClick={() => void load(list.nextBefore)}>
            {t("fix.chat.moreSessions")}
          </button>
        )}
      </nav>
      {id ? (
        <Thread
          key={id}
          api={api}
          taskId={taskId}
          id={id}
          refresh={refresh}
          changed={() => setRefresh((n) => n + 1)}
        />
      ) : (
        <p className="muted">{t("fix.chat.select")}</p>
      )}
    </div>
  );
}

function Thread({
  api,
  taskId,
  id,
  refresh,
  changed,
}: Props & { id: string; refresh: number; changed: () => void }) {
  const { t } = useTranslation();
  const [view, setView] = useState<ConversationView>(),
    [error, setError] = useState(""),
    [readError, setReadError] = useState("");
  const [question, setQuestion] = useState(""),
    [consentRevision, setConsent] = useState<number>(),
    [busy, setBusy] = useState(false);
  const reading = useRef(0);
  const generation = useRef(0),
    flight = useRef(false),
    attempt = useRef<{ signature: string; commandId: string }>();
  const load = useCallback(
    async (before?: number) => {
      const token = ++generation.current;
      reading.current++;
      try {
        const v = await api.chatGet({
          conversationId: id,
          limit: 20,
          ...(before ? { before } : {}),
        });
        if (
          v.session?.conversationId !== id ||
          v.session.taskId !== taskId ||
          !Number.isSafeInteger(v.session.revision) ||
          !Array.isArray(v.turns)
        )
          throw Error(t("fix.chat.mismatch"));
        if (token === generation.current) {
          setView((prev) => {
            if (prev && prev.session.revision > v.session.revision) return prev;
            if (!prev) return v;
            // Turns are append-only, but the last running row can settle. Keep paged-in
            // history and accept the newest status rather than discarding old rows on polls.
            const turns = unique([...prev.turns, ...v.turns], (row) => row.turnId).sort(
              (a, b) => a.seq - b.seq,
            );
            // An idle client can miss more than one page; retain a real "before" cursor
            // at the newest gap until that range has been read (turn sequences start at 1).
            const missing = turns
              .filter((row, i) => row.seq > (i ? turns[i - 1].seq : 0) + 1)
              .at(-1);
            return {
              ...v,
              session: before ? prev.session : v.session,
              turns,
              nextBefore: missing?.seq,
            };
          });
          setReadError("");
        }
      } catch (e) {
        if (token === generation.current) setReadError(describe(e));
      } finally {
        reading.current--;
      }
    },
    [api, id, taskId, t],
  );
  useEffect(() => {
    void load();
    return () => {
      ++generation.current;
    };
  }, [load, refresh]);
  // A turn can start and finish on another client between two reads. Idle is not terminal.
  // Read only while mounted, one poll at a time. Archived threads are immutable.
  const archived = view?.session.archived,
    active = !!view?.session.activeTurnId;
  useEffect(() => {
    if (archived) return;
    let alive = true,
      timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (!flight.current && !reading.current) await load();
      if (alive) timer = setTimeout(() => void poll(), active ? 600 : 1800);
    };
    timer = setTimeout(() => void poll(), active ? 600 : 1800);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [load, archived, active]);
  const session = view?.session,
    consent = !!session && consentRevision === session.revision;
  const usable = !!session && !readError && !busy && !session.archived && !session.activeTurnId;
  async function mutate(op: "send" | "archive") {
    if (!session || !usable || flight.current) return;
    const useHistory = session.requiresHistory;
    if (op === "send" && (!question.trim() || (useHistory && !consent))) return;
    const expectedRevision = session.revision;
    const signature = JSON.stringify([
      op,
      id,
      expectedRevision,
      op === "send" ? [question, useHistory] : null,
    ]);
    if (attempt.current?.signature !== signature)
      attempt.current = { signature, commandId: crypto.randomUUID() };
    const req: ConversationChange = {
      conversationId: id,
      expectedRevision,
      commandId: attempt.current.commandId,
    };
    flight.current = true;
    setBusy(true);
    setError("");
    try {
      const r: ConversationReceipt =
        op === "archive"
          ? await api.chatArchive(req)
          : await api.chatSend({ ...req, question, ...(useHistory ? { useHistory: true } : {}) });
      if (r.conversationId !== id || r.commandId !== req.commandId)
        throw Error(t("fix.chat.mismatch"));
      attempt.current = undefined;
      if (op === "send") setQuestion("");
    } catch (e) {
      setError(describe(e));
    } finally {
      // A conflict refreshes facts; it must never apply a new revision to a previous decision.
      setConsent(undefined);
      await load();
      changed();
      setBusy(false);
      flight.current = false;
    }
  }
  return (
    <section aria-label={t("fix.chat.turns")}>
      <p>
        <code data-testid="fix-chat-id">{id}</code>
        {session && (
          <>
            {" "}
            · {t("fix.chat.revision", { revision: session.revision })} ·{" "}
            {t("fix.chat." + session.mode)}
          </>
        )}
      </p>
      {(readError || error) && <p role="alert">{readError || error}</p>}
      {view?.nextBefore !== undefined && (
        <button
          type="button"
          data-testid="fix-chat-earlier"
          onClick={() => void load(view.nextBefore)}
        >
          {t("fix.chat.earlier")}
        </button>
      )}
      <ol data-testid="fix-chat-turns">
        {view?.turns.map((turn) => (
          <Turn key={turn.turnId} turn={turn} />
        ))}
      </ol>
      {session?.archived ? (
        <p data-testid="fix-chat-archived">{t("fix.chat.archived")}</p>
      ) : (
        session && (
          <>
            <label>
              {t("fix.chat.question")}{" "}
              <textarea
                data-testid="fix-chat-question"
                disabled={!usable}
                value={question}
                maxLength={2048}
                onChange={(e) => setQuestion(e.target.value)}
              />
            </label>
            {session.requiresHistory && (
              <label>
                <input
                  data-testid="fix-chat-history"
                  type="checkbox"
                  disabled={!usable}
                  checked={consent}
                  onChange={(e) => setConsent(e.target.checked ? session.revision : undefined)}
                />
                {t("fix.chat.history")}
              </label>
            )}
            <button
              type="button"
              data-testid="fix-chat-send"
              disabled={!usable || !question.trim() || (session.requiresHistory && !consent)}
              onClick={() => void mutate("send")}
            >
              {t("fix.chat.send")}
            </button>{" "}
            <button
              type="button"
              data-testid="fix-chat-archive"
              disabled={!usable}
              onClick={() => void mutate("archive")}
            >
              {t("fix.chat.archive")}
            </button>
          </>
        )
      )}
    </section>
  );
}
function Turn({ turn }: { turn: ConversationTurn }) {
  const { t } = useTranslation(),
    answer = turn.answer;
  return (
    <li data-testid={"fix-chat-turn-" + turn.seq}>
      <b>
        #{turn.seq} · {t("fix.chat." + turn.status)}
      </b>
      {turn.taskRevision !== undefined && (
        <small>{t("fix.chat.taskRevision", { revision: turn.taskRevision })}</small>
      )}
      <p>{turn.question}</p>
      {turn.error && <p>{turn.error}</p>}
      {answer && (
        <>
          <p style={{ whiteSpace: "pre-wrap" }}>{answer.text}</p>
          {!!answer.citations?.length && (
            <details>
              <summary>{t("fix.chat.citations")}</summary>
              <ul>
                {answer.citations.map((c, i) => (
                  <li key={i}>
                    {c.kind} · <code>{c.id}</code> · SHA-256: <code>{c.sha256}</code>
                    {c.quote && <blockquote>{c.quote}</blockquote>}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {answer.suggestedStage && (
            <p data-testid="fix-chat-projection">
              {t("fix.chat.projection", { stage: t("fix.write.stage." + answer.suggestedStage) })}
            </p>
          )}
        </>
      )}
    </li>
  );
}
