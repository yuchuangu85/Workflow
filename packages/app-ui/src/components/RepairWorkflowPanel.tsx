import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { repoApi, taskApi } from "../bridge";
import type { IpcBridge, RepairWorkflowView, RepositoryView } from "../bridge";
import { TaskAiProgressStatus } from "./TaskAiProgressStatus";

interface Props {
  bridge: IpcBridge;
  taskId: string;
  workflow?: RepairWorkflowView;
  onRefresh: () => Promise<void>;
}

function isRelativeFile(path: string): boolean {
  return !/^[\\/]|[:*?[\]]/u.test(path) && [...path].every((char) => char.charCodeAt(0) >= 32) &&
    path.split(/[\\/]/).every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

export function RepairWorkflowPanel({ bridge, taskId, workflow, onRefresh }: Props): JSX.Element {
  const { t } = useTranslation();
  const [repositories, setRepositories] = useState<RepositoryView[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [repositoryId, setRepositoryId] = useState("");
  const [scope, setScope] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const paths = [...new Set(scope.split(/[,\r\n]+/).map((path) => path.trim()).filter(Boolean))];
  const invalidPaths = paths.some((path) => !isRelativeFile(path));
  const status = workflow?.status;
  const plan = workflow?.plan;
  const canPlan = status !== "planning" && status !== "applying";
  const canSubmitPlan = canPlan && paths.length > 0 && !invalidPaths &&
    Boolean(repositories?.some((repo) => repo.id === repositoryId));

  async function loadRepositories(): Promise<void> {
    setLoading(true);
    setError("");
    try {
      const items = await repoApi(bridge).list();
      // The host's settings list may include remote/index-only repositories.
      setRepositories(items.filter((repo) => repo.enabled && repo.kind !== "remote" && repo.path));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  async function run(action: () => Promise<unknown>): Promise<void> {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      // Both RPC errors and successes can leave a changed host snapshot.
      if (mounted.current) await onRefresh();
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="task-automation" aria-label={t("flow.repair.title")}>
      <div className="task-automation-heading" role="status">
        <strong>{t("flow.repair.title")}</strong>
        {status && <span>{t(`flow.repair.status.${status}`)}</span>}
      </div>
      {workflow?.progress && <TaskAiProgressStatus progress={workflow.progress} />}
      <p>{t("flow.repair.boundary")}</p>
      {workflow?.reason && <p>{workflow.reason}</p>}
      {error && <p className="error-message" role="alert">{error}</p>}
      {plan && (
        <>
          <p>{plan.summary}</p>
          <dl className="task-automation-policy">
            <dt>{t("execution.repository")}</dt><dd>{plan.repositoryId}</dd>
            <dt>{t("flow.repair.baseHead")}</dt><dd><code>{plan.baseHead}</code></dd>
            <dt>{t("flow.repair.paths")}</dt>
            <dd>{plan.paths.map((path, index) => <code className="task-automation-path" key={index}>{path}</code>)}</dd>
            <dt>{t("flow.repair.patchHash")}</dt><dd><code>{plan.patchSha256}</code></dd>
            <dt>{t("flow.repair.validationCommands")}</dt>
            <dd>{plan.validationCommands.length ? plan.validationCommands.map((command, index) => (
              <code className="task-automation-path" key={index}>{command}</code>
            )) : t("flow.repair.noCommands")}</dd>
          </dl>
          <details>
            <summary>{t("flow.repair.patch")}</summary>
            <pre className="repair-patch">{plan.patch}</pre>
          </details>
        </>
      )}
      {workflow?.verification && (
        <div role="status">
          <p>{t(workflow.verification.passed ? "flow.repair.validationPassed" : "flow.repair.validationFailed")}</p>
          {workflow.verification.checks.length > 0 && (
            <ul>{workflow.verification.checks.map((check, index) => (
              <li key={index}>{check.label}: {t(check.passed ? "flow.repair.checkPassed" : "flow.repair.checkFailed")}</li>
            ))}</ul>
          )}
        </div>
      )}
      {status === "planned" && plan && (
        <button type="button" disabled={busy} onClick={() => void run(() => taskApi(bridge).repairApply({
          taskId, planId: plan.id, commandId: crypto.randomUUID(),
        }))}>
          {t("flow.repair.requestApproval")}
        </button>
      )}
      {canPlan && repositories === null && (
        <button type="button" disabled={loading || busy} onClick={() => void loadRepositories()}>
          {t(loading ? "flow.repair.loadingRepositories" : "flow.repair.optIn")}
        </button>
      )}
      {canPlan && repositories?.length === 0 && <p role="status">{t("flow.repair.noRepositories")}</p>}
      {canPlan && Boolean(repositories?.length) && (
        <form onSubmit={(event) => {
          event.preventDefault();
          if (!canSubmitPlan) return;
          void run(() => taskApi(bridge).repairPlan({ taskId, repositoryId, paths, commandId: crypto.randomUUID() }));
        }}>
          <fieldset disabled={busy} className="task-execution-fields task-execution-grid">
            <label>
              {t("execution.repository")}
              <select required value={repositoryId} onChange={(event) => setRepositoryId(event.target.value)}>
                <option value="">{t("flow.repair.chooseRepository")}</option>
                {repositories?.map((repo) => <option value={repo.id} key={repo.id}>{repo.name ?? repo.id} — {repo.path}</option>)}
              </select>
            </label>
            <label>
              {t("flow.repair.paths")}
              <textarea required rows={3} value={scope} onChange={(event) => setScope(event.target.value)} aria-invalid={invalidPaths} />
            </label>
            <span className="field-help task-execution-wide">{t("flow.repair.pathsHelp")}</span>
          </fieldset>
          {invalidPaths && <p role="alert" className="error-message">{t("flow.repair.invalidPaths")}</p>}
          <button type="submit" disabled={busy || !canSubmitPlan}>{t("flow.repair.createPlan")}</button>
        </form>
      )}
    </section>
  );
}
