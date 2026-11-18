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
import { StatusBadge } from "./StatusBadge";

const pollMs = 1_000;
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
  const [starting, setStarting] = useState(false);
  const command = useRef<string>();
  const inFlight = useRef(false);

  useEffect(() => {
    let open = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const list = await api.list(ticketKey);
        if (!Array.isArray(list)) throw new Error(t("fix.incompatible"));
        if (open) {
          setRows(list);
          setListError("");
        }
      } catch (err) {
        if (open) setListError(message(err));
      } finally {
        if (open) timer = setTimeout(() => void load(), pollMs);
      }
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
      const result = await api.start(ticketKey, command.current);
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
      {listError && <p className="error-message">{listError}</p>}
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
  useEffect(() => {
    let open = true;
    let timer: ReturnType<typeof setTimeout>;
    let history: FixEvent[] = [];
    let cursor = 0;
    const follow = async () => {
      try {
        const snapshot = await api.snapshot(taskId);
        if (!open) return;
        if (
          snapshot.taskId !== taskId ||
          !Number.isSafeInteger(snapshot.highWatermark) ||
          snapshot.highWatermark < cursor
        )
          throw new Error(t("fix.incompatible"));
        // Only publish a complete frame: events from later revisions wait for the next snapshot.
        while (cursor < snapshot.highWatermark) {
          const page = await api.events(taskId, cursor);
          if (!open) return;
          const pinned = pinFixEventPage(taskId, cursor, snapshot.highWatermark, page);
          history = history.concat(pinned.events);
          cursor = pinned.nextCursor;
        }
        setFrame({ snapshot, events: history });
        setError("");
        if (snapshot.phase !== "queued" && snapshot.phase !== "analyzing") return;
      } catch (err) {
        if (open) setError(message(err));
      }
      if (open) timer = setTimeout(() => void follow(), pollMs);
    };
    void follow();
    return () => {
      open = false;
      clearTimeout(timer);
    };
  }, [api, taskId, t]);
  const view = frame?.snapshot;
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
      {view && (
        <>
          <p>
            <span data-testid="fix-phase" data-phase={view.phase}>
              {t(`fix.phase.${view.phase}`)}
            </span>
            {" · "}
            {t("fix.watermark")}: <span data-testid="fix-watermark">{view.highWatermark}</span>
          </p>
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
        </>
      )}
    </section>
  );
}
