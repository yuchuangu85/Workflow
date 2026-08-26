// 任务中心（UI 分册 §2 进行中/待验证/已完成/失败 + §8.1 双徽标 + §5 操作列）。
// 数据来自 task.list（内存 runner + task_session 归档行合并），靠 IPC 事件实时刷新，
// 不做轮询（§8.2 推送优先）。
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { taskApi } from "../bridge";
import type { IpcBridge, TaskGroup, TaskView } from "../bridge";
import { StatusBadge } from "../components/StatusBadge";
import { jiraStatusTone, localStatusBadge, TASK_GROUP_LABELS } from "../task-status";

interface Props {
  bridge: IpcBridge;
  /** 进入流程可视化页（查看/继续/审批都跳同一页，审批卡在那里弹出）。 */
  onOpenFlow: (taskId: string) => void;
  /** 打开工单详情。 */
  onOpenTicket: (key: string) => void;
}

type GroupTab = TaskGroup | "all";

const TABS: GroupTab[] = ["all", "active", "human", "done", "failed"];

export function TaskCenterPage({ bridge, onOpenFlow, onOpenTicket }: Props): JSX.Element {
  const { t } = useTranslation();
  const tasks = useMemo(() => taskApi(bridge), [bridge]);
  const [rows, setRows] = useState<TaskView[]>([]);
  const [tab, setTab] = useState<GroupTab>("all");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [abortTarget, setAbortTarget] = useState<TaskView | null>(null);

  const load = useCallback(async () => {
    try {
      // 一次取全量，分组在前端切：切标签不再走 IPC，也不会闪空列表。
      setRows(await tasks.list());
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoaded(true);
    }
  }, [tasks]);

  useEffect(() => {
    void load();
  }, [load]);

  // 事件订阅（§8.2 推送优先）：任何任务状态/门禁变化都重取列表。
  useEffect(() => {
    const topics = ["task.state_changed", "task.waiting_human", "task.done"];
    const offs = topics.map((topic) => bridge.on(topic, () => void load()));
    return () => offs.forEach((off) => off());
  }, [bridge, load]);

  /**
   * 任务操作统一包装：失败必须显式报错。
   * 归档任务（live=false）在主进程没有 runner，pause/abort 之类会返回
   * E_NOT_FOUND；按钮已按 live 禁用，这里再兜一层错误展示。
   */
  const run = useCallback(
    async (taskId: string, label: string, action: () => Promise<unknown>): Promise<void> => {
      setBusy(taskId);
      setError("");
      setNotice("");
      try {
        await action();
        setNotice(t("{{label}}已执行", { label }));
        await load();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy("");
      }
    },
    [load, t],
  );

  const counts = useMemo(() => {
    const acc: Record<GroupTab, number> = {
      all: rows.length,
      active: 0,
      human: 0,
      done: 0,
      failed: 0,
    };
    for (const r of rows) acc[r.group] += 1;
    return acc;
  }, [rows]);

  const filtered = tab === "all" ? rows : rows.filter((r) => r.group === tab);

  return (
    <section className="page">
      <div className="page-toolbar">
        <h2 style={{ margin: 0 }}>{t("任务中心")}</h2>
        <div className="segmented-control" aria-label={t("任务分组")}>
          {TABS.map((id) => (
            <button
              key={id}
              type="button"
              className={tab === id ? "active" : undefined}
              aria-pressed={tab === id}
              onClick={() => setTab(id)}
            >
              {id === "all" ? t("全部") : t(TASK_GROUP_LABELS[id])}
              <span className="tab-count">{counts[id]}</span>
            </button>
          ))}
        </div>
        <span className="toolbar-spacer">
          <button onClick={() => void load()}>{t("刷新")}</button>
        </span>
      </div>

      {error && <p className="error-message">{error}</p>}
      {notice && <p className="success-message">{notice}</p>}

      {!loaded ? (
        <p className="muted">{t("加载任务中…")}</p>
      ) : filtered.length === 0 ? (
        <div className="empty-state">
          <p>{t("暂无任务：到工单中心选择工单后点击「开始」即可创建分析任务")}</p>
        </div>
      ) : (
        <div className="task-table-scroll">
          <table className="task-table">
            <thead>
              <tr>
                <th scope="col">{t("工单")}</th>
                <th scope="col">{t("标题")}</th>
                <th scope="col">{t("Jira 状态")}</th>
                <th scope="col">{t("本地状态")}</th>
                <th scope="col">{t("更新时间")}</th>
                <th scope="col">{t("操作")}</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => (
                <TaskRow
                  key={r.taskId}
                  row={r}
                  busy={busy === r.taskId}
                  onOpenFlow={onOpenFlow}
                  onOpenTicket={onOpenTicket}
                  onPause={() => void run(r.taskId, t("暂停"), () => tasks.pause(r.taskId))}
                  onResume={() => void run(r.taskId, t("恢复"), () => tasks.resume(r.taskId))}
                  onRetry={() => void run(r.taskId, t("重试"), () => tasks.retry(r.taskId))}
                  onAbort={() => setAbortTarget(r)}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {abortTarget && (
        <AbortDialog
          taskKey={abortTarget.ticketKey}
          onCancel={() => setAbortTarget(null)}
          onConfirm={(reason) => {
            const target = abortTarget;
            setAbortTarget(null);
            void run(target.taskId, t("中止"), () => tasks.abort(target.taskId, reason));
          }}
        />
      )}
    </section>
  );
}

function TaskRow(props: {
  row: TaskView;
  busy: boolean;
  onOpenFlow: (taskId: string) => void;
  onOpenTicket: (key: string) => void;
  onPause: () => void;
  onResume: () => void;
  onRetry: () => void;
  onAbort: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const { row, busy } = props;
  const local = localStatusBadge(row.phase, row.status);
  const aborted = row.status === "ABORTED";
  return (
    <tr>
      <td>
        <button className="link-button" onClick={() => props.onOpenTicket(row.ticketKey)}>
          {row.ticketKey}
        </button>
      </td>
      <td title={row.ticketTitle ?? ""} className="cell-ellipsis">
        {row.ticketTitle ?? "—"}
      </td>
      <td>
        {row.jiraStatus ? (
          <StatusBadge text={row.jiraStatus} tone={jiraStatusTone(row.jiraStatus)} />
        ) : (
          <span className="muted">—</span>
        )}
      </td>
      <td>
        <StatusBadge text={t(local.label)} tone={local.tone} />
        {/* 等待人工的任务把门禁号显出来，用户不用点进流程页才知道卡在哪一关。 */}
        {row.pending && <span className="gate-hint">{row.pending.gate}</span>}
        {row.lastError && (
          <div className="error-message task-row-error" title={row.lastError}>
            {row.lastError}
          </div>
        )}
      </td>
      <td className="cell-nowrap">{new Date(row.updatedAt).toLocaleString()}</td>
      <td className="task-actions">
        {row.pending ? (
          <button className={row.live ? "primary" : undefined} onClick={() => props.onOpenFlow(row.taskId)}>
            {row.live ? "进入分析流程" : t("查看")}
          </button>
        ) : (
          <button onClick={() => props.onOpenFlow(row.taskId)}>
            {row.group === "active" ? t("继续") : t("查看")}
          </button>
        )}
        {/* 归档任务（live=false）主进程已无 runner：只能查看，控制类按钮全部禁用。 */}
        {row.live && !aborted && row.status === "RUNNING" && (
          <button disabled={busy} onClick={props.onPause}>
            {t("暂停")}
          </button>
        )}
        {row.live && row.status === "PAUSED" && (
          <button disabled={busy} onClick={props.onResume}>
            {t("恢复")}
          </button>
        )}
        {row.live && row.phase === "FAILED" && (
          <button disabled={busy} onClick={props.onRetry}>
            {t("重试")}
          </button>
        )}
        {row.live && !aborted && (
          <button className="danger" disabled={busy} onClick={props.onAbort}>
            {t("中止")}
          </button>
        )}
      </td>
    </tr>
  );
}

/**
 * 中止确认（task-pause-abort-resume §4：ABORTED 是终态、不可恢复，原因必填）。
 * 因此这里必须二次确认并要求填写原因，不做一键中止。
 */
function AbortDialog(props: {
  taskKey: string;
  onCancel: () => void;
  onConfirm: (reason: string) => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [reason, setReason] = useState("");
  return (
    <div className="modal-backdrop">
      <div className="modal-sheet" style={{ width: 420 }}>
        <h3>{t("中止任务")}</h3>
        <p>{t("中止后不可恢复，只能重新开始；工作副本与分支会保留供人工查看。")}</p>
        <p className="muted">{props.taskKey}</p>
        <label htmlFor="abort-reason">{t("中止原因")}</label>
        <textarea
          id="abort-reason"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          style={{ width: "100%" }}
        />
        <div className="modal-actions">
          <button onClick={props.onCancel}>{t("取消")}</button>
          <button
            className="danger"
            disabled={reason.trim().length === 0}
            onClick={() => props.onConfirm(reason.trim())}
          >
            {t("确认中止")}
          </button>
        </div>
      </div>
    </div>
  );
}
