import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  FIX_WRITE_STAGES,
  type FixWritePlan,
  type FixWriteStage,
  type FixWriteStatus,
} from "@jira/shared-ipc";
import type { fixApi } from "../bridge";
import { StatusBadge } from "./StatusBadge";

type Api = Pick<ReturnType<typeof fixApi>, "writePlan" | "writeExecute" | "writeStatus">;
const sha256 = /^[a-f0-9]{64}$/;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Keep preview and execution separate. Expiry, a newer revision or an unknown effect invalidates the button. */
function completePreview(p: FixWritePlan) {
  if (
    !p.canExecute ||
    p.blockers.length !== 0 ||
    !p.intentHash ||
    !sha256.test(p.intentHash) ||
    !Number.isSafeInteger(p.revision) ||
    p.revision < 1 ||
    !p.actions.length ||
    p.actions.some((action) => !action.trim()) ||
    !p.expiresAt ||
    !(Date.parse(p.expiresAt) > Date.now())
  )
    return false;
  if (p.stage === "repair")
    return (
      !!p.patch && sha256.test(p.patch.sha256) && !!p.patch.diff.trim() && p.patch.files.length > 0
    );
  return p.stage !== "deliver" || p.actions.length >= 3;
}

export function JiraFixWriteReview({ api, taskId }: { api: Api; taskId: string }) {
  const [open, setOpen] = useState(false);
  const { t } = useTranslation();
  return (
    <section aria-label={t("fix.write.title")}>
      <button
        type="button"
        data-testid="fix-write-open"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {t(open ? "fix.write.close" : "fix.write.open")}
      </button>
      {open && <WriteInspector key={taskId} api={api} taskId={taskId} />}
    </section>
  );
}

