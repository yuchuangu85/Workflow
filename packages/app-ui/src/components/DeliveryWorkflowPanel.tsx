import { Fragment, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TaskDeliveryEffect, TaskDeliveryPreview, TaskDeliveryReceipt, TaskDeliveryView, TaskReleaseObservation } from "@jira/shared-ipc";
import { taskApi, type IpcBridge } from "../bridge";

interface Props {
  bridge: IpcBridge;
  taskId: string;
  planId: string;
  workflow?: TaskDeliveryView;
  onRefresh: () => Promise<void>;
}

const phase4Effects = ["commit", "record", "comment"] as const;
const receiptFields = ["commitSha", "parent", "tree", "recordId", "recordSha256", "commentId", "bodySha256"] as const satisfies ReadonlyArray<keyof TaskDeliveryReceipt>;
const transitionReceiptFields = ["releaseId", "issueId", "previousStatusId", "statusId", "statusName", "testIssue"] as const satisfies ReadonlyArray<keyof TaskDeliveryReceipt>;
const observationChecks = ["targetReached", "jiraAcknowledged", "launcherLabel", "labelsPreserved", "syncToMain", "assigneePreserved", "commentVerified", "testIssueVerified"] as const satisfies ReadonlyArray<keyof TaskReleaseObservation>;

function needsReconcile(status?: string): boolean {
  return status === "unknown" || status === "partial";
}

