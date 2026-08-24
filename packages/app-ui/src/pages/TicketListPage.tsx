// 工单列表页（UI 分册 §5）：列表 + 多条件筛选 + 分组 + 增量拉取进度 + 状态驱动按钮。
import { useCallback, useEffect, useState } from "react";
import { compileJql } from "@mx/shared-ipc";
import type { FilterCondition, FilterLogic } from "@mx/shared-ipc";
import type { IpcBridge } from "../bridge";
import { filterApi, taskApi, ticketApi } from "../bridge";
import type { PullStats, SearchResult } from "../types";
import { DuplicatePanel } from "../components/DuplicatePanel";
import { FilterPanel } from "../components/FilterPanel";
import { StatusBadge } from "../components/StatusBadge";

interface Props {
  bridge: IpcBridge;
  onOpen: (key: string) => void;
  /** 开始分析后跳转流程页。 */
  onStartTask: (taskId: string) => void;
}

type GroupKey = "all" | "human" | "active" | "done" | "failed";

const GROUPS: Array<{ key: GroupKey; label: string }> = [
  { key: "all", label: "全部" },
  { key: "human", label: "待人工" },
  { key: "active", label: "进行中" },
  { key: "done", label: "已完成" },
  { key: "failed", label: "失败" },
];

export function TicketListPage({ bridge, onOpen, onStartTask }: Props): JSX.Element {
  const tickets = ticketApi(bridge);
  const tasks = taskApi(bridge);
  const filters = filterApi(bridge);
  const [rows, setRows] = useState<SearchResult[]>([]);
  const [conditions, setConditions] = useState<FilterCondition[]>([]);
  const [logic, setLogic] = useState<FilterLogic>("AND");
  const [showFilter, setShowFilter] = useState(false);
  const [group, setGroup] = useState<GroupKey>("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pullStats, setPullStats] = useState<PullStats | null>(null);
  const [pulling, setPulling] = useState(false);
  const [error, setError] = useState("");
  const [showDup, setShowDup] = useState(false);

  const load = useCallback(async () => {
    try {
      const out = await tickets.searchLocal({
        query: "",
        filter: conditions.length > 0 ? { conditions, logic } : undefined,
      });
      setRows(out);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [tickets, conditions, logic]);

  useEffect(() => {
    void load();
  }, [load]);

  // 增量拉取：按当前条件循环分页直到 finished（UI §5.2），进度经 ticket.pulled 事件。
  const startPull = useCallback(async () => {
    setPulling(true);
    setPullStats(null);
    try {
      let cursor: number | null | undefined;
      let finished = false;
      let stats: PullStats | null = null;
      while (!finished) {
        const res = await tickets.pull({
          conditions,
          logic,
          cursor: cursor ?? undefined,
          reset: cursor === undefined ? false : undefined,
        });
        cursor = res.nextCursor;
        finished = res.stats.finished;
        stats = res.stats;
        setPullStats(stats);
        if (cursor === null && finished) break;
      }
      void stats;
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPulling(false);
    }
  }, [tickets, conditions, logic, load]);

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
  const toggle = (key: string): void => {
    const next = new Set(selected);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setSelected(next);
  };

  const jql = compileJql(conditions, logic).jql;

  return (
    <section className="page">
      <div className="page-toolbar">
        <h2 style={{ margin: 0 }}>工单列表</h2>
        <select
          value={group}
          onChange={(e) => setGroup(e.target.value as GroupKey)}
          aria-label="分组"
        >
          {GROUPS.map((g) => (
            <option key={g.key} value={g.key}>
              分组: {g.label}
            </option>
          ))}
        </select>
        <button onClick={() => setShowFilter((v) => !v)} aria-label="筛选">
          筛选({conditions.length}) ▾
        </button>
        <button
          disabled={selected.size === 0}
          onClick={() => {
            void tickets.import([...selected]);
          }}
        >
          批量导入
        </button>
        <button onClick={() => setShowDup(true)}>重复查找</button>
        <button
          className="primary"
          onClick={() => void startPull()}
          disabled={pulling}
          aria-label="增量拉取"
        >
          {pulling ? "拉取中…" : "增量拉取"}
        </button>
        <button onClick={() => void load()}>刷新</button>
      </div>

      {error && <p className="error-message">{error}</p>}

      {showFilter && (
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

      {conditions.length > 0 && (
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
                aria-label={"移除条件 " + c.id}
              >
                ✕
              </button>
            </span>
          ))}
        </div>
      )}

      {jql && (
        <p className="caption" aria-label="jql-preview">
          JQL 预览: {jql}
        </p>
      )}

      <table style={{ width: "100%", borderCollapse: "collapse" }}>
        <thead>
          <tr>
            <th>☑</th>
            <th>类型</th>
            <th>key</th>
            <th>标题</th>
            <th>Jira 状态</th>
            <th>本地状态</th>
            <th>优先级</th>
            <th>指派</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {filtered.map((r) => (
            <tr key={r.key} style={{ borderBottom: "1px solid #eee" }}>
              <td>
                <input
                  type="checkbox"
                  checked={selected.has(r.key)}
                  onChange={() => toggle(r.key)}
                  aria-label={"选择 " + r.key}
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
                {r.localStatus && r.localStatus !== "none" ? (
                  <StatusBadge text={r.localStatus} tone="purple" />
                ) : (
                  "—"
                )}
              </td>
              <td>{r.priority ?? "—"}</td>
              <td>{r.assignee ?? "—"}</td>
              <td>
                <button onClick={() => onOpen(r.key)}>查看</button>
                <button
                  className="primary"
                  onClick={() => {
                    void tasks.create(r.key).then(({ taskId }) => onStartTask(taskId));
                  }}
                >
                  开始
                </button>
              </td>
            </tr>
          ))}
          {filtered.length === 0 && (
            <tr>
              <td colSpan={9} style={{ color: "#888", padding: 16 }}>
                暂无工单：去顶部搜索 Jira 工单或点击「增量拉取」
              </td>
            </tr>
          )}
        </tbody>
      </table>

      {pullStats && (
        <p className="caption" aria-label="pull-progress">
          拉取进度: 已拉 {pullStats.totalFetched} 条{" "}
          {pullStats.finished ? "（已完成）" : "（继续中）"}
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
    </section>
  );
}
