// 历史归档（UI §2）：归档任务与复盘报告的只读浏览入口。
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { archiveApi } from "../bridge";
import type { ArchiveDetail, ArchiveItem, IpcBridge } from "../bridge";
import { StatusBadge } from "../components/StatusBadge";

interface Props {
  bridge: IpcBridge;
  onOpenTicket: (key: string) => void;
}

type ArchiveKind = "all" | "task" | "report";

export function ArchivePage({ bridge, onOpenTicket }: Props): JSX.Element {
  const { t } = useTranslation();
  const archive = useMemo(() => archiveApi(bridge), [bridge]);
  const [items, setItems] = useState<ArchiveItem[]>([]);
  const [kind, setKind] = useState<ArchiveKind>("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ArchiveDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setItems(await archive.list({ query, kind }));
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [archive, kind, query]);

  useEffect(() => {
    void load();
  }, [load]);

  const open = async (item: ArchiveItem): Promise<void> => {
    try {
      setSelected(await archive.get(item.id));
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className="page archive-page">
      <div className="page-toolbar">
        <h2>{t("历史归档")}</h2>
        <div className="segmented-control" aria-label={t("归档类型")}>
          {(["all", "task", "report"] as const).map((value) => (
            <button
              key={value}
              type="button"
              className={kind === value ? "active" : undefined}
              aria-pressed={kind === value}
              onClick={() => setKind(value)}
            >
              {value === "all" ? t("全部") : value === "task" ? t("归档任务") : t("复盘报告")}
            </button>
          ))}
        </div>
        <label className="archive-search-label">
          <span className="sr-only">{t("搜索归档")}</span>
          <input
            aria-label={t("搜索归档")}
            value={query}
            placeholder={t("按工单号、标题或状态搜索")}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <span className="toolbar-spacer">
          <button type="button" onClick={() => void load()}>{t("刷新")}</button>
        </span>
      </div>

      {error && <p className="error-message">{error}</p>}
      <div className="archive-layout">
        <div className="archive-list-panel card">
          <div className="card-heading-row">
            <h3>{t("案例库 / 复盘报告")}</h3>
            <span className="muted">{items.length}</span>
          </div>
          {loading ? (
            <p className="muted">{t("加载归档中…")}</p>
          ) : items.length === 0 ? (
            <div className="empty-state archive-empty">
              <p>{t("暂无历史归档")}</p>
              <p className="muted">{t("完成或导出任务后，归档记录会显示在这里")}</p>
            </div>
          ) : (
            <div className="archive-items" role="list">
              {items.map((item) => (
                <button
                  type="button"
                  role="listitem"
                  key={item.id}
                  className={`archive-item${selected?.id === item.id ? " selected" : ""}`}
                  onClick={() => void open(item)}
                >
                  <span className="archive-item-main">
                    <strong>{item.ticketKey}</strong>
                    <span className="cell-ellipsis">{item.title ?? t("未命名归档")}</span>
                  </span>
                  <span className="archive-item-meta">
                    <StatusBadge
                      text={item.kind === "report" ? item.reportFormat?.toUpperCase() ?? "REPORT" : item.status}
                      tone={item.kind === "report" ? "blue" : "gray"}
                    />
                    <time dateTime={item.updatedAt}>{new Date(item.updatedAt).toLocaleString()}</time>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        <ArchiveDetailPanel detail={selected} onOpenTicket={onOpenTicket} />
      </div>
    </section>
  );
}

function ArchiveDetailPanel({
  detail,
  onOpenTicket,
}: {
  detail: ArchiveDetail | null;
  onOpenTicket: (key: string) => void;
}): JSX.Element {
  const { t } = useTranslation();
  if (!detail) {
    return (
      <div className="archive-detail-panel card archive-detail-placeholder">
        <p className="muted">{t("选择一条归档记录查看复盘内容")}</p>
      </div>
    );
  }
  return (
    <article className="archive-detail-panel card">
      <div className="card-heading-row">
        <div>
          <h3>{detail.ticketKey}</h3>
          <p className="muted">{detail.title ?? t("未命名归档")}</p>
        </div>
        <StatusBadge text={detail.status} tone="gray" />
      </div>
      <div className="archive-detail-actions">
        <button type="button" onClick={() => onOpenTicket(detail.ticketKey)}>{t("查看工单")}</button>
        <span className="muted">{new Date(detail.updatedAt).toLocaleString()}</span>
      </div>
      {detail.reportContent && detail.reportFormat === "html" ? (
        <iframe
          className="archive-report-frame"
          title={`${detail.ticketKey} ${t("复盘报告")}`}
          sandbox=""
          srcDoc={detail.reportContent}
        />
      ) : detail.reportContent ? (
        <pre className="archive-report-content">{detail.reportContent}</pre>
      ) : detail.timeline.length > 0 ? (
        <ol className="archive-timeline">
          {detail.timeline.map((entry, index) => (
            <li key={`${entry.ts}-${entry.action}-${index}`}>
              <time dateTime={entry.ts}>{new Date(entry.ts).toLocaleString()}</time>
              <strong>{entry.action}</strong>
              <span>{entry.text}</span>
            </li>
          ))}
        </ol>
      ) : (
        <p className="muted">{t("该归档暂无可展示的复盘内容")}</p>
      )}
    </article>
  );
}
