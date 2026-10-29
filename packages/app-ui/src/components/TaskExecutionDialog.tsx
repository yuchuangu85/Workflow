import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import type { AutomaticTaskExecution } from "@jira/shared-ipc";
import { useTranslation } from "react-i18next";
import { repoApi, taskApi } from "../bridge";
import type { IpcBridge, RepositoryView } from "../bridge";

interface Props {
  bridge: IpcBridge;
  ticketKey: string;
  onClose: () => void;
  onStarted: (taskId: string) => void;
}

function lines(value: string): string[] {
  return [...new Set(value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))];
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

function validScope(value: string): boolean {
  if (
    /^[~/]/.test(value) ||
    hasControlCharacters(value) ||
    [...value].some((character) => "\\:*?[]{}".includes(character))
  ) return false;
  const parts = (value.endsWith("/") ? value.slice(0, -1) : value).split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

function validBranch(value: string): boolean {
  return value.startsWith("fix/") &&
    !/\s/.test(value) &&
    !hasControlCharacters(value) &&
    !["\\", "~", "^", ":", "?", "*", "[", "]"].some((character) => value.includes(character)) &&
    !value.includes("..") && !value.includes("@{") && !value.endsWith(".") &&
    value.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

export function TaskExecutionDialog({ bridge, ticketKey, onClose, onStarted }: Props): JSX.Element {
  const { t } = useTranslation();
  const repositories = useMemo(() => repoApi(bridge), [bridge]);
  const tasks = useMemo(() => taskApi(bridge), [bridge]);
  const [repos, setRepos] = useState<RepositoryView[]>([]);
  const [loading, setLoading] = useState(true);
  const [repositoryId, setRepositoryId] = useState("");
  const [branch, setBranch] = useState(`fix/${ticketKey}`);
  const [scope, setScope] = useState("");
  const [logMode, setLogMode] = useState<AutomaticTaskExecution["logMode"]>("download");
  const [confidence, setConfidence] = useState("0.8");
  const [duration, setDuration] = useState("60");
  const [allowCommit, setAllowCommit] = useState(false);
  const [allowPush, setAllowPush] = useState(false);
  const [remoteUrl, setRemoteUrl] = useState("");
  const [allowJira, setAllowJira] = useState(false);
  const [transitionId, setTransitionId] = useState("");
  const [resolution, setResolution] = useState("");
  const [comment, setComment] = useState("");
  const [fixVersions, setFixVersions] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const formRef = useRef<HTMLFormElement>(null);
  const submitting = useRef(false);

  useEffect(() => {
    let active = true;
    void repositories.list().then((items) => {
      if (active) setRepos(items.filter((repo) => repo.enabled));
    }).catch((err: unknown) => {
      if (active) setError(err instanceof Error ? err.message : String(err));
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [repositories]);

  useEffect(() => {
    const previous = document.activeElement;
    formRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLFormElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (!submitting.current) onClose();
    }
    if (event.key !== "Tab") return;
    const controls = formRef.current?.querySelectorAll<HTMLElement>(
      'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled)',
    );
    if (!controls?.length) return;
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === formRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || document.activeElement === formRef.current)) {
      event.preventDefault();
      first.focus();
    }
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (submitting.current) return;
    const repo = repos.find((item) => item.id === repositoryId);
    const allowedPaths = lines(scope);
    const minConfidence = Number(confidence);
    const maxDurationMinutes = Number(duration);
    let validation = "";
    if (!repo) validation = t("execution.error.repository");
    else if (!validBranch(branch.trim()) || branch.trim() === repo.branch) validation = t("execution.error.branch");
    else if (!allowedPaths.length || !allowedPaths.every(validScope)) validation = t("execution.error.scope");
    else if (!confidence.trim() || !Number.isFinite(minConfidence) || minConfidence < 0 || minConfidence > 1) validation = t("execution.error.confidence");
    else if (!duration.trim() || !Number.isInteger(maxDurationMinutes) || maxDurationMinutes < 1 || maxDurationMinutes > 240) validation = t("execution.error.duration");
    else if (allowPush && !allowCommit) validation = t("execution.error.pushRequiresCommit");
    else if (allowPush && (!remoteUrl.trim() || hasControlCharacters(remoteUrl))) validation = t("execution.error.remote");
    else if (allowJira && !transitionId.trim()) validation = t("execution.error.jira");
    else if (!confirmed) validation = t("execution.error.confirmation");
    if (validation) { setError(validation); return; }

    const execution: AutomaticTaskExecution = {
      mode: "automatic", repositoryId, branch: branch.trim(), allowedPaths, logMode,
      minConfidence, maxDurationMinutes, allowCommit, allowPush,
      ...(allowPush ? { remoteUrl: remoteUrl.trim() } : {}),
      ...(allowJira ? { jira: {
        transitionId: transitionId.trim(),
        ...(resolution.trim() ? { resolution: resolution.trim() } : {}),
        ...(comment.trim() ? { comment: comment.trim() } : {}),
        ...(lines(fixVersions).length ? { fixVersions: lines(fixVersions) } : {}),
      } } : {}),
    };
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const { taskId } = await tasks.create(ticketKey, execution);
      onStarted(taskId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={(event) => {
      if (event.target === event.currentTarget && !submitting.current) onClose();
    }}>
      <form ref={formRef} className="modal-sheet task-execution-sheet" role="dialog" aria-modal="true"
        aria-labelledby="task-execution-title" tabIndex={-1} noValidate onKeyDown={onKeyDown}
        onSubmit={(event) => void submit(event)}>
        <h3 id="task-execution-title">{t("execution.authorize", { key: ticketKey })}</h3>
        <fieldset disabled={busy} className="task-execution-fields">
          <div className="task-execution-grid">
            <label>{t("execution.repository")}
              <select value={repositoryId} onChange={(event) => setRepositoryId(event.target.value)} disabled={loading || busy}>
                <option value="">{t(loading ? "execution.loadingRepositories" : "execution.selectRepository")}</option>
                {repos.map((repo) => <option key={repo.id} value={repo.id}>{repo.name ?? repo.id}{repo.path ? ` (${repo.path})` : ""}</option>)}
              </select>
            </label>
            <label>{t("execution.branch")}
              <input value={branch} onChange={(event) => setBranch(event.target.value)} spellCheck={false} />
            </label>
            <label className="task-execution-wide">{t("execution.allowedPaths")}
              <textarea rows={3} value={scope} onChange={(event) => setScope(event.target.value)} spellCheck={false} placeholder={"src/example.ts\nsrc/components/"} />
            </label>
            <label>{t("execution.logMode")}
              <select value={logMode} onChange={(event) => setLogMode(event.target.value as AutomaticTaskExecution["logMode"])}>
                <option value="download">{t("execution.download")}</option>
                <option value="skip">{t("execution.skip")}</option>
              </select>
            </label>
            <label>{t("execution.confidence")}
              <input type="number" min={0} max={1} step={0.01} value={confidence} onChange={(event) => setConfidence(event.target.value)} />
            </label>
            <label>{t("execution.duration")}
              <input type="number" min={1} max={240} step={1} value={duration} onChange={(event) => setDuration(event.target.value)} />
            </label>
          </div>
          <div className="task-execution-grants">
            <label><input type="checkbox" checked={allowCommit} onChange={(event) => {
              setAllowCommit(event.target.checked);
              if (!event.target.checked) { setAllowPush(false); setAllowJira(false); }
            }} />{t("execution.allowCommit")}</label>
            <label title={!allowCommit ? t("execution.error.pushRequiresCommit") : undefined}>
              <input type="checkbox" checked={allowPush} disabled={!allowCommit} onChange={(event) => {
                setAllowPush(event.target.checked);
                if (!event.target.checked) setAllowJira(false);
              }} />{t("execution.allowPush")}
            </label>
            {allowPush && <label>{t("execution.remoteUrl")}<input value={remoteUrl} onChange={(event) => setRemoteUrl(event.target.value)} spellCheck={false} /></label>}
            <label title={!allowPush ? `${t("execution.allowPush")}: ${t("execution.notGranted")}` : undefined}>
              <input type="checkbox" checked={allowJira} disabled={!allowPush} onChange={(event) => setAllowJira(event.target.checked)} />{t("execution.allowJira")}
            </label>
            {allowJira && <div className="task-execution-grid">
              <label>{t("execution.transitionId")}<input value={transitionId} onChange={(event) => setTransitionId(event.target.value)} /></label>
              <label>{t("execution.resolution")}<input value={resolution} onChange={(event) => setResolution(event.target.value)} /></label>
              <label className="task-execution-wide">{t("execution.comment")}<textarea rows={2} value={comment} onChange={(event) => setComment(event.target.value)} /></label>
              <label className="task-execution-wide">{t("execution.fixVersions")}<textarea rows={2} value={fixVersions} onChange={(event) => setFixVersions(event.target.value)} /></label>
            </div>}
          </div>
          <label className="task-execution-confirmation"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />{t("execution.confirm", { key: ticketKey })}</label>
        </fieldset>
        {error && <p className="error-message" role="alert">{error}</p>}
        {!loading && !repos.length && !error && <p className="muted">{t("execution.noRepositories")}</p>}
        <div className="modal-actions">
          <button type="button" disabled={busy} onClick={onClose}>{t("取消")}</button>
          <button type="submit" className="primary" disabled={busy || loading || !repos.length || !confirmed}>{t(busy ? "启动中…" : "execution.start")}</button>
        </div>
      </form>
    </div>
  );
}
