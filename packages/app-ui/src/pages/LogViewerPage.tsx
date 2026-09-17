import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { LogEntryView, LogQueryFilters, LogQueryResponse } from "@jira/shared-ipc";
import type { IpcBridge } from "../bridge";
import { MEMORY_PRESSURE_RENDER_LIMIT, windowForMemoryPressure } from "../memory-pressure";

export type LogEntry = LogEntryView;
type LogFilters = LogQueryFilters;
type LogQueryResult = LogQueryResponse;

interface Props {
  bridge: IpcBridge;
  onOpenTask: (taskId: string) => void;
  memoryDegraded?: boolean;
}

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
const DEFAULT_LIMIT = 500;

function isLogEntry(value: unknown): value is LogEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<LogEntry>;
  return (
    typeof entry.id === "string" &&
    (entry.kind === "log" || entry.kind === "span") &&
    typeof entry.ts === "string" &&
    typeof entry.sourceFile === "string"
  );
}

function createFilters(input: {
  levels: Set<string>;
  logger: string;
  traceId: string;
  taskId: string;
  text: string;
  kinds: Set<"log" | "span">;
}): LogFilters {
  const filters: LogFilters = {};
  if (input.levels.size > 0) filters.levels = LEVELS.filter((level) => input.levels.has(level));
  if (input.logger.trim()) filters.logger = input.logger.trim();
  if (input.traceId.trim()) filters.traceId = input.traceId.trim();
  if (input.taskId.trim()) filters.taskId = input.taskId.trim();
  if (input.text.trim()) filters.text = input.text.trim();
  if (input.kinds.size < 2) filters.kinds = [...input.kinds];
  return filters;
}

function mergeEntries(current: LogEntry[], incoming: LogEntry[], limit = DEFAULT_LIMIT): LogEntry[] {
  const byId = new Map(current.map((entry) => [entry.id, entry]));
  for (const entry of incoming) byId.set(entry.id, entry);
  return [...byId.values()]
    .sort((left, right) => right.ts.localeCompare(left.ts))
    .slice(0, limit);
}

type DisplayRow = { entry: LogEntry; depth: number };

