import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { reportApi, type IpcBridge } from "../bridge";
import { renderMarkdown, sanitizeJiraHtml } from "../rich-text";

interface Props {
  bridge: IpcBridge;
  taskId: string;
  onClose: () => void;
}

export function ReportPreviewDialog({ bridge, taskId, onClose }: Props): JSX.Element {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  const [result, setResult] = useState<{ html: string } | { error: string } | null>(null);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const previousFocus = document.activeElement;
    element.showModal();
    return () => {
      if (element.open) element.close();
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  useEffect(() => {
    let active = true;
    setResult(null);
    void reportApi(bridge).preview(taskId).then(({ markdown }) => {
      if (!active) return;
      // A report can contain stack traces or snippets with HTML-like text. Always parse it as Markdown.
      setResult({ html: sanitizeJiraHtml(renderMarkdown(markdown)).html });
    }).catch((error: unknown) => {
      if (active) setResult({ error: error instanceof Error ? error.message : String(error) });
    });
    return () => { active = false; };
  }, [bridge, taskId]);

  return (
    <dialog
      className="modal-sheet report-preview-sheet"
      ref={dialog}
      aria-labelledby="report-preview-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
    >
      <div className="report-preview-heading">
        <h3 id="report-preview-title">{t("flow.report.view")}</h3>
        <button type="button" onClick={onClose}>{t("关闭")}</button>
      </div>
      {!result ? (
        <p role="status">{t("加载中…")}</p>
      ) : "error" in result ? (
        <p className="error-message" role="alert">{t("flow.report.error")}：{result.error}</p>
      ) : result.html ? (
        <div className="rich-text" dangerouslySetInnerHTML={{ __html: result.html }} />
      ) : (
        <p className="muted">{t("flow.report.empty")}</p>
      )}
    </dialog>
  );
}
