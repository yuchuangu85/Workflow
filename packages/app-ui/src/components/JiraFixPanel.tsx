import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  pinFixEventPage,
  type FixEvent,
  type FixSnapshot,
  type FixTaskSummary,
} from "@jira/shared-ipc";
import { fixApi, type IpcBridge } from "../bridge";
import { agentRunDisplay } from "../agent-run-api";
import { JiraFixConversation } from "./JiraFixConversation";
import { JiraFixWriteReview } from "./JiraFixWriteReview";
import { StatusBadge } from "./StatusBadge";

const pollMs = 1_000;
function temporaryDisconnect(err: unknown): boolean {
  const e = err as { code?: string; detail?: string } | undefined;
  return (
    e?.detail === "host_unavailable" &&
    ["E_NOT_FOUND", "E_SERVER", "E_TIMEOUT"].includes(e.code ?? "")
  );
}
function message(err: unknown): string {
  return agentRunDisplay(err instanceof Error ? err.message : String(err));
}

/** Lists host-owned analyses even when a different client started them. No render/effect can start one. */
export function JiraFixPanel({
  bridge,
  ticketKey,
}: {
  bridge: IpcBridge;
  ticketKey?: string;
}): JSX.Element {
  const { t } = useTranslation();
  const api = useMemo(() => fixApi(bridge), [bridge]);
  const [rows, setRows] = useState<FixTaskSummary[]>();
  const [selected, setSelected] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const [listError, setListError] = useState("");
  const [startError, setStartError] = useState("");
  const [review, setReview] = useState(false);
  const [starting, setStarting] = useState(false);
  const command = useRef<string>();
  const inFlight = useRef(false);

  useEffect(() => {
    let open = true;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    const load = async () => {
      try {
        const list = await api.list(ticketKey);
        if (!Array.isArray(list)) throw new Error(t("fix.incompatible"));
        if (open) {
          failures = 0;
          setRows(list);
          setListError("");
        }
      } catch (err) {
        if (open) setListError(message(err));
        if (!temporaryDisconnect(err)) return;
        failures++;
      }
      if (open)
        timer = setTimeout(() => void load(), Math.min(5000, pollMs * 2 ** Math.min(failures, 3)));
    };
    void load();
    return () => {
      open = false;
      clearTimeout(timer);
    };
  }, [api, ticketKey, refresh, t]);

  async function start(): Promise<void> {
    if (!ticketKey || inFlight.current) return;
    inFlight.current = true;
    setStarting(true);
    setStartError("");
    try {
      // Preserve the key if acceptance succeeded but its response was lost.
      command.current ??= crypto.randomUUID();
      const result = await api.start(ticketKey, command.current, review);
      if (!result?.taskId) throw new Error(t("fix.incompatible"));
      command.current = undefined;
      setSelected(result.taskId);
      setRefresh((value) => value + 1);
    } catch (err) {
      setStartError(message(err));
    } finally {
      inFlight.current = false;
      setStarting(false);
    }
  }

  return (
    <section className="card" aria-label={t("fix.title")} data-testid="fix-panel">
      <div className="card-heading-row">
        <h3>{t("fix.title")}</h3>
        {ticketKey && (
          <label>
            <input
              type="checkbox"
              data-testid="fix-review"
              checked={review}
              disabled={starting || command.current !== undefined}
              onChange={(e) => setReview(e.target.checked)}
            />
            {t("fix.review")}
          </label>
        )}
        {ticketKey && (
          <button
            type="button"
            data-testid="fix-start"
            disabled={starting}
            onClick={() => void start()}
          >
            {t(starting ? "fix.starting" : startError ? "fix.retry" : "fix.start")}
          </button>
        )}
      </div>
      <p className="muted">{t("fix.scope")}</p>
      {startError && (
        <p className="error-message" role="alert">
          {startError}
        </p>
      )}
      {listError && (
        <p className="error-message">
          {listError}{" "}
          <button type="button" onClick={() => setRefresh((n) => n + 1)}>
            {t("fix.reloadList")}
          </button>
        </p>
      )}
      {!listError && rows?.length === 0 && <p className="muted">{t("fix.empty")}</p>}
      {rows && rows.length > 0 && (
        <ul>
          {rows.map((row) => (
            <li key={row.taskId}>
              <button
                type="button"
                aria-pressed={selected === row.taskId}
                data-testid={`fix-open-${row.taskId}`}
                onClick={() => setSelected(row.taskId)}
              >
                {row.ticketKey} · {row.taskId}
              </button>{" "}
              <StatusBadge text={t(`fix.phase.${row.phase}`)} tone="gray" />{" "}
              <small>{row.updatedAt}</small>
            </li>
          ))}
        </ul>
      )}
      {selected && <FixDetail key={selected} api={api} taskId={selected} />}
    </section>
  );
}