export function DeliveryWorkflowPanel({ bridge, taskId, planId, workflow, onRefresh }: Props): JSX.Element {
  const { t } = useTranslation();
  const [ownerBridge, setOwnerBridge] = useState<IpcBridge>();
  const [template, setTemplate] = useState<"" | "current-project">("");
  const [preview, setPreview] = useState<TaskDeliveryPreview>();
  const [busy, setBusy] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [activeEffect, setActiveEffect] = useState<TaskDeliveryEffect>("commit");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const submitting = useRef(false);
  const mounted = useRef(false);
  const owner = ownerBridge === bridge;
  const task = taskApi(bridge);
  const matchesPlan = !workflow || workflow.planId === planId;
  const steps = matchesPlan ? workflow?.steps : undefined;
  const phase4Complete = phase4Effects.every((item) => steps?.[item]?.status === "completed");
  const hasUnconfirmed = phase4Effects.some((item) => needsReconcile(steps?.[item]?.status));

  useEffect(() => {
    mounted.current = true;
    let active = true;
    void bridge.invoke("protocol.version", {}).then((result) => {
      const protocol = result.data as { transport?: string; eventMode?: string } | undefined;
      // The owner is Electron in push mode; attached Electron hosts only proxy snapshots.
      if (active && result.ok && protocol?.transport === "electron" && protocol.eventMode === "push") {
        setOwnerBridge(bridge);
      }
    }).catch(() => undefined);
    return () => { active = false; mounted.current = false; };
  }, [bridge]);

  useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(() => {
      setPreview(undefined);
      setNotice("flow.delivery.expired");
    }, Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview]);

  function canPreview(effect: TaskDeliveryEffect): boolean {
    if (effect === "transition") return matchesPlan && phase4Complete && !steps?.transition;
    return matchesPlan && !steps?.[effect] && !hasUnconfirmed &&
      (effect === "commit" || steps?.commit?.status === "completed") &&
      (effect !== "comment" || (steps?.record?.status === "completed" && template === "current-project"));
  }

  async function run(effect: TaskDeliveryEffect, action: () => Promise<void>): Promise<void> {
    if (!owner || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setActiveEffect(effect);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  async function refreshDelivery(): Promise<void> {
    if (!mounted.current) return;
    await onRefresh();
    setNeedsRefresh(false);
  }

  function requestPreview(effect: TaskDeliveryEffect): void {
    if (needsRefresh || !canPreview(effect)) return;
    void run(effect, async () => {
      setPreview(undefined);
      const next = await task.deliveryPreview({ taskId, planId, effect,
        ...(effect === "comment" && template ? { template } : {}),
      });
      if (next.taskId !== taskId || next.planId !== planId || next.effect !== effect ||
          !next.intentHash || typeof next.reviewText !== "string" || !Number.isFinite(next.expiresAt)) {
        throw new Error(t("flow.delivery.invalidPreview"));
      }
      if (next.expiresAt <= Date.now()) setNotice("flow.delivery.expired");
      else setPreview(next);
    });
  }

  function requestApproval(review: TaskDeliveryPreview): void {
    const { effect, intentHash, expiresAt } = review;
    if (needsRefresh || !canPreview(effect) || expiresAt <= Date.now()) return;
    void run(effect, async () => {
      setPreview(undefined);
      const commandId = crypto.randomUUID();
      setNeedsRefresh(true);
      let result: { approved: boolean };
      try {
        result = await task.deliveryExecute({ taskId, planId, effect, intentHash, commandId });
      } catch (err) {
        // An IPC error is not proof that the effect did not happen.
        await refreshDelivery().catch(() => undefined);
        throw err;
      }
      if (result.approved) await refreshDelivery();
      else {
        setNeedsRefresh(false);
        setNotice("flow.delivery.declined");
      }
    });
  }

  function reconcile(effect: TaskDeliveryEffect): void {
    if (needsRefresh || !matchesPlan || !needsReconcile(steps?.[effect]?.status)) return;
    void run(effect, async () => {
      setPreview(undefined);
      const reconciled = await task.deliveryReconcile({ taskId, planId, effect });
      setNeedsRefresh(true);
      // Keep TaskView authoritative for receipts, including changes made by another owner action.
      await refreshDelivery();
      if (reconciled.planId !== planId) throw new Error(t("flow.delivery.planMismatch"));
    });
  }

  function feedback(transition: boolean): JSX.Element | null {
    if ((activeEffect === "transition") !== transition) return null;
    return (<>
      {error && <p className="error-message" role="alert">{error}</p>}
      {notice && <p role="status">{t(notice)}</p>}
      {needsRefresh && owner && <button type="button" disabled={busy} onClick={() => void run(activeEffect, refreshDelivery)}>
        {t("flow.delivery.refresh")}
      </button>}
    </>);
  }

  function renderStep(effect: TaskDeliveryEffect): JSX.Element {
    const transition = effect === "transition";
    const step = steps?.[effect];
    const label = t(`flow.delivery.effect.${effect}`);
    const receipt = step?.status === "completed" ? step.receipt : undefined;
    const observation = transition ? step?.observation : undefined;
    return (
      <section key={effect} aria-label={label}>
        <div className="task-automation-heading" role="status">
          <strong>{label}</strong><span>{t(`flow.delivery.status.${step?.status ?? "pending"}`)}</span>
          {step && <code>{step.operationId}</code>}
        </div>
        {receipt && <dl className="task-automation-policy">{(transition ? transitionReceiptFields : receiptFields).map((key) => receipt[key] && (
          <Fragment key={key}><dt>{t(`flow.delivery.receipt.${key}`)}</dt><dd><code>{receipt[key]}</code></dd></Fragment>
        ))}</dl>}
        {transition && step?.status === "partial" && <p>{t("flow.delivery.transition.partialWarning")}</p>}
        {observation && <dl className="task-automation-policy" aria-label={t("flow.delivery.observation.title")}>
          <dt>{t("flow.delivery.observation.currentStatus")}</dt>
          <dd>{observation.statusName} <code>{observation.statusId}</code></dd>
          {observationChecks.map((key) => (
            <Fragment key={key}>
              <dt>{t(`flow.delivery.observation.${key}`)}</dt>
              <dd>{t(observation[key] ? "flow.delivery.observation.verified" : "flow.delivery.observation.unconfirmed")}</dd>
            </Fragment>
          ))}
        </dl>}
        {owner && matchesPlan && needsReconcile(step?.status) && <button type="button" disabled={busy || needsRefresh} onClick={() => reconcile(effect)}>
          {t("flow.delivery.reconcile", { effect: label })}
        </button>}
        {owner && matchesPlan && !step && (transition || !hasUnconfirmed) && (
          <>
            {effect === "comment" && <label>
              {t("flow.delivery.template")}{" "}
              <select value={template} disabled={busy || needsRefresh || steps?.record?.status !== "completed"} onChange={(event) => {
                setTemplate(event.target.value === "current-project" ? "current-project" : "");
                if (preview?.effect === "comment") setPreview(undefined);
              }}>
                <option value="">{t("flow.delivery.chooseTemplate")}</option>
                <option value="current-project">{t("flow.delivery.currentProject")}</option>
              </select>
            </label>}
            <button type="button" disabled={busy || needsRefresh || !canPreview(effect)} onClick={() => requestPreview(effect)}>
              {t("flow.delivery.preview", { effect: label })}
            </button>
          </>
        )}
        {owner && preview?.effect === effect && canPreview(effect) && (
          <>
            <p>{t(effect === "comment" ? "flow.delivery.exactBody" : "flow.delivery.review")}</p>
            <pre className="repair-patch"><span>{preview.reviewText}</span></pre>
            <button type="button" disabled={busy || needsRefresh} onClick={() => requestApproval(preview)}>
              {t("flow.delivery.approve", { effect: label })}
            </button>
          </>
        )}
      </section>
    );
  }

  return (
    <>
      <section className="task-automation" aria-label={t("flow.delivery.title")}>
        <div className="task-automation-heading"><strong>{t("flow.delivery.title")}</strong></div>
        <p>{t("flow.delivery.boundary")}</p>
        {!owner && <p>{t("flow.delivery.ownerOnly")}</p>}
        {!matchesPlan && <p>{t("flow.delivery.planMismatch")}</p>}
        {feedback(false)}
        {phase4Effects.map(renderStep)}
      </section>
      <section className="task-automation" aria-label={t("flow.delivery.transition.title")}>
        <div className="task-automation-heading"><strong>{t("flow.delivery.transition.title")}</strong></div>
        <p>{t("flow.delivery.transition.boundary")}</p>
        {!owner && <p>{t("flow.delivery.ownerOnly")}</p>}
        {!matchesPlan && <p>{t("flow.delivery.planMismatch")}</p>}
        {matchesPlan && !phase4Complete && <p>{t("flow.delivery.transition.prerequisite")}</p>}
        {feedback(true)}
        {renderStep("transition")}
      </section>
    </>
  );
}
