import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

export interface ErrorNotification {
  id: string;
  moduleName: string;
  message: string;
  count: number;
  lastSeenAt: number;
}

interface Props {
  moduleName: string;
}

function errorText(value: unknown): string {
  if (value instanceof Error) return value.message || value.name;
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "message" in value) {
    const message = (value as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return String(value);
}

function errorId(moduleName: string, message: string): string {
  return `${moduleName}\u0000${message}`;
}

function visibleError(element: Element): boolean {
  if (!(element instanceof HTMLElement)) return true;
  return (
    !element.hidden &&
    element.getAttribute("aria-hidden") !== "true" &&
    element.textContent?.trim() !== ""
  );
}

export function ErrorNotificationCenter({ moduleName }: Props): JSX.Element {
  const { t } = useTranslation();
  const [items, setItems] = useState<ErrorNotification[]>([]);
  const [open, setOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const itemsRef = useRef<ErrorNotification[]>([]);
  const observedText = useRef(new WeakMap<Element, string>());

  const record = useCallback((sourceModule: string, value: unknown): void => {
    const message = errorText(value).trim();
    if (!message) return;
    const id = errorId(sourceModule, message);
    const existing = itemsRef.current.find((item) => item.id === id);
    const next = existing
      ? itemsRef.current.map((item) =>
          item.id === id ? { ...item, count: item.count + 1, lastSeenAt: Date.now() } : item,
        )
      : [
          ...itemsRef.current,
          { id, moduleName: sourceModule, message, count: 1, lastSeenAt: Date.now() },
        ];
    itemsRef.current = next;
    setItems(next);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    const scan = (): void => {
      document.querySelectorAll(".error-message").forEach((element) => {
        if (!visibleError(element)) return;
        const message = element.textContent?.trim() ?? "";
        if (!message || observedText.current.get(element) === message) return;
        observedText.current.set(element, message);
        record(moduleName, message);
      });
    };

    scan();
    const observer = new MutationObserver(scan);
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    const onError = (event: ErrorEvent): void => record(moduleName, event.error ?? event.message);
    const onUnhandledRejection = (event: PromiseRejectionEvent): void =>
      record(moduleName, event.reason);
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      observer.disconnect();
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [moduleName, record]);

  const copy = async (item: ErrorNotification): Promise<void> => {
    const text = `${item.moduleName}\n${item.message}`;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.setAttribute("readonly", "true");
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      textarea.remove();
    }
    setCopiedId(item.id);
    window.setTimeout(() => setCopiedId((current) => (current === item.id ? null : current)), 1600);
  };

  const total = items.reduce((sum, item) => sum + item.count, 0);
  return (
    <>
      <button
        type="button"
        className={`toolbar-notification-toggle${total > 0 ? " has-notifications" : ""}`}
        aria-label={t("notifications.open", { count: total })}
        aria-expanded={open}
        aria-controls="error-notification-dialog"
        onClick={() => setOpen((value) => !value)}
      >
        <span aria-hidden="true">🔔</span>
        {total > 0 && (
          <span className="toolbar-notification-count">{total > 99 ? "99+" : total}</span>
        )}
      </button>
      {open && (
        <div className="notification-popover-backdrop" onClick={() => setOpen(false)}>
          <section
            id="error-notification-dialog"
            className="notification-popover"
            role="dialog"
            aria-modal="true"
            aria-labelledby="error-notification-title"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="notification-popover-header">
              <div>
                <h2 id="error-notification-title">{t("notifications.title")}</h2>
                <p className="muted">{t("notifications.total", { count: total })}</p>
              </div>
              <button
                type="button"
                className="icon-button"
                aria-label={t("关闭")}
                onClick={() => setOpen(false)}
              >
                ×
              </button>
            </header>
            {items.length === 0 ? (
              <p className="notification-empty">{t("notifications.empty")}</p>
            ) : (
              <div className="notification-list">
                {[...items].reverse().map((item) => (
                  <article className="notification-card" key={item.id}>
                    <div className="notification-card-heading">
                      <strong>{item.moduleName}</strong>
                      <span className="notification-occurrences">
                        {t("notifications.occurrences", { count: item.count })}
                      </span>
                    </div>
                    <p className="notification-message">{item.message}</p>
                    <button type="button" onClick={() => void copy(item)}>
                      {copiedId === item.id ? t("notifications.copied") : t("notifications.copy")}
                    </button>
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </>
  );
}