function FixDetail({
  api,
  taskId,
}: {
  api: ReturnType<typeof fixApi>;
  taskId: string;
}): JSX.Element {
  const { t } = useTranslation();
  const [frame, setFrame] = useState<{ snapshot: FixSnapshot; events: FixEvent[] }>();
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const read = useRef({ events: [] as FixEvent[], cursor: 0 });
  const inFlight = useRef(false);
  const attempt = useRef<{ identity: string; commandId: string }>();
  useEffect(() => {
    let open = true;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    const readState = read.current;
    const follow = async () => {
      try {
        const snapshot = await api.snapshot(taskId);
        if (!open) return;
        if (
          snapshot.taskId !== taskId ||
          !Number.isSafeInteger(snapshot.highWatermark) ||
          snapshot.highWatermark < readState.cursor
        )
          throw new Error(t("fix.incompatible"));
        // Only publish a complete frame: events from later revisions wait for the next snapshot.
        while (readState.cursor < snapshot.highWatermark) {
          const page = await api.events(taskId, readState.cursor);
          if (!open) return;
          const pinned = pinFixEventPage(taskId, readState.cursor, snapshot.highWatermark, page);
          readState.events = readState.events.concat(pinned.events);
          readState.cursor = pinned.nextCursor;
        }
        setFrame({ snapshot, events: readState.events });
        failures = 0;
        setError("");
        if (
          !["queued", "analyzing", "needs_input", "needs_permission", "cancelling"].includes(
            snapshot.phase,
          )
        )
          return;
      } catch (err) {
        if (open) setError(message(err));
        if (!temporaryDisconnect(err)) return;
        failures++;
      }
      if (open)
        timer = setTimeout(
          () => void follow(),
          Math.min(5000, pollMs * 2 ** Math.min(failures, 3)),
        );
    };
    void follow();
    return () => {
      open = false;
      clearTimeout(timer);
    };
  }, [api, taskId, t, refresh]);
  const view = frame?.snapshot;
  const pending = view?.pending;
  const answerable =
    pending?.canRespond && (!pending.humanOnly || pending.confirmation === "owner-native");
  const expired = pending && !(Date.parse(pending.expiresAt) > Date.now());
  async function control(action: "cancel" | "answer" | "permit", decision?: boolean) {
    if (!view || busy || error || inFlight.current) return;
    if (
      action === "cancel"
        ? !view.canCancel
        : !pending ||
          !answerable ||
          expired ||
          (action === "answer" ? pending.kind !== "input" : pending.kind !== "permission")
    )
      return;
    const base = { taskId, expectedRevision: view.revision };
    const binding =
      pending && decision !== undefined
        ? {
            requestId: pending.requestId,
            requestRevision: pending.revision,
            intentHash: pending.intentHash,
            decision,
          }
        : undefined;
    const identity = JSON.stringify([action, base, binding]);
    if (attempt.current?.identity !== identity)
      attempt.current = { identity, commandId: crypto.randomUUID() };
    const commandId = attempt.current.commandId;
    inFlight.current = true;
    setBusy(true);
    setActionError("");
    try {
      if (action === "cancel") await api.cancel({ ...base, commandId });
      else if (binding) await api[action]({ ...base, ...binding, commandId });
      attempt.current = undefined;
    } catch (err) {
      setActionError(
        (err as { code?: string })?.code === "E_CONFLICT" ? t("fix.conflict") : message(err),
      );
    } finally {
      // A receipt is not completion. Refresh the host view; never replay with substituted versions.
      setFrame(undefined);
      setRefresh((n) => n + 1);
      inFlight.current = false;
      setBusy(false);
    }
  }
  return (
    <section aria-label={t("fix.details")}>
      <h4>
        {t("fix.details")} · <code data-testid="fix-task-id">{taskId}</code>
      </h4>
      {error && (
        <p role="alert" className="error-message">
          {error}
        </p>
      )}
      {actionError && (
        <p className="error-message" role="alert" data-testid="fix-control-error">
          {actionError}
        </p>
      )}
      {view && (
        <>
          <p>
            <span data-testid="fix-phase" data-phase={view.phase}>
              {t(`fix.phase.${view.phase}`)}
            </span>
            {" · "}
            {t("fix.revision")}: <span data-testid="fix-revision">{view.revision}</span>
            {" · "}
            {t("fix.watermark")}: <span data-testid="fix-watermark">{view.highWatermark}</span>
          </p>
          {pending && (
            <section data-testid="fix-pending" aria-label={t("fix.pending")}>
              <h4>{t(pending.kind === "permission" ? "fix.permission" : "fix.input")}</h4>
              <p>{pending.prompt}</p>
              <p className="muted">
                {t("fix.expires")}: {pending.expiresAt} ·{" "}
                {t("fix.confirmation." + pending.confirmation)}
              </p>
              <details>
                <summary>{t("fix.binding")}</summary>
                <code>
                  {pending.requestId} · r{pending.revision} · {pending.intentHash}
                </code>
              </details>
              {(!answerable || expired) && (
                <p>{t(expired ? "fix.expired" : "fix.cannotRespond")}</p>
              )}
              {[true, false].map((value) => {
                const action = pending.kind === "input" ? "answer" : "permit";
                const choice = value ? "yes" : "no";
                return (
                  <button
                    type="button"
                    key={choice}
                    data-testid={`fix-${action}-${choice}`}
                    disabled={busy || !!error || !answerable || expired}
                    onClick={() => void control(action, value)}
                  >
                    {t(`fix.${action}.${choice}`)}
                  </button>
                );
              })}
            </section>
          )}
          {view.canCancel && (
            <button
              type="button"
              disabled={busy || !!error}
              data-testid="fix-cancel"
              onClick={() => void control("cancel")}
            >
              {t("fix.cancel")}
            </button>
          )}
          {view.error && (
            <p className="error-message" role="alert" data-testid="fix-error">
              {view.error.code}: {view.error.message}
            </p>
          )}
          {view.summary && <p>{view.summary}</p>}
          {view.report && (
            <>
              <h4>{t("fix.report")}</h4>
              <pre className="fix-report" data-testid="fix-report">
                {view.report}
              </pre>
            </>
          )}
          {view.evidence.length > 0 && (
            <details data-testid="fix-evidence">
              <summary>{t("fix.evidence")}</summary>
              <ul>
                {view.evidence.map((item) => (
                  <li key={item.id}>
                    <code>
                      {item.id} · SHA-256: {item.sha256}
                    </code>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <details data-testid="fix-events">
            <summary>{t("fix.events")}</summary>
            <ol>
              {frame?.events.map((e) => (
                <li key={e.seq}>
                  #{e.seq} · {e.type} · {e.at}
                </li>
              ))}
            </ol>
          </details>
          <JiraFixConversation api={api} taskId={taskId} />
          <JiraFixWriteReview api={api} taskId={taskId} />
        </>
      )}
    </section>
  );
}
