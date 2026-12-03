// 工单列表页（UI 分册 §5）：列表 + 多条件筛选 + 分组 + 增量拉取进度 + 状态驱动按钮。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { compileJql } from "@jira/shared-ipc";
import type { FilterCondition, FilterLogic } from "@jira/shared-ipc";
import type { IpcBridge } from "../bridge";
import { filterApi, taskApi, ticketApi } from "../bridge";
import type { PullResult, PullStats, SearchResult } from "../types";
import { DuplicatePanel } from "../components/DuplicatePanel";
import { FilterPanel } from "../components/FilterPanel";
import { StatusBadge } from "../components/StatusBadge";
import { TaskExecutionDialog } from "../components/TaskExecutionDialog";
import type { BadgeTone } from "../components/StatusBadge";
import { localStatusBadge } from "../task-status";
import {
  MCP_PROMPT_COMBINED_EXAMPLE,
  MCP_PROMPT_FORMAT_HINT,
  MCP_PROMPT_GROUPS,
} from "../mcp-prompt-templates";
import { useTranslation } from "react-i18next";
import { MEMORY_PRESSURE_RENDER_LIMIT, windowForMemoryPressure } from "../memory-pressure";

interface Props {
  bridge: IpcBridge;
  onOpen: (key: string) => void;
  /** 开始分析后跳转流程页。 */
  onStartTask: (taskId: string) => void;
  memoryDegraded?: boolean;
  active?: boolean;
}

type GroupKey = "all" | "human" | "active" | "done" | "failed";
type QueryMode = "mcp" | "conditions";

const GROUPS: Array<{ key: GroupKey; label: string }> = [
  { key: "all", label: "全部" },
  { key: "human", label: "待人工" },
  { key: "active", label: "进行中" },
  { key: "done", label: "已完成" },
  { key: "failed", label: "失败" },
];

function localTicketBadge(row: SearchResult): { label: string; tone: BadgeTone } | undefined {
  if (!row.localStatus) return undefined;
  if (row.localQueueState === "QUEUED") return { label: "排队中", tone: "purple" };
  if (row.localPhase) return localStatusBadge(row.localPhase, row.localTaskStatus);
  return { label: row.localStatus, tone: "gray" };
}