export function buildLogDisplayRows(entries: LogEntry[]): DisplayRow[] {
  const spans = entries.filter((entry) => entry.kind === "span");
  const spanById = new Map(
    spans.flatMap((entry) => (entry.spanId ? [[entry.spanId, entry] as const] : [])),
  );
  const children = new Map<string, LogEntry[]>();
  const roots: LogEntry[] = [];

  for (const span of spans) {
    if (span.parentSpanId && spanById.has(span.parentSpanId)) {
      const siblings = children.get(span.parentSpanId) ?? [];
      siblings.push(span);
      children.set(span.parentSpanId, siblings);
    } else {
      roots.push(span);
    }
  }

  const topLevel = [...entries.filter((entry) => entry.kind === "log"), ...roots].sort((left, right) =>
    right.ts.localeCompare(left.ts),
  );
  const rows: DisplayRow[] = [];
  const visited = new Set<string>();

  const append = (entry: LogEntry, depth: number): void => {
    if (visited.has(entry.id)) return;
    visited.add(entry.id);
    rows.push({ entry, depth });
    if (!entry.spanId) return;
    const nested = [...(children.get(entry.spanId) ?? [])].sort((left, right) =>
      left.ts.localeCompare(right.ts),
    );
    for (const child of nested) append(child, depth + 1);
  };

  for (const entry of topLevel) append(entry, 0);
  for (const span of spans.sort((left, right) => right.ts.localeCompare(left.ts))) append(span, 0);
  return rows;
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function LogViewerPage({ bridge, onOpenTask, memoryDegraded = false }: Props): JSX.Element {
  const { t } = useTranslation();
  const [levels, setLevels] = useState<Set<string>>(new Set());
  const [kinds, setKinds] = useState<Set<"log" | "span">>(new Set(["log", "span"]));
  const [logger, setLogger] = useState("");
  const [traceId, setTraceId] = useState("");
  const [taskId, setTaskId] = useState("");
  const [text, setText] = useState("");
  const [appliedFilters, setAppliedFilters] = useState<LogFilters>({});
  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [stats, setStats] = useState<Omit<LogQueryResult, "entries"> | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [memoryWindowOffset, setMemoryWindowOffset] = useState(0);
  const [error, setError] = useState("");
  const initialQueryStarted = useRef(false);
  const queryRequest = useRef(0);

  const query = useCallback(
    async (filters: LogFilters): Promise<void> => {
      const requestId = queryRequest.current + 1;
      queryRequest.current = requestId;
      setLoading(true);
      setError("");
      setEntries([]);
      const result = await bridge.invoke("logs.query", { filters, limit: DEFAULT_LIMIT });
      if (requestId !== queryRequest.current) return;
      if (result.ok) {
        const data = result.data as LogQueryResult;
        const queriedEntries = Array.isArray(data.entries) ? data.entries.filter(isLogEntry) : [];
        // 保留查询期间到达的实时记录；按 id 去重后仍遵守页面上限。
        setEntries((current) => mergeEntries(queriedEntries, current));
        setStats({
          truncated: Boolean(data.truncated),
          scannedFiles: Number(data.scannedFiles) || 0,
          scannedBytes: Number(data.scannedBytes) || 0,
          invalidLines: Number(data.invalidLines) || 0,
        });
      } else {
        setError(result.error?.message ?? t("日志查询失败"));
      }
      setLoading(false);
    },
    [bridge, t],
  );

  useEffect(() => {
    if (initialQueryStarted.current) return;
    initialQueryStarted.current = true;
    void query({});
  }, [query]);

  useEffect(() => {
    let active = true;
    let streamId = "";
    const offEntry = bridge.on("logs.entry", (payload) => {
      const event = payload as { streamIds?: unknown; entry?: unknown };
      if (!streamId || !Array.isArray(event.streamIds) || !event.streamIds.includes(streamId)) return;
      if (!isLogEntry(event.entry)) return;
      setEntries((current) => mergeEntries(current, [event.entry as LogEntry]));
    });

    void bridge.invoke("logs.stream.subscribe", { filters: appliedFilters }).then((result) => {
      const candidate = (result.data as { streamId?: unknown } | undefined)?.streamId;
      if (!result.ok || typeof candidate !== "string") {
        if (active && !result.ok) setError(result.error?.message ?? t("实时日志订阅失败"));
        return;
      }
      streamId = candidate;
      if (!active) void bridge.invoke("logs.stream.unsubscribe", { streamId });
    });

    return () => {
      active = false;
      offEntry();
      if (streamId) void bridge.invoke("logs.stream.unsubscribe", { streamId });
    };
  }, [appliedFilters, bridge, t]);

  const allRows = useMemo(() => buildLogDisplayRows(entries), [entries]);
  const memoryWindow = windowForMemoryPressure(allRows, memoryDegraded, memoryWindowOffset);
  const rows = memoryWindow.items;

  const toggleLevel = (level: string): void => {
    setLevels((current) => {
      const next = new Set(current);
      if (next.has(level)) next.delete(level);
      else next.add(level);
      return next;
    });
  };

  const toggleKind = (kind: "log" | "span"): void => {
    setKinds((current) => {
      const next = new Set(current);
      if (next.has(kind)) next.delete(kind);
      else next.add(kind);
      return next;
    });
  };

  const refresh = (): void => {
    const filters = createFilters({ levels, logger, traceId, taskId, text, kinds });
    setAppliedFilters(filters);
    void query(filters);
  };

  const toggleExpanded = (id: string): void => {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <section className="page log-viewer-page">
      <div className="page-toolbar">
        <h2>{t("日志查看")}</h2>
        <span className="toolbar-spacer">
          {stats && (
            <span className="muted log-query-stats">
              {t("扫描 {{files}} 个文件 / {{bytes}}，无效行 {{invalid}}", {
                files: stats.scannedFiles,
                bytes: formatBytes(stats.scannedBytes),
                invalid: stats.invalidLines,
              })}
              {stats.truncated ? ` · ${t("结果已截断")}` : ""}
            </span>
          )}
          <button type="button" className="primary" disabled={loading} onClick={refresh}>
            {loading ? t("加载中…") : t("刷新")}
          </button>
        </span>
      </div>

      <div className="filter-panel log-filter-panel" aria-label={t("日志过滤器")}>
        <fieldset className="log-filter-options">
          <legend>{t("级别")}</legend>
          {LEVELS.map((level) => (
            <label key={level}>
              <input
                type="checkbox"
                checked={levels.has(level)}
                onChange={() => toggleLevel(level)}
              />
              {level.toUpperCase()}
            </label>
          ))}
        </fieldset>
        <fieldset className="log-filter-options">
          <legend>{t("类型")}</legend>
          {(["log", "span"] as const).map((kind) => (
            <label key={kind}>
              <input
                type="checkbox"
                checked={kinds.has(kind)}
                onChange={() => toggleKind(kind)}
              />
              {kind}
            </label>
          ))}
        </fieldset>
        <label>
          <span>{t("Logger")}</span>
          <input aria-label={t("Logger")} value={logger} onChange={(event) => setLogger(event.target.value)} />
        </label>
        <label>
          <span>{t("Trace ID")}</span>
          <input aria-label={t("Trace ID")} value={traceId} onChange={(event) => setTraceId(event.target.value)} />
        </label>
        <label>
          <span>{t("Task ID")}</span>
          <input aria-label={t("Task ID")} value={taskId} onChange={(event) => setTaskId(event.target.value)} />
        </label>
        <label>
          <span>{t("文本")}</span>
          <input aria-label={t("文本")} value={text} onChange={(event) => setText(event.target.value)} />
        </label>
      </div>

      {error && <p className="error-message">{error}</p>}
      {memoryDegraded && allRows.length > MEMORY_PRESSURE_RENDER_LIMIT ? (
        <div className="settings-feedback" role="status">
          内存压力模式：当前显示 {memoryWindow.offset + 1}–{memoryWindow.offset + rows.length}，共 {allRows.length} 条日志。
          <button disabled={!memoryWindow.hasPrevious} onClick={() => setMemoryWindowOffset(Math.max(0, memoryWindow.offset - MEMORY_PRESSURE_RENDER_LIMIT))}>上一页</button>
          <button disabled={!memoryWindow.hasNext} onClick={() => setMemoryWindowOffset(memoryWindow.offset + MEMORY_PRESSURE_RENDER_LIMIT)}>下一页</button>
        </div>
      ) : null}
      {rows.length === 0 && !loading ? (
        <div className="empty-state"><p>{t("暂无日志记录")}</p></div>
      ) : (
        <div className="log-table-scroll">
          <table className="log-table">
            <thead>
              <tr>
                <th scope="col">{t("时间")}</th>
                <th scope="col">{t("类型 / 级别")}</th>
                <th scope="col">{t("Logger / Span")}</th>
                <th scope="col">{t("消息")}</th>
                <th scope="col">{t("耗时 / 状态")}</th>
                <th scope="col">{t("任务")}</th>
                <th scope="col">{t("操作")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ entry, depth }) => {
                const hasAttributes = Boolean(entry.attributes && Object.keys(entry.attributes).length > 0);
                const isExpanded = expanded.has(entry.id);
                return (
                  <Fragment key={entry.id}>
                    <tr data-entry-id={entry.id}>
                      <td className="cell-nowrap">
                        <time dateTime={entry.ts}>{entry.ts}</time>
                        <span className="log-cell-secondary" title={entry.sourceFile}>{entry.sourceFile}</span>
                      </td>
                      <td><span className={`log-kind log-kind-${entry.kind}`}>{entry.kind}</span>{entry.level ? ` ${entry.level.toUpperCase()}` : ""}</td>
                      <td className="cell-ellipsis" title={entry.logger ?? entry.name ?? ""}>
                        <span className="log-tree-label" style={{ paddingInlineStart: `${depth * 18}px` }}>
                          {depth > 0 ? <span aria-hidden="true">↳ </span> : null}
                          {entry.kind === "span" ? entry.name ?? entry.spanId ?? "—" : entry.logger ?? "—"}
                        </span>
                        {(entry.traceId || entry.spanId) && (
                          <span className="log-cell-secondary" title={[entry.traceId, entry.spanId].filter(Boolean).join(" / ")}>
                            {[entry.traceId, entry.spanId].filter(Boolean).join(" / ")}
                          </span>
                        )}
                      </td>
                      <td className="log-message-cell" title={entry.message ?? ""}>{entry.message ?? "—"}</td>
                      <td>{entry.durationMs !== undefined ? `${entry.durationMs} ms` : "—"}{entry.status ? ` · ${entry.status}` : ""}</td>
                      <td>{entry.taskId ?? "—"}</td>
                      <td className="log-actions">
                        {hasAttributes && (
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            aria-label={t("{{action}}属性 {{id}}", { action: isExpanded ? t("收起") : t("展开"), id: entry.id })}
                            onClick={() => toggleExpanded(entry.id)}
                          >
                            {isExpanded ? t("收起属性") : t("查看属性")}
                          </button>
                        )}
                        {entry.taskId && (
                          <button type="button" onClick={() => onOpenTask(entry.taskId!)}>{t("查看任务审计")}</button>
                        )}
                      </td>
                    </tr>
                    {isExpanded && entry.attributes && (
                      <tr className="log-attributes-row">
                        <td colSpan={7}>
                          <pre aria-label={t("记录 {{id}} 的属性", { id: entry.id })}>{JSON.stringify(entry.attributes, null, 2)}</pre>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
