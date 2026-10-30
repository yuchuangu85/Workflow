import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { WorkflowReceiptPage } from "@jira/shared-ipc";
import { taskApi, type IpcBridge } from "../bridge";
import { StatusBadge } from "./StatusBadge";

/** A read-only view of TaskEffects. An Agent run is neither required nor synthesized. */
export function WorkflowReceipts({ bridge, taskId }: { bridge: IpcBridge; taskId: string }): JSX.Element {
  const { t } = useTranslation();
  const tasks = useMemo(() => taskApi(bridge), [bridge]);
  const [page, setPage] = useState<WorkflowReceiptPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const pending = useRef(false);
  useEffect(() => {
    generation.current += 1;
    pending.current = false;
    setPage(null); setBusy(false); setError("");
    return () => { generation.current += 1; };
  }, [tasks, taskId]);

  const load = async (append = false): Promise<void> => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError("");
    const current = generation.current;
    const cursor = append ? page?.nextCursor ?? 0 : 0;
    try {
      const result = await tasks.receipts(taskId, { cursor, limit: 50 });
      if (generation.current !== current) return;
      setPage(previous => {
        if (!append || !previous) return result;
        const receipts = new Map(previous.receipts.map(receipt => [receipt.id, receipt]));
        for (const receipt of result.receipts) receipts.set(receipt.id, receipt);
        return { ...result, receipts: [...receipts.values()] };
      });
    } catch (err) {
      if (generation.current === current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (generation.current === current) { pending.current = false; setBusy(false); }
    }
  };

  return <section className="task-automation" aria-label={t("flow.receipts.title")}>
    <div className="task-automation-heading">
      <strong>{t("flow.receipts.title")}</strong>
      <button disabled={busy} onClick={() => void load()}>{t(page ? "flow.receipts.refresh" : "flow.receipts.query")}</button>
    </div>
    {error && <p className="error-message" role="alert">{error}</p>}
    {page && page.receipts.length === 0 && <p>{t("flow.receipts.empty")}</p>}
    {page && <ul className="inspector-list">{page.receipts.map(receipt => <li className="inspector-list-item" key={receipt.id}>
      <strong>{receipt.intent.capability}</strong>{" "}
      <StatusBadge tone={receipt.status === "completed" ? "green" : "orange"}
        text={t(`flow.receipts.status.${receipt.status}`)} />
      <dl className="task-automation-policy">
        <dt>{t("flow.receipts.attempt")}</dt><dd>{receipt.provenance?.attempt ?? "—"}</dd>
        <dt>{t("flow.receipts.proof")}</dt><dd>{t(`flow.receipts.proof.${receipt.provenance?.approvalStatus ?? "legacy_unavailable"}`)}</dd>
        <dt>{t("flow.receipts.gate")}</dt><dd>{receipt.approval?.gate ?? "—"}</dd>
        <dt>{t("flow.receipts.approval")}</dt><dd>{receipt.approval?.approvalRef ?? "—"}</dd>
        <dt>{t("flow.receipts.identity")}</dt><dd>{receipt.id}</dd>
      </dl>
    </li>)}</ul>}
    {page?.hasMore && <button disabled={busy} onClick={() => void load(true)}>{t("flow.receipts.more")}</button>}
  </section>;
}