function quoteJql(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function buildTicketListJql(
  projectName: string,
  keyword: string,
  conditions: FilterCondition[],
  logic: FilterLogic,
): string {
  const project = projectName.trim();
  const conditionJql = compileJql(conditions, logic).jql;
  const textJql = keyword.trim() ? `text ~ ${quoteJql(keyword.trim())}` : null;
  const criteria =
    conditionJql && textJql ? `(${conditionJql}) AND ${textJql}` : (conditionJql ?? textJql);
  const projectJql = project ? `project = ${quoteJql(project)}` : null;
  const scoped =
    projectJql && criteria ? `${projectJql} AND (${criteria})` : (projectJql ?? criteria);
  return `${scoped ? `${scoped} ` : ""}ORDER BY updated DESC`;
}

function mergePulledRows(current: SearchResult[], issues: PullResult["issues"]): SearchResult[] {
  const byKey = new Map(current.map((row) => [row.key, row]));
  for (const issue of issues) {
    const previous = byKey.get(issue.key);
    byKey.set(issue.key, {
      key: issue.key,
      title: issue.title,
      status: issue.status,
      source: "local",
      type: issue.type,
      priority: issue.priority,
      assignee: issue.assignee,
      localStatus: previous?.localStatus,
      localPhase: previous?.localPhase,
      localTaskStatus: previous?.localTaskStatus,
      localQueueState: previous?.localQueueState,
      updatedAt: issue.updatedAt,
    });
  }
  return [...byKey.values()];
}

export function TicketListPage({ bridge, onOpen, onStartTask, memoryDegraded = false, active = true }: Props): JSX.Element {
  const { t } = useTranslation();
  const tickets = useMemo(() => ticketApi(bridge), [bridge]);
  const tasks = useMemo(() => taskApi(bridge), [bridge]);
  const filters = useMemo(() => filterApi(bridge), [bridge]);
  const [rows, setRows] = useState<SearchResult[]>([]);
  const [projectName, setProjectName] = useState("");
  const [keyword, setKeyword] = useState("");
  const [naturalLanguageQuery, setNaturalLanguageQuery] = useState("");
  const [queryMode, setQueryMode] = useState<QueryMode>("mcp");
  const [conditions, setConditions] = useState<FilterCondition[]>([]);
  const [logic, setLogic] = useState<FilterLogic>("AND");
  const [showFilter, setShowFilter] = useState(false);
  const [group, setGroup] = useState<GroupKey>("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pullStats, setPullStats] = useState<PullStats | null>(null);
  const [pulling, setPulling] = useState(false);
  const [stoppingPull, setStoppingPull] = useState(false);
  const [pullOutcome, setPullOutcome] = useState<
    "idle" | "pulling" | "stopped" | "finished" | "partial-failed"
  >("idle");
  const stopPullRequested = useRef(false);
  const [searching, setSearching] = useState(false);
  const [importing, setImporting] = useState(false);
  const [queueing, setQueueing] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [showDup, setShowDup] = useState(false);
  const [memoryWindowOffset, setMemoryWindowOffset] = useState(0);
  const [showPromptHints, setShowPromptHints] = useState(false);
  const [jiraMcpConfigured, setJiraMcpConfigured] = useState<boolean | null>(null);
  const [starting, setStarting] = useState("");
  const [automaticKey, setAutomaticKey] = useState<string | null>(null);
  const naturalLanguageInput = useRef<HTMLInputElement | null>(null);

  // 开始分析：创建任务后跳流程页。失败必须显式报错——原来 .then 没有 .catch，
  // 未配置 Jira 之类的 reject 会被静默吞掉，界面表现就是"点了没反应"。
  const startTask = useCallback(
    async (key: string, analysisOnly = false): Promise<void> => {
      setStarting(key);
      setError("");
      setNotice("");
      try {
        const { taskId } = await tasks.create(key, analysisOnly ? { mode: "analysis-only" } : undefined);
        onStartTask(taskId);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setStarting("");
      }
    },
    [tasks, onStartTask],
  );

  // 选中模板只填入输入框并聚焦，不自动查询：用户可以先按需改词再回车。
  const applyPromptTemplate = useCallback((prompt: string): void => {
    setNaturalLanguageQuery(prompt);
    setShowPromptHints(false);
    naturalLanguageInput.current?.focus();
  }, []);

  // 提示弹窗的 Escape 走全局监听：弹窗本身未必持有焦点，挂在节点上会漏掉按键。
  useEffect(() => {
    if (!showPromptHints) return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setShowPromptHints(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showPromptHints]);

  const searchJql = buildTicketListJql(projectName, keyword, conditions, logic);

  const queryNaturalLanguage = useCallback(async () => {
    if (!jiraMcpConfigured) {
      setError(t("必须先在 MCP 管理中完成 Jira MCP 配置"));
      return;
    }
    const query = naturalLanguageQuery.trim();
    if (!query) {
      setError(t("请输入自然语言查询"));
      return;
    }
    setSearching(true);
    setError("");
    try {
      const out = await tickets.searchNaturalLanguage({ query });
      setRows(out);
      setSelected(new Set());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  }, [tickets, naturalLanguageQuery, jiraMcpConfigured, t]);

  const queryJiraMcp = useCallback(async () => {
    if (!jiraMcpConfigured) {
      setError(t("必须先在 MCP 管理中完成 Jira MCP 配置"));
      return;
    }
    const project = projectName.trim();
    const jql = buildTicketListJql(project, keyword, conditions, logic);
    setSearching(true);
    setError("");
    try {
      const out = await tickets.searchJira({ mode: "jql", projectName: project || undefined, jql });
      setRows(out);
      setSelected(new Set());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  }, [tickets, projectName, keyword, conditions, logic, jiraMcpConfigured, t]);

  // 批量导入：勾选的远程工单取全量详情入本地库，随后按当前查询区刷新列表。
  const importSelected = useCallback(async () => {
    const keys = [...selected];
    if (keys.length === 0) return;
    setImporting(true);
    setError("");
    setNotice("");
    try {
      const { imported, failed } = await tickets.import(keys);
      setNotice(
        failed.length > 0
          ? t("已导入 {{imported}} 条，{{failed}} 条失败：{{keys}}", {
              imported: imported.length,
              failed: failed.length,
              keys: failed.join("、"),
            })
          : t("已导入 {{imported}} 条工单到本地库", { imported: imported.length }),
      );
      // 刷新只为回填本地状态；两个查询函数自行捕获错误，不会覆盖导入结果提示。
      if (queryMode === "mcp") {
        if (naturalLanguageQuery.trim()) await queryNaturalLanguage();
      } else if (searchJql) {
        await queryJiraMcp();
      }
    } catch (err) {
      setNotice("");
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  }, [
    tickets,
    selected,
    queryMode,
    naturalLanguageQuery,
    searchJql,
    queryNaturalLanguage,
    queryJiraMcp,
    t,
  ]);

  const queueSelected = useCallback(async () => {
    const keys = [...selected];
    if (keys.length === 0) return;
    setQueueing(true);
    setError("");
    setNotice("");
    try {
      const result = await tasks.queue(keys);
      const failed = result.results.filter(
        (item): item is Extract<(typeof result.results)[number], { ok: false }> => !item.ok,
      );
      const queuedKeys = new Set(result.results.flatMap((item) => (item.ok ? [item.key] : [])));
      if (queuedKeys.size > 0) {
        setRows((previous) =>
          previous.map((row) =>
            queuedKeys.has(row.key)
              ? {
                  ...row,
                  localStatus: "active",
                  localPhase: "QUERYING",
                  localTaskStatus: "RUNNING",
                  localQueueState: "QUEUED",
                }
              : row,
          ),
        );
        setSelected((previous) => {
          const next = new Set(previous);
          for (const key of queuedKeys) next.delete(key);
          return next;
        });
      }
      setNotice(
        failed.length > 0
          ? t("已排队 {{queued}} 条，{{failed}} 条失败：{{errors}}", {
              queued: result.queued.length,
              failed: failed.length,
              errors: failed.map((item) => `${item.key}：${item.error.message}`).join("；"),
            })
          : t("已排队 {{queued}} 条任务", { queued: result.queued.length }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setQueueing(false);
    }
  }, [selected, tasks, t]);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let revision = 0;
    const refresh = async (): Promise<void> => {
      const current = ++revision;
      try {
        const result = await bridge.invoke("jiraMcp.getConfig", {});
        if (disposed || current !== revision) return;
        setJiraMcpConfigured(
          result.ok && Boolean((result.data as { configured?: boolean }).configured),
        );
      } catch {
        if (!disposed && current === revision) setJiraMcpConfigured(false);
      }
    };
    // The list stays mounted while MCP settings are edited; re-read on return without
    // discarding its rows, query or selection. Connection changes also invalidate the gate.
    const unsubscribe = bridge.on("mcp.status_changed", () => void refresh());
    void refresh();
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [bridge, active]);

  // 增量拉取：按当前条件循环分页直到 finished（UI §5.2），进度经 ticket.pulled 事件。
  const startPull = useCallback(async () => {
    if (!jiraMcpConfigured) {
      setError(t("必须先在 MCP 管理中完成 Jira MCP 配置"));
      return;
    }
    const project = projectName.trim();
    if (!project) {
      setError(t("拉取 Jira 工单必须输入模块名称"));
      return;
    }
    stopPullRequested.current = false;
    setPulling(true);
    setStoppingPull(false);
    setPullOutcome("pulling");
    setPullStats(null);
    setError("");
    let pulledCount = 0;
    try {
      let cursor: number | null | undefined;
      let finished = false;
      let stopped = false;
      while (!finished) {
        const res = await tickets.pull({
          projectName: project,
          conditions,
          logic,
          cursor: cursor ?? undefined,
          reset: cursor === undefined ? false : undefined,
        });
        cursor = res.nextCursor;
        finished = res.stats.finished;
        pulledCount = res.stats.totalFetched;
        setPullStats(res.stats);
        setRows((current) => mergePulledRows(current, res.issues));
        if (stopPullRequested.current && !finished) {
          stopped = true;
          break;
        }
        if (cursor === null && finished) break;
      }
      if (stopped) {
        setPullOutcome("stopped");
      } else {
        setPullOutcome("finished");
        if (searchJql) await queryJiraMcp();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (pulledCount > 0) {
        setPullOutcome("partial-failed");
        setError(
          t("已拉取 {{count}} 条，后续拉取失败：{{message}}。已保留已拉取结果，可再次点击增量拉取继续。", {
            count: pulledCount,
            message,
          }),
        );
      } else {
        setPullOutcome("idle");
        setError(message);
      }
    } finally {
      setPulling(false);
      setStoppingPull(false);
    }
  }, [tickets, projectName, conditions, logic, jiraMcpConfigured, searchJql, queryJiraMcp, t]);

  const stopPull = useCallback((): void => {
    if (!pulling || stoppingPull) return;
    stopPullRequested.current = true;
    setStoppingPull(true);
  }, [pulling, stoppingPull]);

  useEffect(() => {
    const off = bridge.on("ticket.pulled", (payload) => {
      const p = payload as { cursor: number | null; count: number };
      setPullStats((prev) =>
        prev ? { ...prev, totalFetched: prev.totalFetched + p.count } : prev,
      );
    });
    return off;
  }, [bridge]);

  const filtered = group === "all" ? rows : rows.filter((r) => (r.localStatus ?? "none") === group);
  const memoryWindow = windowForMemoryPressure(filtered, memoryDegraded, memoryWindowOffset);
  const renderedRows = memoryWindow.items;
  const toggle = (key: string): void => {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelected(next);
  };

  return (
    <section className="page">
      <div className="page-toolbar">
        <h2 style={{ margin: 0 }}>{t("工单列表")}</h2>
        <div className="segmented-control" aria-label={t("查询方式")}>
          <button
            type="button"
            className={queryMode === "mcp" ? "active" : undefined}
            aria-pressed={queryMode === "mcp"}
            disabled={pulling}
            onClick={() => {
              setQueryMode("mcp");
              setShowFilter(false);
            }}
          >
            {t("MCP 查询")}
          </button>
          <button
            type="button"
            className={queryMode === "conditions" ? "active" : undefined}
            aria-pressed={queryMode === "conditions"}
            disabled={pulling}
            onClick={() => setQueryMode("conditions")}
          >
            {t("Jira 条件查询")}
          </button>
        </div>
        <select
          value={group}
          onChange={(e) => setGroup(e.target.value as GroupKey)}
          aria-label={t("分组")}
        >
          {GROUPS.map((g) => (
            <option key={g.key} value={g.key}>
              {t("分组")}: {t(g.label)}
            </option>
          ))}
        </select>
        {queryMode === "conditions" && (
          <button
            disabled={pulling}
            onClick={() => setShowFilter((v) => !v)}
            aria-label={t("筛选")}
          >
            {t("筛选")}({conditions.length}) ▾
          </button>
        )}
        <button
          disabled={selected.size === 0 || queueing}
          aria-label={t("批量开始")}
          onClick={() => void queueSelected()}
        >
          {queueing ? t("排队中…") : `${t("批量开始")}(${selected.size})`}
        </button>
        <button
          disabled={selected.size === 0 || !jiraMcpConfigured || importing}
          aria-label={t("批量导入")}
          onClick={() => void importSelected()}
        >
          {importing ? t("导入中…") : `${t("批量导入")}(${selected.size})`}
        </button>
        {queryMode === "conditions" && (
          <button onClick={() => setShowDup(true)}>{t("重复查找")}</button>
        )}
        {queryMode === "conditions" && (
          <>
            <button
              className="primary"
              onClick={() => void startPull()}
              disabled={pulling || !jiraMcpConfigured || !projectName.trim()}
              aria-label={t("增量拉取")}
            >
              {pulling ? t("拉取中…") : t("增量拉取")}
            </button>
            {pulling && (
              <button
                type="button"
                className="danger"
                disabled={stoppingPull}
                aria-label={stoppingPull ? t("正在停止拉取") : t("停止拉取")}
                onClick={stopPull}
              >
                {stoppingPull ? t("正在停止…") : t("停止拉取")}
              </button>
            )}
          </>
        )}
      </div>

      {queryMode === "mcp" ? (
        <div className="ticket-query-bar">
          <input
            ref={naturalLanguageInput}
            aria-label={t("自然语言查询")}
            disabled={pulling}
            value={naturalLanguageQuery}
            placeholder={t("例如：查询本周我负责的高优先级登录问题")}
            onChange={(event) => setNaturalLanguageQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void queryNaturalLanguage();
            }}
          />
          <button
            type="button"
            className="primary"
            disabled={searching || !jiraMcpConfigured || !naturalLanguageQuery.trim()}
            onClick={() => void queryNaturalLanguage()}
          >
            {searching ? t("查询中…") : t("MCP 自然语言查询")}
          </button>
          <button
            type="button"
            className="hint-icon-button"
            aria-label={t("查询提示")}
            title={t("查询提示")}
            aria-haspopup="dialog"
            aria-expanded={showPromptHints}
            onClick={() => setShowPromptHints(true)}
          >
            ?
          </button>
        </div>
      ) : (
        <div className="ticket-query-bar">
          <input
            aria-label={t("模块名称")}
            disabled={pulling}
            value={projectName}
            placeholder={t("模块名称（可选）")}
            onChange={(event) => setProjectName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void queryJiraMcp();
            }}
          />
          <input
            aria-label={t("工单关键字")}
            value={keyword}
            placeholder={t("输入工单号、标题或描述关键字")}
            onChange={(event) => setKeyword(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void queryJiraMcp();
            }}
          />
          <button
            type="button"
            className="primary"
            disabled={searching || !jiraMcpConfigured || !searchJql}
            onClick={() => void queryJiraMcp()}
          >
            {searching ? t("查询中…") : t("查询 Jira 条件")}
          </button>
          <span className="caption">{t("模块名称、关键字和筛选条件均为可选，可组合查询。")}</span>
        </div>
      )}

      {jiraMcpConfigured === false && (
        <div className="jira-mcp-blocker" role="alert">
          <strong>{t("需要配置 Jira MCP")}</strong>
          <span>
            {t("工单远程数据只能通过独立的 Jira MCP 配置读取。请前往“MCP 管理”完成必填项。")}
          </span>
        </div>
      )}

      {error && <p className="error-message" role="alert">{error}</p>}

      {notice && (
        <p className="success-message" role="status" aria-label={t("导入结果")}>
          {notice}
        </p>
      )}

      {queryMode === "conditions" && showFilter && (
        <FilterPanel
          conditions={conditions}
          logic={logic}
          onChange={(c, l) => {
            setConditions(c);
            setLogic(l);
          }}
          onClear={() => {
            setConditions([]);
            setLogic("AND");
          }}
          onSave={async (name) => {
            await filters.save({ name, conditions, logic });
          }}
        />
      )}

      {queryMode === "conditions" && conditions.length > 0 && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 8 }}>
          {conditions.map((c) => (
            <span
              key={c.id}
              className="chip"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                background: "#e3f2fd",
                borderRadius: 12,
                padding: "2px 8px",
              }}
            >
              {c.field}: {Array.isArray(c.value) ? c.value.join(",") : c.value}
              <button
                style={{ border: "none", background: "transparent", cursor: "pointer" }}
                onClick={() => setConditions(conditions.filter((x) => x.id !== c.id))}
                aria-label={t("移除条件 ") + c.id}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}

      {queryMode === "conditions" && searchJql && (
        <p className="caption" aria-label="jql-preview">
          {t("JQL 预览")}: {searchJql}
        </p>
      )}

      {memoryDegraded && filtered.length > MEMORY_PRESSURE_RENDER_LIMIT ? (
        <div className="settings-feedback" role="status">
          内存压力模式：当前显示 {memoryWindow.offset + 1}–{memoryWindow.offset + renderedRows.length}，共 {filtered.length} 条。
          <button disabled={!memoryWindow.hasPrevious} onClick={() => setMemoryWindowOffset(Math.max(0, memoryWindow.offset - MEMORY_PRESSURE_RENDER_LIMIT))}>上一页</button>
          <button disabled={!memoryWindow.hasNext} onClick={() => setMemoryWindowOffset(memoryWindow.offset + MEMORY_PRESSURE_RENDER_LIMIT)}>下一页</button>
        </div>
      ) : null}
      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead>
          <tr>
            <th>☑</th>
            <th>{t("类型")}</th>
            <th>key</th>
            <th>{t("标题")}</th>
            <th>{t("Jira 状态")}</th>
            <th>{t("本地状态")}</th>
            <th>{t("优先级")}</th>
            <th>{t("指派")}</th>
            <th>{t("操作")}</th>
          </tr>
        </thead>
        <tbody>
          {renderedRows.map((r) => (
            <tr key={r.key} style={{ borderBottom: "1px solid #eee" }}>
              <td>
                <input
                  type="checkbox"
                  checked={selected.has(r.key)}
                  onChange={() => toggle(r.key)}
                  aria-label={t("选择 ") + r.key}
                />
              </td>
              <td>{r.type === "Bug" ? "🐞" : "📖"}</td>
              <td>
                <button
                  style={{ border: "none", background: "none", cursor: "pointer" }}
                  onClick={() => onOpen(r.key)}
                >
                  {r.key}
                </button>
              </td>
              <td
                style={{
                  maxWidth: 260,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
                title={r.title}
              >
                {r.title}
              </td>
              <td>
                <StatusBadge text={r.status ?? "—"} tone="blue" />
              </td>
              <td>
                {(() => {
                  const badge = localTicketBadge(r);
                  return badge ? <StatusBadge text={badge.label} tone={badge.tone} /> : "—";
                })()}
              </td>
              <td>{r.priority ?? "—"}</td>
              <td>{r.assignee ?? "—"}</td>
              <td>
                <button onClick={() => onOpen(r.key)}>{t("查看")}</button>
                <button
                  className="primary"
                  disabled={starting === r.key}
                  onClick={() => void startTask(r.key)}
                >
                  {starting === r.key ? t("启动中…") : t("开始")}
                </button>
                <button disabled={starting === r.key} onClick={() => void startTask(r.key, true)}>
                  {t("execution.analysisOnly")}
                </button>
                <button disabled={starting === r.key} onClick={() => setAutomaticKey(r.key)}>
                  {t("execution.automaticAction")}
                </button>
              </td>
            </tr>
          ))}
          {filtered.length === 0 && (
            <tr>
              <td colSpan={9} style={{ color: "#888", padding: 16 }}>
                {t(
                  "暂无工单：可输入自然语言并使用「MCP 自然语言查询」，或填写模块名称后进行条件查询",
                )}
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {pullStats && (
        <p className="caption" aria-label="pull-progress">
          {pullOutcome === "stopped"
            ? t("已停止，已保存 {{count}} 条；下次将从当前进度继续", {
                count: pullStats.totalFetched,
              })
            : t(
                pullStats.finished
                  ? "拉取进度: 已拉 {{count}} 条（已完成）"
                  : "拉取进度: 已拉 {{count}} 条（继续中）",
                { count: pullStats.totalFetched },
              )}
        </p>
      )}

      {showDup && (
        <DuplicatePanel
          bridge={bridge}
          mode="batch"
          conditions={conditions}
          logic={logic}
          onClose={() => setShowDup(false)}
          onOpenTicket={onOpen}
        />
      )}
      {automaticKey && (
        <TaskExecutionDialog key={automaticKey} bridge={bridge} ticketKey={automaticKey}
          onClose={() => setAutomaticKey(null)}
          onStarted={(taskId) => { setAutomaticKey(null); onStartTask(taskId); }} />
      )}

      {showPromptHints && (
        <div
          className="modal-backdrop"
          role="presentation"
          // 点遮罩关闭；事件源判断避免点在弹窗内部时冒泡关闭。
          onClick={(event) => {
            if (event.target === event.currentTarget) setShowPromptHints(false);
          }}
        >
          <div
            className="modal-sheet prompt-hint-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={t("查询提示")}
          >
            <div className="card-heading-row">
              <h3>{t("查询提示")}</h3>
              <button
                type="button"
                aria-label={t("关闭")}
                onClick={() => setShowPromptHints(false)}
              >
                {t("关闭")}
              </button>
            </div>
            <p className="muted">{t(MCP_PROMPT_FORMAT_HINT)}</p>
            <p className="muted">
              {t("多个条件可以写在一句里，例如")}：{t(MCP_PROMPT_COMBINED_EXAMPLE)}
            </p>
            {MCP_PROMPT_GROUPS.map((group) => (
              <div className="prompt-hint-group" key={group.title}>
                <h4>{t(group.title)}</h4>
                <ul className="prompt-hint-list">
                  {group.prompts.map((prompt) => (
                    <li key={prompt}>
                      <button
                        type="button"
                        className="prompt-hint-item"
                        onClick={() => applyPromptTemplate(t(prompt))}
                      >
                        {t(prompt)}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
            <p className="caption">{t("选择后会填入输入框，可直接修改再查询。")}</p>
          </div>
        </div>
      )}
    </section>
  );
}