function WriteInspector({ api, taskId }: { api: Api; taskId: string }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<FixWriteStatus>();
  const [plan, setPlan] = useState<FixWritePlan>();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [statusError, setStatusError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [now, setNow] = useState(Date.now);
  const inFlight = useRef(false);
  const attempt = useRef<{ identity: string; commandId: string }>();
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const updated = await api.writeStatus(taskId);
        if (
          updated?.taskId !== taskId ||
          updated.schemaVersion !== 1 ||
          !Array.isArray(updated.receipts) ||
          !Array.isArray(updated.blockers)
        )
          throw new Error(t("fix.incompatible"));
        if (alive) {
          setStatus((previous) =>
            previous && previous.revision > updated.revision ? previous : updated,
          );
          setStatusError("");
        }
        // A read may probe an unknown external write. Do not continually probe an ambiguous outcome.
        if (updated.receipts.some((r) => r.status === "outcome_unknown")) return;
      } catch (err) {
        if (alive) setStatusError(msg(err));
        if ((err as { detail?: string })?.detail !== "host_unavailable") return;
      } finally {
        if (alive) setNow(Date.now());
      }
      if (alive) timer = setTimeout(() => void read(), 1000);
    };
    void read();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [api, taskId, refresh, t]);

  async function preview(stage: FixWriteStage) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setPlan(undefined);
    setActionError("");
    try {
      const next = await api.writePlan(taskId, stage);
      if (
        next?.taskId !== taskId ||
        next.stage !== stage ||
        next.schemaVersion !== 1 ||
        !Array.isArray(next.actions) ||
        next.actions.some((x) => typeof x !== "string") ||
        !Array.isArray(next.blockers) ||
        next.blockers.some((x) => typeof x !== "string") ||
        (next.scope !== undefined &&
          (!Array.isArray(next.scope) || next.scope.some((x) => typeof x !== "string"))) ||
        (next.patch !== undefined &&
          (!next.patch ||
            typeof next.patch.diff !== "string" ||
            typeof next.patch.sha256 !== "string" ||
            !Array.isArray(next.patch.files) ||
            next.patch.files.some((x) => typeof x !== "string")))
      )
        throw new Error(t("fix.incompatible"));
      setPlan(next);
      setNow(Date.now());
      setRefresh((value) => value + 1);
    } catch (err) {
      setActionError(msg(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  const unknown = status?.receipts.some((r) => r.status === "outcome_unknown");
  const usable =
    !!plan &&
    !!status &&
    !statusError &&
    !status.blockers.length &&
    !unknown &&
    status.revision === plan.revision &&
    completePreview(plan) &&
    (!plan.expiresAt || Date.parse(plan.expiresAt) > now);

  async function execute() {
    if (!plan || !usable || !completePreview(plan) || inFlight.current) return;
    const identity = JSON.stringify([taskId, plan.stage, plan.revision, plan.intentHash]);
    if (attempt.current?.identity !== identity)
      attempt.current = { identity, commandId: crypto.randomUUID() };
    inFlight.current = true;
    setBusy(true);
    setActionError("");
    try {
      // A render click cannot manufacture attestation or infer a successful write from acceptance.
      const result = await api.writeExecute({
        taskId,
        stage: plan.stage,
        expectedRevision: plan.revision,
        intentHash: plan.intentHash!,
        commandId: attempt.current.commandId,
      });
      if (result?.taskId !== taskId) throw new Error(t("fix.incompatible"));
    } catch (err) {
      setActionError(t("fix.write.notConfirmed") + ": " + msg(err));
    } finally {
      setPlan(undefined);
      setRefresh((value) => value + 1);
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="task-automation">
      <h4>{t("fix.write.title")}</h4>
      <p className="muted">{t("fix.write.boundary")}</p>
      <div>
        {FIX_WRITE_STAGES.map((stage) => (
          <button
            type="button"
            key={stage}
            disabled={busy}
            data-testid={"fix-write-plan-" + stage}
            onClick={() => void preview(stage)}
          >
            {t("fix.write.preview." + stage)}
          </button>
        ))}
      </div>
      {actionError && (
        <p role="alert" className="error-message">
          {actionError}
        </p>
      )}
      {plan && (
        <section aria-label={t("fix.write.plan")} data-testid="fix-write-plan">
          <h4>
            {t("fix.write.plan")} · {plan.ticketKey} · {t("fix.write.stage." + plan.stage)}
          </h4>
          <p>
            {t("fix.revision")}: {plan.revision}
            {plan.intentHash && (
              <>
                {" "}
                · SHA-256: <code>{plan.intentHash}</code>
              </>
            )}
          </p>
          {plan.expiresAt && (
            <p>
              {t("fix.expires")}: {plan.expiresAt}
            </p>
          )}
          <p>
            <strong>{t("fix.write.effects." + plan.stage)}</strong>
          </p>
          {plan.scope?.length ? (
            <ul>
              {plan.scope.map((value, i) => (
                <li key={i}>{value}</li>
              ))}
            </ul>
          ) : null}
          <ol>
            {plan.actions.map((action, i) => (
              <li key={i} style={{ whiteSpace: "pre-wrap" }}>
                {action}
              </li>
            ))}
          </ol>
          {plan.patch && (
            <>
              <h4>
                {t("fix.write.diff")} · <code>{plan.patch.sha256}</code>
              </h4>
              <ul>
                {plan.patch.files.map((file) => (
                  <li key={file}>
                    <code>{file}</code>
                  </li>
                ))}
              </ul>
              <pre className="fix-report" data-testid="fix-write-diff">
                {plan.patch.diff}
              </pre>
            </>
          )}
          {!usable && (
            <div className="error-message" data-testid="fix-write-blockers">
              {plan.blockers.map((reason, i) => (
                <p key={i}>{reason}</p>
              ))}
              {!plan.blockers.length && <p>{t("fix.write.unavailable")}</p>}
            </div>
          )}
          <button
            type="button"
            data-testid="fix-write-execute"
            disabled={!usable || busy}
            onClick={() => void execute()}
          >
            {t("fix.write.request." + plan.stage)}
          </button>
        </section>
      )}
      <h4>{t("fix.write.receipts")}</h4>
      <button type="button" onClick={() => setRefresh((x) => x + 1)}>
        {t("fix.write.refresh")}
      </button>
      {statusError && (
        <p className="error-message" role="alert">
          {statusError}
        </p>
      )}
      {status && (
        <div data-testid="fix-write-status">
          <p>
            {status.phase} · {t("fix.revision")}: {status.revision}
          </p>
          {status.blockers.map((reason, i) => (
            <p className="error-message" key={i}>
              {reason}
            </p>
          ))}
          {!status.receipts.length && <p className="muted">{t("fix.write.empty")}</p>}
          <ol>
            {status.receipts.map((r) => (
              <li key={r.id}>
                {t("fix.write.stage." + r.stage)} · <strong>{r.effect}</strong>{" "}
                <StatusBadge
                  tone={
                    r.status === "completed"
                      ? "green"
                      : r.status === "outcome_unknown"
                        ? "red"
                        : "gray"
                  }
                  text={t("fix.write.status." + r.status)}
                />{" "}
                {r.summary} · {r.at} · <code>{r.id}</code>
              </li>
            ))}
          </ol>
          {unknown && (
            <p className="error-message" data-testid="fix-write-unknown">
              {t("fix.write.unknown")}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
